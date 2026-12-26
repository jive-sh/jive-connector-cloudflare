import { makeFunctionReference } from "convex/server";
import { v, type Infer } from "convex/values";
import { Option } from "effect";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";

/** Where the component keeps each bucket's signing keys between calls (schema.ts, `bucketKeys`). Internal: no app reaches it. */

const kept = v.object({ tokenId: v.string(), sealed: v.string(), keyVersion: v.number(), madeAt: v.number(), expiresAt: v.number() });
const namedArgs = v.object({ connection: v.string(), bucket: v.string(), access: v.union(v.literal("read"), v.literal("write")) });
const beginMintArgs = v.object({ ...namedArgs.fields, now: v.number() });
const storeArgs = v.object({
  ...namedArgs.fields,
  key: kept,
  /** A key already kept that was made after this keeps its place, and `key` is handed back to delete. */
  keepIfMadeAfter: v.number(),
  /** The kept key this one replaces, which R2 rejected or which didn't open: none or one. */
  maybeReplacing: v.array(v.string()),
  now: v.number(),
});
const storeResult = v.object({ deleteTokenIds: v.array(v.string()) });
const forgetArgs = v.object({ id: v.id("bucketKeys"), tokenId: v.string() });
export type KeptKey = Infer<typeof kept>;

/** How long one call may hold the turn to make a key, as `refreshLockedUntil` holds a connection's renewal. */
const MINT_LOCK_MS = 120_000;
/** How many keys a row keeps: the newest, and the one that signs while the newest is too new. */
const KEPT_KEYS = 2;

/** How the system code calls these functions from inside its own component. */
export const BUCKET_KEYS = {
  current: makeFunctionReference<"query", Infer<typeof namedArgs>, ReadonlyArray<KeptKey>>("bucketKeys:current"),
  beginMint: makeFunctionReference<"mutation", Infer<typeof beginMintArgs>, "mine" | "waiting">("bucketKeys:beginMint"),
  releaseMint: makeFunctionReference<"mutation", Infer<typeof namedArgs>>("bucketKeys:releaseMint"),
  store: makeFunctionReference<"mutation", Infer<typeof storeArgs>, Infer<typeof storeResult>>("bucketKeys:store"),
  forget: makeFunctionReference<"mutation", Infer<typeof forgetArgs>>("bucketKeys:forget"),
};

const rowOf = async (ctx: QueryCtx | MutationCtx, args: Infer<typeof namedArgs>) =>
  Option.fromNullOr(
    await ctx.db
      .query("bucketKeys")
      .withIndex("by_connection_bucket_and_access", (q) => q.eq("connection", args.connection).eq("bucket", args.bucket).eq("access", args.access))
      .unique(),
  );

/** The keys kept for a connection's bucket and access, oldest first. */
export const current = internalQuery({
  args: namedArgs.fields,
  returns: v.array(kept),
  handler: async (ctx, args) => Option.match(await rowOf(ctx, args), { onNone: () => [], onSome: ({ keys }) => keys }),
});

/** Whose turn it is to make a key: one caller's until its lock ends. */
export const beginMint = internalMutation({
  args: beginMintArgs.fields,
  returns: v.union(v.literal("mine"), v.literal("waiting")),
  handler: async (ctx, { now, ...named }) => {
    const maybeRow = await rowOf(ctx, named);
    if (Option.isNone(maybeRow)) {
      await ctx.db.insert("bucketKeys", { ...named, keys: [], retired: [], mintLockedUntil: now + MINT_LOCK_MS });
      return "mine" as const;
    }
    if (maybeRow.value.mintLockedUntil > now) return "waiting" as const;
    await ctx.db.patch(maybeRow.value._id, { mintLockedUntil: now + MINT_LOCK_MS });
    return "mine" as const;
  },
});

/** Gives up a turn to make a key that came to nothing. */
export const releaseMint = internalMutation({
  args: namedArgs.fields,
  returns: v.null(),
  handler: async (ctx, args) => {
    for (const row of Option.toArray(await rowOf(ctx, args))) await ctx.db.patch(row._id, { mintLockedUntil: 0 });
  },
});

/**
 * Keeps a new key and ends the turn to make one. A key already kept that is newer than `keepIfMadeAfter` keeps its place
 * instead, and the new token is handed back to delete: nobody has used it. The oldest key beyond the two kept is retired.
 * Answers the retired tokens whose expiry has passed, which the caller deletes at Cloudflare. The key is forgotten when
 * its token expires.
 */
export const store = internalMutation({
  args: storeArgs.fields,
  returns: storeResult,
  handler: async (ctx, { key, keepIfMadeAfter, maybeReplacing, now, ...named }) => {
    const maybeRow = await rowOf(ctx, named);
    if (Option.isNone(maybeRow)) return { deleteTokenIds: [key.tokenId] };
    const row = maybeRow.value;
    const replaced = row.keys.filter(({ tokenId }) => maybeReplacing.includes(tokenId));
    const others = row.keys.filter(({ tokenId }) => !maybeReplacing.includes(tokenId));
    if (others.some(({ madeAt }) => madeAt > keepIfMadeAfter)) {
      const retiredNow = replaced.map(({ tokenId, expiresAt }) => ({ tokenId, expiresAt }));
      await ctx.db.patch(row._id, { keys: others, retired: [...row.retired, ...retiredNow], mintLockedUntil: 0 });
      return { deleteTokenIds: [key.tokenId] };
    }
    const keys = [...others, key];
    const dropped = keys.slice(0, Math.max(0, keys.length - KEPT_KEYS));
    const retired = [...row.retired, ...[...replaced, ...dropped].map(({ tokenId, expiresAt }) => ({ tokenId, expiresAt }))];
    const expired = retired.filter(({ expiresAt }) => expiresAt <= now);
    const stillLive = retired.filter(({ expiresAt }) => expiresAt > now);
    await ctx.db.patch(row._id, { keys: keys.slice(dropped.length), retired: stillLive, mintLockedUntil: 0 });
    await ctx.scheduler.runAt(key.expiresAt, BUCKET_KEYS.forget, { id: row._id, tokenId: key.tokenId });
    return { deleteTokenIds: expired.map(({ tokenId }) => tokenId) };
  },
});

/**
 * Drops a key whose token has expired, keeping its token's id to delete at Cloudflare with the next new key. A row whose
 * connection was ended is deleted whole: no call can reach it again, and nothing can delete its tokens at Cloudflare.
 */
export const forget = internalMutation({
  args: forgetArgs.fields,
  returns: v.null(),
  handler: async (ctx, { id, tokenId }) => {
    const maybeRow = Option.fromNullOr(await ctx.db.get(id));
    for (const row of Option.toArray(maybeRow)) {
      const maybeConnection = Option.fromNullOr(ctx.db.normalizeId("connections", row.connection));
      const isConnected = Option.isSome(maybeConnection) && Option.isSome(Option.fromNullOr(await ctx.db.get(maybeConnection.value)));
      if (!isConnected) {
        await ctx.db.delete(row._id);
        continue;
      }
      const gone = row.keys.filter((key) => key.tokenId === tokenId);
      const keys = row.keys.filter((key) => key.tokenId !== tokenId);
      await ctx.db.patch(row._id, { keys, retired: [...row.retired, ...gone.map((key) => ({ tokenId: key.tokenId, expiresAt: key.expiresAt }))] });
    }
  },
});
