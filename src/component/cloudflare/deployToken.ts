import { Effect, Schema, pipe } from "effect";
import { decoded, succeeded, unexpected } from "./answers";
import { CloudflareFailure } from "./failure";
import { CloudflareHttp, type CloudflareToken } from "./http/interface";
import type { Deployment } from "./deployments";

/**
 * The API token a deploy job gets: Workers Scripts Write and D1 Write on the connection's one account, until a deadline
 * minutes away. Cloudflare's account-token policies select an account, not one Worker or one database, so the token can
 * change every Worker and D1 database on it; the grant decides which deployment the job is let near, and the short
 * deadline bounds the rest. The stored policy and expiry are read back before the value is handed out, and a token whose
 * readback differs is deleted.
 * https://developers.cloudflare.com/api/resources/accounts/subresources/tokens/methods/create/
 * https://developers.cloudflare.com/api/resources/accounts/subresources/tokens/subresources/permission_groups/methods/list/
 */

const PERMISSION_GROUPS = ["Workers Scripts Write", "D1 Write"] as const;
const ACCOUNT_SCOPE = "com.cloudflare.api.account";
const LASTING_ID = /^[a-f0-9]{32}$/;
export const DEPLOY_TOKEN_MS = 5 * 60_000;

const Envelope = <A extends Schema.ConstraintDecoder<unknown>>(result: A) => Schema.fromJsonString(Schema.Struct({
  success: Schema.Boolean,
  result: Schema.optionalKey(result),
}));

const Groups = Envelope(Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, scopes: Schema.Array(Schema.String) })));
const Policy = Schema.Struct({
  effect: Schema.String,
  permission_groups: Schema.Array(Schema.Struct({ id: Schema.String })),
  resources: Schema.Record(Schema.String, Schema.Unknown),
});
const Stored = Envelope(Schema.Struct({
  id: Schema.String,
  expires_on: Schema.optionalKey(Schema.String),
  policies: Schema.optionalKey(Schema.Array(Policy)),
}));
const Created = Envelope(Schema.Struct({ id: Schema.String, value: Schema.optionalKey(Schema.String) }));

export interface DeployToken {
  readonly value: string;
  readonly expiresAt: number;
}

const sameIds = (actual: ReadonlyArray<string>, expected: ReadonlyArray<string>): boolean =>
  actual.length === expected.length && expected.every((id) => actual.includes(id));

function* call<S extends Schema.ConstraintDecoder<unknown>>({ token, method, path, body, schema, doing }: {
  readonly token: CloudflareToken;
  readonly method: "GET" | "POST" | "DELETE";
  readonly path: ReadonlyArray<string>;
  readonly body?: Readonly<Record<string, unknown>>;
  readonly schema: S;
  readonly doing: string;
}): Effect.fn.Return<S["Type"], CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const answer = yield* http.api({ token, method, path: ["accounts", token.accountId, "tokens", ...path], ...(body === undefined ? {} : { body }) });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  return yield* decoded({ schema, answer, doing });
}

function* permissionGroupIds(token: CloudflareToken): Effect.fn.Return<ReadonlyArray<string>, CloudflareFailure, CloudflareHttp> {
  const doing = "reading Cloudflare's permission groups";
  const body = yield* call({ token, method: "GET", path: ["permission_groups"], schema: Groups, doing });
  const groups = body.result ?? [];
  const ids: Array<string> = [];
  for (const name of PERMISSION_GROUPS) {
    const matching = groups.filter((group) => group.name === name && group.scopes.includes(ACCOUNT_SCOPE));
    const only = matching[0];
    if (matching.length !== 1 || only === undefined || !LASTING_ID.test(only.id)) {
      return yield* new CloudflareFailure({ message: `${doing}: Cloudflare has no single account permission group "${name}"` });
    }
    ids.push(only.id);
  }
  return ids;
}

/** Makes the deploy job's token for `deployment`, which must be on the connection's account. */
export function* issueDeployToken({ token, deployment, now }: {
  readonly token: CloudflareToken;
  readonly deployment: Deployment;
  readonly now: number;
}): Effect.fn.Return<DeployToken, CloudflareFailure, CloudflareHttp> {
  const doing = "making the deploy job's Cloudflare token";
  if (!LASTING_ID.test(token.accountId) || deployment.accountId !== token.accountId) {
    return yield* new CloudflareFailure({ message: `${doing}: the deployment isn't on the connection's account` });
  }
  const groupIds = yield* permissionGroupIds(token);
  const deadline = now + DEPLOY_TOKEN_MS;
  const resource = `${ACCOUNT_SCOPE}.${token.accountId}`;
  const created = yield* call({
    token, method: "POST", path: [], schema: Created, doing,
    body: {
      name: `Jive deploy of ${deployment.name}`,
      expires_on: new Date(deadline).toISOString().replace(/\.\d{3}Z$/, "Z"),
      policies: [{ effect: "allow", permission_groups: groupIds.map((id) => ({ id })), resources: { [resource]: "*" } }],
    },
  });
  const made = created.result;
  if (!created.success || made === undefined || !LASTING_ID.test(made.id)) return yield* new CloudflareFailure({ message: `${doing}: Cloudflare returned no token id` });
  const verified = pipe(
    Effect.gen(function* () {
      // The details endpoint answers the stored policy, never the token's value.
      const stored = yield* call({ token, method: "GET", path: [made.id], schema: Stored, doing });
      const saved = stored.result;
      const expiresAt = Date.parse(saved?.expires_on ?? "");
      const policy = saved?.policies?.[0];
      if (saved?.id !== made.id || made.value === undefined || made.value === "" || !Number.isFinite(expiresAt)
        || expiresAt <= now || expiresAt > deadline || saved.policies?.length !== 1 || policy === undefined
        || policy.effect !== "allow" || Object.keys(policy.resources).length !== 1 || policy.resources[resource] !== "*"
        || !sameIds(policy.permission_groups.map(({ id }) => id), groupIds)) {
        return yield* new CloudflareFailure({ message: `${doing}: Cloudflare stored a different policy or expiry` });
      }
      return { value: made.value, expiresAt };
    }),
    Effect.tapError(() => Effect.ignore(Effect.gen(() => call({ token, method: "DELETE", path: [made.id], schema: Envelope(Schema.Unknown), doing: "deleting an unverified deploy token" })))),
  );
  return yield* verified;
}
