import { Data } from "effect";

/**
 * Why connecting and refreshing may be refused. The component returns these words and never the failure's own
 * message: that message is built before the component knows the token, so it will not search the message for one.
 */
export const REFUSALS = {
  notAToken: "what the connect code brought isn't a Cloudflare API token",
  tokenRefused: "Cloudflare refused the token",
  tokenInactive: "the token is not active",
  noAccount: "the token can see no account",
  severalAccounts: "the token can see more than one account, and a zone spec cannot name which one",
  tooManyAccounts: "the token can see more accounts than this connector reads",
  notTheShape: "Cloudflare's answer isn't in the shape its API documents",
  cloudflareRefused: "Cloudflare refused",
  doesNotRefresh: "an API token doesn't refresh; connect Cloudflare again",
} satisfies { readonly [key: string]: string };

/** Cloudflare couldn't be reached, or refused. A resource call returns `message`. Connecting and refreshing return `REFUSALS[code]`. Neither carries a credential. */
export class CloudflareFailure extends Data.TaggedError("SystemFailure")<{ readonly message: string; readonly code?: string }> {}
