import { Option } from "effect";
import { connectionOptionsOf, defineConnector } from "jive-abstract-connector";
import { cloudflareIdentity } from "../identity";
import { PROVIDERS } from "../providers";
import { CLOUDFLARE } from "./cloudflare/http/impl";
import type { CloudflareToken } from "./cloudflare/http/interface";
import { bucketKeyFor } from "./cloudflare/signingKey";
import { cloudflareSystem } from "./cloudflare/system";

/** Unset, Cloudflare itself. Tests name a fake on this machine; any other address must be HTTPS. */
const cloudflare = cloudflareSystem({
  addresses: () => ({
    api: Option.getOrElse(Option.fromUndefinedOr(process.env["CLOUDFLARE_API_URL"]), () => CLOUDFLARE.api),
    auth: Option.getOrElse(Option.fromUndefinedOr(process.env["CLOUDFLARE_AUTH_URL"]), () => CLOUDFLARE.auth),
    maybeR2: Option.orElse(Option.fromUndefinedOr(process.env["CLOUDFLARE_R2_URL"]), () => CLOUDFLARE.maybeR2),
  }),
  signingCredentialFor: bucketKeyFor,
});

export const startCloudflareDevice = cloudflare.startDevice;

/** Cloudflare behind `defineConnector`'s check of the grant and the connection's reach, which every function here goes through. */
export const connector: ReturnType<typeof defineConnector<typeof PROVIDERS, CloudflareToken>> = defineConnector({
  providers: PROVIDERS,
  system: cloudflare,
  connectionOptions: connectionOptionsOf(cloudflareIdentity.signIn),
  requireAccountActivation: () => Option.contains(Option.fromUndefinedOr(process.env["REQUIRE_ACCOUNT_ACTIVATION"]), "true"),
});
