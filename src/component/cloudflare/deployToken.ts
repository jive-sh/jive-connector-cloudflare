import { Effect, Option, Record, Schema, pipe } from "effect";
import { bodyOf } from "./answers";
import { failure, type CloudflareFailure } from "./failure";
import { CloudflareHttp, USUAL_REQUEST, type CloudflareToken } from "./http/interface";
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

const Envelope = <A extends Schema.ConstraintDecoder<unknown>>(result: A) =>
  Schema.fromJsonString(
    Schema.Struct({
      success: Schema.Boolean,
      result: Schema.OptionFromOptionalKey(result),
    }),
  );

const Groups = Envelope(Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, scopes: Schema.Array(Schema.String) })));
const Policy = Schema.Struct({
  effect: Schema.String,
  permission_groups: Schema.Array(Schema.Struct({ id: Schema.String })),
  resources: Schema.Record(Schema.String, Schema.Unknown),
});
const Stored = Envelope(
  Schema.Struct({
    id: Schema.String,
    expires_on: Schema.OptionFromOptionalKey(Schema.String),
    policies: Schema.OptionFromOptionalKey(Schema.Array(Policy)),
  }),
);
const Created = Envelope(Schema.Struct({ id: Schema.String, value: Schema.OptionFromOptionalKey(Schema.String) }));

export interface DeployToken {
  readonly value: string;
  readonly expiresAt: number;
}

const sameIds = (actual: ReadonlyArray<string>, expected: ReadonlyArray<string>): boolean =>
  actual.length === expected.length && expected.every((id) => actual.includes(id));

function* call<S extends Schema.ConstraintDecoder<unknown>>({
  token,
  method,
  path,
  maybeBody,
  schema,
  doing,
}: {
  readonly token: CloudflareToken;
  readonly method: "GET" | "POST" | "DELETE";
  readonly path: ReadonlyArray<string>;
  readonly maybeBody: Option.Option<Readonly<Record<string, unknown>>>;
  readonly schema: S;
  readonly doing: string;
}): Effect.fn.Return<S["Type"], CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const answer = yield* http.api({ ...USUAL_REQUEST, token, method, path: ["accounts", token.accountId, "tokens", ...path], maybeBody });
  return yield* bodyOf({ schema, answer, doing });
}

function* permissionGroupIds(token: CloudflareToken): Effect.fn.Return<ReadonlyArray<string>, CloudflareFailure, CloudflareHttp> {
  const doing = "reading Cloudflare's permission groups";
  const body = yield* call({ token, method: "GET", path: ["permission_groups"], maybeBody: Option.none(), schema: Groups, doing });
  const groups = Option.getOrElse(body.result, () => []);
  const ids: Array<string> = [];
  for (const name of PERMISSION_GROUPS) {
    const matching = groups.filter((group) => group.name === name && group.scopes.includes(ACCOUNT_SCOPE)).map(({ id }) => id);
    if (matching.length !== 1 || !matching.every((id) => LASTING_ID.test(id))) {
      return yield* failure(`${doing}: Cloudflare has no single account permission group "${name}"`);
    }
    ids.push(...matching);
  }
  return ids;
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
  const groupIds = yield* permissionGroupIds(token);
  const deadline = now + DEPLOY_TOKEN_MS;
  const resource = `${ACCOUNT_SCOPE}.${token.accountId}`;
  const created = yield* call({
    token,
    method: "POST",
    path: [],
    schema: Created,
    doing,
    maybeBody: Option.some({
      name: `Jive deploy of ${deployment.name}`,
      expires_on: new Date(deadline).toISOString().replace(/\.\d{3}Z$/, "Z"),
      policies: [{ effect: "allow", permission_groups: groupIds.map((id) => ({ id })), resources: { [resource]: "*" } }],
    }),
  });
  const maybeMade = Option.filter(created.result, ({ id }) => created.success && LASTING_ID.test(id));
  if (Option.isNone(maybeMade)) return yield* failure(`${doing}: Cloudflare returned no token id`);
  const made = maybeMade.value;
  const isAsked = (policy: (typeof Policy)["Type"]): boolean =>
    policy.effect === "allow" &&
    Object.keys(policy.resources).length === 1 &&
    Option.contains(Record.get(policy.resources, resource), "*") &&
    sameIds(
      policy.permission_groups.map(({ id }) => id),
      groupIds,
    );
  const verified = pipe(
    Effect.gen(function* () {
      // The details endpoint answers the stored policy, never the token's value.
      const stored = yield* call({ token, method: "GET", path: [made.id], maybeBody: Option.none(), schema: Stored, doing });
      const maybeSaved = Option.filter(
        stored.result,
        ({ id, policies }) => id === made.id && Option.exists(policies, (kept) => kept.length === 1 && kept.every(isAsked)),
      );
      const maybeExpiresAt = pipe(
        maybeSaved,
        Option.flatMap(({ expires_on }) => expires_on),
        Option.map(Date.parse),
        // A text that is no date parses as NaN, which is neither.
        Option.filter((expiresAt) => expiresAt > now && expiresAt <= deadline),
      );
      const maybeIssued = Option.all({ value: Option.filter(made.value, (value) => value !== ""), expiresAt: maybeExpiresAt });
      if (Option.isNone(maybeIssued)) return yield* failure(`${doing}: Cloudflare stored a different policy or expiry`);
      return maybeIssued.value;
    }),
    Effect.tapError(() =>
      Effect.ignore(
        Effect.gen(() =>
          call({
            token,
            method: "DELETE",
            path: [made.id],
            maybeBody: Option.none(),
            schema: Envelope(Schema.Unknown),
            doing: "deleting an unverified deploy token",
          }),
        ),
      ),
    ),
  );
  return yield* verified;
}
