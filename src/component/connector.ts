import { Option } from "effect";
import { defineConnector } from "jive-abstract-connector";
import { backendHostWithDeployments } from "jive-resource-provider-backend-host";
import { domainHost } from "jive-resource-provider-domain-host";
import { objectStore } from "jive-resource-provider-object-store";
import { failure } from "./cloudflare/failure";
import { CLOUDFLARE } from "./cloudflare/http/impl";
import type { CloudflareToken } from "./cloudflare/http/interface";
import { cloudflareSystem } from "./cloudflare/system";

const PROVIDERS = [domainHost, backendHostWithDeployments, objectStore] as const;

/** Unset, Cloudflare itself. Tests name a fake on this machine; any other address must be HTTPS. */
const cloudflare = cloudflareSystem({
  addresses: () => ({
    api: Option.getOrElse(Option.fromUndefinedOr(process.env["CLOUDFLARE_API_URL"]), () => CLOUDFLARE.api),
    auth: Option.getOrElse(Option.fromUndefinedOr(process.env["CLOUDFLARE_AUTH_URL"]), () => CLOUDFLARE.auth),
  }),
  signingCredentialFor: function* () {
    return yield* failure("R2 download links aren't available yet: the connector has no R2 signing key");
  },
});

export const startCloudflareDevice = cloudflare.startDevice;

/** Cloudflare behind `defineConnector`'s check of the grant and the connection's reach, which every function here goes through. */
export const connector: ReturnType<
  typeof defineConnector<readonly [typeof domainHost, typeof backendHostWithDeployments, typeof objectStore], CloudflareToken>
> = defineConnector({
  providers: PROVIDERS,
  system: cloudflare,
  requireAccountActivation: () => Option.contains(Option.fromUndefinedOr(process.env["REQUIRE_ACCOUNT_ACTIVATION"]), "true"),
});
