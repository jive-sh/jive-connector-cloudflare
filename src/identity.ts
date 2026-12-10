import type { ConnectorIdentity } from "jive-abstract-connector";

/** Cloudflare as an organization's server lists it: the `cf` CLI's device sign-in, run through this component's `deviceSignIn`, then done. */
export const cloudflareIdentity = {
  system: "cloudflare",
  name: "Cloudflare",
  connect: {
    inputs: [],
    steps: [{ kind: "device-code" }, { kind: "done" }],
  },
} as const satisfies ConnectorIdentity;
