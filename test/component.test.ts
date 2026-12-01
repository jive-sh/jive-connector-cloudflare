import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import schema from "../src/component/schema";
import { ACCOUNT_ID, ACCOUNT_NAME, FakeCloudflare, NAMESERVERS, TOKEN, TOKEN_ID } from "./fake-cloudflare";

/** The component's own functions on an in-memory Convex: the check in front of Cloudflare, and a fake behind it. */

const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": () => import("../src/component/connection"),
  "/convex/zones.ts": () => import("../src/component/zones"),
  "/convex/records.ts": () => import("../src/component/records"),
};
const ENVIRONMENT = ["CONNECTION_KEY", "CLOUDFLARE_API_URL"] as const;
const before = new Map(ENVIRONMENT.map((name) => [name, process.env[name]]));
const JOB = { holder: "zone:1", organization: "org" };
const BROUGHT = JSON.stringify({ token: TOKEN });

let cloudflare: FakeCloudflare;
let t: TestConvex<typeof schema>;
let connection: string;

const run = (name: string, args: Record<string, unknown>) => t.action(makeFunctionReference<"action">(name), args);
const allow = (grants: ReadonlyArray<{ readonly instance: string; readonly permission: string; readonly resourceType?: string; readonly immutableId?: string }>) =>
  t.mutation(makeFunctionReference<"mutation">("connection:allow"), { connection, organization: "org", holder: JOB.holder, grants: grants.map((grant) => ({ resourceType: "zone", ...grant })) });

beforeEach(async () => {
  cloudflare?.stop();
  cloudflare = new FakeCloudflare();
  process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;
  process.env["CLOUDFLARE_API_URL"] = cloudflare.address;
  t = convexTest(schema, modules);
  const answer = await run("connection:connect", { organization: "org", reach: ["example.com"], blob: BROUGHT });
  if (answer.status !== "connected") throw new Error(JSON.stringify(answer));
  connection = answer.connection;
  cloudflare.seen = [];
});

afterAll(() => {
  cloudflare?.stop();
  for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value;
});

describe("a job", () => {
  test("with no grant gets nothing, and Cloudflare isn't asked", async () => {
    cloudflare.addZone({ name: "example.com" });
    const calls: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ["zones:create", { spec: { name: "example.com" } }],
      ["zones:get", { id: "example.com" }],
      ["zones:list", { parent: {} }],
      ["zones:update", { id: "example.com", changes: {} }],
      ["zones:remove", { id: "example.com" }],
      ["records:create", { spec: { zone: "example.com", name: "www", type: "A", value: "192.0.2.1" } }],
      ["records:get", { id: "example.com/r1" }],
      ["records:list", { parent: { zone: "example.com" } }],
      ["records:update", { id: "example.com/r1", changes: { value: "192.0.2.2" } }],
      ["records:remove", { id: "example.com/r1" }],
    ];
    for (const [name, args] of calls) expect(await run(name, { connection, caller: JOB, ...args })).toMatchObject({ status: "refused" });
    expect(cloudflare.seen).toEqual([]);
  });

  test("gets no credential", async () => {
    await allow([{ instance: "example.com", permission: "read" }]);
    expect(await run("connection:issue", {
      connection, caller: JOB, grant: { resourceType: "zone", instance: "example.com", permission: "read" },
      job: { repository: { id: "1", owner: "example.com", name: "site" }, environment: "latest", step: "build", idToken: null },
    })).toMatchObject({ status: "refused" });
    expect(cloudflare.seen).toEqual([]);
  });

  test("with every grant acts in no zone outside the connection's reach, and Cloudflare isn't asked", async () => {
    cloudflare.addZone({ name: "other.com" });
    await allow([{ instance: "*", permission: "read" }, { instance: "*", permission: "write" }]);
    expect(await run("zones:get", { connection, caller: JOB, id: "other.com" })).toMatchObject({ status: "refused" });
    expect(await run("zones:create", { connection, caller: JOB, spec: { name: "other.com" } })).toMatchObject({ status: "refused" });
    expect(cloudflare.seen).toEqual([]);
  });

  test("creates a zone on the token's single account and reads it back", async () => {
    await allow([{ instance: "example.com", permission: "write" }, { instance: "example.com", permission: "read" }]);
    expect(await run("zones:create", { connection, caller: JOB, spec: { name: "example.com" } })).toMatchObject({
      status: "ready", resource: { id: "example.com", name: "example.com", nameServers: NAMESERVERS },
    });
    const posted = cloudflare.seen.find((one) => one.method === "POST");
    expect(JSON.parse(posted?.body ?? "")).toEqual({ name: "example.com", type: "full", account: { id: ACCOUNT_ID } });
    expect(await run("zones:get", { connection, caller: JOB, id: "Example.com" })).toMatchObject({ status: "found", resource: { id: "example.com", nameServers: NAMESERVERS } });
    cloudflare.seen = [];
    expect(await run("zones:update", { connection, caller: JOB, id: "example.com", changes: {} })).toMatchObject({ status: "ready", resource: { id: "example.com" } });
    expect(cloudflare.requests("PATCH")).toEqual([]);
    expect(await run("zones:remove", { connection, caller: JOB, id: "example.com" })).toMatchObject({ status: "removed" });
    expect(cloudflare.zones).toEqual([]);
  });

  test("lists every zone only when the connection reaches everything", async () => {
    cloudflare.addZone({ name: "example.com" });
    cloudflare.addZone({ name: "other.com" });
    await allow([{ instance: "*", permission: "read" }]);
    expect(await run("zones:list", { connection, caller: JOB, parent: {} })).toMatchObject({ status: "refused" });
    expect(cloudflare.seen).toEqual([]);
    const wide = await run("connection:connect", { organization: "wide", reach: ["*"], blob: BROUGHT });
    if (wide.status !== "connected") throw new Error(JSON.stringify(wide));
    await t.mutation(makeFunctionReference<"mutation">("connection:allow"), {
      connection: wide.connection, organization: "wide", holder: JOB.holder,
      grants: [{ resourceType: "zone", instance: "*", permission: "read" }],
    });
    const listed = await run("zones:list", { connection: wide.connection, caller: { ...JOB, organization: "wide" }, parent: {} });
    expect(listed).toMatchObject({ status: "listed" });
    expect(listed.resources.map((zone: { readonly name: string }) => zone.name).sort()).toEqual(["example.com", "other.com"]);
  });

  test("treats an empty successful list as no zone, and a failed list as a failure", async () => {
    await allow([{ instance: "example.com", permission: "read" }]);
    expect(await run("zones:get", { connection, caller: JOB, id: "example.com" })).toMatchObject({ status: "missing" });
    cloudflare.zoneListFailure = "permission missing";
    cloudflare.seen = [];
    expect(await run("zones:get", { connection, caller: JOB, id: "example.com" })).toMatchObject({ status: "refused", reason: expect.stringContaining("permission missing") });
    expect(cloudflare.seen.length).toBeGreaterThan(0);
  });
});

describe("a pin", () => {
  test("compares Cloudflare's zone id and does not write when it differs", async () => {
    const zone = cloudflare.addZone({ name: "example.com" });
    await allow([{ instance: "example.com", permission: "read", immutableId: "ffffffffffffffffffffffffffffffff" }, { instance: "example.com", permission: "write", immutableId: "ffffffffffffffffffffffffffffffff" }]);
    expect(await run("zones:get", { connection, caller: JOB, id: "example.com" })).toMatchObject({ status: "missing" });
    expect(await run("zones:update", { connection, caller: JOB, id: "example.com", changes: {} })).toMatchObject({ status: "missing" });
    expect(await run("zones:remove", { connection, caller: JOB, id: "example.com" })).toMatchObject({ status: "missing" });
    expect(await run("zones:create", { connection, caller: JOB, spec: { name: "example.com" } })).toMatchObject({ status: "refused" });
    expect(cloudflare.requests("DELETE")).toEqual([]);
    expect(cloudflare.requests("POST")).toEqual([]);
    expect(cloudflare.requests("PATCH")).toEqual([]);
    cloudflare.seen = [];
    await allow([{ instance: "example.com", permission: "read", immutableId: zone.id }, { instance: "example.com", permission: "write", immutableId: zone.id }]);
    expect(await run("zones:get", { connection, caller: JOB, id: "example.com" })).toMatchObject({ status: "found" });
    expect(await run("zones:create", { connection, caller: JOB, spec: { name: "example.com" } })).toMatchObject({ status: "ready" });
    expect(cloudflare.requests("POST")).toEqual([]);
  });

  test("refuses to create a pinned zone that does not exist yet, before any POST", async () => {
    await allow([{ instance: "example.com", permission: "write", immutableId: "11111111111111111111111111111111" }]);
    expect(await run("zones:create", { connection, caller: JOB, spec: { name: "example.com" } })).toMatchObject({ status: "refused" });
    expect(cloudflare.requests("POST")).toEqual([]);
  });

  test("compares Cloudflare's record id", async () => {
    const zone = cloudflare.addZone({ name: "example.com" });
    const record = cloudflare.addRecord({ zoneId: zone.id, name: "www.example.com", type: "A", content: "192.0.2.1", ttl: 300 });
    await allow([{ resourceType: "record", instance: `example.com/${record.id}`, permission: "read", immutableId: "ffffffffffffffffffffffffffffffff" }, { resourceType: "record", instance: `example.com/${record.id}`, permission: "write", immutableId: "ffffffffffffffffffffffffffffffff" }]);
    expect(await run("records:get", { connection, caller: JOB, id: `example.com/${record.id}` })).toMatchObject({ status: "missing" });
    expect(await run("records:update", { connection, caller: JOB, id: `example.com/${record.id}`, changes: { value: "192.0.2.2" } })).toMatchObject({ status: "missing" });
    expect(await run("records:remove", { connection, caller: JOB, id: `example.com/${record.id}` })).toMatchObject({ status: "missing" });
    expect(cloudflare.requests("PATCH")).toEqual([]);
    expect(cloudflare.requests("DELETE")).toEqual([]);
    await allow([{ resourceType: "record", instance: `example.com/${record.id}`, permission: "read", immutableId: record.id }]);
    expect(await run("records:get", { connection, caller: JOB, id: `example.com/${record.id}` })).toMatchObject({ status: "found", resource: { value: "192.0.2.1", ttlSeconds: 300 } });
  });
});

describe("a record", () => {
  test("writes A, MX, SRV, and CAA, and reads the same value back", async () => {
    const zone = cloudflare.addZone({ name: "example.com" });
    await allow([
      { resourceType: "record", instance: "example.com", permission: "write" },
      { resourceType: "record", instance: "*", permission: "write" },
      { resourceType: "record", instance: "*", permission: "read" },
    ]);
    const created = await run("records:create", { connection, caller: JOB, spec: { zone: "example.com", name: "www", type: "A", value: "192.0.2.1" } });
    expect(created).toMatchObject({ status: "ready", resource: { zone: "example.com", name: "www.example.com", type: "A", value: "192.0.2.1", ttlSeconds: null } });
    const id = created.resource.id;
    expect(JSON.parse(cloudflare.seen.find((one) => one.method === "POST" && one.path.endsWith("/dns_records"))?.body ?? "")).toEqual({ type: "A", name: "www.example.com", ttl: 1, content: "192.0.2.1" });
    expect(await run("records:create", { connection, caller: JOB, spec: { zone: "example.com", name: "example.com", type: "MX", value: "10 mail.example.com", ttlSeconds: 300 } })).toMatchObject({ status: "ready", resource: { value: "10 mail.example.com", ttlSeconds: 300 } });
    expect(await run("records:create", { connection, caller: JOB, spec: { zone: "example.com", name: "_sip._tcp", type: "SRV", value: "1 5 443 sip.example.com" } })).toMatchObject({ status: "ready", resource: { value: "1 5 443 sip.example.com" } });
    expect(await run("records:create", { connection, caller: JOB, spec: { zone: "example.com", name: "example.com", type: "CAA", value: "0 issue letsencrypt.org" } })).toMatchObject({ status: "ready", resource: { value: "0 issue letsencrypt.org" } });
    const listed = await run("records:list", { connection, caller: JOB, parent: { zone: "example.com" } });
    expect(listed).toMatchObject({ status: "listed" });
    expect(listed.resources).toHaveLength(4);
    expect(await run("records:update", { connection, caller: JOB, id, changes: { value: "192.0.2.9" } })).toMatchObject({ status: "ready", resource: { value: "192.0.2.9", ttlSeconds: null } });
    const patched = cloudflare.seen.filter((one) => one.method === "PATCH").at(-1);
    expect(JSON.parse(patched?.body ?? "")).toMatchObject({ type: "A", name: "www.example.com", ttl: 1, content: "192.0.2.9" });
    expect(await run("records:remove", { connection, caller: JOB, id })).toMatchObject({ status: "removed" });
    expect(cloudflare.records.some((record) => record.zoneId === zone.id && record.name === "www.example.com")).toBe(false);
  });

  test("refuses a type that has no one-string form, before any POST", async () => {
    cloudflare.addZone({ name: "example.com" });
    await allow([{ resourceType: "record", instance: "example.com", permission: "write" }]);
    expect(await run("records:create", { connection, caller: JOB, spec: { zone: "example.com", name: "www", type: "CERT", value: "anything" } })).toMatchObject({ status: "refused" });
    expect(cloudflare.requests("POST")).toEqual([]);
  });
});

describe("the credential", () => {
  test("is sealed at rest, and in no function's answer", async () => {
    const stored = await t.run(async (ctx) => await ctx.db.query("connections").collect());
    expect(JSON.stringify(stored)).not.toContain(TOKEN);
    expect(JSON.stringify(await t.query(makeFunctionReference<"query">("connection:status"), { connection, organization: "org" }))).not.toContain(TOKEN);
    expect(JSON.stringify(stored)).toContain(ACCOUNT_NAME);
  });

  test("is the token's one account", async () => {
    const status = await t.query(makeFunctionReference<"query">("connection:status"), { connection, organization: "org" });
    expect(status).toMatchObject({ account: { id: ACCOUNT_ID, name: ACCOUNT_NAME } });
  });

  test("is ended at Cloudflare when the connection is", async () => {
    expect(await run("connection:disconnect", { connection, organization: "org" })).toMatchObject({ status: "disconnected" });
    expect(cloudflare.requests("DELETE")).toEqual([`/user/tokens/${TOKEN_ID}`]);
  });

  test("stays sealed when the token cannot revoke itself", async () => {
    cloudflare.revokeForbidden = true;
    const answer = await run("connection:disconnect", { connection, organization: "org" });
    expect(answer).toMatchObject({ status: "refused", reason: expect.stringContaining("https://dash.cloudflare.com/profile/api-tokens") });
    expect(JSON.stringify(answer)).not.toContain(TOKEN);
    const stored = await t.run(async (ctx) => await ctx.db.query("connections").collect());
    expect(stored).toHaveLength(1);
  });

  test("isn't connected from a token Cloudflare refuses, or from several accounts", async () => {
    const refused = await run("connection:connect", { organization: "org2", reach: ["example.com"], blob: JSON.stringify({ token: "nope" }) });
    expect(refused).toMatchObject({ status: "refused", reason: "connecting failed: Cloudflare refused the token" });
    expect(JSON.stringify(refused)).not.toContain("nope");
    cloudflare.accounts = "many";
    const many = await run("connection:connect", { organization: "org3", reach: ["example.com"], blob: BROUGHT });
    expect(many).toMatchObject({ status: "refused", reason: "connecting failed: the token can see more than one account, and a zone spec cannot name which one" });
    expect(JSON.stringify(many)).not.toContain(TOKEN);
    cloudflare.accounts = "none";
    const none = await run("connection:connect", { organization: "org4", reach: ["example.com"], blob: BROUGHT });
    expect(none).toMatchObject({ status: "refused", reason: "connecting failed: the token can see no account" });
    expect(JSON.stringify(none)).not.toContain(TOKEN);
  });
});

test("another organization's caller holding the same grant gets nothing, and Cloudflare isn't asked", async () => {
  cloudflare.addZone({ name: "example.com" });
  await allow([{ instance: "example.com", permission: "read" }]);
  expect(await run("zones:get", { connection, caller: { ...JOB, organization: "other" }, id: "example.com" })).toMatchObject({ status: "refused" });
  expect(cloudflare.seen).toEqual([]);
});
