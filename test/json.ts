import { Option, Schema } from "effect";

/** What the fakes read and send, and what the tests read of the component's answers. */

/** An answer without a body. */
export const empty = (status: number, headers: Readonly<Record<string, string>> = {}): Response =>
  new Response(new ReadableStream({ start: (stream) => stream.close() }), { status, headers });

/** A request's JSON body in the shape its endpoint takes, or a failure that names what is wrong with it. */
export const bodyOf = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, text: string): S["Type"] =>
  Schema.decodeUnknownSync(Schema.fromJsonString(schema))(text);

/** The value of a header a request has, or none. */
export const headerOf = ({ headers }: Request, name: string): Option.Option<string> => Option.fromNullOr(headers.get(name));

/** The key connections are sealed under, made of one byte. */
export const connectionKey = (byte: number): string => `1:${Buffer.alloc(32, byte).toString("base64")}`;

/** The connection an answer made, or a failure that shows the answer when it made none. */
export const connectedAs = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }));

/** A DNS record's TTL in an answer, when it is Cloudflare's automatic one: null. */
export const AUTOMATIC_TTL = Schema.encodeSync(Schema.Struct({ ttlSeconds: Schema.OptionFromNullOr(Schema.Number) }))({ ttlSeconds: Option.none() });

/** The job a server hands `connection.issue`, whose ID token is null when it sent none. */
export const encodeJob = Schema.encodeSync(
  Schema.Struct({
    repository: Schema.Struct({ id: Schema.String, owner: Schema.String, name: Schema.String }),
    environment: Schema.String,
    step: Schema.String,
    idToken: Schema.OptionFromNullOr(Schema.String),
  }),
);
