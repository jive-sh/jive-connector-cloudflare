import { Array as Arr, Effect, Option, Record, Schema, String as Str } from "effect";
import { Digest } from "effect/crypto";
import type { SystemCtx, SystemResource } from "jive-abstract-connector";
import { siteFileLimits, staticSiteHost } from "jive-resource-provider-static-site-host";
import type { CloudflareResources } from "../../providers";
import { SITE_STATE } from "../siteState";
import { bodyOf, enveloped, isMissing, refusalIn, resultOf, succeeded, unexpected } from "./answers";
import { extensionWithoutDot, pagesAssetHash } from "./blake3";
import { failure, type CloudflareFailure } from "./failure";
import { CloudflareHttp, USUAL_REQUEST, type CloudflareToken } from "./http/interface";
import { isZoneName } from "./names";

/**
 * Static sites served by Cloudflare Pages, using Cloudflare's REST API v4 and Pages Direct Upload API:
 * https://developers.cloudflare.com/api/resources/pages/subresources/projects/
 * https://developers.cloudflare.com/pages/how-to/use-direct-upload-with-continuous-integration/
 *
 * Production `publish` deploys to the project's `production_branch` (default `"main"`). Isolated PR `publishPreview`
 * deploys to a non-production `branch`, refuses any branch targeting production, and returns the deployment's unique
 * `https://<hash>.<project>.pages.dev` preview URL without touching production state or custom domains.
 */

const ACCOUNT_ID = /^[a-f0-9]{32}$/;
const DIRECT_PROJECT_NAME = /^[a-z0-9][a-z0-9-]{0,57}$/;
const GIT_SHA1 = /^[0-9a-f]{40}$/;
const DEPLOYMENT_ID = /^[A-Za-z0-9-]{1,128}$/;
const DEFAULT_PRODUCTION_BRANCH = "main";
const PER_PAGE = 25;
const MOST_PAGES = 40;
const ASSET_LOOKUP_BATCH = 500;
const CHECK_MISSING_BATCH = 1000;
const MAX_BRANCH_LENGTH = 255;

const NullableString = Schema.OptionFromNullOr(Schema.String);
type SiteSystem = SystemResource<CloudflareResources["site"], CloudflareToken>;
type SiteInput<K extends keyof SiteSystem> = Parameters<SiteSystem[K]>[0];

const encodeSiteResource = Schema.encodeSync(
  Schema.Struct({
    id: Schema.String,
    url: Schema.String,
    domain: NullableString,
    revision: NullableString,
  }),
);
export type SiteResource = ReturnType<typeof encodeSiteResource>;

const encodePublishedFiles = Schema.encodeSync(
  Schema.Struct({
    status: Schema.Literal("found"),
    headSha: NullableString,
    files: Schema.mutable(Schema.Array(Schema.Struct({ path: Schema.String, sha: Schema.String }))),
  }),
);
export type PublishedFilesFound = ReturnType<typeof encodePublishedFiles>;

const PageInfo = Schema.Struct({
  page: Schema.OptionFromOptionalKey(Schema.Number),
  total_pages: Schema.OptionFromOptionalKey(Schema.Number),
});

const StageBody = Schema.Struct({
  name: Schema.String,
  status: Schema.String,
});

const DeploymentBody = Schema.Struct({
  id: Schema.String,
  environment: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.String)),
  url: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.String)),
  is_skipped: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.Boolean)),
  latest_stage: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(StageBody)),
});

const ProjectBody = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  subdomain: Schema.String,
  production_branch: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.String)),
  domains: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.Array(Schema.String))),
  canonical_deployment: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(DeploymentBody)),
});

type Project = (typeof ProjectBody)["Type"];

const ProjectList = enveloped({ result: Schema.Array(ProjectBody), info: PageInfo });
const ProjectOne = enveloped({ result: ProjectBody, info: PageInfo });
const DeploymentOne = enveloped({ result: DeploymentBody, info: PageInfo });
const UploadTokenOne = enveloped({ result: Schema.Struct({ jwt: Schema.String }), info: PageInfo });
const HashList = enveloped({ result: Schema.OptionFromNullOr(Schema.Array(Schema.String)), info: PageInfo });
const GenericEnvelope = enveloped({ result: Schema.Unknown, info: PageInfo });

const decodeBase64 = Schema.decodeUnknownOption(Schema.Uint8ArrayFromBase64);
const encodeBase64 = Schema.encodeSync(Schema.Uint8ArrayFromBase64);

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "application/javascript; charset=utf-8",
  mjs: "application/javascript; charset=utf-8",
  cjs: "application/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  wasm: "application/wasm",
  webmanifest: "application/manifest+json",
  pdf: "application/pdf",
};

const contentTypeFor = (path: string): string =>
  Option.getOrElse(Record.get(MIME_BY_EXTENSION, extensionWithoutDot(path).toLowerCase()), () => "application/octet-stream");

const allows = (maybeImmutableIds: Option.Option<ReadonlyArray<string>>, lastingId: string): boolean =>
  Option.match(maybeImmutableIds, { onNone: () => true, onSome: (pinned) => pinned.includes(lastingId) });

const component = <A>(doing: string, call: () => Promise<A>): Effect.Effect<A, CloudflareFailure> =>
  Effect.tryPromise({ try: call, catch: () => failure(`${doing}: the component could not read or update site state`) });

/**
 * Deterministic, collision-resistant Cloudflare Pages project name (`^[a-z0-9][a-z0-9-]{0,57}$`) for `<owner>/<name>`.
 * Simple repository names map directly to `<owner>-<name>` (e.g. `jive-sh/docs` -> `jive-sh-docs`); names containing
 * dots/underscores or exceeding 58 characters receive a deterministic 8-hex-char SHA-256 suffix.
 */
export function* projectNameFor({ owner, name }: { readonly owner: string; readonly name: string }): Effect.fn.Return<string, never, Digest.Digest> {
  const lowerOwner = owner.toLowerCase();
  const lowerName = name.toLowerCase();
  const direct = `${lowerOwner}-${lowerName}`;
  if (DIRECT_PROJECT_NAME.test(direct) && !direct.endsWith("-")) return direct;
  const sanitized = direct
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  const prefix = (sanitized === "" ? "site" : sanitized).slice(0, 49).replace(/-+$/g, "");
  const digest = yield* Digest.Digest;
  const suffix = (yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(`${lowerOwner}/${lowerName}`))).slice(0, 8);
  return `${prefix === "" ? "site" : prefix}-${suffix}`;
}

const subdomainHostOf = (project: Project): string =>
  project.subdomain.includes(".") ? project.subdomain.toLowerCase() : `${project.subdomain.toLowerCase()}.pages.dev`;

const customDomainsOf = (project: Project): ReadonlyArray<string> => {
  const subdomain = subdomainHostOf(project);
  const all = Option.getOrElse(Option.flatten(project.domains), () => []);
  return all.filter((domain) => domain.toLowerCase() !== subdomain);
};

const productionBranchOf = (project: Project): string =>
  Option.getOrElse(Option.filter(Option.flatten(project.production_branch), Str.isNonEmpty), () => DEFAULT_PRODUCTION_BRANCH);

const canonicalRevisionOf = (project: Project): Option.Option<string> => Option.map(Option.flatten(project.canonical_deployment), ({ id }) => id);

const siteResourceOf = (siteId: string, project: Project): SiteResource => {
  const maybeDomain = Arr.head(customDomainsOf(project));
  const url = Option.match(maybeDomain, {
    onNone: () => `https://${subdomainHostOf(project)}`,
    onSome: (domain) => `https://${domain}`,
  });
  return encodeSiteResource({
    id: siteId,
    url,
    domain: maybeDomain,
    revision: canonicalRevisionOf(project),
  });
};

type DomainChange = { readonly _tag: "Leave" } | { readonly _tag: "Clear" } | { readonly _tag: "Set"; readonly domain: string };

const domainFromOptional = (maybeDomain: Option.Option<string>): DomainChange =>
  Option.match(maybeDomain, {
    onNone: () => ({ _tag: "Leave" }),
    onSome: (domain) => ({ _tag: "Set", domain }),
  });

const domainFromOptionalNullable = (maybeInput: Option.Option<Option.Option<string>>): DomainChange =>
  Option.match(maybeInput, {
    onNone: () => ({ _tag: "Leave" }),
    onSome: (maybeDomain) =>
      Option.match(maybeDomain, {
        onNone: () => ({ _tag: "Clear" }),
        onSome: (domain) => ({ _tag: "Set", domain }),
      }),
  });

const hasControlOrSurrogate = (text: string): boolean => {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f || (code >= 0xd800 && code <= 0xdfff)) return true;
  }
  return false;
};

const isSafeSitePath = (path: string): boolean => {
  if (path.length === 0 || path.length > siteFileLimits.longestPath) return false;
  if (path.startsWith("/") || path.endsWith("/")) return false;
  if (path.includes("\\") || hasControlOrSurrogate(path)) return false;
  return !path.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
};

const isSafeBranch = (branch: string): boolean =>
  branch.length > 0 && branch.length <= MAX_BRANCH_LENGTH && branch === branch.trim() && branch !== "." && branch !== ".." && !hasControlOrSurrogate(branch);

function* gitBlobSha1(bytes: Uint8Array): Effect.fn.Return<string, never, Digest.Digest> {
  const header = new TextEncoder().encode(`blob ${bytes.byteLength}\0`);
  const payload = new Uint8Array(header.byteLength + bytes.byteLength);
  payload.set(header, 0);
  payload.set(bytes, header.byteLength);
  const digest = yield* Digest.Digest;
  return yield* digest.digestHex(Digest.sha1, payload);
}

const projectsPath = (token: CloudflareToken): ReadonlyArray<string> => ["accounts", token.accountId, "pages", "projects"];

function* requireAccount(token: CloudflareToken, doing: string): Effect.fn.Return<void, CloudflareFailure> {
  if (!ACCOUNT_ID.test(token.accountId)) return yield* failure(`${doing}: the connection has no valid Cloudflare account`);
}

function* fetchProject({
  token,
  projectName,
}: {
  readonly token: CloudflareToken;
  readonly projectName: string;
}): Effect.fn.Return<Option.Option<Project>, CloudflareFailure, CloudflareHttp> {
  const doing = `reading Cloudflare Pages project "${projectName}"`;
  yield* requireAccount(token, doing);
  const http = yield* CloudflareHttp;
  const answer = yield* http.api({ ...USUAL_REQUEST, token, path: [...projectsPath(token), projectName] });
  if (isMissing(answer)) return Option.none();
  const body = yield* bodyOf({ schema: ProjectOne, answer, doing });
  return Option.some(yield* resultOf({ body, doing }));
}

function* listAllProjects(token: CloudflareToken): Effect.fn.Return<ReadonlyArray<Project>, CloudflareFailure, CloudflareHttp> {
  const doing = "listing Cloudflare Pages projects";
  yield* requireAccount(token, doing);
  const http = yield* CloudflareHttp;
  const found: Array<Project> = [];
  for (let page = 1; page <= MOST_PAGES; page += 1) {
    const answer = yield* http.api({
      ...USUAL_REQUEST,
      token,
      path: projectsPath(token),
      query: { page: String(page), per_page: String(PER_PAGE) },
    });
    const body = yield* bodyOf({ schema: ProjectList, answer, doing });
    const items = yield* resultOf({ body, doing });
    found.push(...items);
    const maybeTotal = Option.flatMap(body.result_info, ({ total_pages }) => total_pages);
    if (Option.exists(maybeTotal, (total) => page >= total) || items.length < PER_PAGE) return found;
  }
  return yield* failure(`${doing}: there are more than ${PER_PAGE * MOST_PAGES} projects`);
}

function* syncCustomDomain({
  token,
  project,
  change,
}: {
  readonly token: CloudflareToken;
  readonly project: Project;
  readonly change: DomainChange;
}): Effect.fn.Return<Project, CloudflareFailure, CloudflareHttp> {
  if (change._tag === "Leave") return project;
  const http = yield* CloudflareHttp;
  const existing = customDomainsOf(project);
  const maybeTargetLower = change._tag === "Set" ? Option.some(change.domain.toLowerCase()) : Option.none<string>();
  const toRemove = existing.filter((domain) => !Option.contains(maybeTargetLower, domain.toLowerCase()));
  for (const oldDomain of toRemove) {
    const doing = `removing custom domain "${oldDomain}" from Cloudflare Pages project "${project.name}"`;
    const answer = yield* http.api({
      ...USUAL_REQUEST,
      token,
      method: "DELETE",
      path: [...projectsPath(token), project.name, "domains", oldDomain],
    });
    if (!isMissing(answer)) {
      const body = yield* bodyOf({ schema: GenericEnvelope, answer, doing });
      if (!body.success) return yield* refusalIn({ errors: body.errors, doing });
    }
  }
  let changed = toRemove.length > 0;
  if (change._tag === "Set" && !existing.some((domain) => domain.toLowerCase() === change.domain.toLowerCase())) {
    const doing = `attaching custom domain "${change.domain}" to Cloudflare Pages project "${project.name}"`;
    const answer = yield* http.api({
      ...USUAL_REQUEST,
      token,
      method: "POST",
      path: [...projectsPath(token), project.name, "domains"],
      maybeBody: Option.some({ name: change.domain }),
    });
    const body = yield* bodyOf({ schema: GenericEnvelope, answer, doing });
    yield* resultOf({ body, doing });
    changed = true;
  }
  if (!changed) return project;
  const maybeReloaded = yield* fetchProject({ token, projectName: project.name });
  return Option.getOrElse(maybeReloaded, () => project);
}

interface SiteTarget {
  readonly siteId: string;
  readonly projectName: string;
}

function* targetFromParts(id: string, parts: Readonly<Record<string, string>>): Effect.fn.Return<Option.Option<SiteTarget>, never, Digest.Digest> {
  const maybeOwner = Record.get(parts, "owner");
  const maybeName = Record.get(parts, "name");
  if (Option.isNone(maybeOwner) || Option.isNone(maybeName)) return Option.none();
  const projectName = yield* projectNameFor({ owner: maybeOwner.value, name: maybeName.value });
  return Option.some({ siteId: id.toLowerCase(), projectName });
}

interface OnSite {
  readonly ctx: SystemCtx;
  readonly connection: string;
  readonly token: CloudflareToken;
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}

function* projectAt(
  input: OnSite,
): Effect.fn.Return<Option.Option<{ readonly target: SiteTarget; readonly project: Project }>, CloudflareFailure, CloudflareHttp | Digest.Digest> {
  const maybeTarget = yield* targetFromParts(input.id, input.parts);
  if (Option.isNone(maybeTarget)) return Option.none();
  const maybeProject = yield* fetchProject({ token: input.token, projectName: maybeTarget.value.projectName });
  return Option.map(
    Option.filter(maybeProject, ({ id }) => allows(input.maybeImmutableIds, id)),
    (project) => ({ target: maybeTarget.value, project }),
  );
}

const REFUSED_PIN = "the grant pins a Cloudflare Pages project id, and this site's project id isn't one of them";
const REFUSED_NEW_PIN = "the grant pins a Cloudflare Pages project id, and a new project has none of them yet";
const ALLOW_CREATE = (): Option.Option<string> => Option.none();

type EnsuredProject = { readonly status: "ready"; readonly project: Project } | { readonly status: "refused"; readonly reason: string };

function* ensureProjectRecord({
  ctx,
  connection,
  token,
  siteId,
  projectName,
  domainChange,
  maybeImmutableIds,
  beforeCreate,
}: {
  readonly ctx: SystemCtx;
  readonly connection: string;
  readonly token: CloudflareToken;
  readonly siteId: string;
  readonly projectName: string;
  readonly domainChange: DomainChange;
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
  readonly beforeCreate: () => Option.Option<string>;
}): Effect.fn.Return<EnsuredProject, CloudflareFailure, CloudflareHttp> {
  if (domainChange._tag === "Set" && !isZoneName(domainChange.domain)) {
    return { status: "refused", reason: `"${domainChange.domain}" isn't a domain name Cloudflare Pages accepts` };
  }
  if (!ACCOUNT_ID.test(token.accountId)) {
    return { status: "refused", reason: "the credential names no Cloudflare account" };
  }
  const maybeExisting = yield* fetchProject({ token, projectName });
  let project: Project;
  if (Option.isSome(maybeExisting)) {
    if (!allows(maybeImmutableIds, maybeExisting.value.id)) {
      return { status: "refused", reason: REFUSED_PIN };
    }
    project = maybeExisting.value;
  } else {
    if (Option.isSome(maybeImmutableIds)) {
      return { status: "refused", reason: REFUSED_NEW_PIN };
    }
    const maybeBlocked = beforeCreate();
    if (Option.isSome(maybeBlocked)) {
      return { status: "refused", reason: maybeBlocked.value };
    }
    const http = yield* CloudflareHttp;
    const doing = `creating Cloudflare Pages project "${projectName}"`;
    const answer = yield* http.api({
      ...USUAL_REQUEST,
      token,
      method: "POST",
      path: projectsPath(token),
      maybeBody: Option.some({ name: projectName, production_branch: DEFAULT_PRODUCTION_BRANCH }),
    });
    if (answer.status === 409) {
      const maybeRaced = yield* fetchProject({ token, projectName });
      if (Option.isSome(maybeRaced)) {
        if (!allows(maybeImmutableIds, maybeRaced.value.id)) {
          return { status: "refused", reason: REFUSED_PIN };
        }
        project = maybeRaced.value;
      } else {
        return yield* unexpected({ answer, doing });
      }
    } else {
      project = yield* resultOf({ body: yield* bodyOf({ schema: ProjectOne, answer, doing }), doing });
    }
  }
  const synced = yield* syncCustomDomain({ token, project, change: domainChange });
  yield* component("recording the Cloudflare Pages project", () =>
    ctx.runMutation(SITE_STATE.recordProject, { connection, site: siteId, projectName: synced.name }),
  );
  return { status: "ready", project: synced };
}

function* ensureProject({
  ctx,
  connection,
  token,
  siteId,
  projectName,
  domainChange,
  maybeImmutableIds,
}: {
  readonly ctx: SystemCtx;
  readonly connection: string;
  readonly token: CloudflareToken;
  readonly siteId: string;
  readonly projectName: string;
  readonly domainChange: DomainChange;
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}): Effect.fn.Return<
  { readonly status: "ready"; readonly resource: SiteResource } | { readonly status: "refused"; readonly reason: string },
  CloudflareFailure,
  CloudflareHttp
> {
  const ensured = yield* ensureProjectRecord({
    ctx,
    connection,
    token,
    siteId,
    projectName,
    domainChange,
    maybeImmutableIds,
    beforeCreate: ALLOW_CREATE,
  });
  if (ensured.status === "refused") return ensured;
  return { status: "ready", resource: siteResourceOf(siteId, ensured.project) };
}

/**
 * Ensures the site's Cloudflare Pages project exists idempotently without modifying custom domains, while enforcing any
 * pinned `maybeImmutableIds` and running `beforeCreate` before creating a missing project.
 */
function* ensuredProjectAt(
  input: OnSite,
  beforeCreate: () => Option.Option<string> = ALLOW_CREATE,
): Effect.fn.Return<Option.Option<{ readonly target: SiteTarget; readonly project: Project }>, CloudflareFailure, CloudflareHttp | Digest.Digest> {
  const maybeTarget = yield* targetFromParts(input.id, input.parts);
  if (Option.isNone(maybeTarget)) return Option.none();
  const target = maybeTarget.value;
  const ensured = yield* ensureProjectRecord({
    ctx: input.ctx,
    connection: input.connection,
    token: input.token,
    siteId: target.siteId,
    projectName: target.projectName,
    domainChange: { _tag: "Leave" },
    maybeImmutableIds: input.maybeImmutableIds,
    beforeCreate,
  });
  if (ensured.status === "refused") return yield* failure(ensured.reason);
  return Option.some({ target, project: ensured.project });
}

export function* create({
  ctx,
  connection,
  token,
  spec,
  maybeImmutableIds,
}: SiteInput<"create">): Effect.fn.Return<
  { readonly status: "ready"; readonly resource: SiteResource } | { readonly status: "refused"; readonly reason: string },
  CloudflareFailure,
  CloudflareHttp | Digest.Digest
> {
  const maybeParsed = staticSiteHost.resourceTypes.site.id.fromParts(spec.repository);
  if (Option.isNone(maybeParsed)) {
    return { status: "refused", reason: `"${spec.repository.owner}/${spec.repository.name}" isn't a valid site id` };
  }
  const siteId = maybeParsed.value.id;
  const projectName = yield* projectNameFor(spec.repository);
  return yield* ensureProject({
    ctx,
    connection,
    token,
    siteId,
    projectName,
    domainChange: domainFromOptional(Option.fromUndefinedOr(spec.domain)),
    maybeImmutableIds,
  });
}

export function* get(
  input: OnSite,
): Effect.fn.Return<
  { readonly status: "found"; readonly resource: SiteResource } | { readonly status: "missing" },
  CloudflareFailure,
  CloudflareHttp | Digest.Digest
> {
  const maybeFound = yield* projectAt(input);
  if (Option.isNone(maybeFound)) return { status: "missing" };
  return { status: "found", resource: siteResourceOf(maybeFound.value.target.siteId, maybeFound.value.project) };
}

export function* list({
  ctx,
  connection,
  token,
  parent,
}: {
  readonly ctx: SystemCtx;
  readonly connection: string;
  readonly token: CloudflareToken;
  readonly parent: { readonly owner: string };
}): Effect.fn.Return<Array<SiteResource>, CloudflareFailure, CloudflareHttp> {
  const ownerLower = parent.owner.toLowerCase();
  const prefix = `${ownerLower}-`;
  const known = yield* component("listing known Cloudflare Pages projects", () => ctx.runQuery(SITE_STATE.projectsForConnection, { connection }));
  const siteByProject = new Map(known.map(({ site, projectName }) => [projectName.toLowerCase(), site]));
  const projects = yield* listAllProjects(token);
  const found: Array<SiteResource> = [];
  for (const project of projects) {
    const projectLower = project.name.toLowerCase();
    const maybeKnownSite = Option.fromUndefinedOr(siteByProject.get(projectLower));
    if (Option.isSome(maybeKnownSite)) {
      const maybeParsed = staticSiteHost.resourceTypes.site.id.parseId(maybeKnownSite.value);
      if (Option.isSome(maybeParsed) && maybeParsed.value.parts.owner.toLowerCase() === ownerLower) {
        found.push(siteResourceOf(maybeParsed.value.id, project));
      }
      continue;
    }
    if (projectLower.startsWith(prefix)) {
      const name = projectLower.slice(prefix.length);
      const maybeParsed = staticSiteHost.resourceTypes.site.id.fromParts({ owner: ownerLower, name });
      for (const parsed of Option.toArray(maybeParsed)) {
        found.push(siteResourceOf(parsed.id, project));
      }
    }
  }
  return found;
}

export function* update(
  input: SiteInput<"update">,
): Effect.fn.Return<
  { readonly status: "ready"; readonly resource: SiteResource } | { readonly status: "missing" } | { readonly status: "refused"; readonly reason: string },
  CloudflareFailure,
  CloudflareHttp | Digest.Digest
> {
  const domainChange = domainFromOptionalNullable(Option.map(Option.fromUndefinedOr(input.changes.domain), Option.fromNullOr));
  if (domainChange._tag === "Set" && !isZoneName(domainChange.domain)) {
    return { status: "refused", reason: `"${domainChange.domain}" isn't a domain name Cloudflare Pages accepts` };
  }
  const maybeFound = yield* projectAt(input);
  if (Option.isNone(maybeFound)) return { status: "missing" };
  const synced = yield* syncCustomDomain({ token: input.token, project: maybeFound.value.project, change: domainChange });
  return { status: "ready", resource: siteResourceOf(maybeFound.value.target.siteId, synced) };
}

export function* remove(
  input: OnSite,
): Effect.fn.Return<{ readonly status: "removed" } | { readonly status: "missing" }, CloudflareFailure, CloudflareHttp | Digest.Digest> {
  const maybeFound = yield* projectAt(input);
  if (Option.isNone(maybeFound)) return { status: "missing" };
  const { target, project } = maybeFound.value;
  const http = yield* CloudflareHttp;
  const doing = `deleting Cloudflare Pages project "${project.name}"`;
  const answer = yield* http.api({ ...USUAL_REQUEST, token: input.token, method: "DELETE", path: [...projectsPath(input.token), project.name] });
  if (isMissing(answer)) return { status: "missing" };
  const body = yield* bodyOf({ schema: GenericEnvelope, answer, doing });
  if (!body.success) return yield* refusalIn({ errors: body.errors, doing });
  yield* component("clearing site state", () => input.ctx.runMutation(SITE_STATE.clearSite, { connection: input.connection, site: target.siteId }));
  return { status: "removed" };
}

export function* setup(
  input: SiteInput<"setup">,
): Effect.fn.Return<
  { readonly status: "ready"; readonly resource: SiteResource } | { readonly status: "refused"; readonly reason: string },
  CloudflareFailure,
  CloudflareHttp | Digest.Digest
> {
  const maybeTarget = yield* targetFromParts(input.id, input.parts);
  if (Option.isNone(maybeTarget)) return { status: "refused", reason: `"${input.id}" isn't a valid site id` };
  if (input.repository.id.toLowerCase() !== maybeTarget.value.siteId) {
    return {
      status: "refused",
      reason: `Site "${maybeTarget.value.siteId}" must be wired to repository "${maybeTarget.value.siteId}", not "${input.repository.id}"`,
    };
  }
  return yield* ensureProject({
    ctx: input.ctx,
    connection: input.connection,
    token: input.token,
    siteId: maybeTarget.value.siteId,
    projectName: maybeTarget.value.projectName,
    domainChange: domainFromOptionalNullable(Option.map(Option.fromUndefinedOr(input.domain), Option.fromNullOr)),
    maybeImmutableIds: input.maybeImmutableIds,
  });
}

function* uploadToken({
  token,
  projectName,
}: {
  readonly token: CloudflareToken;
  readonly projectName: string;
}): Effect.fn.Return<string, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const doing = `getting a Cloudflare Pages upload token for "${projectName}"`;
  const answer = yield* http.api({ ...USUAL_REQUEST, token, path: [...projectsPath(token), projectName, "upload-token"] });
  const result = yield* resultOf({ body: yield* bodyOf({ schema: UploadTokenOne, answer, doing }), doing });
  if (result.jwt === "") return yield* failure(`${doing}: Cloudflare returned an empty upload token`);
  return result.jwt;
}

function* checkMissingHashes({
  jwt,
  hashes,
}: {
  readonly jwt: string;
  readonly hashes: ReadonlyArray<string>;
}): Effect.fn.Return<ReadonlyArray<string>, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const doing = "checking which assets Cloudflare Pages still needs";
  const missingHashes: Array<string> = [];
  for (let offset = 0; offset < hashes.length; offset += CHECK_MISSING_BATCH) {
    const batch = hashes.slice(offset, offset + CHECK_MISSING_BATCH);
    const answer = yield* http.pagesAssets({ jwt, path: ["check-missing"], body: { hashes: batch } });
    const body = yield* bodyOf({ schema: HashList, answer, doing });
    const maybeMissing = yield* resultOf({ body, doing });
    missingHashes.push(...Option.getOrElse(maybeMissing, () => []));
  }
  return missingHashes;
}

function* uploadAssets({
  jwt,
  payload,
}: {
  readonly jwt: string;
  readonly payload: ReadonlyArray<{
    readonly key: string;
    readonly value: string;
    readonly metadata: { readonly contentType: string };
    readonly base64: true;
  }>;
}): Effect.fn.Return<void, CloudflareFailure, CloudflareHttp> {
  if (payload.length === 0) return;
  const http = yield* CloudflareHttp;
  const doing = "uploading static site assets to Cloudflare Pages";
  const answer = yield* http.pagesAssets({ jwt, path: ["upload"], body: payload });
  const body = yield* bodyOf({ schema: GenericEnvelope, answer, doing });
  if (!body.success) return yield* refusalIn({ errors: body.errors, doing });
}

function* upsertHashes({
  jwt,
  hashes,
}: {
  readonly jwt: string;
  readonly hashes: ReadonlyArray<string>;
}): Effect.fn.Return<void, CloudflareFailure, CloudflareHttp> {
  if (hashes.length === 0) return;
  const http = yield* CloudflareHttp;
  const doing = "registering uploaded Cloudflare Pages asset hashes";
  for (let offset = 0; offset < hashes.length; offset += CHECK_MISSING_BATCH) {
    const batch = hashes.slice(offset, offset + CHECK_MISSING_BATCH);
    const answer = yield* http.pagesAssets({ jwt, path: ["upsert-hashes"], body: { hashes: batch } });
    const body = yield* bodyOf({ schema: GenericEnvelope, answer, doing });
    if (!body.success) return yield* refusalIn({ errors: body.errors, doing });
  }
}

export function* publishedFiles(
  input: OnSite,
): Effect.fn.Return<PublishedFilesFound | { readonly status: "missing" }, CloudflareFailure, CloudflareHttp | Digest.Digest> {
  const maybeFound = yield* ensuredProjectAt(input);
  if (Option.isNone(maybeFound)) return { status: "missing" };
  const { target, project } = maybeFound.value;
  const maybeCanonical = canonicalRevisionOf(project);
  const stored = yield* component("reading published site files", () =>
    input.ctx.runQuery(SITE_STATE.publishedState, { connection: input.connection, site: target.siteId }),
  );
  const maybeStoredHead = Option.fromUndefinedOr(stored.headSha);
  if (Option.isNone(maybeCanonical)) {
    return encodePublishedFiles({ status: "found", headSha: Option.none(), files: [] });
  }
  const matchesStored = Option.contains(maybeStoredHead, maybeCanonical.value);
  return encodePublishedFiles({
    status: "found",
    headSha: maybeCanonical,
    files: matchesStored ? stored.files.map(({ path, sha }) => ({ path, sha })) : [],
  });
}

function* stage(
  input: OnSite & { readonly files: ReadonlyArray<{ readonly path: string; readonly contentBase64: string }> },
): Effect.fn.Return<
  { readonly status: "staged"; readonly files: Array<{ path: string; sha: string }> } | { readonly status: "missing" },
  CloudflareFailure,
  CloudflareHttp | Digest.Digest
> {
  if (input.files.length > siteFileLimits.mostStagedFiles) {
    return yield* failure(`A stage call may carry at most ${siteFileLimits.mostStagedFiles} files`);
  }
  const seenPaths = new Set<string>();
  let totalBytes = 0;
  const prepared: Array<{
    readonly path: string;
    readonly sha: string;
    readonly assetHash: string;
    readonly contentBase64: string;
    readonly contentType: string;
  }> = [];
  for (const { path, contentBase64 } of input.files) {
    if (!isSafeSitePath(path)) return yield* failure(`Invalid site file path "${path}"`);
    if (seenPaths.has(path)) return yield* failure(`Duplicate site file path "${path}"`);
    seenPaths.add(path);
    const maybeBytes = decodeBase64(contentBase64);
    if (Option.isNone(maybeBytes)) return yield* failure(`File "${path}" is not valid base64`);
    totalBytes += maybeBytes.value.byteLength;
    if (totalBytes > siteFileLimits.mostStagedBytes) {
      return yield* failure(`A stage call may carry at most ${siteFileLimits.mostStagedBytes} bytes before base64`);
    }
    const canonicalBase64 = encodeBase64(maybeBytes.value);
    const sha = yield* gitBlobSha1(maybeBytes.value);
    const assetHash = pagesAssetHash(canonicalBase64, path);
    prepared.push({ path, sha, assetHash, contentBase64: canonicalBase64, contentType: contentTypeFor(path) });
  }
  const maybeFound = yield* ensuredProjectAt(input);
  if (Option.isNone(maybeFound)) return { status: "missing" };
  const { target, project } = maybeFound.value;
  if (prepared.length > 0) {
    const byHash = new Map<string, { readonly contentBase64: string; readonly contentType: string }>();
    for (const file of prepared) {
      if (!byHash.has(file.assetHash)) byHash.set(file.assetHash, { contentBase64: file.contentBase64, contentType: file.contentType });
    }
    const hashes = [...byHash.keys()];
    const jwt = yield* uploadToken({ token: input.token, projectName: project.name });
    const missingHashes = new Set(yield* checkMissingHashes({ jwt, hashes }));
    const payload: Array<{ readonly key: string; readonly value: string; readonly metadata: { readonly contentType: string }; readonly base64: true }> = [];
    for (const hash of missingHashes) {
      const maybeAsset = Option.fromUndefinedOr(byHash.get(hash));
      for (const asset of Option.toArray(maybeAsset)) {
        payload.push({ key: hash, value: asset.contentBase64, metadata: { contentType: asset.contentType }, base64: true });
      }
    }
    yield* uploadAssets({ jwt, payload });
    yield* upsertHashes({ jwt, hashes });
    yield* component("recording staged Cloudflare Pages assets", () =>
      input.ctx.runMutation(SITE_STATE.recordStagedAssets, {
        connection: input.connection,
        site: target.siteId,
        files: prepared.map(({ path, sha, assetHash }) => ({ path, sha, assetHash })),
        now: Date.now(),
      }),
    );
  }
  return { status: "staged", files: prepared.map(({ path, sha }) => ({ path, sha })) };
}

export const stageFiles = stage;
export const stagePreviewFiles = stage;

function* validateManifestFiles(files: ReadonlyArray<{ readonly path: string; readonly sha: string }>): Effect.fn.Return<void, CloudflareFailure> {
  if (files.length > siteFileLimits.mostFiles) {
    return yield* failure(`A site manifest may list at most ${siteFileLimits.mostFiles} files`);
  }
  const seenPaths = new Set<string>();
  for (const { path, sha } of files) {
    if (!isSafeSitePath(path)) return yield* failure(`Invalid site file path "${path}"`);
    if (seenPaths.has(path)) return yield* failure(`Duplicate site file path "${path}"`);
    seenPaths.add(path);
    if (!GIT_SHA1.test(sha)) return yield* failure(`File "${path}" has an invalid git blob SHA-1`);
  }
}

function* resolveManifest({
  ctx,
  connection,
  token,
  siteId,
  projectName,
  files,
}: {
  readonly ctx: SystemCtx;
  readonly connection: string;
  readonly token: CloudflareToken;
  readonly siteId: string;
  readonly projectName: string;
  readonly files: ReadonlyArray<{ readonly path: string; readonly sha: string }>;
}): Effect.fn.Return<Readonly<Record<string, string>>, CloudflareFailure, CloudflareHttp> {
  yield* validateManifestFiles(files);
  const hashByFile = new Map<string, string>();
  for (let offset = 0; offset < files.length; offset += ASSET_LOOKUP_BATCH) {
    const batch = files.slice(offset, offset + ASSET_LOOKUP_BATCH).map(({ path, sha }) => ({ path, sha }));
    const resolved = yield* component("looking up staged Cloudflare Pages assets", () =>
      ctx.runQuery(SITE_STATE.lookupAssets, { connection, site: siteId, files: batch }),
    );
    for (const entry of resolved) hashByFile.set(`${entry.path}\0${entry.sha}`, entry.assetHash);
  }
  const manifest: Record<string, string> = {};
  const uniqueHashes = new Set<string>();
  for (const { path, sha } of files) {
    const maybeAssetHash = Option.fromUndefinedOr(hashByFile.get(`${path}\0${sha}`));
    if (Option.isNone(maybeAssetHash)) {
      return yield* failure(`The manifest names "${path}" (${sha}), which has not been staged on this site`);
    }
    manifest[`/${path}`] = maybeAssetHash.value;
    uniqueHashes.add(maybeAssetHash.value);
  }
  if (uniqueHashes.size > 0) {
    const jwt = yield* uploadToken({ token, projectName });
    const missingHashes = yield* checkMissingHashes({ jwt, hashes: [...uniqueHashes] });
    if (missingHashes.length > 0) {
      return yield* failure("The manifest names file blobs Cloudflare Pages no longer holds; stage the missing files again");
    }
  }
  return manifest;
}

function* createDeployment({
  token,
  projectName,
  branch,
  message,
  manifest,
}: {
  readonly token: CloudflareToken;
  readonly projectName: string;
  readonly branch: string;
  readonly message: string;
  readonly manifest: Readonly<Record<string, string>>;
}): Effect.fn.Return<(typeof DeploymentBody)["Type"], CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const doing = `publishing Cloudflare Pages project "${projectName}"`;
  const answer = yield* http.apiForm({
    token,
    path: [...projectsPath(token), projectName, "deployments"],
    fields: {
      manifest: JSON.stringify(manifest),
      branch,
      commit_message: message,
    },
  });
  return yield* resultOf({ body: yield* bodyOf({ schema: DeploymentOne, answer, doing }), doing });
}

export function* publish(
  input: SiteInput<"publish">,
): Effect.fn.Return<
  { readonly status: "published"; readonly revision: string } | { readonly status: "missing" },
  CloudflareFailure,
  CloudflareHttp | Digest.Digest
> {
  yield* validateManifestFiles(input.files);
  const maybeExpectedHead = Option.map(Option.fromUndefinedOr(input.expectedHeadSha), Option.fromNullOr);
  const maybeFound = yield* ensuredProjectAt(input, () =>
    Option.exists(maybeExpectedHead, (maybeExpected) => Option.isSome(maybeExpected))
      ? Option.some("The site changed since publishedFiles was read; read publishedFiles again before publishing")
      : Option.none(),
  );
  if (Option.isNone(maybeFound)) return { status: "missing" };
  const { target, project } = maybeFound.value;
  if (Option.isSome(maybeExpectedHead)) {
    const maybeExpected = maybeExpectedHead.value;
    const maybeCurrent = canonicalRevisionOf(project);
    const matches =
      (Option.isNone(maybeExpected) && Option.isNone(maybeCurrent)) || (Option.isSome(maybeExpected) && Option.contains(maybeCurrent, maybeExpected.value));
    if (!matches) {
      return yield* failure("The site changed since publishedFiles was read; read publishedFiles again before publishing");
    }
  }
  const manifest = yield* resolveManifest({
    ctx: input.ctx,
    connection: input.connection,
    token: input.token,
    siteId: target.siteId,
    projectName: project.name,
    files: input.files,
  });
  const deployment = yield* createDeployment({
    token: input.token,
    projectName: project.name,
    branch: productionBranchOf(project),
    message: input.message,
    manifest,
  });
  yield* component("recording published Cloudflare Pages revision", () =>
    input.ctx.runMutation(SITE_STATE.recordPublication, {
      connection: input.connection,
      site: target.siteId,
      projectName: project.name,
      headSha: deployment.id,
      files: input.files.map(({ path, sha }) => ({ path, sha })),
    }),
  );
  return { status: "published", revision: deployment.id };
}

export function* publishPreview(
  input: OnSite & {
    readonly branch: string;
    readonly files: ReadonlyArray<{ readonly path: string; readonly sha: string }>;
    readonly message: string;
  },
): Effect.fn.Return<
  { readonly status: "published"; readonly revision: string; readonly url: string } | { readonly status: "missing" },
  CloudflareFailure,
  CloudflareHttp | Digest.Digest
> {
  if (!isSafeBranch(input.branch)) {
    return yield* failure("Preview branch must be a non-empty branch name without leading/trailing whitespace or control characters");
  }
  yield* validateManifestFiles(input.files);
  const maybeFound = yield* ensuredProjectAt(input, () =>
    input.branch.toLowerCase() === DEFAULT_PRODUCTION_BRANCH.toLowerCase()
      ? Option.some(`Preview branch "${input.branch}" cannot target the site's production branch "${DEFAULT_PRODUCTION_BRANCH}"`)
      : Option.none(),
  );
  if (Option.isNone(maybeFound)) return { status: "missing" };
  const { target, project } = maybeFound.value;
  const productionBranch = productionBranchOf(project);
  if (input.branch.toLowerCase() === productionBranch.toLowerCase()) {
    return yield* failure(`Preview branch "${input.branch}" cannot target the site's production branch "${productionBranch}"`);
  }
  const manifest = yield* resolveManifest({
    ctx: input.ctx,
    connection: input.connection,
    token: input.token,
    siteId: target.siteId,
    projectName: project.name,
    files: input.files,
  });
  const deployment = yield* createDeployment({
    token: input.token,
    projectName: project.name,
    branch: input.branch,
    message: input.message,
    manifest,
  });
  if (!Option.contains(Option.flatten(deployment.environment), "preview")) {
    return yield* failure("Cloudflare Pages did not create an isolated preview deployment");
  }
  const maybeUrl = Option.filter(Option.flatten(deployment.url), (url) => url.startsWith("https://"));
  if (Option.isNone(maybeUrl)) {
    return yield* failure("Cloudflare Pages returned no HTTPS preview URL for the deployment");
  }
  return { status: "published", revision: deployment.id, url: maybeUrl.value };
}

type PublicationAnswer =
  { readonly status: "building" } | { readonly status: "served" } | { readonly status: "failed"; readonly reason: string } | { readonly status: "missing" };

function* readPublication(
  input: OnSite & { readonly revision: string },
  previewOnly: boolean,
): Effect.fn.Return<PublicationAnswer, CloudflareFailure, CloudflareHttp | Digest.Digest> {
  if (!DEPLOYMENT_ID.test(input.revision)) return { status: "missing" };
  const maybeFound = yield* projectAt(input);
  if (Option.isNone(maybeFound)) return { status: "missing" };
  const { project } = maybeFound.value;
  const http = yield* CloudflareHttp;
  const doing = `reading Cloudflare Pages deployment "${input.revision}"`;
  const answer = yield* http.api({
    ...USUAL_REQUEST,
    token: input.token,
    path: [...projectsPath(input.token), project.name, "deployments", input.revision],
  });
  if (isMissing(answer)) return { status: "missing" };
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const deployment = yield* resultOf({ body: yield* bodyOf({ schema: DeploymentOne, answer, doing }), doing });
  if (previewOnly && !Option.contains(Option.flatten(deployment.environment), "preview")) return { status: "missing" };
  const maybeStage = Option.flatten(deployment.latest_stage);
  if (Option.isSome(maybeStage)) {
    const stageInfo = maybeStage.value;
    if (stageInfo.status === "failure" || stageInfo.status === "canceled") {
      return { status: "failed", reason: `Cloudflare Pages stage "${stageInfo.name}" ended with status "${stageInfo.status}"` };
    }
    if (stageInfo.name === "deploy" && stageInfo.status === "success") {
      return { status: "served" };
    }
  }
  if (Option.contains(Option.flatten(deployment.is_skipped), true)) {
    return { status: "failed", reason: "Cloudflare Pages skipped the deployment" };
  }
  return { status: "building" };
}

export function* publication(
  input: OnSite & { readonly revision: string },
): Effect.fn.Return<PublicationAnswer, CloudflareFailure, CloudflareHttp | Digest.Digest> {
  return yield* readPublication(input, false);
}

export function* previewPublication(
  input: OnSite & { readonly revision: string },
): Effect.fn.Return<PublicationAnswer, CloudflareFailure, CloudflareHttp | Digest.Digest> {
  return yield* readPublication(input, true);
}
