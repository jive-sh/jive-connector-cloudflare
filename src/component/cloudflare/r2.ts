import { Effect, Option, Schema } from "effect";
import { bucketId, type ListObjectsResult } from "jive-resource-provider-object-store";
import { decoded, isMissing, succeeded } from "./answers";
import { CloudflareFailure } from "./failure";
import { CloudflareHttp, type ApiRequest, type CloudflareToken } from "./http/interface";

const bucketName = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const accountId = /^[a-f0-9]{32}$/;

const jurisdictions = ["default", "eu", "fedramp", "us"] as const;
type Jurisdiction = (typeof jurisdictions)[number];

export interface R2Bucket {
  readonly account: string;
  readonly location: Jurisdiction;
  readonly name: string;
}

const locationOf = (location: string | undefined): Jurisdiction | undefined =>
  jurisdictions.find((jurisdiction) => jurisdiction === location);

export const r2Bucket = (id: string, token: CloudflareToken): R2Bucket | null => {
  const parts = Option.getOrUndefined(bucketId.parseId(id))?.parts;
  if (parts === undefined || parts.account !== token.accountId ||
      !accountId.test(parts.account) || !bucketName.test(parts.name)) return null;
  const location = locationOf(parts.location);
  return location === undefined ? null : { ...parts, location };
};

const bucketInfo = Schema.Struct({
  name: Schema.String,
  jurisdiction: Schema.optionalKey(Schema.String),
});

const pagination = Schema.Struct({
  cursor: Schema.optionalKey(Schema.String),
  is_truncated: Schema.optionalKey(Schema.Boolean),
});

const bucketAnswer = Schema.fromJsonString(Schema.Struct({
  success: Schema.Literal(true),
  result: bucketInfo,
}));

const bucketPage = Schema.fromJsonString(Schema.Struct({
  success: Schema.Literal(true),
  result: Schema.Struct({ buckets: Schema.Array(bucketInfo) }),
  result_info: Schema.optionalKey(pagination),
}));

const objectPage = Schema.fromJsonString(Schema.Struct({
  success: Schema.Literal(true),
  result: Schema.Array(Schema.Struct({ key: Schema.String, size: Schema.Finite })),
  result_info: Schema.optionalKey(pagination),
}));

const collection = (account: string) => ["accounts", account, "r2", "buckets"];
const jurisdictionHeader = (location: Jurisdiction) => location === "default" ? undefined : location;
const failed = (operation: string, status: number) => new CloudflareFailure({ message: `Cloudflare refused to ${operation} (HTTP ${status})` });

export function* getBucket({ token, id, bucket }: {
  readonly token: CloudflareToken;
  readonly id: string;
  readonly bucket: R2Bucket;
}): Effect.fn.Return<{ status: "found"; resource: { id: string } & R2Bucket } | { status: "missing" }, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const answer = yield* http.api({ token, method: "GET", path: [...collection(bucket.account), bucket.name], jurisdiction: jurisdictionHeader(bucket.location) });
  if (isMissing(answer)) return { status: "missing" };
  if (!succeeded(answer)) return yield* failed("read the bucket", answer.status);
  const { result } = yield* decoded({ schema: bucketAnswer, answer, doing: "read the R2 bucket" });
  if (result.name !== bucket.name || (result.jurisdiction ?? bucket.location) !== bucket.location) {
    return yield* new CloudflareFailure({ message: "Cloudflare returned a different R2 bucket" });
  }
  return { status: "found", resource: { id, ...bucket } };
}

export function* listBuckets(token: CloudflareToken): Effect.fn.Return<Array<{ id: string } & R2Bucket>, CloudflareFailure, CloudflareHttp> {
  if (!accountId.test(token.accountId)) return yield* new CloudflareFailure({ message: "The connection has no valid Cloudflare account" });
  const http = yield* CloudflareHttp;
  const buckets: Array<{ id: string } & R2Bucket> = [];
  let cursor: string | undefined;
  for (let page = 0; page < 100; page += 1) {
    const answer = yield* http.api({
      token, method: "GET", path: collection(token.accountId),
      query: cursor === undefined ? {} : { cursor },
    });
    if (!succeeded(answer)) return yield* failed("list buckets", answer.status);
    const { result, result_info } = yield* decoded({ schema: bucketPage, answer, doing: "list R2 buckets" });
    for (const { name, jurisdiction = "default" } of result.buckets) {
      const id = Option.getOrUndefined(bucketId.fromParts({ account: token.accountId, location: jurisdiction, name }))?.id;
      const bucket = id === undefined ? null : r2Bucket(id, token);
      if (id === undefined || bucket === null) {
        return yield* new CloudflareFailure({ message: "Cloudflare returned an invalid bucket identifier" });
      }
      buckets.push({ id, ...bucket });
    }
    const next = result_info?.cursor;
    if (!next) return buckets;
    if (next === cursor) break;
    cursor = next;
  }
  return yield* new CloudflareFailure({ message: "Cloudflare's bucket listing did not finish" });
}

export function* listObjects({ token, bucket, prefix, cursor }: {
  readonly token: CloudflareToken;
  readonly bucket: R2Bucket;
  readonly prefix: string;
  readonly cursor?: string;
}): Effect.fn.Return<ListObjectsResult, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const query: ApiRequest["query"] = cursor === undefined ? { prefix } : { prefix, cursor };
  const answer = yield* http.api({
    token, method: "GET", path: [...collection(bucket.account), bucket.name, "objects"],
    jurisdiction: jurisdictionHeader(bucket.location), query,
  });
  if (!succeeded(answer)) return yield* failed("list objects", answer.status);
  const { result, result_info } = yield* decoded({ schema: objectPage, answer, doing: "list R2 objects" });
  const next = result_info?.is_truncated === false ? null : result_info?.cursor || null;
  if ((result_info?.is_truncated === true && next === null) || (next !== null && next === cursor) ||
      result.some(({ key, size }) => !key.startsWith(prefix) || !Number.isSafeInteger(size) || size < 0)) {
    return yield* new CloudflareFailure({ message: "Cloudflare returned an invalid object page" });
  }
  return { status: "listed", objects: [...result], cursor: next };
}
