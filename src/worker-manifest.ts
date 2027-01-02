import { Array as Arr, Option } from "effect";
import { cloudflareIdentity } from "./identity";

/** Cloudflare REST API v4 and Pages Direct Upload upstream hostname (`https://api.cloudflare.com/client/v4`). */
export const CLOUDFLARE_API_HOST = "api.cloudflare.com";

/** Cloudflare OAuth device-authorization, token, and revocation upstream hostname (`https://dash.cloudflare.com`). */
export const CLOUDFLARE_AUTH_HOST = "dash.cloudflare.com";

/** Supported non-default R2 bucket jurisdictions used in S3-compatible endpoint hostnames (`<account>.<jurisdiction>.r2.cloudflarestorage.com`). */
export const CLOUDFLARE_R2_JURISDICTIONS = ["eu", "fedramp", "us"] as const;
export type CloudflareR2Jurisdiction = (typeof CLOUDFLARE_R2_JURISDICTIONS)[number];

/**
 * Single-level wildcard hostnames covering every Cloudflare R2 S3-compatible object endpoint produced by `r2Origin`
 * (`default`, `eu`, `fedramp`, and `us` jurisdictions), because `globalOutbound` permits single-level wildcards only.
 */
export const CLOUDFLARE_R2_ALLOWED_HOSTS = [
  "*.r2.cloudflarestorage.com",
  "*.eu.r2.cloudflarestorage.com",
  "*.fedramp.r2.cloudflarestorage.com",
  "*.us.r2.cloudflarestorage.com",
] as const;

/** Cloudflare Workers runtime compatibility date targeted by the Cloudflare Dynamic Worker bundle. */
export const CLOUDFLARE_WORKER_COMPATIBILITY_DATE = "2026-04-01";

/** Maximum number of entries permitted in `jive.connector.worker.allowedHosts`. */
export const MAX_WORKER_ALLOWED_HOSTS = 64;

/**
 * Static upstream egress allowlist for the Cloudflare Dynamic Worker (`globalOutbound`).
 *
 * Every entry is either a strict lowercase public DNS hostname or a single-level `*.example.com` wildcard:
 * - `api.cloudflare.com`: Cloudflare REST API v4 (`https://api.cloudflare.com/client/v4`), covering accounts, zones,
 *   DNS records/record sets, Workers scripts/settings/D1 bindings, account API tokens & permission groups, R2 bucket &
 *   object metadata listings, and Cloudflare Pages projects/domains/deployments/Direct Upload assets (`/pages/assets/*`).
 * - `dash.cloudflare.com`: Cloudflare `cf` CLI OAuth server (`POST /oauth2/device/auth`, `POST /oauth2/token`,
 *   `POST /oauth2/revoke`).
 * - `*.r2.cloudflarestorage.com`: default-jurisdiction R2 S3-compatible object API (`https://<accountId>.r2.cloudflarestorage.com`).
 * - `*.eu.r2.cloudflarestorage.com`, `*.fedramp.r2.cloudflarestorage.com`, `*.us.r2.cloudflarestorage.com`: single-level
 *   wildcards for non-default R2 bucket jurisdictions (`https://<accountId>.<jurisdiction>.r2.cloudflarestorage.com`),
 *   matching every jurisdiction supported in `src/component/cloudflare/r2.ts`.
 *
 * Hosts intentionally omitted because the connector Worker never contacts them over HTTP:
 * - `*.pages.dev`, `*.workers.dev`: formatted into returned resource/preview URLs only, never fetched by the connector.
 * - `developers.cloudflare.com`, apex `r2.cloudflarestorage.com`: documentation/apex hosts never contacted over HTTP.
 *
 * All Cloudflare upstream calls are covered by this static allowlist, so `allowDynamicConnectionHost` is `false`.
 */
export const CLOUDFLARE_ALLOWED_HOSTS = [CLOUDFLARE_API_HOST, CLOUDFLARE_AUTH_HOST, ...CLOUDFLARE_R2_ALLOWED_HOSTS] as const;

/**
 * Zero-binding Cloudflare Dynamic Worker bundle manifest matching `jive-abstract-connector`'s
 * `WorkerBundleManifestSchema` (`jive.connector.worker`).
 */
export interface CloudflareWorkerManifest {
  readonly connector: "cloudflare";
  readonly mainModule: "dist/worker.mjs";
  readonly compatibilityDate: string;
  readonly allowedHosts: ReadonlyArray<string>;
  readonly allowDynamicConnectionHost: false;
}

/** Declarative Cloudflare Dynamic Worker manifest for `jive-connector-cloudflare`. */
export const CLOUDFLARE_WORKER_MANIFEST = {
  connector: cloudflareIdentity.system,
  mainModule: "dist/worker.mjs",
  compatibilityDate: CLOUDFLARE_WORKER_COMPATIBILITY_DATE,
  allowedHosts: CLOUDFLARE_ALLOWED_HOSTS,
  allowDynamicConnectionHost: false,
} as const satisfies CloudflareWorkerManifest;

const MAX_HOSTNAME_LENGTH = 253;
const HOST_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HOST_TLD_PATTERN = /^(?:[a-z]{2,}|xn--[a-z0-9-]{1,59}[a-z0-9])$/;
const NUMERIC_LABEL_PATTERN = /^[0-9]+$/;
const HEX_NUMERIC_LABEL_PATTERN = /^0x[0-9a-f]+$/;
const ACCOUNT_ID_PATTERN = /^[a-f0-9]{32}$/;
const CONTROL_OR_WHITESPACE_PATTERN = /[\s\p{Cc}]/u;

const FORBIDDEN_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".localdomain", ".invalid", ".intranet", ".lan", ".corp", ".arpa"] as const;

function hasForbiddenHostSuffix(hostname: string): boolean {
  return FORBIDDEN_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}

function rawAuthorityHasUserinfo(rawUrl: string): boolean {
  const schemeSeparatorIndex = rawUrl.indexOf("://");
  if (schemeSeparatorIndex < 0) return false;
  const afterScheme = rawUrl.slice(schemeSeparatorIndex + 3);
  let authorityEnd = afterScheme.length;
  for (let index = 0; index < afterScheme.length; index += 1) {
    const ch = afterScheme.charAt(index);
    if (ch === "/" || ch === "?" || ch === "#" || ch === "\\") {
      authorityEnd = index;
      break;
    }
  }
  return afterScheme.slice(0, authorityEnd).includes("@");
}

/**
 * Whether `hostname` is a strict lowercase public DNS hostname eligible for `globalOutbound` allowlisting.
 * Rejects wildcards, schemes, paths, ports, userinfo, IPv4/IPv6/numeric/hex literals, single-label hosts, `localhost`,
 * private/link-local/internal suffixes, uppercase, whitespace/control characters, and invalid DNS labels.
 */
export function isSafePublicHostname(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > MAX_HOSTNAME_LENGTH) return false;
  if (hostname !== hostname.trim() || hostname !== hostname.toLowerCase()) return false;
  if (CONTROL_OR_WHITESPACE_PATTERN.test(hostname)) return false;
  if (hostname.includes(":") || hostname.includes("[") || hostname.includes("]")) return false;
  if (hostname === "localhost" || hasForbiddenHostSuffix(hostname)) return false;
  const labels = hostname.split(".");
  if (labels.length < 2) return false;
  let allNumericLike = true;
  for (const label of labels) {
    if (!HOST_LABEL_PATTERN.test(label)) return false;
    if (!NUMERIC_LABEL_PATTERN.test(label) && !HEX_NUMERIC_LABEL_PATTERN.test(label)) {
      allNumericLike = false;
    }
  }
  if (allNumericLike) return false;
  const maybeTld = Arr.last(labels);
  if (Option.isNone(maybeTld) || !HOST_TLD_PATTERN.test(maybeTld.value)) return false;
  if (!URL.canParse(`https://${hostname}`)) return false;
  const parsed = new URL(`https://${hostname}`);
  return parsed.hostname === hostname && parsed.host === hostname;
}

/**
 * Whether `pattern` is a valid `allowedHosts` entry under the Dynamic Workers contract: either a strict lowercase
 * public DNS hostname (`api.cloudflare.com`) or a single-level wildcard (`*.r2.cloudflarestorage.com`,
 * `*.eu.r2.cloudflarestorage.com`). Rejects bare `*`, `*.tld`, multi-level or inline wildcards, IPs, `localhost`,
 * private/reserved suffixes, schemes, paths, ports, uppercase, and whitespace/control characters.
 */
export function isValidAllowedHost(pattern: string): boolean {
  if (pattern.length === 0 || pattern.length > MAX_HOSTNAME_LENGTH) return false;
  if (pattern.startsWith("*.")) {
    return isSafePublicHostname(pattern.slice(2));
  }
  return isSafePublicHostname(pattern);
}

/**
 * Whether a concrete lowercase public `hostname` matches a validated `allowedHosts` `pattern` (exact match or
 * single-level `*.example.com` wildcard matching exactly one DNS label).
 */
export function matchesAllowedHost(pattern: string, hostname: string): boolean {
  if (!isValidAllowedHost(pattern) || !isSafePublicHostname(hostname)) return false;
  if (!pattern.startsWith("*.")) return pattern === hostname;
  const suffix = pattern.slice(1);
  if (!hostname.endsWith(suffix)) return false;
  const prefix = hostname.slice(0, hostname.length - suffix.length);
  return prefix.length > 0 && !prefix.includes(".");
}

/** Whether `hostname` is permitted by Cloudflare's declarative Dynamic Worker egress allowlist. */
export function isHostAllowedForCloudflareWorker(hostname: string): boolean {
  if (!isSafePublicHostname(hostname)) return false;
  return CLOUDFLARE_WORKER_MANIFEST.allowedHosts.some((pattern) => matchesAllowedHost(pattern, hostname));
}

/**
 * Derives and validates the concrete R2 S3-compatible hostname for a 32-char lowercase hex Cloudflare `accountId`
 * and optional non-default jurisdiction (`eu`, `fedramp`, `us`).
 */
export function r2HostnameFor({
  accountId,
  maybeJurisdiction,
}: {
  readonly accountId: string;
  readonly maybeJurisdiction: Option.Option<CloudflareR2Jurisdiction>;
}): Option.Option<string> {
  if (!ACCOUNT_ID_PATTERN.test(accountId)) return Option.none();
  const jurisdictionSegment = Option.match(maybeJurisdiction, {
    onNone: () => "",
    onSome: (jurisdiction) => `.${jurisdiction}`,
  });
  const hostname = `${accountId}${jurisdictionSegment}.r2.cloudflarestorage.com`;
  return isHostAllowedForCloudflareWorker(hostname) ? Option.some(hostname) : Option.none();
}

/**
 * Resolves and validates a Cloudflare API or Auth service URL without reading `process.env`.
 * Defaults to `defaultUrl` when `maybeConfiguredUrl` is `Option.none()`. Accepts HTTPS URLs or loopback
 * `http://127.0.0.1:<port>` URLs for local tests, rejecting embedded credentials, queries, fragments, whitespace, and
 * control characters.
 */
export function cloudflareServiceUrlOf(maybeConfiguredUrl: Option.Option<string>, defaultUrl: string): Option.Option<string> {
  const raw = Option.getOrElse(maybeConfiguredUrl, () => defaultUrl);
  if (raw.length === 0 || raw.trim() !== raw || CONTROL_OR_WHITESPACE_PATTERN.test(raw)) return Option.none();
  if (rawAuthorityHasUserinfo(raw) || !URL.canParse(raw)) return Option.none();
  const parsed = new URL(raw);
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") return Option.none();
  const isLoopback = parsed.protocol === "http:" && /^http:\/\/127\.0\.0\.1:\d+(\/|$)/.test(raw);
  if (parsed.protocol !== "https:" && !isLoopback) return Option.none();
  return Option.some(raw);
}
