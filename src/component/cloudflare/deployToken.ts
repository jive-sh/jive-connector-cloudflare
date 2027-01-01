import { Option, type Effect } from "effect";
import { WORKERS_ROUTES_WRITE_SCOPE } from "../../oauth-app";
import { issueAccountTokenPolicies, LASTING_ID, type AccountTokenPolicyRequest } from "./accountToken";
import type { Deployment } from "./deployments";
import { failure, type CloudflareFailure } from "./failure";
import type { CloudflareHttp, CloudflareToken } from "./http/interface";

/**
 * The API token a deploy job gets: Workers Scripts Write and D1 Write on the connection's one account, plus Workers
 * Routes Write on the account's zones (or explicit zone IDs when provided) when the sign-in holds
 * `workers-routes.write`, until a deadline minutes away. Cloudflare's account-token policies select an account, not one
 * Worker or one database, so the token can change every Worker and D1 database on it; the grant decides which
 * deployment the job is let near, and the short deadline bounds the rest.
 */

const ACCOUNT_SCOPE = "com.cloudflare.api.account";
const ZONE_SCOPE = "com.cloudflare.api.account.zone";
export const DEPLOY_TOKEN_MS = 5 * 60_000;

export interface DeployToken {
  readonly value: string;
  readonly expiresAt: number;
}

function* zoneResources({
  accountId,
  maybeZoneIds,
  doing,
}: {
  readonly accountId: string;
  readonly maybeZoneIds: Option.Option<ReadonlyArray<string>>;
  readonly doing: string;
}): Effect.fn.Return<Readonly<Record<string, unknown>>, CloudflareFailure> {
  if (Option.isNone(maybeZoneIds)) {
    return { [`${ACCOUNT_SCOPE}.${accountId}`]: { [`${ZONE_SCOPE}.*`]: "*" } };
  }
  const zoneIds = maybeZoneIds.value;
  if (zoneIds.length === 0 || !zoneIds.every((id) => LASTING_ID.test(id))) {
    return yield* failure(`${doing}: Cloudflare zone ids must be non-empty 32-hex ids`);
  }
  return Object.fromEntries(zoneIds.map((id) => [`${ZONE_SCOPE}.${id}`, "*"]));
}

/** Makes the deploy job's token for `deployment`, which must be on the connection's account. */
export function* issueDeployToken({
  token,
  deployment,
  scopes,
  maybeZoneIds,
  now,
}: {
  readonly token: CloudflareToken;
  readonly deployment: Deployment;
  readonly scopes: ReadonlyArray<string>;
  readonly maybeZoneIds: Option.Option<ReadonlyArray<string>>;
  readonly now: number;
}): Effect.fn.Return<DeployToken, CloudflareFailure, CloudflareHttp> {
  const doing = "making the deploy job's Cloudflare token";
  if (!LASTING_ID.test(token.accountId) || deployment.accountId !== token.accountId) {
    return yield* failure(`${doing}: the deployment isn't on the connection's account`);
  }
  const policies: Array<AccountTokenPolicyRequest> = [
    {
      permissionGroups: ["Workers Scripts Write", "D1 Write"],
      groupScope: ACCOUNT_SCOPE,
      resources: { [`${ACCOUNT_SCOPE}.${token.accountId}`]: "*" },
    },
  ];
  if (scopes.includes(WORKERS_ROUTES_WRITE_SCOPE)) {
    policies.push({
      permissionGroups: ["Workers Routes Write"],
      groupScope: ZONE_SCOPE,
      resources: yield* zoneResources({ accountId: token.accountId, maybeZoneIds, doing }),
    });
  }
  const { value, expiresAt } = yield* issueAccountTokenPolicies({
    token,
    name: `Jive deploy of ${deployment.name}`,
    policies,
    lifetimeMs: DEPLOY_TOKEN_MS,
    now,
    doing,
  });
  return { value, expiresAt };
}
