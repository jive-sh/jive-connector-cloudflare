import { describe, expect, test } from "bun:test";
import { Effect, Option, Record, Schema } from "effect";
import { CLOUDFLARE, cloudflareHttpLayer } from "../src/component/cloudflare/http/impl";
import { CloudflareHttp } from "../src/component/cloudflare/http/interface";
import { startDevice } from "../src/component/cloudflare/signIn";
import { credentialFor, type RequestedResource } from "../src/credential";
import { REFRESH_SCOPE, SCOPES_BY_RESOURCE, type ResourceKey } from "../src/oauth-app";
import { withLiveCloudflareDeviceAuth } from "./this-machine-only";

/**
 * Live unauthenticated OAuth device-authorization contract probe against `POST https://dash.cloudflare.com/oauth2/device/auth`.
 * Uses no account credentials and creates no tokens. Gated behind `CLOUDFLARE_LIVE_OAUTH_TEST=1` so offline `bun test`
 * stays isolated to `127.0.0.1` via `test/this-machine-only.ts`, while online CI or local audits can verify every
 * resource type's exact scope set and RFC 8628 response parsing directly against Cloudflare's production OAuth server.
 */

const RUN_LIVE = Option.contains(Option.fromUndefinedOr(process.env["CLOUDFLARE_LIVE_OAUTH_TEST"]), "1");

const resourceOf = (key: ResourceKey): RequestedResource => {
  const [provider = "", resourceType = ""] = key.split("/");
  return { provider, resourceType };
};

const ALL_RESOURCE_KEYS: ReadonlyArray<ResourceKey> = Record.keys(SCOPES_BY_RESOURCE);
const ALL_RESOURCES: ReadonlyArray<RequestedResource> = ALL_RESOURCE_KEYS.map(resourceOf);

const OAuthErrorBody = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.String,
    error_description: Schema.OptionFromOptionalKey(Schema.String),
  }),
);

const runStartDeviceLive = (scopes: ReadonlyArray<string>) =>
  withLiveCloudflareDeviceAuth(() =>
    Effect.runPromise(
      Effect.provide(
        Effect.gen(() => startDevice({ scopes })),
        cloudflareHttpLayer(CLOUDFLARE),
      ),
    ),
  );

describe.skipIf(!RUN_LIVE)("live Cloudflare OAuth device-auth contract", () => {
  test.each(ALL_RESOURCE_KEYS)(
    "POST /oauth2/device/auth accepts the scopes for %s",
    async (resourceKey) => {
      const {
        request: { scopes },
      } = credentialFor({ requested: [resourceOf(resourceKey)] });
      const grant = await runStartDeviceLive(scopes);

      expect(grant.deviceCode.length).toBeGreaterThan(0);
      expect(grant.userCode.length).toBeGreaterThan(0);
      expect(new URL(grant.verificationUrl).origin).toBe(CLOUDFLARE.auth);
      expect(Option.isSome(grant.maybeVerificationUrlComplete)).toBe(true);
      expect(grant.expiresAt).toBeGreaterThan(Date.now());
      expect(grant.intervalMs).toBeGreaterThanOrEqual(1000);
    },
    15_000,
  );

  test("POST /oauth2/device/auth accepts the combined scope set across all resource types", async () => {
    const {
      request: { scopes },
    } = credentialFor({ requested: ALL_RESOURCES });
    const grant = await runStartDeviceLive(scopes);

    expect(grant.deviceCode.length).toBeGreaterThan(0);
    expect(new URL(grant.verificationUrl).origin).toBe(CLOUDFLARE.auth);
    expect(grant.expiresAt).toBeGreaterThan(Date.now());
  }, 15_000);

  test("POST /oauth2/device/auth rejects an invalid scope such as pages.write with HTTP 400 invalid_scope", async () => {
    const answer = await withLiveCloudflareDeviceAuth(() =>
      Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const http = yield* CloudflareHttp;
            return yield* http.deviceAuthorization(`account:read pages.write ${REFRESH_SCOPE}`);
          }),
          cloudflareHttpLayer(CLOUDFLARE),
        ),
      ),
    );

    expect(answer.status).toBe(400);
    const parsed = Schema.decodeUnknownSync(OAuthErrorBody)(answer.text);
    expect(parsed.error).toBe("invalid_scope");
  }, 15_000);
});
