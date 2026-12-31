import { Array as Arr, Effect, Option, Result, Schema, SchemaIssue, SchemaTransformation, pipe } from "effect";
import { failure, type CloudflareFailure } from "./failure";
import type { CloudflareAnswer } from "./http/interface";

const formatIssue = SchemaIssue.makeFormatterDefault();

const ErrorEntry = Schema.Struct({ code: Schema.Number, message: Schema.String });
const ErrorList = Schema.Array(ErrorEntry);

const OptionalNullableErrors = Schema.optionalKey(Schema.OptionFromNullOr(ErrorList)).pipe(
  Schema.decodeTo(
    ErrorList,
    SchemaTransformation.transformOptional<(typeof ErrorList)["Encoded"], Option.Option<(typeof ErrorList)["Type"]>>({
      decode: (maybeErrors) => Option.some(Option.getOrElse(Option.flatten(maybeErrors), () => [])),
      encode: (maybeErrors) => Option.map(maybeErrors, Option.some),
    }),
  ),
);

const optionalNullable = <S extends Schema.ConstraintDecoder<unknown>>(schema: S) =>
  Schema.optionalKey(Schema.OptionFromNullOr(schema)).pipe(
    Schema.decodeTo(
      Schema.Option(Schema.toType(schema)),
      SchemaTransformation.transformOptional<Option.Option<S["Type"]>, Option.Option<S["Type"]>>({
        decode: (maybeOuter) => Option.some(Option.flatten(maybeOuter)),
        encode: (maybeInner) => Option.some(Option.flatten(maybeInner)),
      }),
    ),
  );

const ErrorBody = Schema.fromJsonString(
  Schema.Struct({
    errors: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.Array(Schema.Struct({ message: Schema.String })))),
  }),
);
const LONGEST_REASON = 300;

/** Why Cloudflare refused, in its own words when it gave any. */
export const reasonOf = (answer: CloudflareAnswer): string =>
  pipe(
    Schema.decodeUnknownOption(ErrorBody)(answer.text),
    Option.flatMap(({ errors }) => Option.flatten(errors)),
    Option.flatMap(Arr.head),
    Option.match({ onNone: () => `Cloudflare answered ${answer.status}`, onSome: ({ message }) => message.slice(0, LONGEST_REASON) }),
  );

export const succeeded = (answer: CloudflareAnswer): boolean => answer.status >= 200 && answer.status < 300;

/** Gone, or never there. An empty successful list is a separate case: the call worked and named nothing. */
export const isMissing = (answer: CloudflareAnswer): boolean => answer.status === 404;

export const unexpected = ({ answer, doing }: { readonly answer: CloudflareAnswer; readonly doing: string }): CloudflareFailure =>
  failure(`${doing}: ${reasonOf(answer)} (HTTP ${answer.status})`);

interface Read<S> {
  readonly schema: S;
  readonly answer: CloudflareAnswer;
  readonly doing: string;
}

/** Reads a body Cloudflare sent, or says it isn't the shape its API documents. */
export const decoded = <S extends Schema.ConstraintDecoder<unknown>>({ schema, answer, doing }: Read<S>): Effect.Effect<S["Type"], CloudflareFailure> =>
  Result.match(Schema.decodeUnknownResult(schema)(answer.text), {
    onFailure: (error) => {
      const detail = formatIssue(error.issue).replace(/\s+/g, " ").trim().slice(0, LONGEST_REASON);
      return Effect.fail(failure(`${doing}: Cloudflare's answer isn't in the shape its API documents${detail === "" ? "" : ` (${detail})`}`));
    },
    onSuccess: (body) => Effect.succeed(body),
  });

/** The body of a call that worked, or why it didn't. */
export const bodyOf = <S extends Schema.ConstraintDecoder<unknown>>(read: Read<S>): Effect.Effect<S["Type"], CloudflareFailure> =>
  succeeded(read.answer) ? decoded(read) : Effect.fail(unexpected(read));

/** What Cloudflare's account, zone, DNS record, and Pages calls answer: `result`, and `info` on which page of a list it is. */
export const enveloped = <A extends Schema.ConstraintDecoder<unknown>, B extends Schema.ConstraintDecoder<unknown>>({
  result,
  info,
}: {
  readonly result: A;
  readonly info: B;
}) =>
  Schema.fromJsonString(
    Schema.Struct({
      success: Schema.Boolean,
      errors: OptionalNullableErrors,
      result: Schema.OptionFromOptionalKey(result),
      result_info: optionalNullable(info),
    }),
  );

/** Why a body that says its call failed says so, in Cloudflare's own words when it gave any. */
export const refusalIn = ({ errors, doing }: { readonly errors: ReadonlyArray<{ readonly message: string }>; readonly doing: string }): CloudflareFailure =>
  failure(`${doing}: ${Option.match(Arr.head(errors), { onNone: () => "Cloudflare refused", onSome: ({ message }) => message })}`);

/** What a call answered with. A body that says it failed, or that names no result, is a failure. */
export const resultOf = <A>({
  body,
  doing,
}: {
  readonly body: { readonly success: boolean; readonly errors: ReadonlyArray<{ readonly message: string }>; readonly result: Option.Option<A> };
  readonly doing: string;
}): Effect.Effect<A, CloudflareFailure> =>
  Option.match(
    Option.filter(body.result, () => body.success),
    {
      onNone: () => Effect.fail(refusalIn({ errors: body.errors, doing })),
      onSome: (result) => Effect.succeed(result),
    },
  );
