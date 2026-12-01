import { defineConnector } from "jive-abstract-connector";
import { domainHost } from "jive-abstract-connector-domain-host";
import { CLOUDFLARE } from "./cloudflare/http/impl";
import type { CloudflareToken } from "./cloudflare/http/interface";
import { cloudflareSystem } from "./cloudflare/system";

/** Cloudflare behind `defineConnector`'s check of the grant and the connection's reach, which every function here goes through. */
export const connector: ReturnType<typeof defineConnector<readonly [typeof domainHost], CloudflareToken>> = defineConnector({
  providers: [domainHost],
  system: cloudflareSystem(() => ({ api: process.env["CLOUDFLARE_API_URL"] ?? CLOUDFLARE.api })),
});
