import { Data, Effect, Option } from "effect";
import { signInExpired, type SignInExpired } from "jive-abstract-connector";
import { PROVISIONING_INSTRUCTIONS } from "../../credential";

/**
 * Why connecting and refreshing may be refused. The component returns these words and never the failure's own
 * message: that message is built before the component knows the token, so it will not search the message for one.
 * The four device ones are RFC 8628's answers while a person hasn't approved yet, which a caller polls on.
 */
export const REFUSALS = {
  notASignIn: "what the sign-in brought isn't a Cloudflare sign-in",
  pending: "Cloudflare is waiting for the person to approve the sign-in",
  slowDown: "Cloudflare asked for a longer polling interval",
  denied: "the sign-in was declined on Cloudflare's page",
  expired: "the Cloudflare sign-in code expired",
  signInRefused: "Cloudflare refused the sign-in",
  provisioningMissing: `Cloudflare did not grant permission to create the tokens deployments and buckets use. Start a new sign-in. ${PROVISIONING_INSTRUCTIONS}`,
  scopesDiffer: "Cloudflare granted other scopes than the sign-in asked for, so the sign-in was ended",
  noAccount: "the sign-in can see no account",
  severalAccounts: "the sign-in can see more than one account, and a connection acts as exactly one",
  tooManyAccounts: "the sign-in can see more accounts than this connector reads",
  notTheShape: "Cloudflare's answer isn't in the shape its API documents",
  cloudflareRefused: "Cloudflare refused",
  noRefreshToken: "the sign-in has no refresh token; connect Cloudflare again",
  refreshRefused: "Cloudflare refused to renew the sign-in; connect Cloudflare again",
} satisfies { readonly [key: string]: string };
export type RefusalCode = keyof typeof REFUSALS;

/**
 * Cloudflare couldn't be reached, or refused. A resource call returns `message`. Connecting and refreshing return
 * `REFUSALS` for its code. Neither carries a credential. `signInExpired` marks the one answer that says the sign-in ended:
 * `invalid_grant` to a renewal (https://www.rfc-editor.org/rfc/rfc6749#section-5.2). An API refusal never does, since
 * Cloudflare gives its error 10000 "Authentication error" for a missing permission too
 * (https://developers.cloudflare.com/d1/observability/debug-d1/), and the next renewal tells the two apart.
 */
export class CloudflareFailure extends Data.TaggedError("SystemFailure")<{
  readonly message: string;
  readonly maybeCode: Option.Option<RefusalCode>;
  readonly signInExpired: boolean;
}> {}

/** A failure of a resource call, which only its message explains. */
export const failure = (message: string): CloudflareFailure => new CloudflareFailure({ message, maybeCode: Option.none(), signInExpired: false });

/** The same failure, refusing a sign-in or a renewal for the reason of this code. */
export const refusedAs =
  (code: RefusalCode) =>
  ({ message, signInExpired: expired }: CloudflareFailure): CloudflareFailure =>
    new CloudflareFailure({ message, maybeCode: Option.some(code), signInExpired: expired });

export const refusal = (code: RefusalCode): CloudflareFailure => refusedAs(code)(failure(REFUSALS[code]));

/** A connection's call, its failure telling the component when the account must sign in again. */
export const ofConnection = <A>(call: Effect.Effect<A, CloudflareFailure>): Effect.Effect<A, CloudflareFailure | SignInExpired> =>
  Effect.mapError(call, (failed) => (failed.signInExpired ? signInExpired : failed));
