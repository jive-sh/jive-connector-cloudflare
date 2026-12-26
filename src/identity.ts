import type { ConnectorIdentity } from "jive-abstract-connector";

/** Cloudflare as an organization's server lists it: the `cf` CLI's device sign-in, run through this component's `deviceSignIn`, then done. */
export const cloudflareIdentity = {
  system: "cloudflare",
  name: "Cloudflare",
  signIn: {
    _tag: "Offered",
    declaration: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] },
  },
  reach: "account",
  passkeySites: [],
} as const satisfies ConnectorIdentity;
