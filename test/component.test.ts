import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import type { Infer } from "convex/values";
import { Array as Arr, Effect, Option, Schema } from "effect";
import { backendHostWithDeployments } from "jive-resource-provider-backend-host";
import { domainHost } from "jive-resource-provider-domain-host";
import { objectStore } from "jive-resource-provider-object-store";
import { staticSiteHost } from "jive-resource-provider-static-site-host";
import schema from "../src/component/schema";
import { cloudflareIdentity } from "../src/identity";
import { ACCOUNT_ID, ACCOUNT_NAME, ASKED_SCOPE, CLIENT_ID, DEVICE_CODE, FakeCloudflare, NAMESERVERS, SIGN_IN_SCOPES, USER_CODE } from "./fake-cloudflare";
import { AUTOMATIC_TTL, connectedAs, connectionKey, empty, encodeJob } from "./json";

/** The component's own functions on an in-memory Convex: the check in front of Cloudflare, and a fake behind it. */

const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/bucketKeys.ts": () => import("../src/component/bucketKeys"),
  "/convex/connection.ts": () => import("../src/component/connection"),
  "/convex/deviceSignIn.ts": () => import("../src/component/deviceSignIn"),
  "/convex/zones.ts": () => import("../src/component/zones"),
  "/convex/records.ts": () => import("../src/component/records"),
  "/convex/recordSets.ts": () => import("../src/component/recordSets"),
};
const ENVIRONMENT = ["CONNECTION_KEY", "CLOUDFLARE_API_URL", "CLOUDFLARE_AUTH_URL"] as const;
const ORGANIZATION = "org";
const BROUGHT = JSON.stringify({ deviceCode: DEVICE_CODE });
const zone = { provider: "domain-host", resourceType: "zone" };
const record = { provider: "domain-host", resourceType: "record" };
const recordSet = { provider: "domain-host", resourceType: "recordSet" };
const deployment = { provider: "backend-host", resourceType: "deployment" };
const bucket = { provider: "object-store", resourceType: "bucket" };
const site = { provider: "static-site-host", resourceType: "site" };
const requested = [zone, record, recordSet, { provider: "backend-host", resourceType: "server" }, deployment, bucket, site];

let cloudflare: FakeCloudflare;
let t: TestConvex<typeof schema>;
let connection: string;

type Args = Readonly<Record<string, unknown>>;
const run = async (name: string, args: Args): Promise<unknown> => t.action(makeFunctionReference<"action">(name), args);
const read = async (name: string, args: Args): Promise<unknown> => t.query(makeFunctionReference<"query">(name), args);
const write = async (name: string, args: Args): Promise<unknown> => t.mutation(makeFunctionReference<"mutation">(name), args);
const connect = (args: Args) => run("connection:connect", { requested, ...args });
const startDevice = (args: Args) => run("deviceSignIn:start", { requested, ...args });

/** A device sign-in that started, or a failure that shows the answer when it didn't, or when it holds anything else. */
const startedAs = Schema.decodeUnknownSync(
  Schema.Struct({
    status: Schema.Literal("started"),
    requestId: Schema.String,
    userCode: Schema.String,
    verificationUrl: Schema.String,
    verificationUrlComplete: Schema.String,
    expiresAt: Schema.Number,
    pollAfterMs: Schema.Number,
  }),
  { onExcessProperty: "error" },
);
/** The names of what a list answered. */
const namesIn = (answer: unknown): ReadonlyArray<string> =>
  Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("listed"), resources: Schema.Array(Schema.Struct({ name: Schema.String })) }))(
    answer,
  ).resources.map(({ name }) => name);
const endOf = (answer: unknown): number => Schema.decodeUnknownSync(Schema.Struct({ expiresAt: Schema.Number }))(answer).expiresAt;
const formsIn = (bodies: ReadonlyArray<string>) => bodies.map((body): unknown => Object.fromEntries(new URLSearchParams(body)));
const tokenRequests = () => formsIn(cloudflare.bodies("POST", "/oauth2/token"));
const paths = () => cloudflare.seen.map(({ path }) => path);
const jsonIn = (bodies: ReadonlyArray<string>) => bodies.map((body): unknown => JSON.parse(body));
/** Makes the owner's waiting sign-in due to be asked about. */
const permitPoll = (owner = "owner") =>
  t.run(async ({ db }) => {
    const waiting = await db
      .query("deviceSignIns")
      .withIndex("by_owner", (q) => q.eq("owner", owner))
      .take(256);
    expect(waiting.map(({ state }) => state.status)).toEqual(["waiting"]);
    for (const { _id, state } of waiting) if (state.status === "waiting") await db.patch(_id, { state: { ...state, pollAt: Date.now() - 1 } });
  });

beforeEach(async () => {
  cloudflare = new FakeCloudflare();
  process.env["CONNECTION_KEY"] = connectionKey(7);
  process.env["CLOUDFLARE_API_URL"] = cloudflare.address;
  process.env["CLOUDFLARE_AUTH_URL"] = cloudflare.address;
  cloudflare.approvesEveryDeviceCode = true;
  t = convexTest(schema, modules);
  ({ connection } = connectedAs(await connect({ organization: "org", reach: ["example.com"], blob: BROUGHT })));
  cloudflare.seen = [];
});

afterEach(() => cloudflare.stop());
afterAll(() => {
  for (const name of ENVIRONMENT) delete process.env[name];
});

describe("a zone, record, and recordSet call", () => {
  test("from another organization gets nothing, and Cloudflare isn't asked", async () => {
    cloudflare.addZone({ name: "example.com" });
    const calls: ReadonlyArray<readonly [string, Args]> = [
      ["zones:create", { spec: { name: "example.com" } }],
      ["zones:get", { id: "example.com" }],
      ["zones:list", { parent: {} }],
      ["zones:update", { id: "example.com", changes: {} }],
      ["zones:remove", { id: "example.com" }],
      ["zones:resolve", { name: "example.com" }],
      ["records:create", { spec: { zone: "example.com", name: "www", type: "A", value: "192.0.2.1" } }],
      ["records:get", { id: "example.com/r1" }],
      ["records:list", { parent: { zone: "example.com" } }],
      ["records:update", { id: "example.com/r1", changes: { value: "192.0.2.2" } }],
      ["records:remove", { id: "example.com/r1" }],
      ["records:resolve", { name: "example.com/r1" }],
      ["recordSets:create", { spec: { zone: "example.com", name: "docs", type: "CNAME", values: ["docs.pages.dev"] } }],
      ["recordSets:get", { id: "example.com/docs/cname" }],
      ["recordSets:list", { parent: { zone: "example.com" } }],
      ["recordSets:update", { id: "example.com/docs/cname", changes: { values: ["docs.pages.dev"] } }],
      ["recordSets:remove", { id: "example.com/docs/cname" }],
      ["recordSets:resolve", { name: "example.com/docs/cname" }],
    ];
    for (const [name, args] of calls) expect(await run(name, { connection, organization: "other", ...args })).toMatchObject({ status: "refused" });
    expect(cloudflare.seen).toEqual([]);
  });

  test("gets no job credential for a zone", async () => {
    expect(
      await run("connection:issue", {
        connection,
        organization: ORGANIZATION,
        grant: { resourceType: "zone", instance: "example.com", permission: "read" },
        job: encodeJob({ repository: { id: "1", owner: "example.com", name: "site" }, environment: "latest", step: "build", idToken: Option.none() }),
      }),
    ).toMatchObject({ status: "refused" });
    expect(cloudflare.seen).toEqual([]);
  });

  test("acts in no zone outside the connection's reach, and Cloudflare isn't asked", async () => {
    cloudflare.addZone({ name: "other.com" });
    expect(await run("zones:get", { connection, organization: ORGANIZATION, id: "other.com" })).toMatchObject({ status: "refused" });
    expect(await run("zones:create", { connection, organization: ORGANIZATION, spec: { name: "other.com" } })).toMatchObject({ status: "refused" });
    expect(await run("zones:resolve", { connection, organization: ORGANIZATION, name: "other.com" })).toMatchObject({ status: "refused" });
    expect(cloudflare.seen).toEqual([]);
  });

  test("creates a zone on the token's single account and reads it back", async () => {
    expect(await run("zones:create", { connection, organization: ORGANIZATION, spec: { name: "example.com" } })).toMatchObject({
      status: "ready",
      resource: { id: "example.com", name: "example.com", nameServers: NAMESERVERS },
    });
    expect(jsonIn(cloudflare.bodies("POST", "/zones"))).toEqual([{ name: "example.com", type: "full", account: { id: ACCOUNT_ID } }]);
    expect(await run("zones:get", { connection, organization: ORGANIZATION, id: "Example.com" })).toMatchObject({
      status: "found",
      resource: { id: "example.com", nameServers: NAMESERVERS },
    });
    cloudflare.seen = [];
    expect(await run("zones:update", { connection, organization: ORGANIZATION, id: "example.com", changes: {} })).toMatchObject({
      status: "ready",
      resource: { id: "example.com" },
    });
    expect(cloudflare.requests("PATCH")).toEqual([]);
    expect(await run("zones:remove", { connection, organization: ORGANIZATION, id: "example.com" })).toMatchObject({ status: "removed" });
    expect(cloudflare.zones).toEqual([]);
  });

  test("lists every zone only when the connection reaches everything", async () => {
    cloudflare.addZone({ name: "example.com" });
    cloudflare.addZone({ name: "other.com" });
    expect(await run("zones:list", { connection, organization: ORGANIZATION, parent: {} })).toMatchObject({ status: "refused" });
    expect(cloudflare.seen).toEqual([]);
    const wideConnection = await connectAs("wide", ["*"]);
    const listed = await run("zones:list", { connection: wideConnection, organization: "wide", parent: {} });
    expect([...namesIn(listed)].sort()).toEqual(["example.com", "other.com"]);
  });

  test("treats an empty successful list as no zone, and a failed list as a failure", async () => {
    expect(await run("zones:get", { connection, organization: ORGANIZATION, id: "example.com" })).toMatchObject({ status: "missing" });
    cloudflare.maybeZoneListFailure = Option.some("permission missing");
    cloudflare.seen = [];
    expect(await run("zones:get", { connection, organization: ORGANIZATION, id: "example.com" })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("permission missing"),
    });
    expect(cloudflare.seen.length).toBeGreaterThan(0);
  });
});

describe("resolve and opaque immutable IDs", () => {
  test("resolves a zone to its 32-hex Cloudflare id, serves get/update/remove by opaque id, and refuses out-of-reach opaque ids", async () => {
    const allowedZone = cloudflare.addZone({ name: "example.com" });
    const otherZone = cloudflare.addZone({ name: "other.com" });

    expect(await run("zones:resolve", { connection, organization: ORGANIZATION, name: "Example.com" })).toEqual({
      status: "resolved",
      immutableId: allowedZone.id,
    });
    expect(await run("zones:resolve", { connection, organization: ORGANIZATION, name: "other.com" })).toMatchObject({ status: "refused" });

    expect(await run("zones:get", { connection, organization: ORGANIZATION, id: allowedZone.id })).toEqual({
      status: "found",
      resource: { id: "example.com", name: "example.com", nameServers: NAMESERVERS },
    });
    expect(await run("zones:update", { connection, organization: ORGANIZATION, id: allowedZone.id, changes: {} })).toEqual({
      status: "ready",
      resource: { id: "example.com", name: "example.com", nameServers: NAMESERVERS },
    });
    expect(await run("zones:get", { connection, organization: ORGANIZATION, id: "ffffffffffffffffffffffffffffffff" })).toEqual({ status: "missing" });

    // Out-of-reach opaque zone id is refused on get, update, and remove before any DELETE!
    cloudflare.seen = [];
    expect(await run("zones:get", { connection, organization: ORGANIZATION, id: otherZone.id })).toMatchObject({ status: "refused" });
    expect(await run("zones:update", { connection, organization: ORGANIZATION, id: otherZone.id, changes: {} })).toMatchObject({ status: "refused" });
    expect(await run("zones:remove", { connection, organization: ORGANIZATION, id: otherZone.id })).toMatchObject({ status: "refused" });
    expect(cloudflare.requests("DELETE")).toEqual([]);
    expect(cloudflare.zones.some(({ id }) => id === otherZone.id)).toBe(true);

    // Removing the in-reach zone by opaque 32-hex id succeeds.
    expect(await run("zones:remove", { connection, organization: ORGANIZATION, id: allowedZone.id })).toEqual({ status: "removed" });
    expect(await run("zones:resolve", { connection, organization: ORGANIZATION, name: "example.com" })).toEqual({ status: "not_found" });
  });

  test("resolves a DNS record to <zoneId>/<recordId>, serves get/update/remove by opaque id, and refuses out-of-reach opaque ids", async () => {
    const allowedZone = cloudflare.addZone({ name: "example.com" });
    const otherZone = cloudflare.addZone({ name: "other.com" });
    const allowedRec = cloudflare.addRecord({ zoneId: allowedZone.id, name: "www.example.com", type: "A", ttl: 300, value: { content: "192.0.2.1" } });
    const otherRec = cloudflare.addRecord({ zoneId: otherZone.id, name: "www.other.com", type: "A", ttl: 300, value: { content: "192.0.2.9" } });
    const opaqueAllowed = `${allowedZone.id}/${allowedRec.id}`;
    const opaqueOther = `${otherZone.id}/${otherRec.id}`;

    expect(await run("records:resolve", { connection, organization: ORGANIZATION, name: `example.com/${allowedRec.id}` })).toEqual({
      status: "resolved",
      immutableId: opaqueAllowed,
    });
    expect(await run("records:resolve", { connection, organization: ORGANIZATION, name: "example.com/missing" })).toEqual({ status: "not_found" });

    expect(await run("records:get", { connection, organization: ORGANIZATION, id: opaqueAllowed })).toMatchObject({
      status: "found",
      resource: { id: `example.com/${allowedRec.id}`, zone: "example.com", value: "192.0.2.1", ttlSeconds: 300 },
    });
    expect(await run("records:update", { connection, organization: ORGANIZATION, id: opaqueAllowed, changes: { value: "192.0.2.2" } })).toMatchObject({
      status: "ready",
      resource: { id: `example.com/${allowedRec.id}`, value: "192.0.2.2", ttlSeconds: 300 },
    });

    // Out-of-reach opaque record id refuses get, update, and remove without PATCH or DELETE!
    cloudflare.seen = [];
    expect(await run("records:get", { connection, organization: ORGANIZATION, id: opaqueOther })).toMatchObject({ status: "refused" });
    expect(await run("records:update", { connection, organization: ORGANIZATION, id: opaqueOther, changes: { value: "192.0.2.8" } })).toMatchObject({
      status: "refused",
    });
    expect(await run("records:remove", { connection, organization: ORGANIZATION, id: opaqueOther })).toMatchObject({ status: "refused" });
    expect(cloudflare.requests("PATCH")).toEqual([]);
    expect(cloudflare.requests("DELETE")).toEqual([]);

    expect(await run("records:remove", { connection, organization: ORGANIZATION, id: opaqueAllowed })).toEqual({ status: "removed" });
    expect(await run("records:get", { connection, organization: ORGANIZATION, id: opaqueAllowed })).toEqual({ status: "missing" });
  });

  test("resolves a DNS recordSet to <zoneId>/<name>/<type>, serves get/update/remove by opaque id, and refuses out-of-reach opaque ids", async () => {
    const allowedZone = cloudflare.addZone({ name: "example.com" });
    const otherZone = cloudflare.addZone({ name: "other.com" });
    cloudflare.addRecord({ zoneId: allowedZone.id, name: "docs.example.com", type: "CNAME", ttl: 1, value: { content: "v1.pages.dev" } });
    cloudflare.addRecord({ zoneId: otherZone.id, name: "docs.other.com", type: "CNAME", ttl: 1, value: { content: "other.pages.dev" } });
    const opaqueAllowed = `${allowedZone.id}/docs/cname`;
    const opaqueOther = `${otherZone.id}/docs/cname`;

    expect(await run("recordSets:resolve", { connection, organization: ORGANIZATION, name: "Example.com/Docs/CNAME" })).toEqual({
      status: "resolved",
      immutableId: opaqueAllowed,
    });
    expect(await run("recordSets:resolve", { connection, organization: ORGANIZATION, name: "example.com/missing/a" })).toEqual({ status: "not_found" });

    expect(await run("recordSets:get", { connection, organization: ORGANIZATION, id: opaqueAllowed })).toEqual({
      status: "found",
      resource: {
        id: "example.com/docs/cname",
        zone: "example.com",
        name: "docs",
        type: "CNAME",
        values: ["v1.pages.dev"],
        ...AUTOMATIC_TTL,
      },
    });
    expect(await run("recordSets:update", { connection, organization: ORGANIZATION, id: opaqueAllowed, changes: { values: ["v2.pages.dev"] } })).toEqual({
      status: "ready",
      resource: {
        id: "example.com/docs/cname",
        zone: "example.com",
        name: "docs",
        type: "CNAME",
        values: ["v2.pages.dev"],
        ...AUTOMATIC_TTL,
      },
    });

    // Out-of-reach opaque recordSet id refuses get, update, and remove without PATCH or DELETE!
    cloudflare.seen = [];
    expect(await run("recordSets:get", { connection, organization: ORGANIZATION, id: opaqueOther })).toMatchObject({ status: "refused" });
    expect(await run("recordSets:update", { connection, organization: ORGANIZATION, id: opaqueOther, changes: { values: ["evil.pages.dev"] } })).toMatchObject({
      status: "refused",
    });
    expect(await run("recordSets:remove", { connection, organization: ORGANIZATION, id: opaqueOther })).toMatchObject({ status: "refused" });
    expect(cloudflare.requests("PATCH")).toEqual([]);
    expect(cloudflare.requests("DELETE")).toEqual([]);

    expect(await run("recordSets:remove", { connection, organization: ORGANIZATION, id: opaqueAllowed })).toEqual({ status: "removed" });
    expect(await run("recordSets:get", { connection, organization: ORGANIZATION, id: opaqueAllowed })).toEqual({ status: "missing" });
  });
});

describe("a record", () => {
  test("writes A, MX, SRV, and CAA, and reads the same value back", async () => {
    const zone = cloudflare.addZone({ name: "example.com" });
    const created = await run("records:create", {
      connection,
      organization: ORGANIZATION,
      spec: { zone: "example.com", name: "www", type: "A", value: "192.0.2.1" },
    });
    expect(created).toMatchObject({
      status: "ready",
      resource: { zone: "example.com", name: "www.example.com", type: "A", value: "192.0.2.1", ...AUTOMATIC_TTL },
    });
    const { id } = Schema.decodeUnknownSync(Schema.Struct({ resource: Schema.Struct({ id: Schema.String }) }))(created).resource;
    expect(jsonIn(cloudflare.bodies("POST", `/zones/${zone.id}/dns_records`))).toEqual([{ type: "A", name: "www.example.com", ttl: 1, content: "192.0.2.1" }]);
    expect(
      await run("records:create", {
        connection,
        organization: ORGANIZATION,
        spec: { zone: "example.com", name: "example.com", type: "MX", value: "10 mail.example.com", ttlSeconds: 300 },
      }),
    ).toMatchObject({ status: "ready", resource: { value: "10 mail.example.com", ttlSeconds: 300 } });
    expect(
      await run("records:create", {
        connection,
        organization: ORGANIZATION,
        spec: { zone: "example.com", name: "_sip._tcp", type: "SRV", value: "1 5 443 sip.example.com" },
      }),
    ).toMatchObject({ status: "ready", resource: { value: "1 5 443 sip.example.com" } });
    expect(
      await run("records:create", {
        connection,
        organization: ORGANIZATION,
        spec: { zone: "example.com", name: "example.com", type: "CAA", value: "0 issue letsencrypt.org" },
      }),
    ).toMatchObject({ status: "ready", resource: { value: "0 issue letsencrypt.org" } });
    const listed = await run("records:list", { connection, organization: ORGANIZATION, parent: { zone: "example.com" } });
    expect(namesIn(listed)).toHaveLength(4);
    expect(await run("records:update", { connection, organization: ORGANIZATION, id, changes: { value: "192.0.2.9" } })).toMatchObject({
      status: "ready",
      resource: { value: "192.0.2.9", ...AUTOMATIC_TTL },
    });
    expect(jsonIn(cloudflare.bodies("PATCH", `/zones/${zone.id}/dns_records/${id.replace("example.com/", "")}`))).toEqual([
      { type: "A", name: "www.example.com", ttl: 1, content: "192.0.2.9" },
    ]);
    expect(await run("records:remove", { connection, organization: ORGANIZATION, id })).toMatchObject({ status: "removed" });
    expect(cloudflare.records.some((record) => record.zoneId === zone.id && record.name === "www.example.com")).toBe(false);
  });

  test("refuses a type that has no one-string form, before any POST", async () => {
    cloudflare.addZone({ name: "example.com" });
    expect(
      await run("records:create", {
        connection,
        organization: ORGANIZATION,
        spec: { zone: "example.com", name: "www", type: "CERT", value: "anything" },
      }),
    ).toMatchObject({ status: "refused" });
    expect(cloudflare.requests("POST")).toEqual([]);
  });
});

describe("a DNS recordSet", () => {
  const dnsTest = (title: string, body: () => Effect.fn.Return<void>) => test(title, () => Effect.runPromise(Effect.gen(body)));
  const cname = { zone: "example.com", name: "docs", type: "CNAME", values: ["docs.pages.dev"], ttlSeconds: 300 };

  function* create(spec: Infer<typeof domainHost.resourceTypes.recordSet.spec>): Effect.fn.Return<unknown> {
    return yield* Effect.promise(() => run("recordSets:create", { connection, organization: ORGANIZATION, spec }));
  }

  const writes = () => cloudflare.seen.filter(({ method }) => method !== "GET").map(({ method, path }) => ({ method, path }));

  dnsTest("leaves the winner intact when Cloudflare rejects a competing CNAME at POST", function* () {
    const { id: zoneId } = cloudflare.addZone({ name: cname.zone });
    let winner: typeof cloudflare.records = [];
    cloudflare.maybeBeforeRecordCreate = Option.some(() => {
      winner = [cloudflare.addRecord({ zoneId, name: "docs.example.com", type: "CNAME", ttl: 600, value: { content: "other.example.net" } })];
    });

    const result = yield* create(cname);
    expect(winner).toHaveLength(1);
    expect(cloudflare.records).toEqual(winner);
    expect(writes()).toEqual([{ method: "POST", path: `/zones/${zoneId}/dns_records` }]);
    expect(result).toMatchObject({ status: "refused" });
    expect(JSON.stringify(result)).not.toContain("other.example.net");
  });

  dnsTest("retries an uncertain CNAME creation without writing a second time", function* () {
    const { id: zoneId } = cloudflare.addZone({ name: cname.zone });
    cloudflare.loseNextRecordCreateResponse = true;
    expect(yield* create(cname)).toMatchObject({ status: "refused" });
    expect(writes()).toEqual([{ method: "POST", path: `/zones/${zoneId}/dns_records` }]);
    const committed = cloudflare.records;
    expect(committed).toMatchObject([{ zoneId, name: "docs.example.com", type: "CNAME", ttl: 300, value: { content: "docs.pages.dev" } }]);

    cloudflare.seen = [];
    expect(yield* create(cname)).toEqual({ status: "ready", resource: { id: "example.com/docs/cname", ...cname } });
    expect(cloudflare.records).toEqual(committed);
    expect(writes()).toEqual([]);
  });

  dnsTest("matches independently created A values in either order without changing their TTL or identity", function* () {
    const { id: zoneId } = cloudflare.addZone({ name: "example.com" });
    const values = ["192.0.2.1", "192.0.2.2"];
    const existing = [...values]
      .reverse()
      .map((content) => cloudflare.addRecord({ zoneId, name: "example.com", type: "A", ttl: 300, value: { content } }));
    const spec = { zone: "example.com", name: "@", type: "A", values, ttlSeconds: 300 };
    expect(yield* create(spec)).toEqual({ status: "ready", resource: { id: "example.com/@/a", ...spec } });
    expect(cloudflare.records).toEqual(existing);
    expect(writes()).toEqual([]);
  });

  test("creates and reads a recordSet without touching sibling records, and refuses out-of-reach zones before Cloudflare is asked", async () => {
    const addedZone = cloudflare.addZone({ name: "example.com" });
    cloudflare.addRecord({ zoneId: addedZone.id, name: "example.com", type: "A", ttl: 300, value: { content: "192.0.2.10" } });
    cloudflare.addRecord({ zoneId: addedZone.id, name: "other.example.com", type: "CNAME", ttl: 1, value: { content: "other.pages.dev" } });
    cloudflare.addRecord({ zoneId: addedZone.id, name: "docs.example.com", type: "TXT", ttl: 1, value: { content: "verify=secret" } });

    const created = await run("recordSets:create", {
      connection,
      organization: ORGANIZATION,
      spec: { zone: "Example.com", name: "Docs", type: "CNAME", values: ["jive-sh-docs.pages.dev"] },
    });
    expect(created).toEqual({
      status: "ready",
      resource: {
        id: "example.com/docs/cname",
        zone: "example.com",
        name: "docs",
        type: "CNAME",
        values: ["jive-sh-docs.pages.dev"],
        ...AUTOMATIC_TTL,
      },
    });
    expect(await run("recordSets:get", { connection, organization: ORGANIZATION, id: "Example.com/Docs/CNAME" })).toEqual({
      status: "found",
      resource: {
        id: "example.com/docs/cname",
        zone: "example.com",
        name: "docs",
        type: "CNAME",
        values: ["jive-sh-docs.pages.dev"],
        ...AUTOMATIC_TTL,
      },
    });

    // Every call outside the connection's reach (`example.com`) is refused before Cloudflare is asked.
    cloudflare.seen = [];
    const forbidden: ReadonlyArray<readonly [string, Args]> = [
      ["recordSets:get", { id: "other.com/docs/cname" }],
      ["recordSets:list", { parent: { zone: "other.com" } }],
      ["recordSets:create", { spec: { zone: "other.com", name: "docs", type: "CNAME", values: ["evil.example.net"] } }],
      ["recordSets:update", { id: "other.com/docs/cname", changes: { values: ["evil.example.net"] } }],
      ["recordSets:remove", { id: "other.com/@/a" }],
      ["records:list", { parent: { zone: "other.com" } }],
      ["records:create", { spec: { zone: "other.com", name: "docs", type: "A", value: "192.0.2.50" } }],
    ];
    for (const [name, args] of forbidden) {
      expect(await run(name, { connection, organization: ORGANIZATION, ...args })).toMatchObject({ status: "refused" });
    }
    expect(cloudflare.seen).toEqual([]);
  });

  test("reconciles single CNAME in place via PATCH, skips no-op writes, and removes cleanly", async () => {
    const addedZone = cloudflare.addZone({ name: "example.com" });

    expect(
      await run("recordSets:create", {
        connection,
        organization: ORGANIZATION,
        spec: { zone: "example.com", name: "docs", type: "CNAME", values: ["v1.pages.dev"] },
      }),
    ).toMatchObject({ status: "ready", resource: { id: "example.com/docs/cname", values: ["v1.pages.dev"], ...AUTOMATIC_TTL } });
    expect(cloudflare.requests("POST")).toEqual([`/zones/${addedZone.id}/dns_records`]);

    // Repeating create or update with identical values performs no writes.
    cloudflare.seen = [];
    expect(
      await run("recordSets:create", {
        connection,
        organization: ORGANIZATION,
        spec: { zone: "example.com", name: "docs", type: "CNAME", values: ["v1.pages.dev"] },
      }),
    ).toMatchObject({ status: "ready", resource: { values: ["v1.pages.dev"] } });
    expect(
      await run("recordSets:update", { connection, organization: ORGANIZATION, id: "example.com/docs/cname", changes: { values: ["v1.pages.dev"] } }),
    ).toMatchObject({ status: "ready", resource: { values: ["v1.pages.dev"] } });
    expect(cloudflare.requests("POST")).toEqual([]);
    expect(cloudflare.requests("PATCH")).toEqual([]);
    expect(cloudflare.requests("DELETE")).toEqual([]);

    // Updating the CNAME target patches in place without deleting.
    cloudflare.seen = [];
    expect(
      await run("recordSets:update", { connection, organization: ORGANIZATION, id: "example.com/docs/cname", changes: { values: ["v2.pages.dev"] } }),
    ).toMatchObject({ status: "ready", resource: { values: ["v2.pages.dev"] } });
    expect(cloudflare.requests("POST")).toEqual([]);
    expect(cloudflare.requests("PATCH")).toHaveLength(1);
    expect(cloudflare.requests("DELETE")).toEqual([]);

    expect(await run("recordSets:remove", { connection, organization: ORGANIZATION, id: "example.com/docs/cname" })).toEqual({ status: "removed" });
    expect(await run("recordSets:get", { connection, organization: ORGANIZATION, id: "example.com/docs/cname" })).toEqual({ status: "missing" });
    expect(await run("recordSets:remove", { connection, organization: ORGANIZATION, id: "example.com/docs/cname" })).toEqual({ status: "missing" });
  });

  test("refuses CNAME writes on conflicting A/AAAA or duplicate CNAME records without leaking record values", async () => {
    const addedZone = cloudflare.addZone({ name: "example.com" });
    cloudflare.addRecord({ zoneId: addedZone.id, name: "docs.example.com", type: "A", ttl: 300, value: { content: "192.0.2.99" } });
    cloudflare.addRecord({ zoneId: addedZone.id, name: "docs.example.com", type: "AAAA", ttl: 300, value: { content: "2001:db8::99" } });

    const conflict = await run("recordSets:create", {
      connection,
      organization: ORGANIZATION,
      spec: { zone: "example.com", name: "docs", type: "CNAME", values: ["jive-sh-docs.pages.dev"] },
    });
    expect(conflict).toMatchObject({ status: "refused", reason: expect.stringContaining("conflicting A/AAAA") });
    expect(JSON.stringify(conflict)).not.toContain("192.0.2.99");
    expect(JSON.stringify(conflict)).not.toContain("2001:db8::99");
    expect(cloudflare.requests("POST")).toEqual([]);

    // Replace A/AAAA with two duplicate CNAMEs and verify refusal without leaking targets.
    cloudflare.records = [];
    cloudflare.addRecord({ zoneId: addedZone.id, name: "docs.example.com", type: "CNAME", ttl: 1, value: { content: "dup-one.example.net" } });
    cloudflare.addRecord({ zoneId: addedZone.id, name: "docs.example.com", type: "CNAME", ttl: 1, value: { content: "dup-two.example.net" } });
    const duplicate = await run("recordSets:update", {
      connection,
      organization: ORGANIZATION,
      id: "example.com/docs/cname",
      changes: { values: ["jive-sh-docs.pages.dev"] },
    });
    expect(duplicate).toMatchObject({ status: "refused", reason: expect.stringContaining("multiple CNAME") });
    expect(JSON.stringify(duplicate)).not.toContain("dup-one.example.net");
    expect(JSON.stringify(duplicate)).not.toContain("dup-two.example.net");
    expect(cloudflare.requests("PATCH")).toEqual([]);
  });

  test("reconciles multi-value apex A RRsets additively and removes only the target type", async () => {
    const addedZone = cloudflare.addZone({ name: "example.com" });
    cloudflare.addRecord({ zoneId: addedZone.id, name: "example.com", type: "TXT", ttl: 300, value: { content: "v=spf1 -all" } });

    expect(
      await run("recordSets:create", {
        connection,
        organization: ORGANIZATION,
        spec: { zone: "example.com", name: "@", type: "A", values: ["192.0.2.1", "192.0.2.2"], ttlSeconds: 300 },
      }),
    ).toEqual({
      status: "ready",
      resource: {
        id: "example.com/@/a",
        zone: "example.com",
        name: "@",
        type: "A",
        values: ["192.0.2.1", "192.0.2.2"],
        ttlSeconds: 300,
      },
    });

    cloudflare.seen = [];
    expect(
      await run("recordSets:update", {
        connection,
        organization: ORGANIZATION,
        id: "example.com/@/a",
        changes: { values: ["192.0.2.2", "192.0.2.3"] },
      }),
    ).toEqual({
      status: "ready",
      resource: {
        id: "example.com/@/a",
        zone: "example.com",
        name: "@",
        type: "A",
        values: ["192.0.2.2", "192.0.2.3"],
        ttlSeconds: 300,
      },
    });
    expect(cloudflare.requests("POST")).toEqual([`/zones/${addedZone.id}/dns_records`]);
    expect(cloudflare.requests("PATCH")).toEqual([]);
    expect(cloudflare.requests("DELETE")).toHaveLength(1);

    // TTL-only update patches both existing records.
    cloudflare.seen = [];
    expect(await run("recordSets:update", { connection, organization: ORGANIZATION, id: "example.com/@/a", changes: { ttlSeconds: 60 } })).toMatchObject({
      status: "ready",
      resource: { values: ["192.0.2.2", "192.0.2.3"], ttlSeconds: 60 },
    });
    expect(cloudflare.requests("PATCH")).toHaveLength(2);

    // Removing apex A leaves sibling apex TXT untouched.
    expect(await run("recordSets:remove", { connection, organization: ORGANIZATION, id: "example.com/@/a" })).toEqual({ status: "removed" });
    expect(cloudflare.records.map(({ name, type }) => `${name}/${type}`)).toEqual(["example.com/TXT"]);
  });

  test("refuses invalid recordSet values and TTLs before calling Cloudflare, and lists grouped record sets", async () => {
    const addedZone = cloudflare.addZone({ name: "example.com" });
    cloudflare.addRecord({ zoneId: addedZone.id, name: "example.com", type: "A", ttl: 300, value: { content: "192.0.2.1" } });
    cloudflare.addRecord({ zoneId: addedZone.id, name: "example.com", type: "A", ttl: 300, value: { content: "192.0.2.2" } });
    cloudflare.addRecord({ zoneId: addedZone.id, name: "docs.example.com", type: "CNAME", ttl: 1, value: { content: "jive-sh-docs.pages.dev" } });
    cloudflare.addRecord({ zoneId: addedZone.id, name: "*.example.com", type: "A", ttl: 300, value: { content: "192.0.2.5" } });

    const invalidSpecs: ReadonlyArray<Args> = [
      { zone: "example.com", name: "docs", type: "CNAME", values: [] },
      { zone: "example.com", name: "docs", type: "CNAME", values: ["a.pages.dev", "b.pages.dev"] },
      { zone: "example.com", name: "docs", type: "TXT", values: ["dup", "dup"] },
      { zone: "example.com", name: "docs", type: "A", values: ["192.0.2.1"], ttlSeconds: 15 },
    ];
    for (const spec of invalidSpecs) {
      expect(await run("recordSets:create", { connection, organization: ORGANIZATION, spec })).toMatchObject({ status: "refused" });
    }
    expect(cloudflare.seen).toEqual([]);

    expect(await run("recordSets:list", { connection, organization: ORGANIZATION, parent: { zone: "example.com" } })).toEqual({
      status: "listed",
      resources: [
        { id: "example.com/@/a", zone: "example.com", name: "@", type: "A", values: ["192.0.2.1", "192.0.2.2"], ttlSeconds: 300 },
        { id: "example.com/docs/cname", zone: "example.com", name: "docs", type: "CNAME", values: ["jive-sh-docs.pages.dev"], ...AUTOMATIC_TTL },
      ],
    });
  });
});

const connectAs = async (organization: string, reach: ReadonlyArray<string> = ["example.com"]): Promise<string> =>
  connectedAs(await connect({ organization, reach, blob: BROUGHT })).connection;
const holdsNoSecret = (value: unknown) => {
  for (const secret of cloudflare.secrets()) expect(JSON.stringify(value)).not.toContain(secret);
};

describe("the credential", () => {
  test("is sealed at rest, and in no function's answer", async () => {
    const stored = await t.run(async (ctx) => await ctx.db.query("connections").withIndex("by_creation_time").take(256));
    expect(cloudflare.issued).toHaveLength(1);
    holdsNoSecret(stored);
    holdsNoSecret(await read("connection:status", { connection, organization: "org" }));
    expect(JSON.stringify(stored)).toContain(ACCOUNT_NAME);
  });

  test("is the sign-in's one account, and expires when Cloudflare's token does", async () => {
    const status = await read("connection:status", { connection, organization: "org" });
    expect(status).toMatchObject({ account: { id: ACCOUNT_ID, name: ACCOUNT_NAME } });
    expect(endOf(status)).toBeGreaterThan(Date.now() + 3_500_000);
    expect(endOf(status)).toBeLessThanOrEqual(Date.now() + 3_600_000);
  });

  test("is exchanged from the device code as the cf client, with no secret", async () => {
    await connectAs("another");
    expect(tokenRequests()).toEqual([{ client_id: CLIENT_ID, grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: DEVICE_CODE }]);
  });

  test("is ended at Cloudflare when the connection is, by revoking its refresh token", async () => {
    expect(await run("connection:disconnect", { connection, organization: "org" })).toMatchObject({ status: "disconnected" });
    expect(cloudflare.revoked).toEqual([{ token: "cf-refresh-1", hint: "refresh_token" }]);
    expect(cloudflare.tokens.size).toBe(0);
    expect(await t.run(async (ctx) => await ctx.db.query("connections").withIndex("by_creation_time").take(256))).toEqual([]);
  });

  test("stays sealed when Cloudflare won't revoke it", async () => {
    cloudflare.revokeFails = true;
    const answer = await run("connection:disconnect", { connection, organization: "org" });
    expect(answer).toMatchObject({ status: "refused" });
    holdsNoSecret(answer);
    expect(await t.run(async (ctx) => await ctx.db.query("connections").withIndex("by_creation_time").take(256))).toHaveLength(1);
  });

  test("isn't connected from a device code Cloudflare refuses, a pasted token or code, or no account or several, and an issued token is ended", async () => {
    const refused = await connect({ organization: "org2", reach: ["example.com"], blob: JSON.stringify({ deviceCode: "nope" }) });
    expect(refused).toEqual({ status: "refused", reason: "connecting failed: Cloudflare refused the sign-in" });
    for (const pasted of [
      { token: "a pasted API token" },
      { code: "one-time-code", codeVerifier: "v".repeat(43), redirectUri: "http://localhost:8877/oauth/callback" },
    ]) {
      expect(await connect({ organization: "org2", reach: ["example.com"], blob: JSON.stringify(pasted) })).toEqual({
        status: "refused",
        reason: "connecting failed: what the sign-in brought isn't a Cloudflare sign-in",
      });
    }
    cloudflare.accounts = "many";
    const many = await connect({ organization: "org3", reach: ["example.com"], blob: BROUGHT });
    expect(many).toEqual({ status: "refused", reason: "connecting failed: the sign-in can see more than one account, and a connection acts as exactly one" });
    cloudflare.accounts = "none";
    const none = await connect({ organization: "org4", reach: ["example.com"], blob: BROUGHT });
    expect(none).toEqual({ status: "refused", reason: "connecting failed: the sign-in can see no account" });
    expect(cloudflare.revoked.map((one) => one.token)).toEqual(["cf-refresh-2", "cf-refresh-3"]);
    holdsNoSecret([refused, many, none]);
    expect(await t.run(async (ctx) => await ctx.db.query("connections").withIndex("by_creation_time").take(256))).toHaveLength(1);
  });

  test("is kept only with exactly the scopes asked for; an answer naming none granted those", async () => {
    cloudflare.maybeGrantedScope = Option.some("zone.read dns.read");
    expect(await connect({ organization: "narrow", reach: ["example.com"], blob: BROUGHT, requested: [record] })).toEqual({
      status: "refused",
      reason: "connecting failed: Cloudflare granted other scopes than the sign-in asked for, so the sign-in was ended",
    });
    cloudflare.maybeGrantedScope = Option.some(`${SIGN_IN_SCOPES.join(" ")} untrusted-value`);
    expect(await connect({ organization: "wide", reach: ["example.com"], blob: BROUGHT })).toEqual({
      status: "refused",
      reason: "connecting failed: Cloudflare granted other scopes than the sign-in asked for, so the sign-in was ended",
    });
    expect(cloudflare.revoked.map((one) => one.token)).toEqual(["cf-refresh-2", "cf-refresh-3"]);
    cloudflare.maybeGrantedScope = Option.none();
    expect(await connect({ organization: "unnamed", reach: ["example.com"], blob: BROUGHT })).toMatchObject({ status: "connected" });
  });
});

describe("refreshing", () => {
  test("renews a token in its last minute before it is used, and Cloudflare gets only the new one", async () => {
    cloudflare.expiresIn = 30;
    const short = await connectAs("short");
    cloudflare.addZone({ name: "example.com" });
    cloudflare.expiresIn = 3600;
    cloudflare.seen = [];
    expect(await run("zones:get", { connection: short, organization: "short", id: "example.com" })).toMatchObject({ status: "found" });
    expect(paths()).toEqual(["/oauth2/token", "/zones"]);
    expect(tokenRequests()).toEqual([{ client_id: CLIENT_ID, grant_type: "refresh_token", refresh_token: "cf-refresh-2" }]);
    expect(cloudflare.seen.map(({ maybeAuthorization }) => maybeAuthorization)).toEqual([Option.none(), Option.some("Bearer cf-access-3")]);
    expect(cloudflare.tokens.has("cf-access-2")).toBe(false);
    expect(endOf(await read("connection:status", { connection: short, organization: "short" }))).toBeGreaterThan(Date.now() + 3_500_000);
    holdsNoSecret(await t.run(async (ctx) => await ctx.db.query("connections").withIndex("by_creation_time").take(256)));
    cloudflare.seen = [];
    expect(await run("zones:get", { connection: short, organization: "short", id: "example.com" })).toMatchObject({ status: "found" });
    expect(paths()).toEqual(["/zones"]);
  });

  test("keeps the refresh token Cloudflare didn't replace, and ends that one on disconnect", async () => {
    cloudflare.expiresIn = 30;
    const short = await connectAs("short");
    cloudflare.expiresIn = 3600;
    cloudflare.givesRefreshToken = false;
    cloudflare.rotatesRefreshToken = false;
    expect(await run("zones:get", { connection: short, organization: "short", id: "example.com" })).toMatchObject({ status: "missing" });
    expect(cloudflare.requests("POST")).toContain("/oauth2/token");
    expect(await run("connection:disconnect", { connection: short, organization: "short" })).toMatchObject({ status: "disconnected" });
    expect(cloudflare.revoked).toEqual([{ token: "cf-refresh-2", hint: "refresh_token" }]);
  });

  test("that Cloudflare refuses ends the call before Cloudflare's API is asked anything", async () => {
    cloudflare.expiresIn = 30;
    const short = await connectAs("short");
    cloudflare.refreshTokens.clear();
    cloudflare.seen = [];
    const answer = await run("zones:get", { connection: short, organization: "short", id: "example.com" });
    expect(answer).toEqual({ status: "refused", reason: "refreshing the sign-in failed: the account's sign-in is no longer accepted; sign in again" });
    expect(paths()).toEqual(["/oauth2/token"]);
  });
});

describe("connection.clearGrants", () => {
  test("drains legacy rows from the deprecated grants table in bounded batches", async () => {
    await t.run(async ({ db }) => {
      const connectionId = Option.getOrThrow(Option.fromNullOr(db.normalizeId("connections", connection)));
      for (const index of [1, 2, 3]) {
        await db.insert("grants", {
          connection: connectionId,
          holder: `zone:${index}`,
          organization: ORGANIZATION,
          resourceType: "zone",
          instance: "example.com",
          permission: "read",
          names: "resource",
        });
      }
    });

    expect(await write("connection:clearGrants", { limit: 2 })).toEqual({ deleted: 2, done: false });
    expect(await write("connection:clearGrants", { limit: 2 })).toEqual({ deleted: 1, done: true });
    expect(await write("connection:clearGrants", {})).toEqual({ deleted: 0, done: true });
    expect(await t.run(({ db }) => db.query("grants").withIndex("by_creation_time").take(256))).toEqual([]);
  });
});

describe("the cf CLI's device sign-in", () => {
  /** What the generic server hands poll: only the organization that started the sign-in, with all of the account. */
  const uses = [{ organization: "dev", reach: ["*"] }];
  const start = (organization = "dev") => startDevice({ owner: "owner", organization });
  const poll = (requestId: string, owner = "owner") => run("deviceSignIn:poll", { owner, requestId, organization: "dev", uses });
  beforeEach(() => {
    cloudflare.approvesEveryDeviceCode = false;
  });

  test("shows Cloudflare's page and code, keeps the device code sealed, and connects once the person approves", async () => {
    const begun = startedAs(await start());
    expect(begun).toMatchObject({
      status: "started",
      userCode: USER_CODE,
      verificationUrl: "https://dash.cloudflare.com/oauth2/device",
      verificationUrlComplete: `https://dash.cloudflare.com/oauth2/device?user_code=${USER_CODE}`,
      pollAfterMs: 5000,
    });
    expect(JSON.stringify(begun)).not.toContain(DEVICE_CODE);
    expect(JSON.stringify(await t.run(({ db }) => db.query("deviceSignIns").withIndex("by_creation_time").take(256)))).not.toContain(DEVICE_CODE);
    expect(formsIn(cloudflare.bodies("POST", "/oauth2/device/auth"))).toEqual([{ client_id: CLIENT_ID, scope: ASKED_SCOPE }]);
    expect(await start()).toMatchObject({ status: "started", requestId: begun.requestId });
    expect(await poll(begun.requestId, "someone-else")).toMatchObject({ status: "refused" });
    const present = (organization: string) => read("deviceSignIn:present", { owner: "owner", organization, requestId: begun.requestId });
    expect(await present("dev")).toEqual({ ...begun, pollAfterMs: expect.any(Number) });
    expect(await present("org")).toBeNull();
    expect(
      await run("deviceSignIn:poll", { owner: "owner", requestId: begun.requestId, organization: "org", uses: [{ organization: "org", reach: ["*"] }] }),
    ).toMatchObject({ status: "refused" });
    expect(await poll(begun.requestId)).toMatchObject({ status: "pending" });
    expect(cloudflare.requests("POST")).toEqual(["/oauth2/device/auth"]);

    await permitPoll();
    expect(await poll(begun.requestId)).toEqual({ status: "pending", pollAfterMs: 5000 });
    await permitPoll();
    cloudflare.deviceResult = "slow_down";
    expect(await poll(begun.requestId)).toEqual({ status: "pending", pollAfterMs: 10000 });
    expect(tokenRequests()).toEqual(
      [1, 2].map(() => ({ client_id: CLIENT_ID, grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: DEVICE_CODE })),
    );

    await permitPoll();
    cloudflare.deviceResult = "approved";
    const connected = await poll(begun.requestId);
    expect(await poll(begun.requestId)).toEqual(connected);
    const recorded = await t.run(async ({ db }) => ({
      uses: await db.query("connectionUses").withIndex("by_creation_time").take(256),
      connections: await db.query("connections").withIndex("by_creation_time").take(256),
    }));
    const made = Option.getOrThrow(Arr.findFirst(recorded.connections, (one) => one.organization === "dev"));
    expect(made).toMatchObject({ organization: "dev", method: "default", reach: ["*"], account: { id: ACCOUNT_ID, name: ACCOUNT_NAME } });
    expect(Object.keys(made)).not.toContain("shared");
    expect(recorded.uses).toEqual([]);
    expect(connected).toEqual({ status: "connected", account: ACCOUNT_NAME, connectionId: made._id });
    holdsNoSecret(recorded);
  });

  test("tells a deployer how to grant token provisioning and revokes the incomplete sign-in", async () => {
    cloudflare.expectedDeviceScope = "account:read account_api_tokens:create workers-scripts.write d1.write offline_access";
    const begun = startedAs(await startDevice({ owner: "owner", organization: "dev", requested: [deployment] }));
    await permitPoll();
    cloudflare.deviceResult = "approved";
    cloudflare.maybeGrantedScope = Option.some("account:read workers-scripts.write d1.write offline_access");
    const answer = await poll(begun.requestId);
    expect(answer).toEqual({
      status: "refused",
      reason:
        "connecting failed: Cloudflare did not grant permission to create the tokens deployments and buckets use. Start a new sign-in. Before approving on Cloudflare, open Sensitive scopes and turn on Account API Token Provisioning.",
    });
    holdsNoSecret(answer);
    expect(cloudflare.revoked.map(({ token }) => token)).toEqual(["cf-refresh-2"]);
    expect(cloudflare.requests("GET")).toEqual([]);
    expect(await t.run(({ db }) => db.query("connections").withIndex("by_creation_time").take(256))).toHaveLength(1);
  });

  test("offers the device sign-in instructions and flat setup metadata through connection.options", async () => {
    expect(await read("connection:options", {})).toEqual([
      {
        id: "default",
        label: cloudflareIdentity.signIn.label,
        description: cloudflareIdentity.signIn.description,
        canonicalType: cloudflareIdentity.signIn.canonicalType,
        instructions: cloudflareIdentity.signIn.declaration.instructions,
        signInHost: cloudflareIdentity.signIn.declaration.signInHost,
        inputs: [],
        steps: [{ kind: "device-code" }, { kind: "done" }],
      },
    ]);
  });

  test("exposes no post-sign-in setup steps through connection.setupSteps", async () => {
    expect(await read("connection:setupSteps", {})).toEqual([]);
  });

  test("names the enabled types a replacement drops and sends only the selected scopes to Cloudflare", async () => {
    const replacing = { connection, organization: "org" };
    const preview = await read("connection:request", { requested: [bucket], replacing });
    const providers = Schema.decodeUnknownSync(
      Schema.Array(Schema.Struct({ resourceTypes: Schema.Array(Schema.Struct({ name: Schema.String, label: Schema.String })) })),
    )(await read("connection:schema", {}));
    const resourceTypes = providers.flatMap((provider) => provider.resourceTypes);
    expect(preview).toMatchObject({
      status: "ready",
      request: {
        scopes: ["account:read", "account_api_tokens:create", "workers-r2.metadata_read", "workers-r2-bucket-item.read", "workers-r2-bucket-item.write"],
        parameters: {},
      },
    });
    const droppedLabels = resourceTypes.filter((resourceType) => resourceType.name !== bucket.resourceType).map((resourceType) => resourceType.label);
    expect(droppedLabels).toHaveLength(6);
    expect(Schema.decodeUnknownSync(Schema.Struct({ warning: Schema.String }))(preview).warning).toBe(
      "This Cloudflare sign-in lets Jive list every R2 bucket on your Cloudflare account and read, write and delete every object in them, and create Cloudflare API tokens on it; each bucket's reads and its writes get one that reaches only that bucket and lasts ten minutes. " +
        `If you replace this sign-in, you’ll lose access to ${new Intl.ListFormat("en").format(droppedLabels)}.`,
    );
    expect(cloudflare.seen).toEqual([]);

    const scopes = "account:read account_api_tokens:create workers-r2.metadata_read workers-r2-bucket-item.read workers-r2-bucket-item.write";
    cloudflare.expectedDeviceScope = `${scopes} offline_access`;
    cloudflare.maybeGrantedScope = Option.some(scopes);
    const begun = startedAs(await startDevice({ owner: "owner", organization: "org", requested: [bucket] }));
    expect(formsIn(cloudflare.bodies("POST", "/oauth2/device/auth"))).toEqual([{ client_id: CLIENT_ID, scope: cloudflare.expectedDeviceScope }]);
    await permitPoll();
    cloudflare.deviceResult = "approved";
    const connected = await run("deviceSignIn:poll", {
      owner: "owner",
      organization: "org",
      requestId: begun.requestId,
      uses: [{ organization: "org", reach: ["*"] }],
    });
    expect(connected).toMatchObject({ status: "connected", connectionId: connection });
    expect(await read("connection:forOrganization", { organization: "org" })).toMatchObject([{ connection, resources: [bucket] }]);
    expect(cloudflare.revoked.map(({ token }) => token)).toEqual(["cf-refresh-1"]);
    cloudflare.seen = [];
    expect(await run("zones:get", { connection, organization: ORGANIZATION, id: "example.com" })).toMatchObject({ status: "refused" });
    expect(cloudflare.seen).toEqual([]);
  });

  test.each([
    {
      name: "a second organization",
      given: [
        { organization: "dev", reach: ["*"] },
        { organization: "other", reach: ["*"] },
      ],
    },
    {
      name: "the organization named twice",
      given: [
        { organization: "dev", reach: ["*"] },
        { organization: "dev", reach: ["*"] },
      ],
    },
    { name: "no organization", given: [] },
    { name: "a reach named beside all of the account", given: [{ organization: "dev", reach: ["*", "example.com"] }] },
    { name: "a named reach", given: [{ organization: "dev", reach: ["example.com"] }] },
    { name: "another organization only", given: [{ organization: "other", reach: ["*"] }] },
  ])("refuses $name before Cloudflare is asked for a token", async ({ given }) => {
    const begun = startedAs(await startDevice({ owner: "widener", organization: "dev" }));
    await permitPoll("widener");
    cloudflare.deviceResult = "approved";
    cloudflare.seen = [];
    const answer = await run("deviceSignIn:poll", { owner: "widener", requestId: begun.requestId, organization: "dev", uses: given });
    expect(answer).toMatchObject({ status: "refused" });
    expect(tokenRequests()).toEqual([]);
    expect(
      await t.run(async ({ db }) => (await db.query("connections").withIndex("by_creation_time").take(256)).filter((one) => one.organization !== "org")),
    ).toEqual([]);
  });

  test("runs end to end as the generic server calls it, and the connection then serves a granted zone", async () => {
    const server = { owner: "person", organization: "acme" };
    const begun = startedAs(await startDevice(server));
    expect(begun.verificationUrlComplete).toContain(USER_CODE);
    expect(await read("deviceSignIn:present", { ...server, requestId: begun.requestId })).toMatchObject({ requestId: begun.requestId });
    const serverPoll = () =>
      run("deviceSignIn:poll", {
        owner: server.owner,
        requestId: begun.requestId,
        organization: server.organization,
        uses: [{ organization: server.organization, reach: ["*"] }],
      });
    expect(await serverPoll()).toMatchObject({ status: "pending" });
    await permitPoll(server.owner);
    cloudflare.deviceResult = "approved";
    const { account, connectionId } = Schema.decodeUnknownSync(
      Schema.Struct({ status: Schema.Literal("connected"), account: Schema.String, connectionId: Schema.String }),
    )(await serverPoll());
    expect(account).toBe(ACCOUNT_NAME);
    expect(await read("connection:status", { connection: connectionId, organization: server.organization })).toMatchObject({
      status: "connected",
      account: { id: ACCOUNT_ID },
    });
    cloudflare.addZone({ name: "example.com" });
    cloudflare.seen = [];
    expect(await run("zones:get", { connection: connectionId, organization: server.organization, id: "example.com" })).toMatchObject({
      status: "found",
      resource: { id: "example.com" },
    });
    expect(cloudflare.seen.map(({ maybeAuthorization }) => maybeAuthorization)).toEqual([
      Option.map(Arr.last(cloudflare.issued), ({ accessToken }) => `Bearer ${accessToken}`),
    ]);
    expect(await run("zones:get", { connection: connectionId, organization: "dev", id: "example.com" })).toMatchObject({ status: "refused" });
  });

  test.each([
    { cloudflareAnswer: "access_denied", expected: "denied" },
    { cloudflareAnswer: "expired_token", expected: "expired" },
  ] as const)("reports Cloudflare's $cloudflareAnswer as $expected, and connects nothing", async ({ cloudflareAnswer, expected }) => {
    const begun = startedAs(await start());
    await permitPoll();
    cloudflare.deviceResult = cloudflareAnswer;
    expect(await poll(begun.requestId)).toMatchObject({ status: expected });
    expect(cloudflare.issued).toHaveLength(1);
  });

  test("refuses a page that isn't on Cloudflare's sign-in server", async () => {
    cloudflare.deviceVerificationHost = "https://dash.example.test";
    expect(await start()).toMatchObject({ status: "refused" });
    expect(await t.run(({ db }) => db.query("deviceSignIns").withIndex("by_creation_time").take(256))).toEqual([]);
  });
});

describe("logs", () => {
  test("hold no token, refresh token, code or verifier through a sign-in, a refresh, a call and a disconnect", async () => {
    const written: Array<string> = [];
    const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
    const originals = methods.map((name) => ({ name, original: console[name] }));
    for (const name of methods)
      console[name] = (...args: Array<unknown>) => {
        written.push(args.map((one) => (typeof one === "string" ? one : Bun.inspect(one, { depth: 20 }))).join(" "));
      };
    try {
      cloudflare.expiresIn = 30;
      const short = await connectAs("short");
      cloudflare.expiresIn = 3600;
      await run("zones:get", { connection: short, organization: "short", id: "example.com" });
      await connect({ organization: "bad", reach: ["example.com"], blob: JSON.stringify({ deviceCode: "nope" }) });
      cloudflare.approvesEveryDeviceCode = false;
      const begun = startedAs(await startDevice({ owner: "owner", organization: "dev" }));
      await permitPoll();
      await run("deviceSignIn:poll", { owner: "owner", requestId: begun.requestId, organization: "dev", uses: [{ organization: "dev", reach: ["*"] }] });
      cloudflare.deviceResult = "approved";
      await permitPoll();
      await run("deviceSignIn:poll", { owner: "owner", requestId: begun.requestId, organization: "dev", uses: [{ organization: "dev", reach: ["*"] }] });
      await run("connection:disconnect", { connection: short, organization: "short" });
    } finally {
      for (const { name, original } of originals) console[name] = original;
    }
    expect(cloudflare.issued.length).toBeGreaterThanOrEqual(4);
    for (const secret of cloudflare.secrets()) expect(written.join("\n")).not.toContain(secret);
  });
});

test("another organization gets nothing on this connection, and Cloudflare isn't asked", async () => {
  cloudflare.addZone({ name: "example.com" });
  expect(await run("zones:get", { connection, organization: "other", id: "example.com" })).toMatchObject({ status: "refused" });
  expect(cloudflare.seen).toEqual([]);
});

test("connection.schema exposes domain-host, backend-host, object-store, and static-site-host with permissionCapabilities", async () => {
  const Providers = Schema.Array(
    Schema.Struct({
      provider: Schema.String,
      resourceTypes: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          module: Schema.String,
          permissions: Schema.Array(Schema.String),
          permissionCapabilities: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
        }),
      ),
    }),
  );
  const decoded = Schema.decodeUnknownSync(Providers)(await read("connection:schema", {}));
  expect(decoded).toEqual([
    {
      provider: "domain-host",
      resourceTypes: [
        {
          name: "zone",
          module: "zones",
          permissions: [...domainHost.resourceTypes.zone.permissions],
          permissionCapabilities: Option.some(domainHost.resourceTypes.zone.permissionCapabilities),
        },
        {
          name: "record",
          module: "records",
          permissions: [...domainHost.resourceTypes.record.permissions],
          permissionCapabilities: Option.some(domainHost.resourceTypes.record.permissionCapabilities),
        },
        {
          name: "recordSet",
          module: "recordSets",
          permissions: [...domainHost.resourceTypes.recordSet.permissions],
          permissionCapabilities: Option.some(domainHost.resourceTypes.recordSet.permissionCapabilities),
        },
      ],
    },
    {
      provider: "backend-host",
      resourceTypes: [
        {
          name: "server",
          module: "servers",
          permissions: [...backendHostWithDeployments.resourceTypes.server.permissions],
          permissionCapabilities: Option.some(backendHostWithDeployments.resourceTypes.server.permissionCapabilities),
        },
        {
          name: "deployment",
          module: "deployments",
          permissions: [...backendHostWithDeployments.resourceTypes.deployment.permissions],
          permissionCapabilities: Option.some(backendHostWithDeployments.resourceTypes.deployment.permissionCapabilities),
        },
      ],
    },
    {
      provider: "object-store",
      resourceTypes: [
        {
          name: "bucket",
          module: "buckets",
          permissions: [...objectStore.resourceTypes.bucket.permissions],
          permissionCapabilities: Option.some(objectStore.resourceTypes.bucket.permissionCapabilities),
        },
      ],
    },
    {
      provider: "static-site-host",
      resourceTypes: [
        {
          name: "site",
          module: "sites",
          permissions: [...staticSiteHost.resourceTypes.site.permissions],
          permissionCapabilities: Option.some(staticSiteHost.resourceTypes.site.permissionCapabilities),
        },
      ],
    },
  ]);
  for (const resourceType of decoded.flatMap((provider) => provider.resourceTypes)) {
    const maybeCapabilities = resourceType.permissionCapabilities;
    expect(Option.isSome(maybeCapabilities)).toBe(true);
    if (Option.isSome(maybeCapabilities)) {
      const capabilities = maybeCapabilities.value;
      expect(Object.keys(capabilities).sort()).toEqual([...resourceType.permissions].sort());
      for (const entries of Object.values(capabilities)) {
        expect(entries.length).toBeGreaterThan(0);
        expect(entries.every((entry) => entry.trim().length > 0)).toBe(true);
      }
    }
  }
});

describe("the account's status", () => {
  const statuses = async () =>
    Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ status: Schema.Unknown })))(await read("connection:forOrganization", { organization: "org" })).map(
      ({ status }) => status,
    );
  const readZone = () => run("zones:get", { connection, organization: ORGANIZATION, id: "example.com" });
  const endsSoon = () =>
    t.run(async (ctx) => {
      for (const one of await ctx.db.query("connections").withIndex("by_creation_time").take(256))
        await ctx.db.patch(one._id, { expiresAt: Date.now() + 1000 });
    });
  beforeEach(() => {
    cloudflare.addZone({ name: "example.com" });
  });

  test("is expired once Cloudflare answers a renewal invalid_grant, until the person signs in again", async () => {
    expect(await statuses()).toEqual([{ _tag: "Connected" }]);
    await endsSoon();
    cloudflare.refreshTokens.clear();
    expect(await readZone()).toMatchObject({ status: "refused", reason: expect.stringContaining("sign in again") });
    expect(await statuses()).toEqual([{ _tag: "SignInExpired" }]);
    expect(await connect({ organization: "org", reach: ["example.com"], blob: BROUGHT })).toMatchObject({ status: "connected", connection });
    expect(await statuses()).toEqual([{ _tag: "Connected" }]);
  });

  test.each([
    { name: "another refusal", renewalAnswer: () => Response.json({ error: "invalid_client" }, { status: 401 }) },
    { name: "an outage", renewalAnswer: () => new Response("unavailable", { status: 503 }) },
  ])("stays connected when a renewal gets $name", async ({ renewalAnswer }) => {
    await endsSoon();
    cloudflare.maybeRenewalAnswer = Option.some(renewalAnswer);
    expect(await readZone()).toMatchObject({ status: "refused" });
    expect(await statuses()).toEqual([{ _tag: "Connected" }]);
  });

  // Cloudflare gives code 10000 for a missing permission as well as a bad token, so the next renewal decides.
  test.each([
    {
      name: "code 10000, which a missing permission gets too",
      answer: () => Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }], messages: [] }, { status: 403 }),
    },
    {
      name: "code 10000 with HTTP 401",
      answer: () => Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }], messages: [] }, { status: 401 }),
    },
    { name: "a rate limit", answer: () => empty(429, { "retry-after": "60" }) },
    { name: "an outage", answer: () => empty(503) },
  ])("stays connected after $name", async ({ answer }) => {
    cloudflare.maybeEveryCall = Option.some(answer);
    expect(await readZone()).toMatchObject({ status: "refused" });
    expect(await statuses()).toEqual([{ _tag: "Connected" }]);
  });
});
