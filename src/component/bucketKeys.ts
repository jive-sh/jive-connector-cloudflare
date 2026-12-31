import { makeFunctionReference } from "convex/server";
import { v, type Infer } from "convex/values";
import { Option } from "effect";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";

/** Where the component keeps each bucket's signing keys between calls (schema.ts, `bucketKeys`). Internal: no app reaches it. */

const kept = v.object({ tokenId: v.string(), sealed: v.string(), keyVersion: v.number(), madeAt: v.number(), expiresAt: v.number() });
const namedArgs = v.object({ connection: v.string(), bucket: v.string(), access: v.union(v.literal("read"), v.literal("write")) });
const beginMintArgs = v.object({ ...namedArgs.fields, now: v.number() });
const connectionArgs = v.object({ connection: v.string() });
const lease = v.id("bucketDisconnects");
const resumeArgs = v.object({ lease });
const batchArgs = v.object({ ...connectionArgs.fields, stopWaiting: v.boolean() });
const batch = v.object({ ids: v.array(v.id("bucketKeys")), tokens: v.array(v.string()), waiting: v.boolean() });
const dropArgs = v.object({ ...connectionArgs.fields, ids: batch.fields.ids });
const releaseArgs = v.object({ id: v.id("bucketKeys"), mintLockedUntil: v.number() });
const turn = v.union(releaseArgs, v.literal("waiting"), v.literal("ended"));
const storeArgs = v.object({
  ...releaseArgs.fields,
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
  pause: makeFunctionReference<"mutation", Infer<typeof connectionArgs>, Infer<typeof lease>>("bucketKeys:pause"),
  resume: makeFunctionReference<"mutation", Infer<typeof resumeArgs>>("bucketKeys:resume"),
  nextBatch: makeFunctionReference<"mutation", Infer<typeof batchArgs>, Infer<typeof batch>>("bucketKeys:nextBatch"),
  drop: makeFunctionReference<"mutation", Infer<typeof dropArgs>>("bucketKeys:drop"),
  beginMint: makeFunctionReference<"mutation", Infer<typeof beginMintArgs>, Infer<typeof turn>>("bucketKeys:beginMint"),
  releaseMint: makeFunctionReference<"mutation", Infer<typeof releaseArgs>>("bucketKeys:releaseMint"),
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

const connected = async (ctx: MutationCtx, connection: string) => {
  const maybeId = Option.fromNullOr(ctx.db.normalizeId("connections", connection));
  return Option.isSome(maybeId) && Option.isSome(Option.fromNullOr(await ctx.db.get(maybeId.value)));
};

const disconnecting = async (ctx: MutationCtx, connection: string) =>
  Option.isSome(
    Option.fromNullOr(
      await ctx.db
        .query("bucketDisconnects")
        .withIndex("by_connection", (q) => q.eq("connection", connection))
        .first(),
    ),
  );

/** Cover both 30-second calls (beforeEnd and end), even if the action dies before it can release the lease. */
export const pause = internalMutation({
  args: connectionArgs.fields,
  returns: lease,
  handler: async (ctx, args) => {
    const lease = await ctx.db.insert("bucketDisconnects", args);
    await ctx.scheduler.runAfter(65_000, BUCKET_KEYS.resume, { lease });
    return lease;
  },
});

export const resume = internalMutation({
  args: resumeArgs.fields,
  returns: v.null(),
  handler: async (ctx, { lease }) => {
    if (Option.isSome(Option.fromNullOr(await ctx.db.get(lease)))) await ctx.db.delete(lease);
  },
});

/**
 * With new mints paused, wait for each active minter to delete its token and release its turn before revocation.
 * At the deadline cancel outstanding turns. A late store then hands its token back to the minter to delete.
 * Expiry can still move an id from keys to retired, but never removes it from their union.
 */
export const nextBatch = internalMutation({
  args: batchArgs.fields,
  returns: batch,
  handler: async (ctx, { connection, stopWaiting }) => {
    const rows = await ctx.db
      .query("bucketKeys")
      .withIndex("by_connection_bucket_and_access", (q) => q.eq("connection", connection))
      .take(64);
    const ids: Infer<typeof batch>["ids"] = [];
    const tokens: Array<string> = [];
    for (const row of rows) {
      if (row.mintLockedUntil > Date.now() && !stopWaiting) continue;
      if (row.mintLockedUntil !== 0) await ctx.db.patch(row._id, { mintLockedUntil: 0 });
      ids.push(row._id);
      for (const { tokenId } of [...row.keys, ...row.retired]) tokens.push(tokenId);
    }
    return { ids, tokens, waiting: rows.length > ids.length };
  },
});

export const drop = internalMutation({
  args: dropArgs.fields,
  returns: v.null(),
  handler: async (ctx, { connection, ids }) => {
    for (const id of ids) {
      const maybeRow = Option.fromNullOr(await ctx.db.get(id));
      if (Option.exists(maybeRow, (row) => row.connection === connection)) await ctx.db.delete(id);
    }
  },
});

/** Whose turn it is to make a key: one caller's until its lock ends. */
export const beginMint = internalMutation({
  args: beginMintArgs.fields,
  returns: turn,
  handler: async (ctx, { now, ...named }) => {
    if ((await disconnecting(ctx, named.connection)) || !(await connected(ctx, named.connection))) return "ended" as const;
    const mintLockedUntil = now + MINT_LOCK_MS;
    const maybeRow = await rowOf(ctx, named);
    if (Option.isNone(maybeRow)) {
      const id = await ctx.db.insert("bucketKeys", { ...named, keys: [], retired: [], mintLockedUntil });
      return { id, mintLockedUntil };
    }
    if (maybeRow.value.mintLockedUntil > now) return "waiting" as const;
    await ctx.db.patch(maybeRow.value._id, { mintLockedUntil });
    return { id: maybeRow.value._id, mintLockedUntil };
  },
});

/** Gives up a turn to make a key that came to nothing. */
export const releaseMint = internalMutation({
  args: releaseArgs.fields,
  returns: v.null(),
  handler: async (ctx, { id, mintLockedUntil }) => {
    const maybeRow = Option.fromNullOr(await ctx.db.get(id));
    if (Option.exists(maybeRow, (row) => row.mintLockedUntil === mintLockedUntil)) await ctx.db.patch(id, { mintLockedUntil: 0 });
  },
});

/**
 * Keeps a new key and ends the turn to make one. A key already kept that is newer than `keepIfMadeAfter` keeps its place
 * instead, and the new token is handed back to delete: nobody has used it. The oldest key beyond the two kept is retired.
 * Answers the retired tokens whose expiry has passed, which the caller deletes at Cloudflare. The key is forgotten when
 * its token expires. During disconnect the minter keeps its turn until it finishes the deletion attempt.
 */
export const store = internalMutation({
  args: storeArgs.fields,
  returns: storeResult,
  handler: async (ctx, { key, keepIfMadeAfter, maybeReplacing, now, id, mintLockedUntil }) => {
    const maybeRow = Option.fromNullOr(await ctx.db.get(id));
    if (Option.isNone(maybeRow) || maybeRow.value.mintLockedUntil !== mintLockedUntil) return { deleteTokenIds: [key.tokenId] };
    const row = maybeRow.value;
    // Keep the lock until the minter has tried the DELETE, so beforeEnd waits even after the POST returns.
    if ((await disconnecting(ctx, row.connection)) || !(await connected(ctx, row.connection))) return { deleteTokenIds: [key.tokenId] };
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
 * connection is gone is deleted as a fallback for interrupted disconnect cleanup. A row already removed needs no work.
 */
export const forget = internalMutation({
  args: forgetArgs.fields,
  returns: v.null(),
  handler: async (ctx, { id, tokenId }) => {
    const maybeRow = Option.fromNullOr(await ctx.db.get(id));
    for (const row of Option.toArray(maybeRow)) {
      if (!(await connected(ctx, row.connection))) {
        await ctx.db.delete(row._id);
        continue;
      }
      const gone = row.keys.filter((key) => key.tokenId === tokenId);
      const keys = row.keys.filter((key) => key.tokenId !== tokenId);
      await ctx.db.patch(row._id, { keys, retired: [...row.retired, ...gone.map((key) => ({ tokenId: key.tokenId, expiresAt: key.expiresAt }))] });
    }
  },
});
