import { Record } from "effect";
import { PROVISIONING_SCOPE, SCOPES_BY_RESOURCE, type ResourceKey } from "./oauth-app";

export const PROVISIONING_INSTRUCTIONS = "Before approving on Cloudflare, open Sensitive scopes and turn on Account API Token Provisioning.";

/** One checked box on the connector's page: one resource type of one provider. */
export interface RequestedResource {
  readonly provider: string;
  readonly resourceType: string;
}

/** What each resource type lets Jive do at Cloudflare, in the order the warning lists them. */
const ABILITIES: Readonly<Record<ResourceKey, string>> = {
  "domain-host/zone": "list, add and delete every zone (domain) on your Cloudflare account",
  "domain-host/record": "read, add, change and delete the DNS records of every zone on your Cloudflare account",
  "backend-host/server": "nothing at Cloudflare for servers: Cloudflare runs no Jive server, so Jive only answers that there is none",
  "backend-host/deployment":
    "read and change every Worker and D1 database on your Cloudflare account, and create Cloudflare API tokens on it; a deploy job gets one that can change every Worker and D1 database and lasts five minutes",
  "object-store/bucket":
    "list every R2 bucket on your Cloudflare account and read, write and delete every object in them, and create Cloudflare API tokens on it; each bucket's reads and its writes get one that reaches only that bucket and lasts ten minutes",
  "static-site-host/site": "list, create, update, delete and publish every Cloudflare Pages project and its custom domains on your Cloudflare account",
};

const ORDER: ReadonlyArray<ResourceKey> = Record.keys(SCOPES_BY_RESOURCE);

const keyOf = ({ provider, resourceType }: RequestedResource): string => `${provider}/${resourceType}`;

/**
 * The narrowest Cloudflare sign-in that covers the checked resource types: the scopes each one's calls need
 * (`SCOPES_BY_RESOURCE`), each once, in a fixed order, so nothing unchecked is asked for; and a warning naming everything
 * the new sign-in lets Jive do. A resource type this connector doesn't offer adds nothing.
 */
export const credentialFor = ({ requested }: { readonly requested: ReadonlyArray<RequestedResource> }) => {
  const keys = new Set(requested.map(keyOf));
  const chosen = ORDER.filter((key) => keys.has(key));
  const scopes = [...new Set(chosen.flatMap((key) => SCOPES_BY_RESOURCE[key]))];
  // Servers have no Cloudflare operations. A server-only sign-in still needs to identify the account.
  const accountLookupOnly = chosen.length > 0 && scopes.length === 0;
  const instructions = scopes.includes(PROVISIONING_SCOPE) ? `${PROVISIONING_INSTRUCTIONS} ` : "";
  return {
    request: { scopes: accountLookupOnly ? ["account:read"] : scopes, parameters: {} },
    warning:
      chosen.length === 0
        ? "This Cloudflare sign-in lets Jive do nothing: no resource is checked."
        : accountLookupOnly
          ? "This Cloudflare sign-in lets Jive look up your Cloudflare account. There are no Jive servers on Cloudflare."
          : `${instructions}This Cloudflare sign-in lets Jive ${chosen.map((key) => ABILITIES[key]).join("; ")}.`,
  };
};

const refOf = (key: ResourceKey): RequestedResource => {
  const [provider = "", resourceType = ""] = key.split("/");
  return { provider, resourceType };
};

/** The resource types a sign-in's granted scopes cover: each type whose scopes were all granted. */
export const resourcesCoveredBy = (scopes: ReadonlyArray<string>): ReadonlyArray<RequestedResource> =>
  ORDER.filter((key) => SCOPES_BY_RESOURCE[key].every((scope) => scopes.includes(scope))).map(refOf);
