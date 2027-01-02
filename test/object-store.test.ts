import { afterEach, beforeEach, expect, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { convexTest, type TestConvex } from "convex-test";
import { Array as Arr, Effect, Layer, Option, Record, Schema } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { Base64 } from "effect/encoding";
import { defineConnector } from "jive-abstract-connector";
import { failure, REFUSALS } from "../src/component/cloudflare/failure";
import { CLOUDFLARE, cloudflareHttpLayer } from "../src/component/cloudflare/http/impl";
import { CloudflareHttp, type ICloudflareHttp } from "../src/component/cloudflare/http/interface";
import { removeObject } from "../src/component/cloudflare/objects";
import { bucketKeyFor } from "../src/component/cloudflare/signingKey";
import { cloudflareSystem } from "../src/component/cloudflare/system";
import schema from "../src/component/schema";
import { BUCKET_WRITE_SCOPE, PROVISIONING_SCOPE } from "../src/oauth-app";
import { PROVIDERS } from "../src/providers";
import { ACCOUNT, FakeAccount, OAUTH_ACCESS, READ_GROUP, WRITE_GROUP } from "./fake-account";
import { connectedAs, connectionKey } from "./json";

/** A workflow's bucket grant on the component, with Cloudflare's token API and R2 behind it as a fake on this machine. */

const BUCKET = "compile-inputs";
const OTHER_BUCKET = "release-notes";
const id = `${ACCOUNT}/default/${BUCKET}`;
const organization = "open-empires";
const key = "toolchain/MSVC 2022 + résumé.txt";
/** What a sign-in made by version 0.3.0 holds for buckets, before writes needed more. */
const SCOPES_BEFORE_WRITES = ["account:read", "workers-r2.metadata_read", "workers-r2-bucket-item.read"];
const MINUTE = 60_000;
/** The custom metadata a removal's marker carries, as the README names it for other readers of the bucket. */
const REMOVAL = "jive-removal";
const REMOVAL_AT = "jive-removal-at";

const Ready = Schema.Struct({
  status: Schema.Literal("ready"),
  url: Schema.String,
  expiresAt: Schema.Number,
  headers: Schema.Record(Schema.String, Schema.String),
  version: Schema.String,
});
const Written = Schema.Struct({ status: Schema.Literal("written"), version: Schema.String });
const Conflict = Schema.Struct({ status: Schema.Literal("conflict"), currentVersion: Schema.OptionFromNullOr(Schema.String) });
const Listed = Schema.Struct({
  status: Schema.Literal("listed"),
  objects: Schema.Array(Schema.Struct({ key: Schema.String, size: Schema.Number, version: Schema.String })),
  cursor: Schema.OptionFromNullOr(Schema.String),
});
const Removed = Schema.Struct({ status: Schema.Literal("removed") });
const Refused = Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String });
const Unavailable = Schema.Struct({ status: Schema.Literal("unavailable"), reason: Schema.String });

let r2: FakeAccount;
let t: TestConvex<typeof schema>;
let connection: string;

const connect = async (org = organization) =>
  connectedAs(
    await t.action(makeFunctionReference<"action">("connection:connect"), {
      organization: org,
      reach: [ACCOUNT],
      blob: JSON.stringify({ deviceCode: "fake-code" }),
      requested: [{ provider: "object-store", resourceType: "bucket" }],
    }),
  ).connection;

/** The component, its sign-in read as `scopesOf` says a sealed one holds. */
const mount = async (scopesOf: (scopes: ReadonlyArray<string>) => ReadonlyArray<string>) => {
  const system = cloudflareSystem({
    addresses: () => ({ api: r2.address, auth: r2.address, maybeR2: Option.some(r2.address) }),
    bucketKeyFor,
  });
  const connector = defineConnector({
    providers: PROVIDERS,
    system: { ...system, tokenOf: (blob: string) => ({ ...system.tokenOf(blob), scopes: scopesOf(system.tokenOf(blob).scopes) }) },
    requireAccountActivation: () => false,
  });
  t = convexTest(schema, {
    "/convex/_generated/api.js": async () => ({}),
    "/convex/connection.ts": async () => connector.connection,
    "/convex/buckets.ts": async () => connector.resourceType("bucket"),
    "/convex/bucketKeys.ts": () => import("../src/component/bucketKeys"),
  });
  connection = await connect();
};

beforeEach(async () => {
  r2 = new FakeAccount();
  process.env["CONNECTION_KEY"] = connectionKey(51);
  await mount((scopes) => scopes);
});

afterEach(async () => {
  delete process.env["CONNECTION_KEY"];
  await r2.stop();
});

/** A write's arguments as a connector takes them: a null version creates the key. */
const encodeWrite = Schema.encodeSync(Schema.Struct({ key: Schema.String, bytesBase64: Schema.String, ifVersion: Schema.OptionFromNullOr(Schema.String) }));

const on = (name: string, args: Readonly<Record<string, unknown>>): Promise<unknown> =>
  t.action(makeFunctionReference<"action">(`buckets:${name}`), { connection, organization, id, ...args });
const put = (text: string, maybeIfVersion: Option.Option<string>, at = key) =>
  on("putObject", encodeWrite({ key: at, bytesBase64: Base64.encode(text), ifVersion: maybeIfVersion }));
const remove = (ifVersion: string, at = key) => on("removeObject", { key: at, ifVersion });
const read = (at = key, bucket = BUCKET) => on("getObject", { key: at, id: `${ACCOUNT}/default/${bucket}` });
const list = async (prefix = "toolchain/") => Schema.decodeUnknownSync(Listed)(await on("listObjects", { prefix })).objects;
const written = async (answer: Promise<unknown>) => Schema.decodeUnknownSync(Written)(await answer).version;
const conflicted = async (answer: Promise<unknown>) => Schema.decodeUnknownSync(Conflict)(await answer).currentVersion;
/** The text a read's signed link downloads from R2, sent with the headers the read answered, as a downloader must. */
const downloaded = async (answer: unknown): Promise<{ readonly version: string; readonly text: string }> => {
  const ready = Schema.decodeUnknownSync(Ready)(answer);
  const response = await fetch(ready.url, { headers: ready.headers });
  expect(response.status).toBe(200);
  return { version: ready.version, text: await response.text() };
};
const stored = () => Option.fromUndefinedOr(r2.objects.get(`${BUCKET}/${key}`));
const removalOf = () => Option.flatMap(stored(), ({ metadata }) => Record.get(metadata, REMOVAL));
const deletesSent = () => r2.s3.filter((request) => request.startsWith("DELETE")).length;
const readTokens = () => r2.made.filter(({ groups }) => groups.includes(READ_GROUP));

test("writes a new object, then a change built on its version, and each write's version is the one a listing and a read give", async () => {
  const first = await written(put("v1", Option.none()));
  expect(await list()).toEqual([{ key, size: 2, version: first }]);
  expect(await downloaded(await read())).toEqual({ version: first, text: "v1" });

  const second = await written(put("second", Option.some(first)));
  expect(second).not.toBe(first);
  expect(await list()).toEqual([{ key, size: 6, version: second }]);
  expect(await downloaded(await read())).toEqual({ version: second, text: "second" });
});

test("a write on a stale version, and a create of a key that holds an object, change nothing and answer the version it holds", async () => {
  const current = r2.store(BUCKET, key, "theirs").etag;
  expect(await conflicted(put("mine", Option.some("0".repeat(32))))).toEqual(Option.some(current));
  expect(await conflicted(put("mine", Option.none()))).toEqual(Option.some(current));
  expect(await conflicted(put("mine", Option.some('a", "*')))).toEqual(Option.some(current));
  expect(Option.map(stored(), ({ etag }) => etag)).toEqual(Option.some(current));
});

test("a removal at the current version removes the object, and one at a stale version removes nothing", async () => {
  const current = r2.store(BUCKET, key, "theirs").etag;
  expect(await conflicted(remove("0".repeat(32)))).toEqual(Option.some(current));
  expect(Option.isSome(stored())).toBe(true);

  expect(Schema.decodeUnknownSync(Removed)(await remove(current))).toEqual({ status: "removed" });
  expect(await read()).toEqual({ status: "missing" });
  expect(await list()).toEqual([]);
  expect(await conflicted(remove(current))).toEqual(Option.none());
});

test("while a removal's marker stands, no read or listing sees it and nothing is written over it", async () => {
  const current = r2.store(BUCKET, key, "theirs").etag;
  const { promise: deleting, resolve: letDelete } = Promise.withResolvers<void>();
  const { promise: marked, resolve: markerWritten } = Promise.withResolvers<void>();
  r2.beforeDelete = async () => {
    markerWritten();
    await deleting;
  };
  const removal = remove(current);
  await marked;

  expect(removalOf()).toEqual(Option.some("in-progress"));
  expect(await list()).toEqual([]);
  expect(await read()).toEqual({ status: "missing" });
  expect(await conflicted(put("built on what was removed", Option.some(current)))).toEqual(Option.none());
  expect(await put("a new object", Option.none())).toMatchObject({ status: "unavailable" });

  letDelete();
  expect(await removal).toEqual({ status: "removed" });
  expect(Option.isNone(stored())).toBe(true);
  const created = await written(put("a new object", Option.none()));
  expect(await downloaded(await read())).toEqual({ version: created, text: "a new object" });
});

test("a link is issued with an if-match header naming the answered version, and downloads that version with it", async () => {
  const current = r2.store(BUCKET, key, "theirs").etag;
  const answer = Schema.decodeUnknownSync(Ready)(await read());
  expect(answer.headers).toEqual({ "if-match": `"${current}"` });
  expect(Option.fromNullOr(new URL(answer.url).searchParams.get("X-Amz-SignedHeaders"))).toEqual(Option.some("host;if-match"));
  expect(await downloaded(answer)).toEqual({ version: current, text: "theirs" });
});

test("a link answers 412 once a write changed the object after it was issued", async () => {
  const current = r2.store(BUCKET, key, "theirs").etag;
  const { url, headers } = Schema.decodeUnknownSync(Ready)(await read());
  await written(put("newer", Option.some(current)));
  expect((await fetch(url, { headers })).status).toBe(412);
});

test("a link answers 412 while a removal's marker stands, and 404 once the object is gone", async () => {
  const current = r2.store(BUCKET, key, "theirs").etag;
  const { url, headers } = Schema.decodeUnknownSync(Ready)(await read());
  const { promise: deleting, resolve: letDelete } = Promise.withResolvers<void>();
  const { promise: marked, resolve: markerWritten } = Promise.withResolvers<void>();
  r2.beforeDelete = async () => {
    markerWritten();
    await deleting;
  };
  const removal = remove(current);
  await marked;
  expect((await fetch(url, { headers })).status).toBe(412);
  letDelete();
  expect(await removal).toEqual({ status: "removed" });
  expect((await fetch(url, { headers })).status).toBe(404);
});

test("a download that leaves the if-match header out, or changes it, is refused: the header is signed into the link", async () => {
  r2.store(BUCKET, key, "theirs");
  const { url } = Schema.decodeUnknownSync(Ready)(await read());
  expect((await fetch(url)).status).toBe(403);
  expect((await fetch(url, { headers: { "if-match": "*" } })).status).toBe(403);
});

test("two removals of one version at once remove it once", async () => {
  const current = r2.store(BUCKET, key, "theirs").etag;
  const answers = await Promise.all([remove(current), remove(current)]);
  expect(answers).toContainEqual({ status: "removed" });
  expect(answers).toContainEqual(Schema.encodeSync(Conflict)({ status: "conflict", currentVersion: Option.none() }));
  expect(answers.filter((answer) => Schema.is(Removed)(answer))).toHaveLength(1);
  expect(Option.isNone(stored())).toBe(true);
});

test("a removal and a write built on the same version at once never lose the write", async () => {
  for (let round = 0; round < 20; round += 1) {
    const current = r2.store(BUCKET, key, `round ${round}`).etag;
    const [removal, write] = await Promise.all([remove(current), put(`newer ${round}`, Option.some(current))]);
    if (Schema.is(Written)(write)) {
      // The write landed first, so the removal found the key changed and kept it.
      expect(removal).toEqual({ status: "conflict", currentVersion: write.version });
      expect(Option.map(stored(), ({ etag }) => etag)).toEqual(Option.some(write.version));
    } else {
      expect(removal).toEqual({ status: "removed" });
      expect(Schema.decodeUnknownSync(Conflict)(write).currentVersion).toEqual(Option.none());
      expect(Option.isNone(stored())).toBe(true);
    }
  }
});

/** Runs `body`, answering what the console was given meanwhile. */
const logsOf = async (body: () => Promise<void>): Promise<ReadonlyArray<string>> => {
  const logged: Array<string> = [];
  const { log, info, warn, error, debug } = console;
  const record = (...parts: ReadonlyArray<unknown>) => {
    logged.push(parts.map((part) => String(part)).join(" "));
  };
  Object.assign(console, { log: record, info: record, warn: record, error: record, debug: record });
  try {
    await body();
  } finally {
    Object.assign(console, { log, info, warn, error, debug });
  }
  return logged;
};

test("a removal whose delete of its marker R2 refuses once with a 4xx deletes it again, and leaves no marker", async () => {
  const current = r2.store(BUCKET, key, "theirs").etag;
  r2.deleteAnswers = [429];
  const logged = await logsOf(async () => {
    expect(await remove(current)).toEqual({ status: "removed" });
  });
  expect(deletesSent()).toBe(2);
  expect(Option.isNone(stored())).toBe(true);
  expect(logged.filter((line) => line.includes("marker"))).toEqual([]);
});

test("a removal whose delete R2 refuses twice with a 4xx leaves the marker, answers removed, and logs one warning holding no secret", async () => {
  const current = r2.store(BUCKET, key, "theirs").etag;
  r2.deleteAnswers = [429, 429];
  const logged = await logsOf(async () => {
    expect(await remove(current)).toEqual({ status: "removed" });
  });
  expect(deletesSent()).toBe(2);
  expect(removalOf()).toEqual(Option.some("in-progress"));
  expect(logged.filter((line) => line.includes("marker"))).toHaveLength(1);
  for (const secret of [OAUTH_ACCESS, ...r2.secrets()]) for (const line of logged) expect(line).not.toContain(secret);
});

test("a removal whose delete R2 answers with a 5xx doesn't delete again, since whether that one can still land isn't documented", async () => {
  const current = r2.store(BUCKET, key, "theirs").etag;
  r2.deleteAnswers = [503];
  expect(await remove(current)).toEqual({ status: "removed" });
  expect(deletesSent()).toBe(1);
  expect(removalOf()).toEqual(Option.some("in-progress"));
});

test("a removal whose delete of its marker got no answer doesn't delete again, since that delete may still land", async () => {
  const sent: Array<string> = [];
  const credential = { accessKeyId: "a".repeat(32), secretAccessKey: "fake-secret", madeAt: Date.now() - 5 * MINUTE, expiresAt: Date.now() + 5 * MINUTE };
  const http: ICloudflareHttp = {
    *api() {
      return yield* Effect.die("no Cloudflare API call here");
    },
    *apiForm() {
      return yield* Effect.die("no Cloudflare Pages deployment here");
    },
    *apiMultipart() {
      return yield* Effect.die("no Cloudflare multipart upload here");
    },
    *pagesAssets() {
      return yield* Effect.die("no Cloudflare Pages asset call here");
    },
    *oauthToken() {
      return yield* Effect.die("no sign-in here");
    },
    *deviceAuthorization() {
      return yield* Effect.die("no sign-in here");
    },
    *revoke() {
      return yield* Effect.die("no sign-in here");
    },
    r2Url: ({ bucket, key: at }) => new URL(`https://${ACCOUNT}.r2.cloudflarestorage.com/${bucket}/${at}`),
    *r2({ method }) {
      sent.push(method);
      // The connection drops before R2 answers the delete.
      if (method === "DELETE") return yield* failure("Cloudflare didn't answer DELETE of an R2 object");
      return { status: 200, text: "", headers: { etag: '"0123456789abcdef0123456789abcdef"' } };
    },
  };
  const answer = await Effect.runPromise(
    Effect.provide(
      Effect.gen(() =>
        removeObject({
          object: { account: ACCOUNT, maybeJurisdiction: Option.none(), bucket: BUCKET, key },
          key: { current: Effect.succeed(credential), replace: () => Effect.succeed(credential) },
          ifVersion: "f".repeat(32),
        }),
      ),
      Layer.mergeAll(Layer.succeed(CloudflareHttp, http), SecureRandom.layerWebCrypto, Digest.layerWebCrypto),
    ),
  );
  expect(answer).toEqual({ status: "removed" });
  expect(sent).toEqual(["PUT", "DELETE"]);
});

/** Leaves the marker at the key as if it had been written `msAgo`. */
const markerWrittenAgo = (msAgo: number) => {
  for (const marker of Option.toArray(stored())) {
    const at = Date.now() - msAgo;
    r2.objects.set(`${BUCKET}/${key}`, { ...marker, lastModified: at, metadata: { ...marker.metadata, [REMOVAL_AT]: String(at) } });
  }
};

test("a removal whose delete failed is removed for every caller, and a create writes over its marker after an hour", async () => {
  const current = r2.store(BUCKET, key, "theirs").etag;
  r2.deleteAnswers = [503];
  expect(await remove(current)).toEqual({ status: "removed" });

  expect(await list()).toEqual([]);
  expect(await read()).toEqual({ status: "missing" });
  expect(await put("new", Option.none())).toMatchObject({ status: "unavailable" });

  markerWrittenAgo(61 * MINUTE);
  const created = await written(put("new", Option.none()));
  expect(await list()).toEqual([{ key, size: 3, version: created }]);
});

test("a marker carries the time it was written, so one whose HEAD has no Last-Modified is still replaced after an hour", async () => {
  const current = r2.store(BUCKET, key, "theirs").etag;
  r2.deleteAnswers = [503];
  const before = Date.now();
  expect(await remove(current)).toEqual({ status: "removed" });
  const writtenAt = Number(Option.getOrThrow(Option.flatMap(stored(), ({ metadata }) => Record.get(metadata, REMOVAL_AT))));
  expect(writtenAt).toBeGreaterThanOrEqual(before);
  expect(writtenAt).toBeLessThanOrEqual(Date.now());

  r2.omitsLastModified = true;
  markerWrittenAgo(61 * MINUTE);
  const created = await written(put("new", Option.none()));
  expect(await list()).toEqual([{ key, size: 3, version: created }]);
});

test("an object the listing names without an etag is listed with the version a HEAD gives, and the page isn't failed", async () => {
  const unnamed = r2.store(BUCKET, "toolchain/a.txt", "a").etag;
  const named = r2.store(BUCKET, "toolchain/b.txt", "bb").etag;
  r2.listsWithoutEtag.add("toolchain/a.txt");
  expect(await list()).toEqual([
    { key: "toolchain/a.txt", size: 1, version: unnamed },
    { key: "toolchain/b.txt", size: 2, version: named },
  ]);
});

/** The bucket keys the component keeps, as its table holds them. */
const keptKeys = () => t.run(async ({ db }) => await db.query("bucketKeys").collect());
/** Moves every kept key of `access`, and its token at Cloudflare, back in time by `ms`, as if made that much earlier. */
const olderBy = async (access: string, ms: number) => {
  const group = access === "read" ? READ_GROUP : WRITE_GROUP;
  r2.tokens = r2.tokens.map((token) => (token.groups.includes(group) ? { ...token, madeAt: token.madeAt - ms } : token));
  await t.run(async ({ db }) => {
    for (const row of await db.query("bucketKeys").collect()) {
      if (row.access === access) await db.patch(row._id, { keys: row.keys.map((one) => ({ ...one, madeAt: one.madeAt - ms, expiresAt: one.expiresAt - ms })) });
    }
  });
};
const lastSigner = () => Option.map(Arr.last(r2.signedBy), ({ tokenId }) => tokenId);

test("reads within a key's life sign with one key, and writes with another, each reaching only the bucket for ten minutes", async () => {
  const before = Date.now();
  const first = await written(put("v1", Option.none()));
  for (let index = 0; index < 5; index += 1) expect(await downloaded(await read())).toEqual({ version: first, text: "v1" });
  await written(put("v2", Option.some(first)));
  const resource = `com.cloudflare.edge.r2.bucket.${ACCOUNT}_default_${BUCKET}`;
  expect(r2.made.map(({ groups, resource: named, name }) => ({ groups, resource: named, name }))).toEqual([
    { groups: [WRITE_GROUP], resource, name: `Jive write of R2 bucket ${BUCKET}` },
    { groups: [READ_GROUP], resource, name: `Jive read of R2 bucket ${BUCKET}` },
  ]);
  for (const { expiresOn } of r2.made) expect(Date.parse(expiresOn)).toBeLessThanOrEqual(before + 10 * MINUTE + 1_000);
  expect(r2.deletedTokens).toEqual([]);
});

test("six reads at once with no key make one key, delete none, and every link downloads", async () => {
  r2.store(BUCKET, key, "theirs");
  const answers = await Promise.all(Array.from({ length: 6 }, () => read()));
  expect(readTokens()).toHaveLength(1);
  expect(r2.deletedTokens).toEqual([]);
  for (const answer of answers) expect(await downloaded(answer)).toMatchObject({ text: "theirs" });
});

test("a key is kept while it is fresh: a second store keeps the key already there and hands back the new token to delete", async () => {
  const named = { connection, bucket: id, access: "read" };
  const keyOf = (tokenId: string) => ({ tokenId, sealed: "sealed", keyVersion: 1, madeAt: Date.now(), expiresAt: Date.now() + 10 * MINUTE });
  const store = async (tokenId: string) => {
    const turn = await t.mutation(makeFunctionReference<"mutation">("bucketKeys:beginMint"), { ...named, now: Date.now() });
    return t.mutation(makeFunctionReference<"mutation">("bucketKeys:store"), {
      ...turn,
      key: keyOf(tokenId),
      keepIfMadeAfter: Date.now() - MINUTE,
      maybeReplacing: [],
      now: Date.now(),
    });
  };
  expect(await store("1".repeat(32))).toEqual({ deleteTokenIds: [] });
  expect(await store("2".repeat(32))).toEqual({ deleteTokenIds: ["2".repeat(32)] });
  expect((await keptKeys()).flatMap(({ keys }) => keys.map(({ tokenId }) => tokenId))).toEqual(["1".repeat(32)]);
});

test("the next key is made early, and the old one signs until the new one is a minute old", async () => {
  r2.store(BUCKET, key, "theirs");
  await downloaded(await read());
  const maybeFirst = Arr.head(readTokens());
  await olderBy("read", 3.6 * MINUTE);
  // A new key is made now, but Cloudflare may not accept it everywhere yet, so the old one still signs.
  r2.acceptsTokensAfterMs = 2 * MINUTE;
  await downloaded(await read());
  expect(readTokens()).toHaveLength(2);
  expect(lastSigner()).toEqual(Option.map(maybeFirst, ({ id: made }) => made));

  r2.acceptsTokensAfterMs = 0;
  await olderBy("read", 1.1 * MINUTE);
  await downloaded(await read());
  expect(lastSigner()).toEqual(Option.map(Arr.get(readTokens(), 1), ({ id: made }) => made));
  expect(readTokens()).toHaveLength(2);
  expect(r2.deletedTokens).toEqual([]);
});

test("rotation deletes a token at Cloudflare only once its recorded expiry has passed", async () => {
  r2.store(BUCKET, key, "theirs");
  await read();
  await olderBy("read", 3.6 * MINUTE);
  await read();
  await olderBy("read", 7 * MINUTE);
  // The first key has expired and the second is too old to sign a full link, so a third is made.
  await downloaded(await read());
  const reads = readTokens();
  expect(reads).toHaveLength(3);
  expect(r2.deletedTokens).toEqual(reads.slice(0, 1).map(({ id: made }) => made));
});

test("a key younger than a minute that R2 rejects is never replaced: the call answers unavailable", async () => {
  r2.store(BUCKET, key, "theirs");
  r2.acceptsTokensAfterMs = 10 * MINUTE;
  const answer = Schema.decodeUnknownSync(Unavailable)(await read());
  expect(answer.reason).toContain("doesn't accept the bucket's new key yet");
  expect(readTokens()).toHaveLength(1);

  // At a minute old the key is replaced once, and the replacement, new itself, isn't replaced again.
  await olderBy("read", 1.1 * MINUTE);
  expect(await read()).toMatchObject({ status: "unavailable" });
  expect(readTokens()).toHaveLength(2);

  r2.acceptsTokensAfterMs = 0;
  expect(await downloaded(await read())).toMatchObject({ text: "theirs" });
  expect(readTokens()).toHaveLength(2);
});

test("a key over a minute old that R2 rejects is replaced once and the request sent once more", async () => {
  await written(put("v1", Option.none()));
  await read();
  await olderBy("read", 1.1 * MINUTE);
  // The read key is revoked at Cloudflare while the component still keeps it.
  r2.tokens = r2.tokens.filter(({ groups }) => !groups.includes(READ_GROUP));
  r2.s3 = [];
  expect(await downloaded(await read())).toMatchObject({ text: "v1" });
  expect(r2.s3).toEqual([`HEAD /${BUCKET}/${key}`, `HEAD /${BUCKET}/${key}`, `GET /${BUCKET}/${key}`]);
  expect(readTokens()).toHaveLength(2);
});

test("a key sealed for another bucket's row doesn't open in this one, and a new key is made instead of signing with the wrong secret", async () => {
  r2.store(BUCKET, key, "mine");
  r2.store(OTHER_BUCKET, key, "theirs");
  await read(key, BUCKET);
  await read(key, OTHER_BUCKET);
  await olderBy("read", 1.1 * MINUTE);
  await t.run(async ({ db }) => {
    const rows = await db.query("bucketKeys").collect();
    for (const { first, second } of Option.toArray(Option.all({ first: Arr.get(rows, 0), second: Arr.get(rows, 1) }))) {
      await db.patch(first._id, { keys: second.keys });
      await db.patch(second._id, { keys: first.keys });
    }
  });
  r2.s3 = [];
  r2.signedBy = [];
  expect(await downloaded(await read(key, BUCKET))).toMatchObject({ text: "mine" });
  // Every request after the swap was signed with a key R2 accepted.
  expect(r2.signedBy.length).toBe(r2.s3.length);
  expect(readTokens()).toHaveLength(3);
});

test("the kept key is sealed, forgotten once its token expires, and deleted at Cloudflare at the next new key after that", async () => {
  await written(put("v1", Option.none()));
  const row = Option.getOrThrow(Arr.head(await keptKeys()));
  const kept = Option.getOrThrow(Arr.head(row.keys));
  const made = Option.getOrThrow(Arr.head(r2.made));
  expect(kept.tokenId).toBe(made.id);
  for (const secret of r2.secrets()) expect(JSON.stringify(await keptKeys())).not.toContain(secret);
  const scheduled = await t.run(async ({ db }) => await db.system.query("_scheduled_functions").collect());
  expect(scheduled.map(({ name, scheduledTime }) => ({ name, scheduledTime }))).toEqual([{ name: "bucketKeys:forget", scheduledTime: kept.expiresAt }]);

  await olderBy("write", 11 * MINUTE);
  await t.mutation(makeFunctionReference<"mutation">("bucketKeys:forget"), { id: row._id, tokenId: kept.tokenId });
  expect((await keptKeys()).map(({ keys, retired }) => ({ keys: keys.length, retired: retired.map(({ tokenId }) => tokenId) }))).toEqual([
    { keys: 0, retired: [made.id] },
  ]);
  await written(put("v2", Option.none(), "toolchain/other.txt"));
  expect(r2.deletedTokens).toEqual([made.id]);
});

const disconnect = () => t.action(makeFunctionReference<"action">("connection:disconnect"), { connection, organization });

test("disconnect deletes kept and retired tokens before revocation and leaves another connection on the same account alone", async () => {
  await written(put("v1", Option.none()));
  await read();
  await olderBy("read", 3.6 * MINUTE);
  await read();
  await olderBy("read", 3.6 * MINUTE);
  await read();
  r2.store(OTHER_BUCKET, key, "theirs");
  await read(key, OTHER_BUCKET);
  const rows = await keptKeys();
  expect(rows).toHaveLength(3);
  expect(rows.flatMap(({ retired }) => retired)).toHaveLength(1);
  const ours = r2.made.map(({ id }) => id);
  expect(ours).toHaveLength(5);

  const otherOrganization = "another-organization";
  const other = await connect(otherOrganization);
  expect(other).not.toBe(connection);
  const otherRead = () => on("getObject", { connection: other, organization: otherOrganization, key });
  await downloaded(await otherRead());
  const untouched = (await keptKeys()).filter((row) => row.connection === other);
  const theirs = untouched.flatMap(({ keys }) => keys.map(({ tokenId }) => tokenId));
  expect(theirs).toHaveLength(1);

  expect(await disconnect()).toMatchObject({ status: "disconnected" });
  expect(r2.deletedTokens.toSorted()).toEqual(ours.toSorted());
  expect(r2.tokensAtRevocation).toEqual([theirs]);
  expect(await keptKeys()).toEqual(untouched);
  for (const row of rows) {
    for (const { tokenId } of row.keys) await t.mutation(makeFunctionReference<"mutation">("bucketKeys:forget"), { id: row._id, tokenId });
  }
  expect(await downloaded(await otherRead())).toMatchObject({ text: "v1" });
  expect(await keptKeys()).toEqual(untouched);
});

test("disconnect reaches a real token beyond the first batch of empty bucket rows", async () => {
  await t.run(async ({ db }) => {
    for (let index = 0; index < 65; index++) {
      await db.insert("bucketKeys", { connection, bucket: `${ACCOUNT}/default/a-${index}`, access: "read", keys: [], retired: [], mintLockedUntil: 0 });
    }
  });
  await written(put("v1", Option.none()));
  expect(await disconnect()).toMatchObject({ status: "disconnected" });
  expect(r2.tokensAtRevocation).toEqual([[]]);
  expect(r2.deletedTokens).toHaveLength(1);
  expect(await keptKeys()).toEqual([]);
});

test("one refused token deletion leaves only that token and does not prevent disconnect", async () => {
  await written(put("v1", Option.none()));
  await read();
  const refused = Option.getOrThrow(Arr.head(r2.made)).id;
  r2.refusedDeletes.add(refused);
  expect(await disconnect()).toMatchObject({ status: "disconnected" });
  expect(r2.deleteAttempts.toSorted()).toEqual(r2.made.map(({ id }) => id).toSorted());
  expect(r2.tokensAtRevocation).toEqual([[refused]]);
  expect(await keptKeys()).toEqual([]);
});

test("a failed revocation lets the same grant mint again and a retry cleans up that new token", async () => {
  r2.store(BUCKET, key, "theirs");
  await read();
  r2.revokeFails = true;
  expect(await disconnect()).toMatchObject({ status: "refused" });
  expect(await keptKeys()).toEqual([]);
  expect(await downloaded(await read())).toMatchObject({ text: "theirs" });
  expect(readTokens()).toHaveLength(2);
  r2.revokeFails = false;
  expect(await disconnect()).toMatchObject({ status: "disconnected" });
  expect(r2.tokensAtRevocation).toEqual([[], []]);
  expect(r2.deletedTokens).toEqual(readTokens().map(({ id }) => id));
  expect(await keptKeys()).toEqual([]);
});

test("disconnect waits for a token being minted, prevents another mint and deletes both tokens before revocation", async () => {
  await written(put("v1", Option.none()));
  const created = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const deleting = Promise.withResolvers<void>();
  r2.afterTokenCreated = async () => {
    created.resolve();
    await finish.promise;
  };
  r2.beforeTokenDelete = () => deleting.resolve();
  const reading = read();
  await created.promise;
  const ending = disconnect();
  await deleting.promise;
  const named = { connection, bucket: OTHER_BUCKET, access: "read" };
  const begin = () => t.mutation(makeFunctionReference<"mutation">("bucketKeys:beginMint"), { ...named, now: Date.now() });
  expect(await begin()).toBe("ended");
  expect(r2.tokensAtRevocation).toEqual([]);
  finish.resolve();
  await reading;
  expect(await ending).toMatchObject({ status: "disconnected" });
  expect(r2.made).toHaveLength(2);
  expect(r2.deletedTokens.toSorted()).toEqual(r2.made.map(({ id }) => id).toSorted());
  expect(r2.tokensAtRevocation).toEqual([[]]);
  expect(await begin()).toBe("ended");
  expect(await keptKeys()).toEqual([]);
});

test("a mint that outlives its lock deletes its own token without changing the replacement row after failed revocation", async () => {
  r2.store(BUCKET, key, "theirs");
  const created = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  r2.afterTokenCreated = async () => {
    created.resolve();
    await finish.promise;
  };
  const late = read();
  await created.promise;
  const first = Option.getOrThrow(Arr.head(r2.made)).id;
  const row = Option.getOrThrow(Arr.head(await keptKeys()));
  await t.run(async ({ db }) => db.patch(row._id, { mintLockedUntil: Date.now() - 1 }));
  r2.revokeFails = true;
  expect(await disconnect()).toMatchObject({ status: "refused" });
  expect(await keptKeys()).toEqual([]);
  r2.afterTokenCreated = async () => {};
  await downloaded(await read());
  const replacement = await keptKeys();
  finish.resolve();
  await late;
  expect(r2.deletedTokens).toEqual([first]);
  expect(await keptKeys()).toEqual(replacement);
  expect(r2.made).toHaveLength(2);
});

test("a sign-in again keeps the connection, and its kept key, while the new sign-in holds the same permissions", async () => {
  r2.store(BUCKET, key, "theirs");
  await read();
  expect(await connect()).toBe(connection);
  await downloaded(await read());
  expect(readTokens()).toHaveLength(1);
});

test("no answer or log holds the sign-in, a key's token or its S3 secret", async () => {
  const answers: Array<unknown> = [];
  const logged = await logsOf(async () => {
    answers.push(await put("v1", Option.none()), await read(), await on("listObjects", { prefix: "" }));
    const version = await written(Promise.resolve(answers[0]));
    r2.deleteAnswers = [429, 429];
    answers.push(await remove(version));
    await olderBy("read", 3.6 * MINUTE);
    answers.push(await read());
  });
  const serialized = JSON.stringify(answers);
  for (const secret of [OAUTH_ACCESS, ...r2.secrets()]) {
    expect(serialized).not.toContain(secret);
    for (const line of logged) expect(line).not.toContain(secret);
  }
  expect(logged.some((line) => line.includes("marker wasn't deleted"))).toBe(true);
});

test("a read key never signs a write, and a write key never signs a read's link", async () => {
  const first = await written(put("v1", Option.none()));
  await downloaded(await read());
  await remove(first);
  const groupOf = (tokenId: string) =>
    Option.map(
      Arr.findFirst(r2.made, ({ id: made }) => made === tokenId),
      ({ groups }) => groups,
    );
  const signedWith = (group: string) =>
    r2.signedBy.filter(({ tokenId }) => Option.exists(groupOf(tokenId), (groups) => groups.includes(group))).map(({ request }) => request);
  const object = `/${BUCKET}/${key}`;
  expect(signedWith(WRITE_GROUP)).toEqual([`PUT ${object}`, `PUT ${object}`, `DELETE ${object}`]);
  expect(signedWith(READ_GROUP)).toEqual([`HEAD ${object}`, `GET ${object}`]);
});

test("a signed link is refused for any other object", async () => {
  await written(put("v1", Option.none()));
  const { url, headers } = Schema.decodeUnknownSync(Ready)(await read());
  const changed = new URL(url);
  changed.pathname += ".other";
  expect((await fetch(changed, { headers })).status).toBe(403);
});

test("resolves a bucket to its canonical id and refuses out-of-reach accounts or other organizations before R2 is asked", async () => {
  expect(await t.action(makeFunctionReference<"action">("buckets:resolve"), { connection, organization, name: id })).toEqual({
    status: "resolved",
    immutableId: id,
  });
  const foreignBucket = `${"f".repeat(32)}/default/${BUCKET}`;
  expect(await t.action(makeFunctionReference<"action">("buckets:resolve"), { connection, organization, name: foreignBucket })).toMatchObject({
    status: "refused",
  });
  const asOtherOrg = (name: string, args: Readonly<Record<string, unknown>>) =>
    t.action(makeFunctionReference<"action">(`buckets:${name}`), { connection, organization: "other-org", id, ...args });
  expect(await asOtherOrg("putObject", encodeWrite({ key, bytesBase64: Base64.encode("x"), ifVersion: Option.none() }))).toMatchObject({ status: "refused" });
  expect(await asOtherOrg("removeObject", { key, ifVersion: "0".repeat(32) })).toMatchObject({ status: "refused" });
  expect(await asOtherOrg("remove", {})).toMatchObject({ status: "refused" });
  expect(await on("remove", {})).toMatchObject({ status: "refused" });
  expect(r2.s3).toEqual([]);
  expect(r2.tokens).toEqual([]);
});

test("bytes that aren't base64 are refused before anything is asked of Cloudflare", async () => {
  expect(await on("putObject", encodeWrite({ key, bytesBase64: "not base64!", ifVersion: Option.none() }))).toMatchObject({ status: "refused" });
  expect(r2.tokens).toEqual([]);
});

test("a whole-bucket request cannot keep a credential granted every requested scope except object write", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const tenant = "partial-grant";
      r2.maybeGrantedScope = Option.some([...SCOPES_BEFORE_WRITES, PROVISIONING_SCOPE, "offline_access"].join(" "));
      const answer = yield* Effect.promise(() =>
        t.action(makeFunctionReference<"action">("connection:connect"), {
          organization: tenant,
          reach: [ACCOUNT],
          blob: JSON.stringify({ deviceCode: "fake-code" }),
          requested: [{ provider: "object-store", resourceType: "bucket" }],
        }),
      );
      expect(Schema.decodeUnknownSync(Refused)(answer).reason).toContain(REFUSALS.scopesDiffer);
      expect(r2.tokensAtRevocation).toHaveLength(1);
      const accounts = yield* Effect.promise(() => t.query(makeFunctionReference<"query">("connection:forOrganization"), { organization: tenant }));
      expect(accounts).toEqual([]);
    }),
  ));

test("a bucket credential without object write can list and download but cannot mint a write key or send a write", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.promise(() => mount((scopes) => scopes.filter((scope) => scope !== BUCKET_WRITE_SCOPE)));
      const version = r2.store(BUCKET, key, "theirs").etag;
      expect(yield* Effect.promise(() => list())).toEqual([{ key, size: 6, version }]);
      const link = yield* Effect.promise(() => read());
      expect(yield* Effect.promise(() => downloaded(link))).toEqual({ version, text: "theirs" });
      expect(r2.made.map(({ groups }) => groups)).toEqual([[READ_GROUP]]);

      const requests = [...r2.s3];
      const tokenRequests = [...r2.createdBodies];
      const write = yield* Effect.promise(() => put("mine", Option.some(version)));
      const removal = yield* Effect.promise(() => remove(version));
      for (const answer of [write, removal]) {
        expect(Schema.decodeUnknownSync(Refused)(answer).reason).toContain(`lacks Cloudflare's ${BUCKET_WRITE_SCOPE} permission`);
      }
      expect(r2.createdBodies).toEqual(tokenRequests);
      expect(r2.s3).toEqual(requests);
      expect(Option.map(stored(), ({ etag }) => etag)).toEqual(Option.some(version));
    }),
  ));

test("a sign-in made before writes still lists, and its reads, writes and removals are refused naming the permission it lacks", async () => {
  await mount(() => SCOPES_BEFORE_WRITES);
  const current = r2.store(BUCKET, key, "theirs").etag;
  expect(await list()).toEqual([{ key, size: 6, version: current }]);

  const reasonOf = (answer: unknown) => Schema.decodeUnknownSync(Refused)(answer).reason;
  const readReason = reasonOf(await read());
  const writeReasons = [reasonOf(await put("mine", Option.some(current))), reasonOf(await remove(current))];
  expect(readReason).toStartWith("This Cloudflare sign-in can't sign an R2 download link: it lacks Cloudflare's account_api_tokens:create permission.");
  for (const reason of writeReasons) {
    expect(reason).toStartWith(
      "This Cloudflare sign-in can't write R2 objects: it lacks Cloudflare's account_api_tokens:create and workers-r2-bucket-item.write permission.",
    );
  }
  for (const reason of [readReason, ...writeReasons]) {
    expect(reason).toContain("signs Cloudflare in again on its Cloudflare connector page with Buckets checked");
    expect(reason).toContain("turn on Account API Token Provisioning");
  }
  expect(r2.tokens).toEqual([]);
  expect(r2.s3).toEqual([]);
});

test("a new sign-in for buckets without Account API Token Provisioning isn't kept", async () => {
  r2.maybeGrantedScope = Option.some([...SCOPES_BEFORE_WRITES, "workers-r2-bucket-item.write", "offline_access"].join(" "));
  const answer = await t.action(makeFunctionReference<"action">("connection:connect"), {
    organization,
    reach: [ACCOUNT],
    blob: JSON.stringify({ deviceCode: "fake-code" }),
    requested: [{ provider: "object-store", resourceType: "bucket" }],
  });
  expect(Schema.decodeUnknownSync(Refused)(answer).reason).toContain("turn on Account API Token Provisioning");
});

test("a bucket's objects are addressed at the bucket's own R2 host, and at its jurisdiction's", async () => {
  const urls = await Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const http = yield* CloudflareHttp;
        return [Option.none<string>(), Option.some("eu")].map(
          (maybeJurisdiction) => http.r2Url({ account: ACCOUNT, maybeJurisdiction, bucket: BUCKET, key }).href,
        );
      }),
      cloudflareHttpLayer(CLOUDFLARE),
    ),
  );
  const path = `/${BUCKET}/toolchain/${encodeURIComponent("MSVC 2022 + résumé.txt")}`;
  expect(urls).toEqual([`https://${ACCOUNT}.r2.cloudflarestorage.com${path}`, `https://${ACCOUNT}.eu.r2.cloudflarestorage.com${path}`]);
});
