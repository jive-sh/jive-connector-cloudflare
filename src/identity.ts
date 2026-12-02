/** The app and any host without page reading use the device sign-in. The extension uses the browser redirect. */
export const cloudflareIdentity = {
  system: "cloudflare",
  name: "Cloudflare",
  connectHosts: ["extension", "app"],
} as const;
