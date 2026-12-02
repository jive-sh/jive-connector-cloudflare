/**
 * Cloudflare as Jive's server lists it: the `cf` CLI's device sign-in, which the server runs through this component's
 * `deviceSignIn`, then done. The shape is jive-abstract-connector's `ConnectorIdentity` (5cf5a66, not yet released).
 */
export const cloudflareIdentity = {
  system: "cloudflare",
  name: "Cloudflare",
  connect: {
    inputs: [],
    steps: [{ kind: "device-code" }, { kind: "done" }],
  },
} as const;
