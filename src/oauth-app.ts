/**
 * The OAuth client of Cloudflare's own command line, `cf`, as @cloudflare/workers-auth 0.19.2 publishes it, at
 * cloudflare/workers-sdk b1e0183c6755fc52e9a09739ddf768d582cd4e99. It is a public client: no secret. Not wrangler's
 * client, whose scope catalog has no DNS-record scope. Cloudflare's consent page names "cf".
 * https://github.com/cloudflare/workers-sdk/blob/b1e0183c6755fc52e9a09739ddf768d582cd4e99/packages/workers-auth/src/cf/env.ts#L14
 */
export const OAUTH_CLIENT_ID = "cbca97e7-c331-4cdd-8fd8-e25a451b98bf";

/** Cloudflare leaves this sensitive scope off until the person explicitly enables it. */
export const PROVISIONING_SCOPE = "account_api_tokens:create";

/**
 * The scope whose permission a bucket's write token is given. Cloudflare doesn't document whether a sign-in may create a
 * token with a permission it doesn't hold itself, so the sign-in holds it, as Deployments' holds the ones its token gets.
 */
export const BUCKET_WRITE_SCOPE = "workers-r2-bucket-item.write";

/**
 * The scope whose permission a deploy token's Worker Routes policy is given when the sign-in holds it.
 */
export const WORKERS_ROUTES_WRITE_SCOPE = "workers-routes.write";

/**
 * The scopes a sign-in asks for, per resource type, keyed `<provider kind>/<resource type>`. Each is in the `cf` client's
 * registered and grantable list, and each is what that resource type's calls need:
 * - zone: listing, creating and deleting zones.
 * - record: finding a record's zone by name, then its DNS records.
 * - recordSet: finding a record set's zone by name, then reading and reconciling DNS records for a hostname and type.
 * - server: none. Cloudflare runs no Jive server, so the type only answers that there is none.
 * - deployment: reading a Worker and its D1 bindings, and creating the short-lived API token a deploy job gets (for
 *   Workers scripts, D1 databases, and Worker Routes).
 * - bucket: listing R2 buckets and their objects in the account, and creating the short-lived API token, scoped to one
 *   bucket, that signs its download links, writes and removals (`BUCKET_WRITE_SCOPE`).
 * - site: listing, creating, updating, deleting and publishing Cloudflare Pages projects, their custom domains, and
 *   isolated preview deployments through Cloudflare's Direct Upload API.
 * https://github.com/cloudflare/workers-sdk/blob/b1e0183c6755fc52e9a09739ddf768d582cd4e99/packages/workers-auth/src/cf/scopes.ts
 */
export const SCOPES_BY_RESOURCE = {
  "domain-host/zone": ["zone.read", "zone.write"],
  "domain-host/record": ["zone.read", "dns.read", "dns.write"],
  "domain-host/recordSet": ["zone.read", "dns.read", "dns.write"],
  "backend-host/server": [],
  "backend-host/deployment": ["account:read", PROVISIONING_SCOPE, "workers-scripts.write", "d1.write", WORKERS_ROUTES_WRITE_SCOPE],
  "object-store/bucket": ["account:read", PROVISIONING_SCOPE, "workers-r2.metadata_read", "workers-r2-bucket-item.read", BUCKET_WRITE_SCOPE],
  "static-site-host/site": ["account:read", "pages:write"],
} as const satisfies Readonly<Record<string, ReadonlyArray<string>>>;

export type ResourceKey = keyof typeof SCOPES_BY_RESOURCE;

/**
 * What a sign-in made by `jive-connector-domain-host-cloudflare` 0.5.1 and earlier holds. Its sealed blob names no
 * scopes, so a blob without them is read as these when it is imported.
 */
export const DOMAIN_HOST_SCOPES: ReadonlyArray<string> = ["zone.read", "zone.write", "dns.read", "dns.write"];

/**
 * Asks for a refresh token. The CLI adds it to every sign-in, and Cloudflare doesn't count it among the scopes it grants.
 * https://github.com/cloudflare/workers-sdk/blob/b1e0183c6755fc52e9a09739ddf768d582cd4e99/packages/workers-auth/src/device-flow.ts#L254-L259
 */
export const REFRESH_SCOPE = "offline_access";

/**
 * The calls the component makes on Cloudflare's OAuth server: starting a device sign-in, polling and refreshing at the
 * token endpoint, and revoking. `cf auth login` signs in by this device grant by default.
 * https://github.com/cloudflare/workers-sdk/blob/b1e0183c6755fc52e9a09739ddf768d582cd4e99/packages/workers-auth/src/env-vars.ts#L55-L104
 * https://github.com/cloudflare/workers-sdk/blob/b1e0183c6755fc52e9a09739ddf768d582cd4e99/packages/workers-auth/src/cf/index.ts#L83
 */
export const AUTH_PATHS = {
  device: "/oauth2/device/auth",
  token: "/oauth2/token",
  revoke: "/oauth2/revoke",
} as const;

export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
