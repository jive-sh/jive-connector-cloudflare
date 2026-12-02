import { v } from "convex/values";

export const refused = v.object({ status: v.literal("refused"), reason: v.string() });
export const pending = v.object({ status: v.literal("pending"), pollAfterMs: v.number() });
/**
 * What the person is shown: Cloudflare's own page and the code, and the page with the code already in it when
 * Cloudflare gives one. Never the device code.
 */
export const started = v.object({
  status: v.literal("started"), requestId: v.string(), userCode: v.string(),
  verificationUrl: v.string(), verificationUrlComplete: v.optional(v.string()), expiresAt: v.number(), pollAfterMs: v.number(),
});
export const terminal = v.union(
  v.object({ status: v.literal("connected"), account: v.string(), previousNotEnded: v.optional(v.string()) }),
  v.object({ status: v.literal("denied"), reason: v.string() }),
  v.object({ status: v.literal("expired") }),
  refused,
);

export const waiting = v.object({
  status: v.literal("waiting"), userCode: v.string(), verificationUrl: v.string(), verificationUrlComplete: v.optional(v.string()), sealed: v.string(), keyVersion: v.number(),
  intervalMs: v.number(), pollAt: v.number(), claim: v.optional(v.string()), lockedUntil: v.optional(v.number()),
});
