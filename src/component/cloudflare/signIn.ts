import { Effect, Option, Schema, pipe } from "effect";
import { decoded, isMissing, succeeded, unexpected } from "./answers";
import { CloudflareFailure, REFUSALS } from "./failure";
import { CloudflareHttp, type CloudflareToken } from "./http/interface";

/** Checks the API token the person created, and ends that one token. An API token does not refresh. */

export interface Credential {
  readonly blob: string;
  readonly expiresAt: number | null;
  readonly refreshable: boolean;
}

/** Where the person creates and revokes a token. https://developers.cloudflare.com/fundamentals/api/get-started/create-token/ */
export const TOKEN_PAGE = "https://dash.cloudflare.com/profile/api-tokens";

const REVOKE = `ending the Cloudflare sign-in: this token can't revoke itself; revoke it at ${TOKEN_PAGE}`;

const ConnectBlob = Schema.fromJsonString(Schema.Struct({ token: Schema.String }));

const StoredToken = Schema.fromJsonString(Schema.Struct({
  token: Schema.String,
  tokenId: Schema.String,
  accountId: Schema.String,
  accountName: Schema.String,
}));

const Envelope = <A extends Schema.ConstraintDecoder<unknown>>(result: A) => Schema.fromJsonString(Schema.Struct({
  success: Schema.Boolean,
  errors: Schema.Array(Schema.Struct({ code: Schema.Number, message: Schema.String })),
  result: Schema.optionalKey(result),
  result_info: Schema.optionalKey(Schema.Struct({
    page: Schema.optionalKey(Schema.Number),
    total_pages: Schema.optionalKey(Schema.Number),
  })),
}));

const Verify = Schema.Struct({ id: Schema.String, status: Schema.String });
const Account = Schema.Struct({ id: Schema.String, name: Schema.String });
const Accounts = Envelope(Schema.Array(Account));
const Verified = Envelope(Verify);

const EMPTY: CloudflareToken = { token: "", tokenId: "", accountId: "", accountName: "" };
const PER_PAGE = 50;
const MOST_PAGES = 40;

/** The token Cloudflare's own calls carry, out of a sealed blob. A blob this connector didn't write holds none. */
export const tokenOf = (blob: string): CloudflareToken => pipe(
  Schema.decodeUnknownOption(StoredToken)(blob),
  Option.getOrElse(() => EMPTY),
);

/** Every secret in the token. Never an empty text, which every answer would hold. */
export const secretsOf = ({ token }: CloudflareToken): ReadonlyArray<string> => token === "" ? [] : [token];

export function* endToken(token: CloudflareToken): Effect.fn.Return<void, CloudflareFailure, CloudflareHttp> {
  if (token.tokenId === "") return yield* new CloudflareFailure({ message: REVOKE });
  const http = yield* CloudflareHttp;
  const answer = yield* http.api({ token, method: "DELETE", path: ["user", "tokens", token.tokenId] });
  // 404: already gone. 403: a DNS token has no API Tokens Write, and there is no documented self-revoke.
  if (isMissing(answer)) return;
  if (answer.status === 403) return yield* new CloudflareFailure({ message: REVOKE });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: "ending the Cloudflare sign-in" });
  const body = yield* decoded({ schema: Envelope(Schema.Unknown), answer, doing: "ending the Cloudflare sign-in" });
  if (!body.success) return yield* new CloudflareFailure({ message: body.errors[0]?.message ?? REVOKE });
}

/** Renews nothing. `refreshable` is false, so the component doesn't call this for a token this connector stored. */
export function* refresh(_input: { readonly blob: string }): Effect.fn.Return<Credential, CloudflareFailure, CloudflareHttp> {
  return yield* new CloudflareFailure({ message: REFUSALS.doesNotRefresh, code: "doesNotRefresh" });
}

function* accountsOf(token: CloudflareToken): Effect.fn.Return<ReadonlyArray<{ readonly id: string; readonly name: string }>, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const doing = "connecting Cloudflare";
  const found: Array<{ readonly id: string; readonly name: string }> = [];
  for (let page = 1; page <= MOST_PAGES; page += 1) {
    const answer = yield* http.api({ token, method: "GET", path: ["accounts"], query: { page: String(page), per_page: String(PER_PAGE) } });
    if (!succeeded(answer)) return yield* unexpected({ answer, doing, code: "cloudflareRefused" });
    const body = yield* decoded({ schema: Accounts, answer, doing, code: "notTheShape" });
    if (!body.success || body.result === undefined) return yield* new CloudflareFailure({ message: REFUSALS.cloudflareRefused, code: "cloudflareRefused" });
    found.push(...body.result);
    const total = body.result_info?.total_pages;
    if ((total !== undefined && page >= total) || body.result.length < PER_PAGE) return found;
  }
  return yield* new CloudflareFailure({ message: REFUSALS.tooManyAccounts, code: "tooManyAccounts" });
}

export function* exchange({ blob }: { readonly blob: string }): Effect.fn.Return<
  { readonly credential: Credential; readonly account: { readonly id: string; readonly name: string } },
  CloudflareFailure,
  CloudflareHttp
> {
  const doing = "connecting Cloudflare";
  const maybeBrought = Schema.decodeUnknownOption(ConnectBlob)(blob);
  if (Option.isNone(maybeBrought) || maybeBrought.value.token === "") return yield* new CloudflareFailure({ message: REFUSALS.notAToken, code: "notAToken" });
  const http = yield* CloudflareHttp;
  const token = { ...EMPTY, token: maybeBrought.value.token };
  const verified = yield* http.api({ token, method: "GET", path: ["user", "tokens", "verify"] });
  if (!succeeded(verified)) return yield* unexpected({ answer: verified, doing, code: "tokenRefused" });
  const body = yield* decoded({ schema: Verified, answer: verified, doing, code: "notTheShape" });
  if (!body.success || body.result === undefined) return yield* new CloudflareFailure({ message: REFUSALS.tokenRefused, code: "tokenRefused" });
  if (body.result.status !== "active" || body.result.id === "") return yield* new CloudflareFailure({ message: REFUSALS.tokenInactive, code: "tokenInactive" });
  const accounts = yield* accountsOf({ ...token, tokenId: body.result.id });
  const account = accounts[0];
  if (account === undefined) return yield* new CloudflareFailure({ message: REFUSALS.noAccount, code: "noAccount" });
  if (accounts.length !== 1) return yield* new CloudflareFailure({ message: REFUSALS.severalAccounts, code: "severalAccounts" });
  const stored: CloudflareToken = { token: token.token, tokenId: body.result.id, accountId: account.id, accountName: account.name };
  return {
    credential: { blob: JSON.stringify(stored), expiresAt: null, refreshable: false },
    account: { id: account.id, name: account.name },
  };
}
