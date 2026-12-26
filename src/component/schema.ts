import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { connectionTables, deviceSignInTable } from "jive-abstract-connector";

// The component's own tables; an installing app cannot read them except through the component's functions.
export default defineSchema({
  ...connectionTables,
  deviceSignIns: deviceSignInTable,
  /**
   * The S3 keys one connection signs one bucket's reads or writes with, kept for as long as their Cloudflare tokens live:
   * the newest key and the one before it, which still signs while the newest is too new for Cloudflare to accept
   * everywhere. Each key's secret is sealed under CONNECTION_KEY and bound to the connection, bucket and access; its
   * token's id is the key's access key ID. `retired` are tokens it held before, deleted at Cloudflare once expired.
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
});
