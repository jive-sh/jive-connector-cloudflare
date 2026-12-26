import { AwsV4Signer } from "aws4fetch";
import { Array as Arr, Option, Record, Schema } from "effect";
import { bodyOf, empty, headerOf } from "./json";

/**
 * One Cloudflare account on this machine, as the connector calls it: the OAuth token endpoint, the accounts list, the
 * account token API, Workers and their bindings, the REST object listing, and R2's S3 API path-style at the same address.
 * The S3 API checks each request's AWS signature against the secret of a token the token API made for that bucket,
 * evaluates `If-Match` and `If-None-Match` on PutObject in the same step that commits the write, and takes no condition on
 * DeleteObject, as R2 documents. A new token can be made to work only after a delay, as Cloudflare says one can take up
 * to a minute to.
 * https://developers.cloudflare.com/r2/api/s3/conditional-operations/
 * https://developers.cloudflare.com/r2/api/s3/api/
 * https://developers.cloudflare.com/r2/reference/consistency/#operations-and-consistency
 * https://developers.cloudflare.com/api/resources/r2/subresources/buckets/subresources/objects/methods/list/
 * https://developers.cloudflare.com/r2/api/tokens/
 * Nothing here is a real Cloudflare account.
 */

export const ACCOUNT = "0123456789abcdef0123456789abcdef";
export const OAUTH_ACCESS = "fake-oauth-access";
export const READ_GROUP = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
export const WRITE_GROUP = "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2";
export const SCRIPTS_GROUP = "11111111111111111111111111111111";
export const D1_GROUP = "22222222222222222222222222222222";
const ACCOUNT_SCOPE = "com.cloudflare.api.account";
const BUCKET_SCOPE = "com.cloudflare.edge.r2.bucket";

export interface FakeObject {
  readonly bytes: Uint8Array<ArrayBuffer>;
  /** MD5 hex of the bytes, as R2 makes a single-part upload's ETag. */
  readonly etag: string;
  readonly metadata: Readonly<Record<string, string>>;
  readonly lastModified: number;
}

export interface MadeToken {
  readonly id: string;
  readonly value: string;
  readonly name: string;
  readonly groups: ReadonlyArray<string>;
  readonly resource: string;
  readonly expiresOn: string;
  readonly madeAt: number;
}

export interface PermissionGroup {
  readonly id: string;
  readonly name: string;
  readonly scopes: ReadonlyArray<string>;
}

export interface FakeWorker {
  readonly name: string;
  readonly tag: string;
  readonly bindings: ReadonlyArray<Readonly<Record<string, string>>>;
}

const Created = Schema.Struct({
  name: Schema.String,
  expires_on: Schema.String,
  policies: Schema.Array(
    Schema.Struct({
      effect: Schema.String,
      permission_groups: Schema.Array(Schema.Struct({ id: Schema.String })),
      resources: Schema.Record(Schema.String, Schema.String),
    }),
  ),
});

/** The first group `pattern` captures in `text`. */
const captured = (pattern: RegExp, text: string): Option.Option<string> => Option.flatMap(Option.fromNullOr(pattern.exec(text)), (match) => Arr.get(match, 1));
const parameter = (url: URL, name: string): Option.Option<string> => Option.fromNullOr(url.searchParams.get(name));
const md5 = (bytes: Uint8Array): string => new Bun.CryptoHasher("md5").update(bytes).digest("hex");
const sha256 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const ok = (result: unknown): Response => Response.json({ success: true, errors: [], result });

/** The ETags an `If-Match` or `If-None-Match` names, without their quotes. */
const etagsIn = (value: string): ReadonlyArray<string> => value.split(",").map((one) => one.trim().replace(/^"(.*)"$/, "$1"));

export class FakeAccount {
  /** The objects of every bucket, by `<bucket>/<key>`. */
  objects = new Map<string, FakeObject>();
  /** The tokens that exist now, and every one ever made, with the bodies of the requests that made them. */
  tokens: Array<MadeToken> = [];
  made: Array<MadeToken> = [];
  createdBodies: Array<(typeof Created)["Type"]> = [];
  deletedTokens: Array<string> = [];
  /** The S3 requests, in order, each as `METHOD /bucket/key`. */
  s3: Array<string> = [];
  /** Each S3 request whose signature held, with the token whose key signed it. */
  signedBy: Array<{ readonly request: string; readonly tokenId: string }> = [];
  /** Rejects every key, as R2 does once a token is revoked. */
  rejectsEveryKey = false;
  /** How long after it is made a token starts to work. */
  acceptsTokensAfterMs = 0;
  /** The scope the token endpoint grants. None leaves the field out: everything asked for. */
  maybeGrantedScope: Option.Option<string> = Option.none();
  permissionGroups: ReadonlyArray<PermissionGroup> = [
    { id: READ_GROUP, name: "Workers R2 Storage Bucket Item Read", scopes: [BUCKET_SCOPE] },
    { id: WRITE_GROUP, name: "Workers R2 Storage Bucket Item Write", scopes: [BUCKET_SCOPE] },
    { id: "c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3", name: "Workers R2 Storage Write", scopes: [ACCOUNT_SCOPE] },
    { id: SCRIPTS_GROUP, name: "Workers Scripts Write", scopes: [ACCOUNT_SCOPE] },
    { id: D1_GROUP, name: "D1 Write", scopes: [ACCOUNT_SCOPE] },
    { id: "44444444444444444444444444444444", name: "D1 Write", scopes: ["com.cloudflare.api.account.zone"] },
  ];
  /** What the token details endpoint answers as a token's groups, in place of the ones it was made with. */
  maybeStoredGroups: Option.Option<ReadonlyArray<string>> = Option.none();
  workers: ReadonlyArray<FakeWorker> = [];
  /** The statuses the next DeleteObjects answer instead of deleting, in order. */
  deleteAnswers: Array<number> = [];
  /** Keys the listing names without an `etag`, which Cloudflare's reference marks optional. */
  listsWithoutEtag = new Set<string>();
  /** Answers a HEAD without `last-modified`. */
  omitsLastModified = false;
  /** Awaited before a DeleteObject commits, so a test can run another call while a removal's marker stands. */
  beforeDelete: () => Promise<void> = async () => {};
  private next = 1;
  private readonly server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => this.answer(request) });

  get address(): string {
    return this.server.url.origin;
  }

  stop(): Promise<void> {
    return this.server.stop(true);
  }

  /** Puts an object as another client of the bucket would. */
  store(bucket: string, key: string, text: string, metadata: Readonly<Record<string, string>> = {}): FakeObject {
    const bytes = new TextEncoder().encode(text);
    const stored = { bytes, etag: md5(bytes), metadata, lastModified: Date.now() };
    this.objects.set(`${bucket}/${key}`, stored);
    return stored;
  }

  /** Every secret a token the account made holds: the value, and the S3 secret derived from it. */
  secrets(): ReadonlyArray<string> {
    return this.made.flatMap(({ value }) => [value, sha256(value)]);
  }

  private async answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    if (pathname === "/oauth2/token") {
      return Response.json({
        access_token: OAUTH_ACCESS,
        refresh_token: "fake-oauth-refresh",
        expires_in: 7200,
        token_type: "bearer",
        ...Option.match(this.maybeGrantedScope, { onNone: () => ({}), onSome: (scope) => ({ scope }) }),
      });
    }
    if (pathname === "/oauth2/revoke") return empty(200);
    if (pathname.startsWith("/accounts")) {
      if (!Option.contains(headerOf(request, "authorization"), `Bearer ${OAUTH_ACCESS}`)) return empty(401);
      return await this.api(request, url);
    }
    return await this.s3Request(request, url);
  }

  private async api(request: Request, url: URL): Promise<Response> {
    const { pathname } = url;
    const base = `/accounts/${ACCOUNT}`;
    if (pathname === "/accounts") return ok([{ id: ACCOUNT, name: "Jive" }]);
    if (pathname === `${base}/workers/scripts`) return ok(this.workers.map(({ name, tag }) => ({ id: name, tag })));
    const maybeSettings = Arr.findFirst(this.workers, ({ name }) => pathname === `${base}/workers/scripts/${name}/settings`);
    if (Option.isSome(maybeSettings)) return ok({ bindings: maybeSettings.value.bindings });
    if (pathname === `${base}/tokens/permission_groups`) return ok(this.permissionGroups.map((group) => ({ ...group, is_selectable: true })));
    if (pathname === `${base}/tokens` && request.method === "POST") {
      const body = bodyOf(Created, await request.text());
      this.createdBodies.push(body);
      const maybePolicy = Arr.head(body.policies);
      const made: MadeToken = {
        id: this.hex(),
        value: `fake-token-value-${this.next}`,
        name: body.name,
        groups: Option.getOrElse(
          Option.map(maybePolicy, ({ permission_groups }) => permission_groups.map(({ id }) => id)),
          () => [],
        ),
        resource: Option.getOrElse(
          Option.flatMap(maybePolicy, ({ resources }) => Arr.head(Record.keys(resources))),
          () => "",
        ),
        expiresOn: body.expires_on,
        madeAt: Date.now(),
      };
      this.tokens.push(made);
      this.made.push(made);
      return ok({ id: made.id, value: made.value });
    }
    const tokenId = pathname.slice(`${base}/tokens/`.length);
    const maybeToken = Arr.findFirst(this.tokens, ({ id }) => pathname === `${base}/tokens/${id}` && id === tokenId);
    if (Option.isSome(maybeToken) && request.method === "GET") {
      const made = maybeToken.value;
      const groups = Option.getOrElse(this.maybeStoredGroups, () => made.groups);
      return ok({
        id: made.id,
        expires_on: made.expiresOn,
        policies: [{ effect: "allow", permission_groups: groups.map((id) => ({ id })), resources: { [made.resource]: "*" } }],
      });
    }
    if (Option.isSome(maybeToken) && request.method === "DELETE") {
      this.deletedTokens.push(tokenId);
      this.tokens = this.tokens.filter(({ id }) => id !== tokenId);
      return ok({ id: tokenId });
    }
    const maybeListed = captured(/^\/accounts\/[0-9a-f]{32}\/r2\/buckets\/([a-z0-9-]+)\/objects$/, pathname);
    if (Option.isSome(maybeListed) && request.method === "GET") return this.list(maybeListed.value, url);
    return empty(404);
  }

  /** Cloudflare's REST listing: each object's bare ETag and custom metadata, ten to a page. */
  private list(bucket: string, url: URL): Response {
    const prefix = `${bucket}/${Option.getOrElse(parameter(url, "prefix"), () => "")}`;
    const start = Number(Option.getOrElse(parameter(url, "cursor"), () => "0"));
    const all = [...this.objects.entries()].filter(([name]) => name.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1));
    const page = all.slice(start, start + 10);
    const more = start + 10 < all.length;
    return Response.json({
      success: true,
      errors: [],
      result: page.map(([name, { bytes, etag, metadata }]) => {
        const key = name.slice(bucket.length + 1);
        return { key, size: bytes.length, ...(this.listsWithoutEtag.has(key) ? {} : { etag }), custom_metadata: metadata };
      }),
      result_info: { is_truncated: more, ...(more ? { cursor: String(start + 10) } : {}) },
    });
  }

  /** The token whose S3 key signed this request, when the signature holds and the token reaches the bucket. */
  private async signer(request: Request, url: URL, bucket: string): Promise<Option.Option<MadeToken>> {
    const maybeQueryCredential = parameter(url, "X-Amz-Credential");
    const authorization = Option.getOrElse(headerOf(request, "authorization"), () => "");
    const maybeKeyId = Option.orElse(
      Option.flatMap(maybeQueryCredential, (credential) => Arr.head(credential.split("/"))),
      () => captured(/Credential=([^/]+)\//, authorization),
    );
    const maybeToken = Option.flatMap(maybeKeyId, (keyId) => Arr.findFirst(this.tokens, ({ id }) => id === keyId));
    if (Option.isNone(maybeToken)) return Option.none();
    const token = maybeToken.value;
    if (token.resource !== `${BUCKET_SCOPE}.${ACCOUNT}_default_${bucket}` || Date.parse(token.expiresOn) <= Date.now()) return Option.none();
    if (Date.now() - token.madeAt < this.acceptsTokensAfterMs) return Option.none();
    const secretAccessKey = sha256(token.value);
    if (Option.isSome(maybeQueryCredential)) {
      // A presigned link: the signature covers every header its X-Amz-SignedHeaders names, with the value this request
      // sends for it, as AWS Signature Version 4 does. So a signed header left out, or sent with another value, fails.
      const unsigned = new URL(url);
      const maybeSignature = parameter(unsigned, "X-Amz-Signature");
      const signedNames = Option.getOrElse(parameter(unsigned, "X-Amz-SignedHeaders"), () => "").split(";");
      const datetime = Option.getOrElse(parameter(unsigned, "X-Amz-Date"), () => "");
      for (const name of ["X-Amz-Signature", "X-Amz-Date", "X-Amz-Algorithm", "X-Amz-Credential", "X-Amz-SignedHeaders"]) unsigned.searchParams.delete(name);
      const sent = Object.fromEntries(
        signedNames.filter((name) => name !== "host").flatMap((name) => Option.toArray(Option.map(headerOf(request, name), (value) => [name, value]))),
      );
      const signed = await new AwsV4Signer({
        url: unsigned.href,
        method: request.method,
        headers: sent,
        accessKeyId: token.id,
        secretAccessKey,
        service: "s3",
        region: "auto",
        signQuery: true,
        datetime,
      }).sign();
      return Option.liftPredicate(
        token,
        () =>
          Option.isSome(maybeSignature) &&
          Option.contains(parameter(signed.url, "X-Amz-SignedHeaders"), signedNames.join(";")) &&
          Option.contains(parameter(signed.url, "X-Amz-Signature"), maybeSignature.value),
      );
    }
    const signedNames = Option.getOrElse(captured(/SignedHeaders=([^,]+)/, authorization), () => "").split(";");
    const headers = Object.fromEntries(
      signedNames.filter((name) => name !== "host").map((name) => [name, Option.getOrElse(headerOf(request, name), () => "")]),
    );
    const datetime = Option.getOrElse(headerOf(request, "x-amz-date"), () => "");
    const signed = await new AwsV4Signer({
      url: url.href,
      method: request.method,
      headers,
      accessKeyId: token.id,
      secretAccessKey,
      service: "s3",
      region: "auto",
      datetime,
    }).sign();
    return Option.liftPredicate(token, () => Option.contains(Option.fromNullOr(signed.headers.get("authorization")), authorization));
  }

  private async s3Request(request: Request, url: URL): Promise<Response> {
    const [bucket = "", ...rest] = url.pathname.slice(1).split("/");
    const key = rest.map(decodeURIComponent).join("/");
    const name = `${bucket}/${key}`;
    const { method } = request;
    this.s3.push(`${method} /${name}`);
    const maybeSigner = await this.signer(request, url, bucket);
    if (Option.isNone(maybeSigner) || this.rejectsEveryKey) return empty(403);
    this.signedBy.push({ request: `${method} /${name}`, tokenId: maybeSigner.value.id });
    const writes = maybeSigner.value.groups.includes(WRITE_GROUP);
    const maybeStored = Option.fromUndefinedOr(this.objects.get(name));
    const described = (stored: FakeObject): Record<string, string> => ({
      etag: `"${stored.etag}"`,
      ...(this.omitsLastModified ? {} : { "last-modified": new Date(stored.lastModified).toUTCString() }),
      ...Record.mapKeys(stored.metadata, (field) => `x-amz-meta-${field}`),
    });
    if (method === "HEAD" || method === "GET") {
      if (Option.isNone(maybeStored)) return empty(404);
      // GetObject and HeadObject take If-Match: an object at another ETag answers 412.
      const maybeIfMatch = Option.map(headerOf(request, "if-match"), etagsIn);
      if (Option.exists(maybeIfMatch, (etags) => !etags.includes("*") && !etags.includes(maybeStored.value.etag))) return empty(412);
      return method === "HEAD" ? empty(200, described(maybeStored.value)) : new Response(maybeStored.value.bytes, { headers: described(maybeStored.value) });
    }
    if (!writes) return empty(403);
    if (method === "DELETE") {
      await this.beforeDelete();
      const maybeAnswer = Option.fromUndefinedOr(this.deleteAnswers.shift());
      if (Option.isSome(maybeAnswer)) return new Response("refused", { status: maybeAnswer.value });
      this.objects.delete(name);
      return empty(204);
    }
    if (method !== "PUT") return empty(405);
    const bytes = new Uint8Array(await request.arrayBuffer());
    // Read again after the body arrived: the condition is checked against what is committed when the write commits.
    const maybeCurrent = Option.fromUndefinedOr(this.objects.get(name));
    const maybeIfMatch = Option.map(headerOf(request, "if-match"), etagsIn);
    const maybeIfNoneMatch = Option.map(headerOf(request, "if-none-match"), etagsIn);
    const matches = (etags: ReadonlyArray<string>) => Option.exists(maybeCurrent, ({ etag }) => etags.includes("*") || etags.includes(etag));
    if (Option.exists(maybeIfMatch, (etags) => !matches(etags)) || Option.exists(maybeIfNoneMatch, matches)) return empty(412);
    const metadata: Record<string, string> = {};
    request.headers.forEach((value, field) => {
      if (field.startsWith("x-amz-meta-")) metadata[field.slice("x-amz-meta-".length)] = value;
    });
    const stored = { bytes, etag: md5(bytes), metadata, lastModified: Date.now() };
    this.objects.set(name, stored);
    return empty(200, { etag: `"${stored.etag}"` });
  }

  private hex(): string {
    const id = this.next.toString(16).padStart(32, "0");
    this.next += 1;
    return id;
  }
}
