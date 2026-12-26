import { Array as Arr, Effect, HashMap, Option, Schema, String as Str, pipe } from "effect";
import { DEVICE_GRANT, DOMAIN_HOST_SCOPES, PROVISIONING_SCOPE, REFRESH_SCOPE, SCOPES_BY_RESOURCE } from "../../oauth-app";
import { bodyOf, decoded, enveloped, succeeded, unexpected } from "./answers";
import { CloudflareFailure, failure, refusal, refusedAs, type RefusalCode } from "./failure";
import { CloudflareHttp, USUAL_REQUEST, type CloudflareToken } from "./http/interface";

/**
 * Exchanges what the `cf` CLI's sign-in brought, renews the sealed credential, and ends this sign-in, each the way
 * @cloudflare/workers-auth 0.19.2 does it:
 * https://github.com/cloudflare/workers-sdk/blob/b1e0183c6755fc52e9a09739ddf768d582cd4e99/packages/workers-auth/src/token-exchange.ts
 * https://github.com/cloudflare/workers-sdk/blob/b1e0183c6755fc52e9a09739ddf768d582cd4e99/packages/workers-auth/src/device-flow.ts
 */

export interface Credential {
  readonly blob: string;
  readonly maybeExpiresAt: Option.Option<number>;
  readonly refreshable: boolean;
}

/** The device code `deviceSignIn.poll` brings. The connector derives the scopes from the checked resource types. */
const ConnectBlob = Schema.fromJsonString(Schema.Struct({ deviceCode: Schema.String }));

/** RFC 8628 §3.2. */
const DeviceAuthorization = Schema.fromJsonString(
  Schema.Struct({
    device_code: Schema.String,
    user_code: Schema.String,
    verification_uri: Schema.String,
    verification_uri_complete: Schema.OptionFromOptionalKey(Schema.String),
    expires_in: Schema.Number,
    interval: Schema.OptionFromOptionalKey(Schema.Number),
  }),
);

/** The sealed text. Organizations hold these bytes, so its keys, their order and a null refresh token stay as they are. */
const StoredToken = Schema.fromJsonString(
  Schema.Struct({
    accessToken: Schema.String,
    refreshToken: Schema.OptionFromNullOr(Schema.String),
    accountId: Schema.String,
    accountName: Schema.String,
    // A sign-in jive-connector-domain-host-cloudflare made names no scopes; it holds that connector's.
    scopes: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
  }),
);
const encodeToken = Schema.encodeSync(StoredToken);

/** RFC 6749 §5.1 and §5.2. Cloudflare answers a pending device sign-in with `error` and HTTP 400. */
const TokenAnswer = Schema.fromJsonString(
  Schema.Struct({
    access_token: Schema.OptionFromOptionalKey(Schema.String),
    token_type: Schema.OptionFromOptionalKey(Schema.String),
    expires_in: Schema.OptionFromOptionalKey(Schema.Number),
    refresh_token: Schema.OptionFromOptionalKey(Schema.String),
    scope: Schema.OptionFromOptionalKey(Schema.String),
    error: Schema.OptionFromOptionalKey(Schema.String),
  }),
);

const Account = Schema.Struct({ id: Schema.String, name: Schema.String });
const Accounts = enveloped({
  result: Schema.Array(Account),
  info: Schema.Struct({ page: Schema.OptionFromOptionalKey(Schema.Number), total_pages: Schema.OptionFromOptionalKey(Schema.Number) }),
});

/** RFC 8628 §3.5's errors while the person hasn't finished, as this connector's refusals. */
const DEVICE_ERRORS = HashMap.make<ReadonlyArray<[string, "pending" | "slowDown" | "denied" | "expired"]>>(
  ["authorization_pending", "pending"],
  ["slow_down", "slowDown"],
  ["access_denied", "denied"],
  ["expired_token", "expired"],
);

/** RFC 8628 §3.5: five seconds when the server names no interval. */
const DEVICE_INTERVAL_SECONDS = 5;
const LONGEST_DEVICE_SECONDS = 1800;
const DEVICE_CODE = /^[\x21-\x7e]{1,1024}$/;
const USER_CODE = /^[A-Za-z0-9-]{1,32}$/;

const EMPTY: CloudflareToken = { accessToken: "", maybeRefreshToken: Option.none(), accountId: "", accountName: "", scopes: [] };
const ACCOUNT_ID = /^[a-f0-9]{32}$/;
const KNOWN_SCOPES: ReadonlySet<string> = new Set(Object.values(SCOPES_BY_RESOURCE).flat());
const PER_PAGE = 50;
const MOST_PAGES = 40;

/**
 * The token Cloudflare's own calls carry, out of a sealed blob. A blob this connector didn't write holds none. A blob
 * without scopes was imported from jive-connector-domain-host-cloudflare, whose sign-ins all asked for the same ones.
 */
export const tokenOf = (blob: string): CloudflareToken =>
  pipe(
    Schema.decodeUnknownOption(StoredToken)(blob),
    Option.match({
      onNone: () => EMPTY,
      onSome: ({ refreshToken: maybeRefreshToken, scopes: maybeScopes, ...stored }) => ({
        ...stored,
        maybeRefreshToken,
        scopes: Option.getOrElse(maybeScopes, () => DOMAIN_HOST_SCOPES),
      }),
    }),
  );

/** The refresh token Cloudflare can be sent. An empty text is none. */
const usableRefreshToken = ({ maybeRefreshToken }: CloudflareToken): Option.Option<string> => Option.filter(maybeRefreshToken, Str.isNonEmpty);

/** Every secret in the token. Never an empty text, which every answer would hold. */
export const secretsOf = (token: CloudflareToken): ReadonlyArray<string> =>
  [token.accessToken, ...Option.toArray(token.maybeRefreshToken)].filter(Str.isNonEmpty);

/**
 * Ends this sign-in at Cloudflare: its refresh token, as `cf auth logout` revokes, or its access token when it has none.
 * RFC 7009 §2.2 answers 200 for a token already revoked, so one already ended is fine.
 * https://github.com/cloudflare/workers-sdk/blob/b1e0183c6755fc52e9a09739ddf768d582cd4e99/packages/workers-auth/src/flow.ts#L470-L476
 */
export function* endToken(token: CloudflareToken): Effect.fn.Return<void, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const answer = yield* http.revoke(
    Option.match(usableRefreshToken(token), {
      onNone: () => ({ token: token.accessToken, hint: "access_token" as const }),
      onSome: (refreshToken) => ({ token: refreshToken, hint: "refresh_token" as const }),
    }),
  );
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: "ending the Cloudflare sign-in" });
}

const grantedScopes = (scope: string): ReadonlySet<string> => new Set(scope.split(" ").filter((name) => name !== "" && name !== REFRESH_SCOPE));

/** Why scopes Cloudflare named aren't exactly the ones asked for, or none when they are. */
const scopeRefusal = ({ scope, asked }: { readonly scope: string; readonly asked: ReadonlyArray<string> }): Option.Option<RefusalCode> => {
  const given = grantedScopes(scope);
  if (asked.includes(PROVISIONING_SCOPE) && !given.has(PROVISIONING_SCOPE)) return Option.some("provisioningMissing");
  return given.size === new Set(asked).size && asked.every((name) => given.has(name)) ? Option.none() : Option.some("scopesDiffer");
};

interface IssuedToken {
  readonly accessToken: string;
  readonly maybeRefreshToken: Option.Option<string>;
  readonly expiresAt: number;
}

/** Scopes a sign-in may ask for: at least one, each one a resource type of this connector needs. */
const isRequestable = (scopes: ReadonlyArray<string>): boolean => scopes.length > 0 && scopes.every((scope) => KNOWN_SCOPES.has(scope));

/** Asks the token endpoint, and keeps a token only when it has exactly the scopes asked for. */
function* askForToken({
  form,
  asked,
}: {
  readonly form:
    { readonly grant_type: typeof DEVICE_GRANT; readonly device_code: string } | { readonly grant_type: "refresh_token"; readonly refresh_token: string };
  readonly asked: ReadonlyArray<string>;
}): Effect.fn.Return<IssuedToken, CloudflareFailure, CloudflareHttp> {
  const isRenewal = form.grant_type === "refresh_token";
  const refused = isRenewal ? "refreshRefused" : "signInRefused";
  const doing = "signing in to Cloudflare";
  const http = yield* CloudflareHttp;
  // Measured before the request, so the expiry is never later than Cloudflare's.
  const askedAt = Date.now();
  const answer = yield* http.oauthToken(form);
  const body = yield* Effect.mapError(decoded({ schema: TokenAnswer, answer, doing }), refusedAs(succeeded(answer) ? "notTheShape" : refused));
  if (Option.isSome(body.error)) {
    const error = body.error.value;
    const maybeDevice = isRenewal ? Option.none() : HashMap.get(DEVICE_ERRORS, error);
    return yield* new CloudflareFailure({
      message: `${doing}: Cloudflare answered ${error}`,
      maybeCode: Option.some(Option.getOrElse(maybeDevice, () => refused)),
      signInExpired: isRenewal && error === "invalid_grant",
    });
  }
  if (!succeeded(answer)) return yield* refusedAs(refused)(unexpected({ answer, doing }));
  const isBearer = Option.getOrElse(body.token_type, () => "bearer").toLowerCase() === "bearer";
  const maybeToken = Option.all({
    accessToken: Option.filter(body.access_token, Str.isNonEmpty),
    seconds: Option.filter(body.expires_in, (seconds) => seconds > 0),
  });
  if (Option.isNone(maybeToken) || !isBearer) return yield* refusedAs("notTheShape")(failure(`${doing}: Cloudflare's answer isn't a token`));
  const { accessToken, seconds } = maybeToken.value;
  // RFC 6749 §5.1: an answer without `scope` granted what was asked.
  const maybeRefusal = Option.flatMap(body.scope, (scope) => scopeRefusal({ scope, asked }));
  if (Option.isSome(maybeRefusal)) {
    yield* Effect.ignore(Effect.gen(() => endToken({ ...EMPTY, accessToken, maybeRefreshToken: body.refresh_token })));
    return yield* refusal(maybeRefusal.value);
  }
  return { accessToken, maybeRefreshToken: body.refresh_token, expiresAt: askedAt + seconds * 1000 };
}

const credentialOf = ({ maybeRefreshToken, scopes, ...account }: CloudflareToken, expiresAt: number): Credential => ({
  blob: encodeToken({ ...account, refreshToken: maybeRefreshToken, scopes: Option.some(scopes) }),
  maybeExpiresAt: Option.some(expiresAt),
  refreshable: Option.isSome(maybeRefreshToken),
});

function* accountsOf(
  token: CloudflareToken,
): Effect.fn.Return<ReadonlyArray<{ readonly id: string; readonly name: string }>, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const doing = "connecting Cloudflare";
  const found: Array<{ readonly id: string; readonly name: string }> = [];
  for (let page = 1; page <= MOST_PAGES; page += 1) {
    const answer = yield* http.api({ ...USUAL_REQUEST, token, path: ["accounts"], query: { page: String(page), per_page: String(PER_PAGE) } });
    const body = yield* Effect.mapError(bodyOf({ schema: Accounts, answer, doing }), refusedAs(succeeded(answer) ? "notTheShape" : "cloudflareRefused"));
    const maybeAccounts = Option.filter(body.result, () => body.success);
    if (Option.isNone(maybeAccounts)) return yield* refusal("cloudflareRefused");
    found.push(...maybeAccounts.value);
    const maybeTotal = Option.flatMap(body.result_info, ({ total_pages }) => total_pages);
    if (Option.exists(maybeTotal, (total) => page >= total) || maybeAccounts.value.length < PER_PAGE) return found;
  }
  return yield* refusal("tooManyAccounts");
}

/** The one account the sign-in sees. A zone spec has only a name, so none or several are refused instead of guessed. */
function* accountOf(token: CloudflareToken): Effect.fn.Return<{ readonly id: string; readonly name: string }, CloudflareFailure, CloudflareHttp> {
  const accounts = yield* accountsOf(token);
  const maybeAccount = Option.filter(Arr.head(accounts), ({ id }) => ACCOUNT_ID.test(id));
  if (Option.isNone(maybeAccount)) return yield* refusal("noAccount");
  if (accounts.length !== 1) return yield* refusal("severalAccounts");
  return maybeAccount.value;
}

export function* exchange({
  blob,
  scopes,
}: {
  readonly blob: string;
  readonly scopes: ReadonlyArray<string>;
}): Effect.fn.Return<{ readonly credential: Credential; readonly account: { readonly id: string; readonly name: string } }, CloudflareFailure, CloudflareHttp> {
  const maybeBrought = Schema.decodeUnknownOption(ConnectBlob)(blob);
  if (Option.isNone(maybeBrought) || !isRequestable(scopes)) return yield* refusal("notASignIn");
  const { deviceCode } = maybeBrought.value;
  const issued = yield* askForToken({ form: { grant_type: DEVICE_GRANT, device_code: deviceCode }, asked: scopes });
  const signedIn: CloudflareToken = { ...EMPTY, accessToken: issued.accessToken, maybeRefreshToken: issued.maybeRefreshToken, scopes };
  // A connection is stored only with its account, so a token whose account can't be settled isn't left behind.
  const account = yield* pipe(
    Effect.gen(() => accountOf(signedIn)),
    Effect.tapError(() => Effect.ignore(Effect.gen(() => endToken(signedIn)))),
  );
  return {
    credential: credentialOf({ ...signedIn, accountId: account.id, accountName: account.name }, issued.expiresAt),
    account: { id: account.id, name: account.name },
  };
}

/**
 * Renews the sign-in with its refresh token. Cloudflare may answer a new refresh token; without one the stored one is
 * kept, as the CLI does.
 * https://github.com/cloudflare/workers-sdk/blob/b1e0183c6755fc52e9a09739ddf768d582cd4e99/packages/workers-auth/src/token-exchange.ts#L158-L226
 */
export function* refresh({ blob }: { readonly blob: string }): Effect.fn.Return<Credential, CloudflareFailure, CloudflareHttp> {
  const stored = tokenOf(blob);
  const maybeRefreshToken = usableRefreshToken(stored);
  if (Option.isNone(maybeRefreshToken)) return yield* refusal("noRefreshToken");
  const issued = yield* askForToken({ form: { grant_type: "refresh_token", refresh_token: maybeRefreshToken.value }, asked: stored.scopes });
  return credentialOf(
    { ...stored, accessToken: issued.accessToken, maybeRefreshToken: Option.orElse(issued.maybeRefreshToken, () => maybeRefreshToken) },
    issued.expiresAt,
  );
}

/**
 * Starts a device sign-in: Cloudflare's page and code for the person to approve, and the device code the component
 * polls with. jive-abstract-connector's device sign-in refuses a page that isn't on Cloudflare's sign-in server.
 * https://github.com/cloudflare/workers-sdk/blob/b1e0183c6755fc52e9a09739ddf768d582cd4e99/packages/workers-auth/src/device-flow.ts#L247-L301
 * https://github.com/cloudflare/workers-sdk/blob/b1e0183c6755fc52e9a09739ddf768d582cd4e99/packages/workers-auth/src/device-flow.ts#L427-L438
 */
export function* startDevice({ scopes }: { readonly scopes: ReadonlyArray<string> }): Effect.fn.Return<
  {
    readonly deviceCode: string;
    readonly userCode: string;
    readonly verificationUrl: string;
    /** The page with the code already in it, so approving is one click. */
    readonly maybeVerificationUrlComplete: Option.Option<string>;
    readonly expiresAt: number;
    readonly intervalMs: number;
  },
  CloudflareFailure,
  CloudflareHttp
> {
  const doing = "starting the Cloudflare sign-in";
  const http = yield* CloudflareHttp;
  if (!isRequestable(scopes)) return yield* failure(`${doing}: the sign-in asks for no scope, or one this connector never needs`);
  const startedAt = Date.now();
  const answer = yield* http.deviceAuthorization([...scopes, REFRESH_SCOPE].join(" "));
  const grant = yield* bodyOf({ schema: DeviceAuthorization, answer, doing });
  const interval = Option.getOrElse(grant.interval, () => DEVICE_INTERVAL_SECONDS);
  if (
    !DEVICE_CODE.test(grant.device_code) ||
    !USER_CODE.test(grant.user_code) ||
    !Number.isSafeInteger(interval) ||
    interval < 1 ||
    interval > 900 ||
    !Number.isSafeInteger(grant.expires_in) ||
    grant.expires_in < 1 ||
    grant.expires_in > LONGEST_DEVICE_SECONDS
  ) {
    return yield* failure("Cloudflare returned an invalid device sign-in");
  }
  return {
    deviceCode: grant.device_code,
    userCode: grant.user_code,
    verificationUrl: grant.verification_uri,
    maybeVerificationUrlComplete: grant.verification_uri_complete,
    expiresAt: startedAt + grant.expires_in * 1000,
    intervalMs: interval * 1000,
  };
}
