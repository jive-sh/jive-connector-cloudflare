import type { ConnectorIdentity } from "jive-abstract-connector";

export const PROVISIONING_INSTRUCTIONS = "Before approving on Cloudflare, open Sensitive scopes and turn on Account API Token Provisioning.";

/** Cloudflare as an organization's server lists it: the `cf` CLI's device sign-in, run through this component's `deviceSignIn`, then done. */
export const cloudflareIdentity = {
  system: "cloudflare",
  name: "Cloudflare",
  signIn: {
    _tag: "Offered",
    canonicalType: "account",
    label: "Account (device sign-in)",
    description: "Sign in with your Cloudflare account via device authorization.",
    declaration: {
      instructions: PROVISIONING_INSTRUCTIONS,
      signInHost: "dash.cloudflare.com",
      inputs: [],
      steps: [{ kind: "device-code" }, { kind: "done" }],
    },
  },
  reach: "account",
  passkeySites: [],
} as const satisfies ConnectorIdentity;
