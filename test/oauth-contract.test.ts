import { getAuthUrlFromEnv } from "@cloudflare/workers-auth";
import { CF_CLI, DefaultScopeKeys, getClientIdFromEnv, validateScopeKeys, type Scope } from "@cloudflare/workers-auth/cf";
import { describe, expect, test } from "bun:test";
import { Option, Record, Schema } from "effect";
import { CLOUDFLARE } from "../src/component/cloudflare/http/impl";
import { credentialFor, type RequestedResource } from "../src/credential";
import {
  AUTH_PATHS,
  BUCKET_WRITE_SCOPE,
  DEVICE_GRANT,
  DOMAIN_HOST_SCOPES,
  OAUTH_CLIENT_ID,
  PROVISIONING_SCOPE,
  REFRESH_SCOPE,
  SCOPES_BY_RESOURCE,
  WORKERS_ROUTES_WRITE_SCOPE,
  type ResourceKey,
} from "../src/oauth-app";
import { CLIENT_ID, FakeCloudflare, SIGN_IN_SCOPES } from "./fake-cloudflare";

/**
 * Offline contract verification of this connector's OAuth client ID, auth origin, paths and scopes against Cloudflare's
 * published `@cloudflare/workers-auth/cf` catalog. Catches scope typos (such as `pages.write` instead of `pages:write`)
 * and upstream catalog drift deterministically in milliseconds without hitting the network.
 */

type ResourceScope = (typeof SCOPES_BY_RESOURCE)[ResourceKey][number];
type ConnectorScope = ResourceScope | typeof PROVISIONING_SCOPE | typeof BUCKET_WRITE_SCOPE | typeof WORKERS_ROUTES_WRITE_SCOPE;

/** Compile-time proof that every literal scope in `src/oauth-app.ts` belongs to `@cloudflare/workers-auth/cf`'s grantable `Scope` union. */
const asPublishedCfScope = (scope: ConnectorScope): Scope => scope;

const PUBLISHED_CF_SCOPE_SET: ReadonlySet<string> = new Set<string>(DefaultScopeKeys);

const withUnsetEnv = <A>(names: ReadonlyArray<string>, run: () => A): A => {
  const saved = names.map((name) => ({ name, maybeValue: Option.fromUndefinedOr(process.env[name]) }));
  for (const name of names) delete process.env[name];
  try {
    return run();
  } finally {
    for (const { name, maybeValue } of saved) {
      for (const value of Option.toArray(maybeValue)) process.env[name] = value;
    }
  }
};

const resourceOf = (key: ResourceKey): RequestedResource => {
  const [provider = "", resourceType = ""] = key.split("/");
  return { provider, resourceType };
};

const ALL_RESOURCE_KEYS: ReadonlyArray<ResourceKey> = Record.keys(SCOPES_BY_RESOURCE);
const ALL_RESOURCES: ReadonlyArray<RequestedResource> = ALL_RESOURCE_KEYS.map(resourceOf);

const OAuthError = Schema.Struct({ error: Schema.String });

describe("Cloudflare OAuth upstream contract (@cloudflare/workers-auth/cf)", () => {
  test("OAUTH_CLIENT_ID, auth origin, grant type, and paths match Cloudflare's published cf CLI", () => {
    const publishedClientId = withUnsetEnv(["CLOUDFLARE_CLIENT_ID"], () => getClientIdFromEnv());
    const cliClientId = withUnsetEnv(["CLOUDFLARE_CLIENT_ID"], () => (typeof CF_CLI.clientId === "function" ? CF_CLI.clientId() : CF_CLI.clientId));
    const publishedAuthOrigin = withUnsetEnv(["WRANGLER_AUTH_DOMAIN", "WRANGLER_API_ENVIRONMENT"], () => new URL(getAuthUrlFromEnv()).origin);

    expect(OAUTH_CLIENT_ID).toBe(publishedClientId);
    expect(OAUTH_CLIENT_ID).toBe(cliClientId);
    expect(CLIENT_ID).toBe(publishedClientId);
    expect(CLOUDFLARE.auth).toBe(publishedAuthOrigin);
    expect(REFRESH_SCOPE).toBe("offline_access");
    expect(DEVICE_GRANT).toBe("urn:ietf:params:oauth:grant-type:device_code");
    expect(AUTH_PATHS).toEqual({
      device: "/oauth2/device/auth",
      token: "/oauth2/token",
      revoke: "/oauth2/revoke",
    });
  });

  test("every scope across all resource types, constants, and legacy imports is in Cloudflare's published grantable cf catalog", () => {
    expect(PUBLISHED_CF_SCOPE_SET.size).toBeGreaterThan(0);

    for (const key of ALL_RESOURCE_KEYS) {
      const scopes = SCOPES_BY_RESOURCE[key];
      for (const scope of scopes) {
        expect(asPublishedCfScope(scope)).toBe(scope);
        expect(validateScopeKeys([scope])).toBe(true);
        expect(PUBLISHED_CF_SCOPE_SET.has(scope)).toBe(true);
      }
      const {
        request: { scopes: requestedScopes },
      } = credentialFor({ requested: [resourceOf(key)] });
      expect(requestedScopes.length).toBeGreaterThan(0);
      expect(validateScopeKeys([...requestedScopes])).toBe(true);
      for (const scope of requestedScopes) expect(PUBLISHED_CF_SCOPE_SET.has(scope)).toBe(true);
    }

    for (const scope of [PROVISIONING_SCOPE, BUCKET_WRITE_SCOPE, WORKERS_ROUTES_WRITE_SCOPE] as const) {
      expect(asPublishedCfScope(scope)).toBe(scope);
      expect(validateScopeKeys([scope])).toBe(true);
      expect(PUBLISHED_CF_SCOPE_SET.has(scope)).toBe(true);
    }

    expect(validateScopeKeys([...DOMAIN_HOST_SCOPES])).toBe(true);
    for (const scope of DOMAIN_HOST_SCOPES) expect(PUBLISHED_CF_SCOPE_SET.has(scope)).toBe(true);

    const combined = credentialFor({ requested: ALL_RESOURCES }).request.scopes;
    expect(combined).toEqual(SIGN_IN_SCOPES);
    expect(validateScopeKeys([...combined])).toBe(true);
    for (const scope of combined) expect(PUBLISHED_CF_SCOPE_SET.has(scope)).toBe(true);
  });

  test("the upstream catalog validator rejects known invalid and ungrantable scopes", () => {
    for (const invalid of ["pages.write", "email_routing:read", "email_sending:read", "not:a:real:scope"]) {
      expect(validateScopeKeys([invalid])).toBe(false);
      expect(PUBLISHED_CF_SCOPE_SET.has(invalid)).toBe(false);
    }
  });

  test("FakeCloudflare rejects unlisted or ungrantable scopes on POST /oauth2/device/auth even when expectedDeviceScope names them", async () => {
    const fake = new FakeCloudflare();
    try {
      const postDevice = (body: Readonly<Record<string, string>>) =>
        fetch(`${fake.address}${AUTH_PATHS.device}`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams(body).toString(),
        });

      for (const badScope of ["account:read pages.write offline_access", "email_routing:read offline_access", "offline_access", ""]) {
        fake.expectedDeviceScope = badScope;
        const response = await postDevice({ client_id: OAUTH_CLIENT_ID, scope: badScope });
        expect(response.status).toBe(400);
        expect(Schema.decodeUnknownSync(OAuthError)(await response.json())).toEqual({ error: "invalid_scope" });
      }

      const validScope = "account:read pages:write offline_access";
      fake.expectedDeviceScope = validScope;
      const valid = await postDevice({ client_id: OAUTH_CLIENT_ID, scope: validScope });
      expect(valid.status).toBe(200);

      const wrongClient = await postDevice({ client_id: "00000000-0000-0000-0000-000000000000", scope: validScope });
      expect(wrongClient.status).toBe(400);
      expect(Schema.decodeUnknownSync(OAuthError)(await wrongClient.json())).toEqual({ error: "invalid_client" });
    } finally {
      await fake.stop();
    }
  });

  test("offline test isolation blocks live requests to Cloudflare by default", async () => {
    await expect(
      fetch(`${CLOUDFLARE.auth}${AUTH_PATHS.device}`, {
        method: "POST",
        body: new URLSearchParams({ client_id: OAUTH_CLIENT_ID, scope: "account:read offline_access" }).toString(),
      }),
    ).rejects.toThrow("which isn't this machine");
  });
});
