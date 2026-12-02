import { Effect, Layer, pipe } from "effect";
import { type CloudflareFailure, REFUSALS } from "./failure";
import { cloudflareHttpLayer, type CloudflareAddresses } from "./http/impl";
import type { CloudflareHttp, CloudflareToken } from "./http/interface";
import * as records from "./records";
import * as signIn from "./signIn";
import * as zones from "./zones";

const NO_NARROWER_CREDENTIAL = "Cloudflare makes no narrower credential from this sign-in; a job asks the connector to do the operation";

/**
 * Cloudflare as a connector's system: what `defineConnector` runs, each function after the grant it needs was checked.
 * The token is only ever in memory, and no function answers with it.
 */
export const cloudflareSystem = (addresses: () => CloudflareAddresses) => {
  const run = <A>(step: () => Effect.fn.Return<A, CloudflareFailure, CloudflareHttp>): Effect.Effect<A, CloudflareFailure> =>
    pipe(Effect.gen(step), Effect.provide(Layer.suspend(() => cloudflareHttpLayer(addresses()))));
  const call = <Input, A>(step: (input: Input) => Effect.fn.Return<A, CloudflareFailure, CloudflareHttp>) =>
    (input: Input): Effect.Effect<A, CloudflareFailure> => run(() => step(input));
  return {
    system: "cloudflare",
    refusals: REFUSALS,
    startDevice: () => run(() => signIn.startDevice({ auth: addresses().auth })),
    exchange: (input: { readonly blob: string }) => run(() => signIn.exchange(input)),
    refresh: (input: { readonly blob: string }) => run(() => signIn.refresh(input)),
    end: (input: { readonly token: CloudflareToken }) => run(() => signIn.endToken(input.token)),
    secretsOf: (token: CloudflareToken): ReadonlyArray<string> => signIn.secretsOf(token),
    tokenOf: (blob: string): CloudflareToken => signIn.tokenOf(blob),
    issue: () => Effect.succeed({ status: "refused", reason: NO_NARROWER_CREDENTIAL } satisfies { readonly status: "refused"; readonly reason: string }),
    resources: {
      zone: {
        create: call(zones.create),
        get: call(zones.get),
        list: call(zones.list),
        update: call(zones.update),
        remove: call(zones.remove),
      },
      record: {
        create: call(records.create),
        get: call(records.get),
        list: call(records.list),
        update: call(records.update),
        remove: call(records.remove),
      },
    },
  };
};
