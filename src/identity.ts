/** No connect host yet: where Cloudflare's sign-in runs is not decided. A sign-in hands the component a `CloudflareSignInCode`. */
export const cloudflareIdentity = {
  system: "cloudflare",
  name: "Cloudflare",
  connectHosts: [],
} as const;
