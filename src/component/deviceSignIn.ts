import { Effect, Result } from "effect";
import { open, seal } from "jive-abstract-connector";
import { v, type Infer } from "convex/values";
import { api, internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { action, env, internalMutation, type MutationCtx } from "./_generated/server";
import { cloudflare } from "./connector";
import { pending, refused, started, terminal, waiting } from "./cloudflare/deviceState";
import { REFUSALS } from "./cloudflare/failure";

/**
 * The `cf` CLI's device sign-in, which Jive's server runs through this component, the way
 * jive-connector-git-host-github runs the GitHub CLI's. `start` asks Cloudflare for a code and answers Cloudflare's
 * page and the code for the person to approve; `poll` exchanges the sealed device code once the person has, so the
 * token first exists inside the component.
 */

const START_LEASE_MS = 30_000;
const POLL_LEASE_MS = 120_000;
const SLOW_DOWN_MS = 5_000;
const unavailable = { status: "refused", reason: "This Cloudflare sign-in is unavailable to this account." } as const;
const expired = { status: "expired" } as const;
const binding = (owner: string, requestId: string) => `cloudflare-device:${owner}:${requestId}`;

const requestOf = (ctx: MutationCtx, owner: string) => ctx.db.query("deviceSignIns")
  .withIndex("by_owner", (q) => q.eq("owner", owner)).unique();

function instructions(row: Doc<"deviceSignIns">, state: Infer<typeof waiting>, now: number): Infer<typeof started> {
  return {
    status: "started", requestId: row.requestId, userCode: state.userCode,
    verificationUrl: state.verificationUrl, ...(state.verificationUrlComplete === undefined ? {} : { verificationUrlComplete: state.verificationUrlComplete }),
    expiresAt: row.expiresAt, pollAfterMs: Math.max(0, state.pollAt - now),
  };
}

export const start = action({
  args: { owner: v.string(), organization: v.string() },
  returns: v.union(started, refused),
  handler: async (ctx, { owner, organization }): Promise<Infer<typeof started> | Infer<typeof refused>> => {
    const requestId = crypto.randomUUID();
    const reservation = await ctx.runMutation(internal.deviceSignIn.reserve, { owner, organization, requestId });
    if (reservation.status !== "reserved") return reservation;
    const grant = await Effect.runPromise(Effect.result(cloudflare.startDevice()));
    if (Result.isFailure(grant)) {
      await ctx.runMutation(internal.deviceSignIn.cancelStart, { owner, requestId });
      return { status: "refused", reason: "Cloudflare couldn't start the sign-in. Try again." };
    }
    const sealed = await seal(env.CONNECTION_KEY, grant.success.deviceCode, binding(owner, requestId));
    if (typeof sealed === "string") {
      await ctx.runMutation(internal.deviceSignIn.cancelStart, { owner, requestId });
      return { status: "refused", reason: "Jive couldn't protect the Cloudflare sign-in request." };
    }
    const { userCode, verificationUrl, verificationUrlComplete, intervalMs, expiresAt } = grant.success;
    return await ctx.runMutation(internal.deviceSignIn.activate, {
      owner, requestId, userCode, verificationUrl, intervalMs, expiresAt, ...sealed,
      ...(verificationUrlComplete === null ? {} : { verificationUrlComplete }),
    });
  },
});

export const reserve = internalMutation({
  args: { owner: v.string(), organization: v.string(), requestId: v.string() },
  returns: v.union(v.object({ status: v.literal("reserved") }), started, refused),
  handler: async (ctx, args) => {
    const now = Date.now();
    const row = await requestOf(ctx, args.owner);
    if (row?.state.status === "waiting" && (row.state.lockedUntil ?? 0) > now && row.expiresAt <= now) {
      return { status: "refused" as const, reason: "A Cloudflare sign-in is already in progress for this account." };
    }
    if (row !== null && row.expiresAt > now && row.state.status !== "finished") {
      if (row.organization === args.organization && row.state.status === "waiting") return instructions(row, row.state, now);
      return { status: "refused" as const, reason: "A Cloudflare sign-in is already in progress for this account." };
    }
    const reservation = { ...args, expiresAt: now + START_LEASE_MS, state: { status: "starting" as const } };
    if (row === null) await ctx.db.insert("deviceSignIns", reservation);
    else await ctx.db.patch(row._id, reservation);
    return { status: "reserved" as const };
  },
});

export const cancelStart = internalMutation({
  args: { owner: v.string(), requestId: v.string() },
  returns: v.null(),
  handler: async (ctx, { owner, requestId }) => {
    const row = await requestOf(ctx, owner);
    if (row?.requestId === requestId && row.state.status === "starting") await ctx.db.delete(row._id);
    return null;
  },
});

export const activate = internalMutation({
  args: {
    owner: v.string(), requestId: v.string(), userCode: v.string(), verificationUrl: v.string(), verificationUrlComplete: v.optional(v.string()),
    intervalMs: v.number(), expiresAt: v.number(),
    sealed: v.string(), keyVersion: v.number(),
  },
  returns: v.union(started, refused),
  handler: async (ctx, { owner, requestId, expiresAt, ...grant }) => {
    const row = await requestOf(ctx, owner);
    const now = Date.now();
    if (row?.requestId !== requestId || row.state.status !== "starting" || expiresAt <= now) return unavailable;
    const state = { status: "waiting" as const, ...grant, pollAt: now + grant.intervalMs };
    await ctx.db.patch(row._id, { expiresAt, state });
    return instructions({ ...row, expiresAt }, state, now);
  },
});

const connectionUse = v.object({ organization: v.string(), reach: v.array(v.string()) });

export const poll = action({
  args: { owner: v.string(), requestId: v.string(), uses: v.array(connectionUse) },
  returns: v.union(pending, terminal),
  handler: async (ctx, { owner, requestId, uses }): Promise<Infer<typeof pending> | Infer<typeof terminal>> => {
    const claimId = crypto.randomUUID();
    const claimed = await ctx.runMutation(internal.deviceSignIn.claim, {
      owner, requestId, claimId, organizations: uses.map((use) => use.organization),
    });
    if (claimed.status !== "claimed") return claimed;
    const code = await open(env.CONNECTION_KEY, claimed, binding(owner, requestId));
    let result: Infer<typeof terminal> | { status: "retry"; extraMs: number };
    if (typeof code === "string") {
      result = { status: "refused", reason: "Jive couldn't open the Cloudflare sign-in request. Try again." };
    } else {
      const answer = await ctx.runAction(api.connection.connectShared, { owner, uses, blob: JSON.stringify({ deviceCode: code.plaintext }) });
      if (answer.status === "connected") {
        result = {
          status: "connected", account: answer.account.name,
          ...("previousNotEnded" in answer && typeof answer.previousNotEnded === "string" ? { previousNotEnded: answer.previousNotEnded } : {}),
        };
      } else {
        switch (answer.reason) {
          case `connecting failed: ${REFUSALS.pending}`: result = { status: "retry", extraMs: 0 }; break;
          case `connecting failed: ${REFUSALS.slowDown}`: result = { status: "retry", extraMs: SLOW_DOWN_MS }; break;
          case `connecting failed: ${REFUSALS.denied}`: result = { status: "denied", reason: REFUSALS.denied }; break;
          case `connecting failed: ${REFUSALS.expired}`: result = expired; break;
          default: result = { status: "refused", reason: answer.reason };
        }
      }
    }
    return await ctx.runMutation(internal.deviceSignIn.finishPoll, { owner, requestId, claimId, result });
  },
});

export const claim = internalMutation({
  args: { owner: v.string(), requestId: v.string(), claimId: v.string(), organizations: v.array(v.string()) },
  returns: v.union(v.object({ status: v.literal("claimed"), sealed: v.string(), keyVersion: v.number() }), pending, terminal),
  handler: async (ctx, { owner, requestId, claimId, organizations }) => {
    const row = await requestOf(ctx, owner);
    if (row?.requestId !== requestId || !organizations.includes(row.organization)) return unavailable;
    const { state } = row;
    if (state.status === "finished") return state.result;
    const now = Date.now();
    if (state.status === "waiting" && (state.lockedUntil ?? 0) > now) {
      return { status: "pending" as const, pollAfterMs: Math.max(1000, state.pollAt - now) };
    }
    if (row.expiresAt <= now) {
      await ctx.db.patch(row._id, { state: { status: "finished", result: expired } });
      return expired;
    }
    if (state.status !== "waiting") return unavailable;
    if (state.pollAt > now) {
      return { status: "pending" as const, pollAfterMs: Math.max(1000, state.pollAt - now) };
    }
    await ctx.db.patch(row._id, {
      state: { ...state, pollAt: now + state.intervalMs, claim: claimId, lockedUntil: now + POLL_LEASE_MS },
    });
    return { status: "claimed" as const, sealed: state.sealed, keyVersion: state.keyVersion };
  },
});

export const finishPoll = internalMutation({
  args: {
    owner: v.string(), requestId: v.string(), claimId: v.string(),
    result: v.union(terminal, v.object({ status: v.literal("retry"), extraMs: v.number() })),
  },
  returns: v.union(pending, terminal),
  handler: async (ctx, { owner, requestId, claimId, result }) => {
    const row = await requestOf(ctx, owner);
    if (row?.requestId !== requestId || row.state.status !== "waiting" || row.state.claim !== claimId) return unavailable;
    const now = Date.now();
    if (result.status !== "retry" || row.expiresAt <= now) {
      const terminalResult = result.status === "retry" ? expired : result;
      await ctx.db.patch(row._id, { state: { status: "finished", result: terminalResult } });
      return terminalResult;
    }
    const { userCode, verificationUrl, verificationUrlComplete, sealed, keyVersion } = row.state;
    const intervalMs = row.state.intervalMs + result.extraMs;
    await ctx.db.patch(row._id, { state: { status: "waiting", userCode, verificationUrl, ...(verificationUrlComplete === undefined ? {} : { verificationUrlComplete }), sealed, keyVersion, intervalMs, pollAt: now + intervalMs } });
    return { status: "pending" as const, pollAfterMs: intervalMs };
  },
});
