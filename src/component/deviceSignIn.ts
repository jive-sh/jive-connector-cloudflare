import { Effect, Option, Result } from "effect";
import { defineDeviceSignIn, DeviceVerification, type DeviceSignInAttempt } from "jive-abstract-connector";
import { cloudflareIdentity } from "../identity";
import { api } from "./_generated/api";
import { env } from "./_generated/server";
import { REFUSALS } from "./cloudflare/failure";
import { CLOUDFLARE } from "./cloudflare/http/impl";
import { connector, startCloudflareDevice } from "./connector";

/** RFC 8628 §3.5: a `slow_down` answer adds five seconds to the interval. */
const SLOW_DOWN_MS = 5_000;
/** The reach the server grants a device sign-in: the whole account, for the one organization that started it. */
const REACH_EVERYTHING = "*";
const ONLY_THE_STARTING_ORGANIZATION = "A Cloudflare sign-in serves only the organization that started it, with all of the account";
/** The refusals a not-yet-approved device code answers, as `connection.connect` words them. */
const connectingFailed = (reason: string): string => `connecting failed: ${reason}`;

/**
 * The `cf` CLI's device sign-in, which an organization's server runs through this component with
 * jive-abstract-connector's shared device sign-in. `begin` asks Cloudflare for a code; `approve` exchanges the sealed
 * device code through the guarded `connection.connect` for the one organization that started the sign-in, so the token
 * first exists inside the component.
 */
export const { start, poll, present, reserve, cancelStart, activate, claim, finishPoll } = defineDeviceSignIn({
  system: cloudflareIdentity.system,
  name: cloudflareIdentity.name,
  // Cloudflare's own sign-in server: the factory refuses a page on any other origin, as the cf CLI does.
  verification: DeviceVerification.Page({ url: CLOUDFLARE.auth }),
  maybeSealingKey: () => Option.fromUndefinedOr(env.CONNECTION_KEY),
  begin: async ({ requested }) => {
    const asked = connector.request(requested);
    if (asked.status === "refused") return asked;
    const started = await Effect.runPromise(Effect.result(startCloudflareDevice(asked.request)));
    if (Result.isFailure(started)) return { status: "failed" };
    const { verificationUrl, ...grant } = started.success;
    return { status: "granted", grant: { ...grant, maybeVerificationUrl: Option.some(verificationUrl) } };
  },
  approve: async (ctx, { organization, uses, deviceCode, requested, method }): Promise<DeviceSignInAttempt> => {
    // The server authorizes only the organization that started the sign-in, which the factory bound to it, to all of
    // the account. Anything else it is asked to serve is refused before Cloudflare is asked for a token.
    const isOnlyTheStarter =
      uses.length === 1 &&
      uses.every((use) => use.organization === organization && use.reach.length === 1 && use.reach.every((instance) => instance === REACH_EVERYTHING));
    if (!isOnlyTheStarter) return { status: "refused", reason: ONLY_THE_STARTING_ORGANIZATION };
    const answer = await ctx.runAction(api.connection.connect, {
      organization,
      reach: [REACH_EVERYTHING],
      blob: JSON.stringify({ deviceCode }),
      requested,
      method,
    });
    if (answer.status === "connected") {
      return {
        status: "connected",
        account: answer.account.name,
        maybeConnectionId: Option.some(answer.connection),
        maybePreviousNotEnded:
          "previousNotEnded" in answer && typeof answer.previousNotEnded === "string" ? Option.some(answer.previousNotEnded) : Option.none(),
      };
    }
    switch (answer.reason) {
      case connectingFailed(REFUSALS.pending):
        return { status: "retry", extraMs: 0 };
      case connectingFailed(REFUSALS.slowDown):
        return { status: "retry", extraMs: SLOW_DOWN_MS };
      case connectingFailed(REFUSALS.denied):
        return { status: "denied", reason: REFUSALS.denied };
      case connectingFailed(REFUSALS.expired):
        return { status: "expired" };
      default:
        return { status: "refused", reason: answer.reason };
    }
  },
});
