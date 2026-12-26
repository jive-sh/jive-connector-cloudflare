import { Array as Arr, Option, Schema, pipe, type Effect } from "effect";
import { bucketId, type ListObjectsResult } from "jive-resource-provider-object-store";
import { decoded, isMissing, succeeded } from "./answers";
import { failure, type CloudflareFailure } from "./failure";
import { CloudflareHttp, USUAL_REQUEST, type CloudflareToken } from "./http/interface";

const bucketName = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const accountId = /^[a-f0-9]{32}$/;

const jurisdictions = ["default", "eu", "fedramp", "us"] as const;
type Jurisdiction = (typeof jurisdictions)[number];

export interface R2Bucket {
  readonly account: string;
  readonly location: Jurisdiction;
  readonly name: string;
}

/** The bucket of this id, or none when the id isn't an R2 bucket's on the token's own account. */
export const r2BucketOf = (id: string, token: CloudflareToken): Option.Option<R2Bucket> =>
  pipe(
    bucketId.parseId(id),
    Option.filter(({ parts }) => parts.account === token.accountId && accountId.test(parts.account) && bucketName.test(parts.name)),
    Option.flatMap(({ parts: { account, name, location } }) =>
      Option.map(
        Arr.findFirst(jurisdictions, (jurisdiction) => jurisdiction === location),
        (jurisdiction) => ({ account, location: jurisdiction, name }),
      ),
    ),
  );

const bucketInfo = Schema.Struct({
  name: Schema.String,
  jurisdiction: Schema.OptionFromOptionalKey(Schema.String),
});

const pagination = Schema.OptionFromOptionalKey(
  Schema.Struct({
    cursor: Schema.OptionFromOptionalKey(Schema.String),
    is_truncated: Schema.OptionFromOptionalKey(Schema.Boolean),
  }),
);

const bucketAnswer = Schema.fromJsonString(
  Schema.Struct({
    success: Schema.Literal(true),
    result: bucketInfo,
  }),
);

const bucketPage = Schema.fromJsonString(
  Schema.Struct({
    success: Schema.Literal(true),
    result: Schema.Struct({ buckets: Schema.Array(bucketInfo) }),
    result_info: pagination,
  }),
);

const objectPage = Schema.fromJsonString(
  Schema.Struct({
    success: Schema.Literal(true),
    result: Schema.Array(Schema.Struct({ key: Schema.String, size: Schema.Finite })),
    result_info: pagination,
  }),
);

/** The cursor of the page after this one. An empty one names none. */
const cursorIn = (maybePage: (typeof pagination)["Type"]): Option.Option<string> =>
  Option.filter(
    Option.flatMap(maybePage, ({ cursor }) => cursor),
    (cursor) => cursor !== "",
  );
/** A page of objects as the provider answers it, with a null cursor after the last one. */
const encodePage = Schema.encodeSync(
  Schema.Struct({
    status: Schema.Literal("listed"),
    objects: Schema.mutable(Schema.Array(Schema.Struct({ key: Schema.String, size: Schema.Finite }))),
    cursor: Schema.OptionFromNullOr(Schema.String),
  }),
);

const collection = (account: string) => ["accounts", account, "r2", "buckets"];
const jurisdictionOf = ({ location }: R2Bucket): Option.Option<string> => Option.liftPredicate(location, (named) => named !== "default");
const failed = (operation: string, status: number) => failure(`Cloudflare refused to ${operation} (HTTP ${status})`);

export function* getBucket({
  token,
  id,
  bucket,
}: {
  readonly token: CloudflareToken;
  readonly id: string;
  readonly bucket: R2Bucket;
}): Effect.fn.Return<{ status: "found"; resource: { id: string } & R2Bucket } | { status: "missing" }, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const answer = yield* http.api({ ...USUAL_REQUEST, token, path: [...collection(bucket.account), bucket.name], maybeJurisdiction: jurisdictionOf(bucket) });
  if (isMissing(answer)) return { status: "missing" };
  if (!succeeded(answer)) return yield* failed("read the bucket", answer.status);
  const { result } = yield* decoded({ schema: bucketAnswer, answer, doing: "read the R2 bucket" });
  if (result.name !== bucket.name || Option.exists(result.jurisdiction, (jurisdiction) => jurisdiction !== bucket.location)) {
    return yield* failure("Cloudflare returned a different R2 bucket");
  }
  return { status: "found", resource: { id, ...bucket } };
}

export function* listBuckets(token: CloudflareToken): Effect.fn.Return<Array<{ id: string } & R2Bucket>, CloudflareFailure, CloudflareHttp> {
  if (!accountId.test(token.accountId)) return yield* failure("The connection has no valid Cloudflare account");
  const http = yield* CloudflareHttp;
  const buckets: Array<{ id: string } & R2Bucket> = [];
  let maybeCursor = Option.none<string>();
  for (let page = 0; page < 100; page += 1) {
    const answer = yield* http.api({
      ...USUAL_REQUEST,
      token,
      path: collection(token.accountId),
      query: Option.match(maybeCursor, { onNone: () => ({}), onSome: (cursor) => ({ cursor }) }),
    });
    if (!succeeded(answer)) return yield* failed("list buckets", answer.status);
    const { result, result_info } = yield* decoded({ schema: bucketPage, answer, doing: "list R2 buckets" });
    for (const { name, jurisdiction } of result.buckets) {
      const maybeBucket = pipe(
        bucketId.fromParts({ account: token.accountId, location: Option.getOrElse(jurisdiction, () => "default"), name }),
        Option.flatMap(({ id }) => Option.map(r2BucketOf(id, token), (bucket) => ({ id, ...bucket }))),
      );
      if (Option.isNone(maybeBucket)) return yield* failure("Cloudflare returned an invalid bucket identifier");
      buckets.push(maybeBucket.value);
    }
    const maybeNext = cursorIn(result_info);
    if (Option.isNone(maybeNext)) return buckets;
    if (Option.contains(maybeCursor, maybeNext.value)) break;
    maybeCursor = maybeNext;
  }
  return yield* failure("Cloudflare's bucket listing did not finish");
}

export function* listObjects({
  token,
  bucket,
  prefix,
  maybeCursor,
}: {
  readonly token: CloudflareToken;
  readonly bucket: R2Bucket;
  readonly prefix: string;
  readonly maybeCursor: Option.Option<string>;
}): Effect.fn.Return<ListObjectsResult, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const answer = yield* http.api({
    ...USUAL_REQUEST,
    token,
    path: [...collection(bucket.account), bucket.name, "objects"],
    maybeJurisdiction: jurisdictionOf(bucket),
    query: Option.match(maybeCursor, { onNone: () => ({ prefix }), onSome: (cursor) => ({ prefix, cursor }) }),
  });
  if (!succeeded(answer)) return yield* failed("list objects", answer.status);
  const { result, result_info } = yield* decoded({ schema: objectPage, answer, doing: "list R2 objects" });
  const maybeTruncated = Option.flatMap(result_info, ({ is_truncated }) => is_truncated);
  const maybeNext = Option.filter(cursorIn(result_info), () => !Option.contains(maybeTruncated, false));
  if (
    (Option.contains(maybeTruncated, true) && Option.isNone(maybeNext)) ||
    Option.exists(maybeNext, (next) => Option.contains(maybeCursor, next)) ||
    result.some(({ key, size }) => !key.startsWith(prefix) || !Number.isSafeInteger(size) || size < 0)
  ) {
    return yield* failure("Cloudflare returned an invalid object page");
  }
  return encodePage({ status: "listed", objects: [...result], cursor: maybeNext });
}
