import { Effect, Option, Record, Schema, pipe } from "effect";
import { bodyOf } from "./answers";
import { failure, type CloudflareFailure } from "./failure";
import { CloudflareHttp, USUAL_REQUEST, type CloudflareToken } from "./http/interface";

/**
 * A Cloudflare API token on the connection's one account, made for one job until a deadline minutes away, with exactly
 * the permission groups and resource asked for. The stored policy and expiry are read back before the value is handed
 * out, and a token whose readback differs is deleted.
 * https://developers.cloudflare.com/api/resources/accounts/subresources/tokens/methods/create/
 * https://developers.cloudflare.com/api/resources/accounts/subresources/tokens/subresources/permission_groups/methods/list/
 */

export const LASTING_ID = /^[a-f0-9]{32}$/;

const Envelope = <A extends Schema.ConstraintDecoder<unknown>>(result: A) =>
  Schema.fromJsonString(
    Schema.Struct({
      success: Schema.Boolean,
      result: Schema.OptionFromOptionalKey(result),
    }),
  );

const Groups = Envelope(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      scopes: Schema.Array(Schema.String),
      is_selectable: Schema.OptionFromOptionalKey(Schema.Boolean),
    }),
  ),
);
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

export interface AccountTokenRequest {
  readonly token: CloudflareToken;
  /** How the token is listed on the account. */
  readonly name: string;
  readonly permissionGroups: ReadonlyArray<string>;
  /** What the groups apply to, as Cloudflare scopes them: `com.cloudflare.api.account` or `com.cloudflare.edge.r2.bucket`. */
  readonly groupScope: string;
  /** The one resource the policy names, which gets every permission of the groups. */
  readonly resource: string;
  readonly lifetimeMs: number;
  readonly now: number;
  /** What the failures say was being done. */
  readonly doing: string;
}

export interface AccountToken {
  readonly id: string;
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

function* permissionGroupIds({
  token,
  permissionGroups,
  groupScope,
  doing,
}: AccountTokenRequest): Effect.fn.Return<ReadonlyArray<string>, CloudflareFailure, CloudflareHttp> {
  const reading = `${doing}: reading Cloudflare's permission groups`;
  const body = yield* call({ token, method: "GET", path: ["permission_groups"], maybeBody: Option.none(), schema: Groups, doing: reading });
  const groups = Option.getOrElse(body.result, () => []);
  const ids: Array<string> = [];
  for (const name of permissionGroups) {
    const matching = groups.filter((group) => group.name === name && group.scopes.includes(groupScope));
    if (matching.length !== 1 || !matching.every(({ id }) => LASTING_ID.test(id))) {
      return yield* failure(`${reading}: Cloudflare has no single permission group "${name}" for ${groupScope}`);
    }
    // Cloudflare's own word on whether this sign-in may give a token the group.
    if (matching.some(({ is_selectable }) => Option.contains(is_selectable, false))) {
      return yield* failure(`${doing}: Cloudflare doesn't let this sign-in give a token the permission "${name}"`);
    }
    ids.push(...matching.map(({ id }) => id));
  }
  return ids;
}

/** Deletes a token this connector made. One that is already gone is fine. */
export function* deleteAccountToken({
  token,
  id,
  doing,
}: {
  readonly token: CloudflareToken;
  readonly id: string;
  readonly doing: string;
}): Effect.fn.Return<void, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const answer = yield* http.api({ ...USUAL_REQUEST, token, method: "DELETE", path: ["accounts", token.accountId, "tokens", id] });
  if (answer.status !== 404) yield* bodyOf({ schema: Envelope(Schema.Unknown), answer, doing });
}

export function* issueAccountToken(request: AccountTokenRequest): Effect.fn.Return<AccountToken, CloudflareFailure, CloudflareHttp> {
  const { token, name, resource, lifetimeMs, now, doing } = request;
  if (!LASTING_ID.test(token.accountId)) return yield* failure(`${doing}: the connection has no valid Cloudflare account`);
  const groupIds = yield* permissionGroupIds(request);
  const deadline = now + lifetimeMs;
  const created = yield* call({
    token,
    method: "POST",
    path: [],
    schema: Created,
    doing,
    maybeBody: Option.some({
      name,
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
      return { id: made.id, ...maybeIssued.value };
    }),
    Effect.tapError(() => Effect.ignore(Effect.gen(() => deleteAccountToken({ token, id: made.id, doing: "deleting an unverified token" })))),
  );
  return yield* verified;
}
