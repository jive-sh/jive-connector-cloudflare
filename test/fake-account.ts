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
export const WORKERS_ROUTES_GROUP = "33333333333333333333333333333333";
const ACCOUNT_SCOPE = "com.cloudflare.api.account";
const ZONE_SCOPE = "com.cloudflare.api.account.zone";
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
  readonly policies: ReadonlyArray<StoredPolicy>;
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

export interface FakePagesProject {
  readonly id: string;
  readonly name: string;
  readonly subdomain: string;
  readonly productionBranch: string;
  domains: Array<string>;
  maybeCanonicalDeploymentId: Option.Option<string>;
}

export interface FakePagesDeployment {
  readonly id: string;
  readonly shortId: string;
  readonly projectName: string;
  readonly environment: "production" | "preview";
  readonly branch: string;
  readonly commitMessage: string;
  readonly url: string;
  readonly manifest: Readonly<Record<string, string>>;
  latestStage: { readonly name: string; readonly status: string };
  isSkipped: boolean;
}

const NewPagesProject = Schema.Struct({
  name: Schema.String,
  production_branch: Schema.OptionFromOptionalKey(Schema.String),
});
const NewPagesDomain = Schema.Struct({ name: Schema.String });
const HashRequest = Schema.Struct({ hashes: Schema.Array(Schema.String) });
const UploadAssetsRequest = Schema.Array(
  Schema.Struct({
    key: Schema.String,
    value: Schema.String,
    metadata: Schema.Struct({ contentType: Schema.String }),
    base64: Schema.Literal(true),
  }),
);
const ManifestRecord = Schema.Record(Schema.String, Schema.String);
const encodeNullableDeployment = Schema.encodeSync(Schema.OptionFromNullOr(Schema.Unknown));

const CreatedPolicy = Schema.Struct({
  effect: Schema.String,
  permission_groups: Schema.Array(Schema.Struct({ id: Schema.String })),
  resources: Schema.Record(Schema.String, Schema.Unknown),
});
export type StoredPolicy = (typeof CreatedPolicy)["Type"];

const Created = Schema.Struct({
  name: Schema.String,
  expires_on: Schema.String,
  policies: Schema.Array(CreatedPolicy),
});

/** The first group `pattern` captures in `text`. */
const captured = (pattern: RegExp, text: string): Option.Option<string> => Option.flatMap(Option.fromNullOr(pattern.exec(text)), (match) => Arr.get(match, 1));
const parameter = (url: URL, name: string): Option.Option<string> => Option.fromNullOr(url.searchParams.get(name));
const md5 = (bytes: Uint8Array): string => new Bun.CryptoHasher("md5").update(bytes).digest("hex");
const sha256 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const ok = (result: unknown): Response => Response.json({ success: true, errors: [], result });
const jsonResponse = (body: string, status = 200): Response => new Response(body, { status, headers: { "content-type": "application/json" } });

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
  refusedDeletes = new Set<string>();
  deleteAttempts: Array<string> = [];
  tokensAtRevocation: Array<Array<string>> = [];
  revokeFails = false;
  afterTokenCreated: () => Promise<void> = async () => {};
  beforeTokenDelete: () => void = () => {};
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
    { id: WORKERS_ROUTES_GROUP, name: "Workers Routes Write", scopes: [ZONE_SCOPE] },
    { id: "44444444444444444444444444444444", name: "D1 Write", scopes: [ZONE_SCOPE] },
  ];
  permissionGroupFetches = 0;
  /** What the token details endpoint answers as a token's groups, in place of the ones it was made with. */
  maybeStoredGroups: Option.Option<ReadonlyArray<string>> = Option.none();
  /** What the token details endpoint answers as a token's policies, in place of the ones it was made with. */
  maybeStoredPolicies: Option.Option<ReadonlyArray<StoredPolicy>> = Option.none();
  workers: Array<FakeWorker> = [];
  workerPutCalls: Array<{ readonly name: string; readonly metadata: string; readonly mainSource: string; readonly rawMultipart: string }> = [];
  beforeCreateWorker: (name: string) => void = () => {};
  workerPutOmitTag = false;
  workerPutConflictOnExisting = false;
  /** The statuses the next DeleteObjects answer instead of deleting, in order. */
  deleteAnswers: Array<number> = [];
  /** Keys the listing names without an `etag`, which Cloudflare's reference marks optional. */
  listsWithoutEtag = new Set<string>();
  /** Answers a HEAD without `last-modified`. */
  omitsLastModified = false;
  /** Awaited before a DeleteObject commits, so a test can run another call while a removal's marker stands. */
  beforeDelete: () => Promise<void> = async () => {};
  /** Cloudflare Pages state: projects, deployments, uploaded assets, and Direct Upload telemetry. */
  pagesProjects: Array<FakePagesProject> = [];
  pagesDeployments: Array<FakePagesDeployment> = [];
  pagesAssets = new Map<string, { readonly value: string; readonly contentType: string }>();
  pagesUploadJwt = "fake-pages-upload-jwt";
  pagesCheckMissingCalls: Array<ReadonlyArray<string>> = [];
  pagesUploadCalls: Array<ReadonlyArray<{ readonly key: string; readonly contentType: string }>> = [];
  pagesUpsertCalls: Array<ReadonlyArray<string>> = [];
  pagesCreateCalls: Array<string> = [];
  pagesDomainCalls: Array<{ readonly method: string; readonly project: string; readonly domain: string }> = [];
  pagesDirectUploadEnvelopeMode: "nullable" | "minimal" = "nullable";
  maybePagesCheckMissingBody: Option.Option<string> = Option.none();
  beforeCreatePagesProject: (name: string) => void = () => {};
  defaultPagesStage: { readonly name: string; readonly status: string } = { name: "deploy", status: "success" };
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
    if (pathname === "/oauth2/revoke") {
      this.tokensAtRevocation.push(this.tokens.map(({ id }) => id));
      return empty(this.revokeFails ? 503 : 200);
    }
    if (pathname.startsWith("/pages/assets/")) {
      if (!Option.contains(headerOf(request, "authorization"), `Bearer ${this.pagesUploadJwt}`)) return empty(403);
      return await this.pagesAssetsApi(request, pathname);
    }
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
    const maybeWorkerPut = captured(/^\/accounts\/[0-9a-f]{32}\/workers\/scripts\/([a-z0-9-]+)$/, pathname);
    if (Option.isSome(maybeWorkerPut) && request.method === "PUT") {
      const name = maybeWorkerPut.value;
      const rawMultipart = await request.clone().text();
      const form = await request.formData();
      const maybeMetadataEntry = Option.fromNullOr(form.get("metadata"));
      const maybeMainEntry = Option.fromNullOr(form.get("index.js"));
      const metadata = Option.match(maybeMetadataEntry, { onNone: () => "", onSome: (entry) => (typeof entry === "string" ? entry : "") });
      const mainSource = Option.isSome(maybeMainEntry) && maybeMainEntry.value instanceof Blob ? await maybeMainEntry.value.text() : "";
      this.workerPutCalls.push({ name, metadata, mainSource, rawMultipart });
      this.beforeCreateWorker(name);
      const maybeExisting = Arr.findFirst(this.workers, (one) => one.name.toLowerCase() === name.toLowerCase());
      if (Option.isSome(maybeExisting) && this.workerPutConflictOnExisting) {
        return Response.json({ success: false, errors: [{ code: 10007, message: "Worker already exists" }] }, { status: 409 });
      }
      const tag = Option.match(maybeExisting, { onNone: () => this.hex(), onSome: (existing) => existing.tag });
      if (Option.isNone(maybeExisting)) {
        this.workers.push({ name, tag, bindings: [] });
      }
      return ok(this.workerPutOmitTag ? { id: name } : { id: name, tag });
    }
    const maybeSettings = Arr.findFirst(this.workers, ({ name }) => pathname === `${base}/workers/scripts/${name}/settings`);
    if (Option.isSome(maybeSettings)) return ok({ bindings: maybeSettings.value.bindings });
    if (pathname === `${base}/tokens/permission_groups`) {
      this.permissionGroupFetches += 1;
      return ok(this.permissionGroups.map((group) => ({ ...group, is_selectable: true })));
    }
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
        policies: body.policies,
        expiresOn: body.expires_on,
        madeAt: Date.now(),
      };
      this.tokens.push(made);
      this.made.push(made);
      await this.afterTokenCreated();
      return ok({ id: made.id, value: made.value });
    }
    const tokenId = pathname.slice(`${base}/tokens/`.length);
    const maybeToken = Arr.findFirst(this.tokens, ({ id }) => pathname === `${base}/tokens/${id}` && id === tokenId);
    if (Option.isSome(maybeToken) && request.method === "GET") {
      const made = maybeToken.value;
      const policies = Option.match(this.maybeStoredPolicies, {
        onSome: (stored) => stored,
        onNone: () =>
          Option.match(this.maybeStoredGroups, {
            onNone: () => made.policies,
            onSome: (groups) => [{ effect: "allow", permission_groups: groups.map((id) => ({ id })), resources: { [made.resource]: "*" } }],
          }),
      });
      return ok({ id: made.id, expires_on: made.expiresOn, policies });
    }
    if (Option.isSome(maybeToken) && request.method === "DELETE") {
      this.beforeTokenDelete();
      this.deleteAttempts.push(tokenId);
      if (this.refusedDeletes.has(tokenId)) return empty(403);
      this.deletedTokens.push(tokenId);
      this.tokens = this.tokens.filter(({ id }) => id !== tokenId);
      return ok({ id: tokenId });
    }
    const maybeListed = captured(/^\/accounts\/[0-9a-f]{32}\/r2\/buckets\/([a-z0-9-]+)\/objects$/, pathname);
    if (Option.isSome(maybeListed) && request.method === "GET") return this.list(maybeListed.value, url);
    if (pathname.startsWith(`${base}/pages/projects`)) return await this.pagesApi(request, pathname.slice(`${base}/pages/projects`.length));
    return empty(404);
  }

  private pagesProjectJson(project: FakePagesProject): Readonly<Record<string, unknown>> {
    const maybeCanonical = Option.flatMap(project.maybeCanonicalDeploymentId, (id) =>
      Arr.findFirst(this.pagesDeployments, (deployment) => deployment.id === id && deployment.projectName === project.name),
    );
    return {
      id: project.id,
      name: project.name,
      subdomain: project.subdomain,
      production_branch: project.productionBranch,
      domains: [...project.domains],
      canonical_deployment: encodeNullableDeployment(Option.map(maybeCanonical, (deployment) => this.pagesDeploymentJson(deployment))),
    };
  }

  private pagesDeploymentJson(deployment: FakePagesDeployment): Readonly<Record<string, unknown>> {
    return {
      id: deployment.id,
      short_id: deployment.shortId,
      project_name: deployment.projectName,
      environment: deployment.environment,
      url: deployment.url,
      is_skipped: deployment.isSkipped,
      latest_stage: deployment.latestStage,
    };
  }

  private async pagesAssetsApi(request: Request, pathname: string): Promise<Response> {
    if (request.method !== "POST") return empty(405);
    const text = await request.text();
    if (pathname === "/pages/assets/check-missing") {
      const { hashes } = bodyOf(HashRequest, text);
      this.pagesCheckMissingCalls.push(hashes);
      if (Option.isSome(this.maybePagesCheckMissingBody)) return jsonResponse(this.maybePagesCheckMissingBody.value);
      const missing = hashes.filter((hash) => !this.pagesAssets.has(hash));
      if (this.pagesDirectUploadEnvelopeMode === "minimal" && missing.length === 0) {
        return jsonResponse('{"result":null,"success":true,"errors":null,"messages":[],"result_info":null}');
      }
      return jsonResponse(`{"result":${JSON.stringify(missing)},"success":true,"errors":[],"messages":[],"result_info":null}`);
    }
    if (pathname === "/pages/assets/upload") {
      const items = bodyOf(UploadAssetsRequest, text);
      this.pagesUploadCalls.push(items.map(({ key, metadata }) => ({ key, contentType: metadata.contentType })));
      for (const item of items) {
        if (!/^[0-9a-f]{32}$/.test(item.key))
          return Response.json({ success: false, errors: [{ code: 8000000, message: "invalid asset key" }] }, { status: 400 });
        this.pagesAssets.set(item.key, { value: item.value, contentType: item.metadata.contentType });
      }
      return this.pagesDirectUploadEnvelopeMode === "minimal"
        ? jsonResponse('{"success":true}')
        : jsonResponse('{"result":null,"success":true,"errors":[],"messages":[],"result_info":null}');
    }
    if (pathname === "/pages/assets/upsert-hashes") {
      const { hashes } = bodyOf(HashRequest, text);
      this.pagesUpsertCalls.push(hashes);
      return this.pagesDirectUploadEnvelopeMode === "minimal"
        ? jsonResponse('{"success":true}')
        : jsonResponse('{"result":null,"success":true,"errors":[],"messages":[],"result_info":null}');
    }
    return empty(404);
  }

  private async pagesApi(request: Request, subPath: string): Promise<Response> {
    const segments = subPath
      .split("/")
      .filter((part) => part !== "")
      .map(decodeURIComponent);
    const [projectName = "", resource = "", resourceId = "", ...rest] = segments;
    if (rest.length > 0) return empty(404);
    if (projectName === "") {
      if (request.method === "GET") {
        return Response.json({
          success: true,
          errors: [],
          result: this.pagesProjects.map((project) => this.pagesProjectJson(project)),
          result_info: { page: 1, total_pages: 1 },
        });
      }
      if (request.method === "POST") {
        const body = bodyOf(NewPagesProject, await request.text());
        this.pagesCreateCalls.push(body.name);
        this.beforeCreatePagesProject(body.name);
        if (this.pagesProjects.some((one) => one.name.toLowerCase() === body.name.toLowerCase())) {
          return Response.json({ success: false, errors: [{ code: 8000007, message: "A project with this name already exists" }] }, { status: 409 });
        }
        const subdomain = `${body.name}.pages.dev`;
        const project: FakePagesProject = {
          id: this.hex(),
          name: body.name,
          subdomain,
          productionBranch: Option.getOrElse(body.production_branch, () => "main"),
          domains: [subdomain],
          maybeCanonicalDeploymentId: Option.none(),
        };
        this.pagesProjects.push(project);
        return jsonResponse(`{"success":true,"errors":[],"messages":[],"result":${JSON.stringify(this.pagesProjectJson(project))},"result_info":null}`);
      }
      return empty(405);
    }
    const maybeProject = Arr.findFirst(this.pagesProjects, (one) => one.name.toLowerCase() === projectName.toLowerCase());
    if (Option.isNone(maybeProject)) return empty(404);
    const project = maybeProject.value;
    if (resource === "") {
      if (request.method === "GET") {
        return jsonResponse(`{"success":true,"errors":[],"messages":[],"result":${JSON.stringify(this.pagesProjectJson(project))},"result_info":null}`);
      }
      if (request.method === "DELETE") {
        this.pagesProjects = this.pagesProjects.filter((one) => one !== project);
        this.pagesDeployments = this.pagesDeployments.filter((one) => one.projectName !== project.name);
        return ok({ id: project.id });
      }
      return empty(405);
    }
    if (resource === "upload-token" && resourceId === "" && request.method === "GET") {
      return jsonResponse(`{"success":true,"errors":[],"messages":[],"result":{"jwt":${JSON.stringify(this.pagesUploadJwt)}},"result_info":null}`);
    }
    if (resource === "domains") {
      if (resourceId === "" && request.method === "POST") {
        const { name } = bodyOf(NewPagesDomain, await request.text());
        this.pagesDomainCalls.push({ method: "POST", project: project.name, domain: name });
        if (!project.domains.some((existing) => existing.toLowerCase() === name.toLowerCase())) {
          project.domains = [...project.domains, name];
        }
        return ok({ name, status: "active" });
      }
      if (resourceId !== "" && request.method === "DELETE") {
        this.pagesDomainCalls.push({ method: "DELETE", project: project.name, domain: resourceId });
        const existed = project.domains.some((existing) => existing.toLowerCase() === resourceId.toLowerCase());
        if (!existed) return empty(404);
        project.domains = project.domains.filter((existing) => existing.toLowerCase() !== resourceId.toLowerCase());
        return ok({ name: resourceId });
      }
      return empty(405);
    }
    if (resource === "deployments") {
      if (resourceId === "" && request.method === "POST") {
        const form = await request.formData();
        const maybeManifest = Option.filter(Option.fromNullOr(form.get("manifest")), (entry): entry is string => typeof entry === "string");
        if (Option.isNone(maybeManifest)) {
          return Response.json({ success: false, errors: [{ code: 8000096, message: "manifest must be a string form field" }] }, { status: 400 });
        }
        const manifest = bodyOf(ManifestRecord, maybeManifest.value);
        for (const [path, hash] of Object.entries(manifest)) {
          if (!path.startsWith("/") || !/^[0-9a-f]{32}$/.test(hash) || !this.pagesAssets.has(hash)) {
            return Response.json({ success: false, errors: [{ code: 8000013, message: `invalid or missing asset for ${path}` }] }, { status: 400 });
          }
        }
        const branch = Option.getOrElse(
          Option.filter(Option.fromNullOr(form.get("branch")), (entry): entry is string => typeof entry === "string" && entry !== ""),
          () => project.productionBranch,
        );
        const commitMessage = Option.getOrElse(
          Option.filter(Option.fromNullOr(form.get("commit_message")), (entry): entry is string => typeof entry === "string"),
          () => "",
        );
        const id = this.hex();
        const shortId = id.slice(-8);
        const environment = branch.toLowerCase() === project.productionBranch.toLowerCase() ? "production" : "preview";
        const deployment: FakePagesDeployment = {
          id,
          shortId,
          projectName: project.name,
          environment,
          branch,
          commitMessage,
          url: `https://${shortId}.${project.name}.pages.dev`,
          manifest,
          latestStage: { ...this.defaultPagesStage },
          isSkipped: false,
        };
        this.pagesDeployments.push(deployment);
        if (environment === "production") {
          project.maybeCanonicalDeploymentId = Option.some(deployment.id);
        }
        return ok(this.pagesDeploymentJson(deployment));
      }
      if (resourceId !== "" && request.method === "GET") {
        const maybeDeployment = Arr.findFirst(this.pagesDeployments, (one) => one.projectName === project.name && one.id === resourceId);
        return Option.match(maybeDeployment, {
          onNone: () => empty(404),
          onSome: (deployment) => ok(this.pagesDeploymentJson(deployment)),
        });
      }
      return empty(405);
    }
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
