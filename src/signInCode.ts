import { Schema } from "effect";

/**
 * What a sign-in hands the component's `connection.connect` or `connection.connectShared`, as its `blob`: a one-time
 * code from the `cf` CLI's OAuth client, never a token, so a token first exists inside the component.
 *
 * - `{ deviceCode }`: from Cloudflare's device grant, `POST https://dash.cloudflare.com/oauth2/device/auth`. Until the
 *   person approves, connecting is refused with `pending` or `slowDown`, and the caller connects again.
 * - `{ code, codeVerifier, redirectUri }`: from Cloudflare's authorize page with PKCE, and the redirect it came back to.
 *
 * Where the sign-in that produces it runs is not decided, so this package runs neither one.
 */
export const CloudflareSignInCode = Schema.Union([
  Schema.Struct({ deviceCode: Schema.String }),
  Schema.Struct({ code: Schema.String, codeVerifier: Schema.String, redirectUri: Schema.String }),
]);

export type CloudflareSignInCode = typeof CloudflareSignInCode.Type;
