import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { connectionTables, deviceSignInTable } from "jive-abstract-connector";

// The component's own tables; an installing app cannot read them except through the component's functions.
export default defineSchema({
  ...connectionTables,
  deviceSignIns: deviceSignInTable,
  /** One short lease per disconnect attempt. A failed revocation releases only its own lease. */
  bucketDisconnects: defineTable({ connection: v.string() }).index("by_connection", ["connection"]),
  /**
   * The S3 keys one connection signs one bucket's reads or writes with, kept for as long as their Cloudflare tokens live:
   * the newest key and the one before it, which still signs while the newest is too new for Cloudflare to accept
   * everywhere. Each key's secret is sealed under CONNECTION_KEY and bound to the connection, bucket and access; its
   * token's id is the key's access key ID. `retired` are tokens it held before, deleted on expiry or disconnect.
   * `mintLockedUntil` lets one call at a time make a key, as a connection's `refreshLockedUntil` lets one call renew it.
   */
  bucketKeys: defineTable({
    connection: v.string(),
    bucket: v.string(),
    access: v.union(v.literal("read"), v.literal("write")),
    keys: v.array(v.object({ tokenId: v.string(), sealed: v.string(), keyVersion: v.number(), madeAt: v.number(), expiresAt: v.number() })),
    retired: v.array(v.object({ tokenId: v.string(), expiresAt: v.number() })),
    mintLockedUntil: v.number(),
  }).index("by_connection_bucket_and_access", ["connection", "bucket", "access"]),
  /**
   * Cloudflare Pages projects managed for static-site-host sites, recording the project name mapped from each
   * `<owner>/<name>` site id and the last production deployment revision published through Jive.
   */
  siteProjects: defineTable({
    connection: v.string(),
    site: v.string(),
    projectName: v.string(),
    headSha: v.optional(v.string()),
  })
    .index("by_connection_and_site", ["connection", "site"])
    .index("by_connection_and_project", ["connection", "projectName"]),
  /** The production manifest files last published to Cloudflare Pages for a site, returned by `publishedFiles`. */
  sitePublishedFiles: defineTable({
    connection: v.string(),
    site: v.string(),
    path: v.string(),
    sha: v.string(),
  }).index("by_connection_and_site", ["connection", "site"]),
  /**
   * Maps each staged `(path, git blob SHA-1)` to its 32-char Cloudflare Pages BLAKE3 asset hash so `publish` and
   * `publishPreview` can build the Cloudflare Pages manifest without receiving file bytes again.
   */
  siteAssets: defineTable({
    connection: v.string(),
    site: v.string(),
    path: v.string(),
    sha: v.string(),
    assetHash: v.string(),
    stagedAt: v.number(),
  })
    .index("by_connection_site_path_and_sha", ["connection", "site", "path", "sha"])
    .index("by_connection_and_site", ["connection", "site"]),
});
