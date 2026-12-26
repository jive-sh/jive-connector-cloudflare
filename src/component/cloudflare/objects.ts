import { Effect, Option, Record, Result, Schema, pipe } from "effect";
import { type Digest, SecureRandom } from "effect/crypto";
import type { PutObjectResult, RemoveObjectResult } from "jive-resource-provider-object-store";
import { isMissing, succeeded } from "./answers";
import { failure, type CloudflareFailure } from "./failure";
import { CloudflareHttp, type R2Answer, type R2Object, type R2Request } from "./http/interface";
import { ifMatchValue, signR2, type R2SigningCredential } from "./r2Signing";
import { isSettled, notAcceptedYet, type BucketKey, type BucketKeyUnavailable } from "./signingKey";

/**
 * An object's reads, writes and removals over R2's S3 API, signed with a key for its one bucket. A write or a removal
 * happens only if the key still holds the version the caller built it on: R2 checks `If-Match` and `If-None-Match` on
 * PutObject in the same step that commits the write, and DeleteObject takes no condition at all.
 * https://developers.cloudflare.com/r2/api/s3/conditional-operations/
 * https://developers.cloudflare.com/r2/api/s3/api/
 *
 * A removal therefore first writes a marker over the version it removes, conditionally, then deletes the marker. While
 * a marker stands, nothing else can be written there: its version is one no caller has seen, and a create finds the key
 * taken. So the delete only ever removes the marker. Reads and listings answer a marker as no object.
 */

/** The custom metadata entry that marks an object as a removal in progress, sent as `x-amz-meta-jive-removal`. */
export const REMOVAL_METADATA = "jive-removal";
const REMOVAL_HEADER = `x-amz-meta-${REMOVAL_METADATA}`;
/** When the removal wrote its marker, in Unix milliseconds: the marker's own record, since a HEAD may lack Last-Modified. */
const REMOVAL_AT_METADATA = "jive-removal-at";
const REMOVAL_AT_HEADER = `x-amz-meta-${REMOVAL_AT_METADATA}`;
/**
 * How long after it was written a marker still belongs to the removal that wrote it. A marker that old is one whose
 * delete never landed, and a create may write over it.
 */
export const ABANDONED_REMOVAL_MS = 60 * 60_000;
/** Random, so the marker's ETag is no version a caller holds. */
const MARKER_BYTES = 16;

/** A version is an ETag without its quotes, and never holds what could end or extend an `If-Match` value. */
const VERSION = /^[0-9A-Za-z-]{1,128}$/;

/** The version an ETag names. R2's JSON listing gives it bare, and its HTTP headers in quotes. */
export const versionOf = (etag: string): Option.Option<string> => Option.liftPredicate(etag.replace(/^"(.*)"$/, "$1"), (bare) => VERSION.test(bare));

/** What is at a key: an object at a version, or a removal's marker. */
type AtKey =
  | { readonly kind: "object"; readonly version: string }
  | { readonly kind: "removal"; readonly version: string; readonly maybeWrittenAt: Option.Option<number> };

interface OnObject {
  readonly object: R2Object;
  readonly key: BucketKey;
}

type Sent = Omit<R2Request, "url" | "headers"> & { readonly object: R2Object; readonly headers: Readonly<Record<string, string>> };

/** R2's answer to a request signed with a key it doesn't accept: an unknown, expired, deleted or not yet working token. */
const isRejected = ({ status }: R2Answer): boolean => status === 401 || status === 403;

type ObjectError = CloudflareFailure | BucketKeyUnavailable;
type ObjectServices = CloudflareHttp | Digest.Digest;

/**
 * Sends a request signed with the call's key. A key R2 rejects is replaced once and the request sent once more, unless it
 * is too new for Cloudflare to accept everywhere yet: then, as for a replacement that is rejected too, the call answers
 * `unavailable` for its caller to try again.
 */
function* send({ key, ...request }: Sent & { readonly key: BucketKey }): Effect.fn.Return<R2Answer, ObjectError, ObjectServices> {
  const credential = yield* key.current;
  const answer = yield* signedWith({ ...request, credential });
  if (!isRejected(answer)) return answer;
  const replacement = yield* key.replace(credential);
  const again = yield* signedWith({ ...request, credential: replacement });
  if (isRejected(again) && !isSettled(replacement, Date.now())) return yield* notAcceptedYet();
  return again;
}

function* signedWith({
  object,
  credential,
  method,
  headers,
  maybeBody,
}: Sent & { readonly credential: R2SigningCredential }): Effect.fn.Return<R2Answer, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const signed = yield* signR2({ url: http.r2Url(object), method, headers, credential, maybeLink: Option.none() });
  return yield* http.r2({ method, url: signed.url, headers: signed.headers, maybeBody });
}

function* versionIn(headers: Readonly<Record<string, string>>): Effect.fn.Return<string, CloudflareFailure> {
  const maybeVersion = Option.flatMap(Record.get(headers, "etag"), versionOf);
  if (Option.isNone(maybeVersion)) return yield* failure("R2 answered without a valid ETag");
  return maybeVersion.value;
}

/** What the key holds now, or none. */
export function* atKey(on: OnObject): Effect.fn.Return<Option.Option<AtKey>, ObjectError, ObjectServices> {
  const answer = yield* send({ ...on, method: "HEAD", headers: {}, maybeBody: Option.none() });
  if (isMissing(answer)) return Option.none();
  if (!succeeded(answer)) return yield* failure(`R2 refused to read the object (HTTP ${answer.status})`);
  const version = yield* versionIn(answer.headers);
  if (!Record.has(answer.headers, REMOVAL_HEADER)) return Option.some({ kind: "object", version });
  const maybeWrittenAt = Option.orElse(pipe(Record.get(answer.headers, REMOVAL_AT_HEADER), Option.map(Number), Option.filter(Number.isSafeInteger)), () =>
    pipe(Record.get(answer.headers, "last-modified"), Option.map(Date.parse), Option.filter(Number.isFinite)),
  );
  return Option.some({ kind: "removal", version, maybeWrittenAt });
}

/** The version of the object at the key, or none when there is none, or only a removal's marker. */
export const objectVersion = (maybeAtKey: Option.Option<AtKey>): Option.Option<string> =>
  Option.flatMap(maybeAtKey, (at) => Option.liftPredicate(at.version, () => at.kind === "object"));

/** Writes `bytes` if the key holds `maybeIfVersion`, or nothing when it is none: the new version, or none when it didn't. */
function* writeIf({
  maybeIfVersion,
  bytes,
  metadata,
  ...on
}: OnObject & {
  readonly maybeIfVersion: Option.Option<string>;
  readonly bytes: Uint8Array;
  readonly metadata: Readonly<Record<string, string>>;
}): Effect.fn.Return<Option.Option<string>, ObjectError, ObjectServices> {
  const condition = Option.match(maybeIfVersion, { onNone: () => ({ "if-none-match": "*" }), onSome: (version) => ({ "if-match": ifMatchValue(version) }) });
  const meta = Record.mapKeys(metadata, (name) => `x-amz-meta-${name}`);
  const answer = yield* send({ ...on, method: "PUT", headers: { ...condition, ...meta }, maybeBody: Option.some(bytes) });
  if (answer.status === 412) return Option.none();
  if (!succeeded(answer)) return yield* failure(`R2 refused to write the object (HTTP ${answer.status})`);
  return Option.some(yield* versionIn(answer.headers));
}

/** A conflict as the provider answers it, with a null version when the key holds no object. */
const encodeConflict = Schema.encodeSync(Schema.Struct({ status: Schema.Literal("conflict"), currentVersion: Schema.OptionFromNullOr(Schema.String) }));

function* conflict(on: OnObject): Effect.fn.Return<ReturnType<typeof encodeConflict>, ObjectError, ObjectServices> {
  return encodeConflict({ status: "conflict", currentVersion: objectVersion(yield* atKey(on)) });
}

export function* putObject({
  maybeIfVersion,
  bytes,
  ...on
}: OnObject & { readonly maybeIfVersion: Option.Option<string>; readonly bytes: Uint8Array }): Effect.fn.Return<PutObjectResult, ObjectError, ObjectServices> {
  // No object holds a version that isn't one.
  if (Option.exists(maybeIfVersion, (version) => !VERSION.test(version))) return yield* conflict(on);
  const maybeWritten = yield* writeIf({ ...on, maybeIfVersion, bytes, metadata: {} });
  if (Option.isSome(maybeWritten)) return { status: "written", version: maybeWritten.value };
  if (Option.isSome(maybeIfVersion)) return yield* conflict(on);
  const maybeAtKey = yield* atKey(on);
  if (Option.isNone(maybeAtKey) || maybeAtKey.value.kind === "object") return encodeConflict({ status: "conflict", currentVersion: objectVersion(maybeAtKey) });
  const marker = maybeAtKey.value;
  if (!Option.exists(marker.maybeWrittenAt, (writtenAt) => Date.now() - writtenAt > ABANDONED_REMOVAL_MS)) {
    return { status: "unavailable", reason: "The object at this key is being removed; try again in a moment" };
  }
  // A marker whose delete never landed: replaced in one step, so only one create can take its place.
  const maybeReplaced = yield* writeIf({ ...on, maybeIfVersion: Option.some(marker.version), bytes, metadata: {} });
  return Option.isSome(maybeReplaced) ? { status: "written", version: maybeReplaced.value } : yield* conflict(on);
}

export function* removeObject({
  ifVersion,
  ...on
}: OnObject & { readonly ifVersion: string }): Effect.fn.Return<RemoveObjectResult, ObjectError, ObjectServices | SecureRandom.SecureRandom> {
  if (!VERSION.test(ifVersion)) return yield* conflict(on);
  const random = yield* SecureRandom.SecureRandom;
  const bytes = yield* random.randomBytes(MARKER_BYTES);
  const metadata = { [REMOVAL_METADATA]: "in-progress", [REMOVAL_AT_METADATA]: String(Date.now()) };
  const maybeMarked = yield* writeIf({ ...on, maybeIfVersion: Option.some(ifVersion), bytes, metadata });
  if (Option.isNone(maybeMarked)) return yield* conflict(on);
  const deleteMarker = Effect.result(Effect.gen(() => send({ ...on, method: "DELETE", headers: {}, maybeBody: Option.none() })));
  const isDeleted = (answer: R2Answer): boolean => succeeded(answer) || isMissing(answer);
  /** R2 said it didn't delete. A delete it never answered, or answered with a 5xx, may still land later, it isn't documented. */
  const isRefusal = (answer: R2Answer): boolean => answer.status >= 400 && answer.status < 500 && !isDeleted(answer);
  const first = yield* deleteMarker;
  // Deleted again only after R2 refused with a 4xx: a delete landing later than a second one would let a create in
  // between, which the late one would then remove.
  const deleted = Result.isSuccess(first) && isRefusal(first.success) ? yield* deleteMarker : first;
  // The object is removed either way: reads and listings answer the marker as none, and a later create writes over it.
  if (!Result.isSuccess(deleted) || !isDeleted(deleted.success)) {
    yield* Effect.logWarning("A removal's marker wasn't deleted; a create may write over it after an hour");
  }
  return { status: "removed" };
}
