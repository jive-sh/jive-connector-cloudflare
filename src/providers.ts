import type { TypesOf } from "jive-abstract-connector";
import { backendHostWithDeployments } from "jive-resource-provider-backend-host";
import { domainHost } from "jive-resource-provider-domain-host";
import { objectStore } from "jive-resource-provider-object-store";
import { staticSiteHost } from "jive-resource-provider-static-site-host";

export const PROVIDERS: readonly [typeof domainHost, typeof backendHostWithDeployments, typeof objectStore, typeof staticSiteHost] = [
  domainHost,
  backendHostWithDeployments,
  objectStore,
  staticSiteHost,
];

export type CloudflareResources = TypesOf<typeof PROVIDERS>;
