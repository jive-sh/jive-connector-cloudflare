import type { TypesOf } from "jive-abstract-connector";
import { backendHostWithDeployments } from "jive-resource-provider-backend-host";
import { domainHost } from "jive-resource-provider-domain-host";
import { objectStore } from "jive-resource-provider-object-store";
import { staticSiteHost } from "jive-resource-provider-static-site-host";

// These provider releases predate resource events. Preserve any permissions they already pin.
const defaults = { pinnedPermissions: [], events: {} } as const;
type WithDefaults<Provider extends { readonly resourceTypes: object }> = Provider & {
  readonly resourceTypes: {
    readonly [Key in keyof Provider["resourceTypes"]]: Omit<typeof defaults, keyof Provider["resourceTypes"][Key]>;
  };
};

export const PROVIDERS: readonly [
  WithDefaults<typeof domainHost>,
  WithDefaults<typeof backendHostWithDeployments>,
  WithDefaults<typeof objectStore>,
  WithDefaults<typeof staticSiteHost>,
] = [
  {
    ...domainHost,
    resourceTypes: {
      zone: { ...defaults, ...domainHost.resourceTypes.zone },
      record: { ...defaults, ...domainHost.resourceTypes.record },
    },
  },
  {
    ...backendHostWithDeployments,
    resourceTypes: {
      server: { ...defaults, ...backendHostWithDeployments.resourceTypes.server },
      deployment: { ...defaults, ...backendHostWithDeployments.resourceTypes.deployment },
    },
  },
  { ...objectStore, resourceTypes: { bucket: { ...defaults, ...objectStore.resourceTypes.bucket } } },
  { ...staticSiteHost, resourceTypes: { site: { ...defaults, ...staticSiteHost.resourceTypes.site } } },
];

export type CloudflareResources = TypesOf<typeof PROVIDERS>;
