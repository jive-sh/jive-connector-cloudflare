import { Array as Arr, Data, Effect, Option, Order, Ref } from "effect";
import { Digest } from "effect/crypto";
import { openCredential, sealCredential, type SystemCtx } from "jive-abstract-connector";
import { bucketId } from "jive-resource-provider-object-store";
import { PROVISIONING_INSTRUCTIONS } from "../../identity";
import { BUCKET_WRITE_SCOPE, PROVISIONING_SCOPE } from "../../oauth-app";
import { BUCKET_KEYS, type KeptKey } from "../bucketKeys";
import { deleteAccountToken, issueAccountToken } from "./accountToken";
import { LINK_SECONDS } from "./download";
import { failure, type CloudflareFailure } from "./failure";
import type { CloudflareHttp, CloudflareToken } from "./http/interface";
import type { R2Bucket } from "./r2";
import type { R2SigningCredential } from "./r2Signing";

/**
 * The S3 keys a connection signs one bucket's reads or writes with: account API tokens whose one policy names only that
 * bucket, for ten minutes. A key's access key ID is its token's id, and its secret the SHA-256 hex of the token's value.
 * https://developers.cloudflare.com/r2/api/tokens/
 *
 * Keys are kept between calls, sealed under CONNECTION_KEY in the component's `bucketKeys` table, and made by one call
 * at a time under a lease, as the abstract lets one call at a time renew a connection's sign-in. A new token can take up to
 * a minute to work everywhere (https://developers.cloudflare.com/r2/reference/consistency/#operations-and-consistency),
 * so the next key is made while the current one still has time to sign, and the current one keeps signing until the next
 * is a minute old. A key under a minute old that R2 rejects is never replaced: the call answers `unavailable`.
 */

export type BucketAccess = "read" | "write";

/** No key can sign the call now; the caller tries again. */
export class BucketKeyUnavailable extends Data.TaggedError("BucketKeyUnavailable")<{ readonly reason: string }> {}

type KeyError = CloudflareFailure | BucketKeyUnavailable;

/** What one call signs its requests and links with. */
export interface BucketKey {
  /** The key this call signs with. */
  readonly current: Effect.Effect<R2SigningCredential, KeyError, CloudflareHttp | Digest.Digest>;
  /** A key in place of `rejected`, which R2 rejected. One under a minute old is never replaced. */
  readonly replace: (rejected: R2SigningCredential) => Effect.Effect<R2SigningCredential, KeyError, CloudflareHttp | Digest.Digest>;
}

const KEY_MS = 10 * 60_000;
/** How long a new token can take to work everywhere, so how old a key is before it signs in place of an older one. */
const SETTLED_MS = 60_000;
/** A key signs only while a link signed with it lasts its full time, with a margin for the call itself. */
const SIGNS_WHILE_LEFT_MS = LINK_SECONDS * 1000 + 30_000;
/** The next key is made when the newest is this old, so it has settled by the time the newest stops signing. */
const NEXT_AFTER_MS = KEY_MS - SIGNS_WHILE_LEFT_MS - SETTLED_MS;
/** How a call waits for another call's key, as the abstract waits for another call's renewal. */
const WAIT_MS = 500;
const WAITS = 60;
const BUCKET_SCOPE = "com.cloudflare.edge.r2.bucket";
const NOT_ACCEPTED_YET = "Cloudflare doesn't accept the bucket's new key yet; try again within a minute";
const STILL_MAKING = "Another call is still making the bucket's key; try again";

/** Whether Cloudflare can be expected to accept the key everywhere. */
export const isSettled = (credential: R2SigningCredential, now: number): boolean => now - credential.madeAt >= SETTLED_MS;

const byMadeAt = Order.mapInput(Order.Number, ({ madeAt }: R2SigningCredential) => madeAt);

/** The key to sign with: the newest settled one with a full link's time left, else the newest one with that time left. */
const chosen = (keys: ReadonlyArray<R2SigningCredential>, now: number): Option.Option<R2SigningCredential> => {
  const signing = Arr.sort(
    keys.filter(({ expiresAt }) => expiresAt - now > SIGNS_WHILE_LEFT_MS),
    byMadeAt,
  );
  return Option.orElse(Arr.last(signing.filter((key) => isSettled(key, now))), () => Arr.last(signing));
};

const ACCESS: Readonly<Record<BucketAccess, { readonly group: string; readonly scopes: ReadonlyArray<string>; readonly doing: string }>> = {
  read: { group: "Workers R2 Storage Bucket Item Read", scopes: [PROVISIONING_SCOPE], doing: "sign an R2 download link" },
  write: { group: "Workers R2 Storage Bucket Item Write", scopes: [PROVISIONING_SCOPE, BUCKET_WRITE_SCOPE], doing: "write R2 objects" },
};

const component = <A>(doing: string, call: () => Promise<A>): Effect.Effect<A, CloudflareFailure> =>
  Effect.tryPromise({ try: call, catch: () => failure(`${doing}: the component couldn't keep the bucket's key`) });

export function* bucketKeyFor({
  ctx,
  connection,
  token,
  bucket,
  access,
}: {
  readonly ctx: SystemCtx;
  readonly connection: string;
  readonly token: CloudflareToken;
  readonly bucket: R2Bucket;
  readonly access: BucketAccess;
}): Effect.fn.Return<BucketKey, CloudflareFailure> {
  const { group, scopes, doing } = ACCESS[access];
  const missing = scopes.filter((scope) => !token.scopes.includes(scope));
  if (missing.length > 0) {
    return yield* failure(
      `This Cloudflare sign-in can't ${doing}: it lacks Cloudflare's ${missing.join(" and ")} permission. An owner of the organization signs Cloudflare in again on its Cloudflare connector page with Buckets checked. ${PROVISIONING_INSTRUCTIONS}`,
    );
  }
  const maybeId = Option.map(bucketId.fromParts({ account: bucket.account, location: bucket.location, name: bucket.name }), ({ id }) => id);
  if (Option.isNone(maybeId)) return yield* failure(`making the key to ${doing}: the bucket has no id`);
  const named = { connection, bucket: maybeId.value, access };
  // Sealed bound to its row's names, so a sealed key copied to another row doesn't open.
  const binding = JSON.stringify([connection, maybeId.value, access]);
  const maybeConnectionKey = () => Option.fromUndefinedOr(process.env["CONNECTION_KEY"]);
  const making = `making the key to ${doing}`;
  const inUse = yield* Ref.make(Option.none<R2SigningCredential>());

  /** The kept keys that open in this row, and the ids of those that don't. */
  const kept = Effect.gen(function* () {
    const rows = yield* component(making, () => ctx.runQuery(BUCKET_KEYS.current, named));
    const opened: Array<R2SigningCredential> = [];
    const unopened: Array<string> = [];
    for (const { tokenId, sealed, keyVersion, madeAt, expiresAt } of rows) {
      const secret = yield* component(making, () => openCredential(maybeConnectionKey(), { sealed, keyVersion }, binding));
      if (typeof secret === "string") unopened.push(tokenId);
      else opened.push({ accessKeyId: tokenId, secretAccessKey: secret.plaintext, madeAt, expiresAt });
    }
    return { opened, unopened };
  });

  /** Makes a key if this call wins the turn to, replacing `replacing`. Another call's turn makes nothing here. */
  const mintIfMine = (replacing: ReadonlyArray<string>, keepIfMadeAfter: number) =>
    Effect.gen(function* () {
      const turn = yield* component(making, () => ctx.runMutation(BUCKET_KEYS.beginMint, { ...named, now: Date.now() }));
      if (turn === "waiting") return;
      if (turn === "ended") return yield* failure("The Cloudflare connection is disconnecting or has ended");
      const release = Effect.ignore(component(making, () => ctx.runMutation(BUCKET_KEYS.releaseMint, turn)));
      yield* Effect.onError(
        Effect.gen(function* () {
          const made = yield* Effect.gen(() =>
            issueAccountToken({
              token,
              name: `Jive ${access} of R2 bucket ${bucket.name}`,
              permissionGroups: [group],
              groupScope: BUCKET_SCOPE,
              resource: `${BUCKET_SCOPE}.${bucket.account}_${bucket.location}_${bucket.name}`,
              lifetimeMs: KEY_MS,
              now: Date.now(),
              doing: making,
            }),
          );
          const madeAt = Date.now();
          const digest = yield* Digest.Digest;
          const secretAccessKey = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(made.value));
          const sealed = yield* component(making, () => sealCredential(maybeConnectionKey(), secretAccessKey, binding));
          if (typeof sealed === "string") {
            yield* Effect.ignore(Effect.gen(() => deleteAccountToken({ token, id: made.id, doing: "deleting a key that couldn't be kept" })));
            return yield* failure(`${making}: CONNECTION_KEY can't seal it`);
          }
          const key: KeptKey = { tokenId: made.id, ...sealed, madeAt, expiresAt: made.expiresAt };
          const { deleteTokenIds } = yield* component(making, () =>
            ctx.runMutation(BUCKET_KEYS.store, { ...turn, key, keepIfMadeAfter, maybeReplacing: [...replacing], now: Date.now() }),
          );
          for (const id of deleteTokenIds) {
            yield* Effect.ignore(
              Effect.gen(() => deleteAccountToken({ token, id, doing: "deleting a bucket's key" })),
              { log: "Warn" },
            );
          }
          if (deleteTokenIds.includes(made.id)) yield* release;
        }),
        () => release,
      );
    });

  /** The key to sign with now, making the next one first when it is due. Waits while another call makes the only one. */
  const settle = (replacing: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      for (let waits = 0; waits < WAITS; waits += 1) {
        const now = Date.now();
        const { opened, unopened } = yield* kept;
        const toReplace = [...replacing, ...unopened];
        const live = opened.filter(({ accessKeyId }) => !toReplace.includes(accessKeyId));
        const maybeNewest = Option.map(Arr.last(Arr.sort(live, byMadeAt)), ({ madeAt }) => madeAt);
        const isNextDue = !Option.exists(maybeNewest, (madeAt) => now - madeAt < NEXT_AFTER_MS);
        // A key this call must replace is still kept: one R2 rejected, or one that doesn't open in this row.
        const isReplacing = toReplace.some((id) => opened.some(({ accessKeyId }) => accessKeyId === id) || unopened.includes(id));
        if (isNextDue || isReplacing) {
          yield* mintIfMine(
            toReplace,
            Option.getOrElse(maybeNewest, () => 0),
          );
          const { opened: afterMint } = yield* kept;
          const maybeMinted = chosen(
            afterMint.filter(({ accessKeyId }) => !toReplace.includes(accessKeyId)),
            Date.now(),
          );
          if (Option.isSome(maybeMinted)) return maybeMinted.value;
        }
        const maybeChosen = chosen(live, now);
        if (Option.isSome(maybeChosen)) return maybeChosen.value;
        yield* Effect.sleep(WAIT_MS);
      }
      return yield* new BucketKeyUnavailable({ reason: STILL_MAKING });
    });

  const current = Effect.gen(function* () {
    const maybeInUse = yield* Ref.get(inUse);
    if (Option.isSome(maybeInUse)) return maybeInUse.value;
    const credential = yield* settle([]);
    yield* Ref.set(inUse, Option.some(credential));
    return credential;
  });

  const replace = (rejected: R2SigningCredential) =>
    Effect.gen(function* () {
      if (!isSettled(rejected, Date.now())) return yield* new BucketKeyUnavailable({ reason: NOT_ACCEPTED_YET });
      const credential = yield* settle([rejected.accessKeyId]);
      yield* Ref.set(inUse, Option.some(credential));
      return credential;
    });

  return { current, replace };
}

/** A key R2 rejected while it was too new to be accepted everywhere: the call answers `unavailable`. */
export const notAcceptedYet = (): BucketKeyUnavailable => new BucketKeyUnavailable({ reason: NOT_ACCEPTED_YET });

export interface DisconnectInput {
  readonly ctx: SystemCtx;
  readonly connection: string;
  readonly token: CloudflareToken;
}

/** The abstract passes the same open token to beforeEnd and end. Only the former receives a component context. */
export const bucketDisconnects = () => {
  const onFailure = new WeakMap<CloudflareToken, Effect.Effect<void>>();
  return {
    *beforeEnd({ ctx, connection, token }: DisconnectInput): Effect.fn.Return<void, CloudflareFailure, CloudflareHttp> {
      const doing = "deleting a bucket key on disconnect";
      const deleteKey = (id: string) => Effect.ignore(Effect.gen(() => deleteAccountToken({ token, id, doing })).pipe(Effect.timeout("4 seconds")));
      const waitUntil = Date.now() + 20_000;
      const lease = yield* component(doing, () => ctx.runMutation(BUCKET_KEYS.pause, { connection }));
      onFailure.set(token, Effect.ignore(component(doing, () => ctx.runMutation(BUCKET_KEYS.resume, { lease }))));
      while (true) {
        const stopWaiting = Date.now() >= waitUntil;
        const { ids, tokens, waiting } = yield* component(doing, () => ctx.runMutation(BUCKET_KEYS.nextBatch, { connection, stopWaiting }));
        if (ids.length === 0) {
          if (!waiting) return;
          yield* Effect.sleep(100);
          continue;
        }
        yield* Effect.forEach(tokens, deleteKey, { concurrency: 8, discard: true });
        yield* component(doing, () => ctx.runMutation(BUCKET_KEYS.drop, { connection, ids }));
      }
    },
    resumeAfterFailure: (token: CloudflareToken) => Option.getOrElse(Option.fromUndefinedOr(onFailure.get(token)), () => Effect.void),
  };
};
