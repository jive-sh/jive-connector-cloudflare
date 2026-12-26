import type { Effect } from "effect";
import { issueAccountToken, LASTING_ID } from "./accountToken";
import type { Deployment } from "./deployments";
import { failure, type CloudflareFailure } from "./failure";
import type { CloudflareHttp, CloudflareToken } from "./http/interface";

/**
 * The API token a deploy job gets: Workers Scripts Write and D1 Write on the connection's one account, until a deadline
 * minutes away. Cloudflare's account-token policies select an account, not one Worker or one database, so the token can
 * change every Worker and D1 database on it; the grant decides which deployment the job is let near, and the short
 * deadline bounds the rest.
 */

const ACCOUNT_SCOPE = "com.cloudflare.api.account";
export const DEPLOY_TOKEN_MS = 5 * 60_000;

export interface DeployToken {
  readonly value: string;
  readonly expiresAt: number;
}

/** Makes the deploy job's token for `deployment`, which must be on the connection's account. */
export function* issueDeployToken({
  token,
  deployment,
  now,
}: {
  readonly token: CloudflareToken;
  readonly deployment: Deployment;
  readonly now: number;
}): Effect.fn.Return<DeployToken, CloudflareFailure, CloudflareHttp> {
  const doing = "making the deploy job's Cloudflare token";
  if (!LASTING_ID.test(token.accountId) || deployment.accountId !== token.accountId) {
    return yield* failure(`${doing}: the deployment isn't on the connection's account`);
  }
  const { value, expiresAt } = yield* issueAccountToken({
    token,
    name: `Jive deploy of ${deployment.name}`,
    permissionGroups: ["Workers Scripts Write", "D1 Write"],
    groupScope: ACCOUNT_SCOPE,
    resource: `${ACCOUNT_SCOPE}.${token.accountId}`,
    lifetimeMs: DEPLOY_TOKEN_MS,
    now,
    doing,
  });
  return { value, expiresAt };
}
