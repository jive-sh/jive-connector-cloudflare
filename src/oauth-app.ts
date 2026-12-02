/**
 * The OAuth client of Cloudflare's own command line, `cf`, as @cloudflare/workers-auth 0.19.2 publishes it, at
 * cloudflare/workers-sdk b1e0183c6755fc52e9a09739ddf768d582cd4e99. It is a public client: no secret, PKCE S256 for the
 * browser sign-in, and the device grant, which `cf auth login` uses by default. Cloudflare's consent page names "cf".
 * https://github.com/cloudflare/workers-sdk/blob/b1e0183c6755fc52e9a09739ddf768d582cd4e99/packages/workers-auth/src/cf/env.ts#L14
 */
export const OAUTH_CLIENT_ID = "cbca97e7-c331-4cdd-8fd8-e25a451b98bf";

/**
 * The one redirect address registered on the client. Nothing listens there: the extension reads the address.
 * https://github.com/cloudflare/workers-sdk/blob/b1e0183c6755fc52e9a09739ddf768d582cd4e99/packages/workers-auth/src/cf/constants.ts#L23
 */
export const REDIRECT_URI = "http://localhost:8877/oauth/callback";

/**
 * What a connection may do at Cloudflare: its zones and their DNS records, and nothing else the client is registered
 * for. Each is in the client's registered list, and each is the scope Cloudflare's API description names for the calls
 * this connector makes (`x-forge-oauth-scopes`).
 * https://github.com/cloudflare/workers-sdk/blob/b1e0183c6755fc52e9a09739ddf768d582cd4e99/packages/workers-auth/src/cf/scopes.ts#L275-L276
 * https://github.com/cloudflare/workers-sdk/blob/b1e0183c6755fc52e9a09739ddf768d582cd4e99/packages/workers-auth/src/cf/scopes.ts#L499-L500
 */
export const SCOPES: ReadonlyArray<string> = ["zone.read", "zone.write", "dns.read", "dns.write"];

/**
 * Asks for a refresh token. The CLI adds it to every sign-in, and Cloudflare doesn't count it among the scopes it grants.
 * https://github.com/cloudflare/workers-sdk/blob/b1e0183c6755fc52e9a09739ddf768d582cd4e99/packages/workers-auth/src/device-flow.ts#L254-L259
 */
export const REFRESH_SCOPE = "offline_access";

/**
 * Cloudflare's OAuth server, where the CLI signs in.
 * https://github.com/cloudflare/workers-sdk/blob/b1e0183c6755fc52e9a09739ddf768d582cd4e99/packages/workers-auth/src/env-vars.ts#L42-L68
 * https://github.com/cloudflare/workers-sdk/blob/b1e0183c6755fc52e9a09739ddf768d582cd4e99/packages/workers-auth/src/env-vars.ts#L104
 */
export const AUTH_PATHS = {
  authorize: "/oauth2/auth",
  token: "/oauth2/token",
  device: "/oauth2/device/auth",
  revoke: "/oauth2/revoke",
} as const;

export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
