import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { convexTest, type TestConvex } from "convex-test";
import { Array as Arr, Option, Schema } from "effect";
import { defineConnector } from "jive-abstract-connector";
import { bucketKeyFor } from "../src/component/cloudflare/signingKey";
import { cloudflareSystem } from "../src/component/cloudflare/system";
import schema from "../src/component/schema";
import { PROVIDERS } from "../src/providers";
import { ACCOUNT, D1_GROUP, SCRIPTS_GROUP, WORKERS_ROUTES_GROUP } from "./fake-account";
import { SIGN_IN_SCOPES } from "./fake-cloudflare";
import { connectedAs, connectionKey, empty, encodeJob, headerOf } from "./json";

/**
 * Real HTTP wire-contract & pagination tests for `jive-connector-cloudflare`:
 * - Multi-page zone pagination, account-id filtering, duplicate zone name refusal
 * - Multi-page DNS cursor pagination, cursor loop detection, unrepresentable record types, TTL validation, no-op update, 404 PATCH/DELETE, pinned create refusal
 * - R2 buckets:get / buckets:list (multi-page + loop + `cf-r2-jurisdiction: eu`), read-only refusals, listObjects multi-page pagination & malformed page rejection
 * - Deployments:list (multi-worker, 404 settings race, database_id fallback, missing tag/db refusal), servers:* refusals, accountToken policy/expiry/selectability failure + token deletion cleanup
 */

const ORGANIZATION = "org-cf";
const ALL_REQUESTED = [
  { provider: "domain-host", resourceType: "zone" },
  { provider: "domain-host", resourceType: "record" },
  { provider: "domain-host", resourceType: "recordSet" },
  { provider: "backend-host", resourceType: "server" },
  { provider: "backend-host", resourceType: "deployment" },
  { provider: "object-store", resourceType: "bucket" },
  { provider: "static-site-host", resourceType: "site" },
];

type Args = Readonly<Record<string, unknown>>;

interface WireZone {
  readonly id: string;
  readonly name: string;
  readonly accountId: string;
}

interface WireRecord {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly ttl: number;
  readonly content: string;
}

interface WireBucket {
  readonly name: string;
  readonly maybeJurisdiction: Option.Option<string>;
}

interface WireWorker {
  readonly id: string;
  readonly maybeTag: Option.Option<string>;
  readonly bindings: ReadonlyArray<Readonly<Record<string, string>>>;
  readonly settings404: boolean;
}

interface WireState {
  zones: Array<WireZone>;
  records: Array<WireRecord>;
  buckets: Array<WireBucket>;
  objects: Array<{ readonly key: string; readonly size: number; readonly etag: string }>;
  workers: Array<WireWorker>;
  permissionGroups: Array<{ readonly id: string; readonly name: string; readonly scopes: ReadonlyArray<string>; readonly is_selectable: boolean }>;
  createdTokens: Array<{ readonly id: string; readonly value: string; readonly expiresOn: string }>;
  deletedTokens: Array<string>;
  maybeStoredTokenOverride: Option.Option<{ readonly expiresOn: string; readonly resource: string; readonly groups: ReadonlyArray<string> }>;
  recordCursorLoop: boolean;
  bucketCursorLoop: boolean;
  maybeObjectPageOverride: Option.Option<() => Response>;
  recordPatch404: boolean;
  recordDelete404: boolean;
  seen: Array<{ readonly method: string; readonly path: string; readonly query: string; readonly maybeJurisdiction: Option.Option<string> }>;
}

const freshWireState = (): WireState => ({
  zones: [],
  records: [],
  buckets: [{ name: "eu-archive", maybeJurisdiction: Option.some("eu") }],
  objects: [],
  workers: [],
  permissionGroups: [
    { id: SCRIPTS_GROUP, name: "Workers Scripts Write", scopes: ["com.cloudflare.api.account"], is_selectable: true },
    { id: D1_GROUP, name: "D1 Write", scopes: ["com.cloudflare.api.account"], is_selectable: true },
    { id: WORKERS_ROUTES_GROUP, name: "Workers Routes Write", scopes: ["com.cloudflare.api.account.zone"], is_selectable: true },
  ],
  createdTokens: [],
  deletedTokens: [],
  maybeStoredTokenOverride: Option.none(),
  recordCursorLoop: false,
  bucketCursorLoop: false,
  maybeObjectPageOverride: Option.none(),
  recordPatch404: false,
  recordDelete404: false,
  seen: [],
});

let wire: WireState;
let server: ReturnType<typeof serve>;
let t: TestConvex<typeof schema>;
let connection: string;

const ok = (result: unknown, extra: Readonly<Record<string, unknown>> = {}) => Response.json({ success: true, errors: [], messages: [], result, ...extra });
const err = (status: number, message: string) => Response.json({ success: false, errors: [{ code: 1000, message }], messages: [] }, { status });

const serve = () =>
  Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const { pathname, search, searchParams } = url;
      const body = await request.text();
      wire.seen.push({ method: request.method, path: pathname, query: search, maybeJurisdiction: headerOf(request, "cf-r2-jurisdiction") });

      if (pathname === "/oauth2/token") {
        return Response.json({
          access_token: "cf-contract-access",
          refresh_token: "cf-contract-refresh",
          expires_in: 3600,
          token_type: "bearer",
          scope: SIGN_IN_SCOPES.join(" "),
        });
      }
      if (pathname === "/oauth2/revoke") return empty(200);
      if (pathname === "/accounts") return ok([{ id: ACCOUNT, name: "Contract Account" }]);

      // Zones with real page/per_page pagination
      if (pathname === "/zones" && request.method === "GET") {
        const maybeName = Option.fromNullOr(searchParams.get("name"));
        const page = Number(Option.getOrElse(Option.fromNullOr(searchParams.get("page")), () => "1"));
        const perPage = Number(Option.getOrElse(Option.fromNullOr(searchParams.get("per_page")), () => "50"));
        const matching = wire.zones.filter((zone) => Option.isNone(maybeName) || zone.name.toLowerCase() === maybeName.value.toLowerCase());
        const totalPages = Math.max(1, Math.ceil(matching.length / perPage));
        const slice = matching.slice((page - 1) * perPage, page * perPage);
        return ok(
          slice.map((zone) => ({
            id: zone.id,
            name: zone.name,
            name_servers: ["ns1.cloudflare.com"],
            account: { id: zone.accountId, name: "Contract Account" },
          })),
          { result_info: { page, per_page: perPage, total_pages: totalPages, total_count: matching.length } },
        );
      }

      // Single zone by 32-hex Cloudflare zone ID
      const maybeZoneMatch = Option.fromNullOr(/^\/zones\/([a-f0-9]{32})$/.exec(pathname));
      if (Option.isSome(maybeZoneMatch) && request.method === "GET") {
        const zoneId = Option.getOrThrow(Option.fromUndefinedOr(maybeZoneMatch.value[1]));
        const maybeZone = Arr.findFirst(wire.zones, (zone) => zone.id === zoneId);
        return Option.match(maybeZone, {
          onNone: () => err(404, "zone not found"),
          onSome: (zone) =>
            ok({ id: zone.id, name: zone.name, name_servers: ["ns1.cloudflare.com"], account: { id: zone.accountId, name: "Contract Account" } }),
        });
      }

      // DNS records with real cursor pagination (50 per page)
      const maybeRecordsMatch = Option.fromNullOr(/^\/zones\/([^/]+)\/dns_records(?:\/([^/]+))?$/.exec(pathname));
      if (Option.isSome(maybeRecordsMatch)) {
        const maybeRecordId = Option.fromUndefinedOr(maybeRecordsMatch.value[2]);
        if (Option.isNone(maybeRecordId) && request.method === "GET") {
          const cursor = Option.getOrElse(Option.fromNullOr(searchParams.get("cursor")), () => "");
          const perPage = Number(Option.getOrElse(Option.fromNullOr(searchParams.get("per_page")), () => "50"));
          const start = cursor === "" ? 0 : Number(cursor.replace("cur-", ""));
          const slice = wire.records.slice(start, start + perPage);
          const hasMore = start + perPage < wire.records.length;
          const nextCursor = wire.recordCursorLoop ? cursor || "cur-loop" : hasMore ? `cur-${start + perPage}` : "";
          return ok(slice, { result_info: { cursor: nextCursor } });
        }
        if (Option.isSome(maybeRecordId)) {
          const recordId = maybeRecordId.value;
          const maybeFound = Arr.findFirst(wire.records, (record) => record.id === recordId);
          if (request.method === "GET") return Option.match(maybeFound, { onNone: () => err(404, "not found"), onSome: (record) => ok(record) });
          if (request.method === "PATCH") {
            if (wire.recordPatch404 || Option.isNone(maybeFound)) return err(404, "not found");
            const patch = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ content: Schema.String, ttl: Schema.Number })))(body);
            return ok({ ...maybeFound.value, content: patch.content, ttl: patch.ttl });
          }
          if (request.method === "DELETE") {
            if (wire.recordDelete404 || Option.isNone(maybeFound)) return err(404, "not found");
            wire.records = wire.records.filter((record) => record.id !== recordId);
            return ok({ id: recordId });
          }
        }
      }

      // R2 buckets & objects
      const wireBucketJson = (bucket: WireBucket) => ({
        name: bucket.name,
        ...Option.match(bucket.maybeJurisdiction, { onNone: () => ({}), onSome: (jurisdiction) => ({ jurisdiction }) }),
      });
      if (pathname === `/accounts/${ACCOUNT}/r2/buckets` && request.method === "GET") {
        const cursor = Option.getOrElse(Option.fromNullOr(searchParams.get("cursor")), () => "");
        const start = cursor === "" ? 0 : Number(cursor.replace("bcur-", ""));
        const slice = wire.buckets.slice(start, start + 2).map(wireBucketJson);
        const hasMore = start + 2 < wire.buckets.length;
        const nextCursor = wire.bucketCursorLoop ? "bcur-loop" : hasMore ? `bcur-${start + 2}` : "";
        return ok({ buckets: slice }, { result_info: nextCursor === "" ? {} : { cursor: nextCursor, is_truncated: true } });
      }
      const maybeBucketMatch = Option.fromNullOr(/^\/accounts\/[a-f0-9]{32}\/r2\/buckets\/([^/]+)$/.exec(pathname));
      if (Option.isSome(maybeBucketMatch) && request.method === "GET") {
        const bucketName = Option.getOrThrow(Option.fromUndefinedOr(maybeBucketMatch.value[1]));
        const maybeBucket = Arr.findFirst(wire.buckets, (bucket) => bucket.name === bucketName);
        return Option.match(maybeBucket, { onNone: () => err(404, "bucket not found"), onSome: (bucket) => ok(wireBucketJson(bucket)) });
      }
      const maybeObjectsMatch = Option.fromNullOr(/^\/accounts\/[a-f0-9]{32}\/r2\/buckets\/([^/]+)\/objects$/.exec(pathname));
      if (Option.isSome(maybeObjectsMatch) && request.method === "GET") {
        if (Option.isSome(wire.maybeObjectPageOverride)) return wire.maybeObjectPageOverride.value();
        const prefix = Option.getOrElse(Option.fromNullOr(searchParams.get("prefix")), () => "");
        const cursor = Option.getOrElse(Option.fromNullOr(searchParams.get("cursor")), () => "");
        const start = cursor === "" ? 0 : Number(cursor.replace("ocur-", ""));
        const filtered = wire.objects.filter((obj) => obj.key.startsWith(prefix));
        const slice = filtered.slice(start, start + 2);
        const hasMore = start + 2 < filtered.length;
        return ok(slice, { result_info: { is_truncated: hasMore, ...(hasMore ? { cursor: `ocur-${start + 2}` } : {}) } });
      }

      // Workers scripts & settings
      if (pathname === `/accounts/${ACCOUNT}/workers/scripts` && request.method === "GET") {
        return ok(wire.workers.map(({ id, maybeTag }) => Option.match(maybeTag, { onNone: () => ({ id }), onSome: (value) => ({ id, tag: value }) })));
      }
      const maybeSettingsMatch = Option.fromNullOr(/^\/accounts\/[a-f0-9]{32}\/workers\/scripts\/([^/]+)\/settings$/.exec(pathname));
      if (Option.isSome(maybeSettingsMatch) && request.method === "GET") {
        const workerName = Option.getOrThrow(Option.fromUndefinedOr(maybeSettingsMatch.value[1]));
        const maybeWorker = Arr.findFirst(wire.workers, (worker) => worker.id === workerName);
        if (Option.isNone(maybeWorker) || maybeWorker.value.settings404) return err(404, "worker not found");
        return ok({ bindings: maybeWorker.value.bindings });
      }

      // Account tokens
      if (pathname === `/accounts/${ACCOUNT}/tokens/permission_groups` && request.method === "GET") {
        return ok(wire.permissionGroups);
      }
      if (pathname === `/accounts/${ACCOUNT}/tokens` && request.method === "POST") {
        const parsed = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ expires_on: Schema.String })))(body);
        const id = String(wire.createdTokens.length + 1).padStart(32, "a");
        const created = { id, value: `cf-minted-secret-${id}`, expiresOn: parsed.expires_on };
        wire.createdTokens.push(created);
        return ok({ id: created.id, value: created.value });
      }
      const maybeTokenMatch = Option.fromNullOr(/^\/accounts\/[a-f0-9]{32}\/tokens\/([a-f0-9]{32})$/.exec(pathname));
      if (Option.isSome(maybeTokenMatch)) {
        const tokenId = Option.getOrThrow(Option.fromUndefinedOr(maybeTokenMatch.value[1]));
        if (request.method === "DELETE") {
          wire.deletedTokens.push(tokenId);
          return ok({ id: tokenId });
        }
        if (request.method === "GET") {
          const maybeCreated = Arr.findFirst(wire.createdTokens, (token) => token.id === tokenId);
          if (Option.isNone(maybeCreated)) return err(404, "not found");
          const maybeOverride = wire.maybeStoredTokenOverride;
          const expiresOn = Option.match(maybeOverride, { onNone: () => maybeCreated.value.expiresOn, onSome: (value) => value.expiresOn });
          const resource = Option.match(maybeOverride, { onNone: () => `com.cloudflare.api.account.${ACCOUNT}`, onSome: (value) => value.resource });
          const groups = Option.match(maybeOverride, { onNone: () => [SCRIPTS_GROUP, D1_GROUP], onSome: (value) => value.groups });
          return ok({
            id: tokenId,
            expires_on: expiresOn,
            policies: [
              { effect: "allow", permission_groups: groups.map((id) => ({ id })), resources: { [resource]: "*" } },
              {
                effect: "allow",
                permission_groups: [{ id: WORKERS_ROUTES_GROUP }],
                resources: { [`com.cloudflare.api.account.${ACCOUNT}`]: { "com.cloudflare.api.account.zone.*": "*" } },
              },
            ],
          });
        }
      }

      return err(404, `unhandled ${request.method} ${pathname}`);
    },
  });

const run = (name: string, args: Args): Promise<unknown> => t.action(makeFunctionReference<"action">(name), args);

beforeEach(async () => {
  wire = freshWireState();
  server = serve();
  process.env["CONNECTION_KEY"] = connectionKey(33);
  const endpoint = server.url.origin;
  const system = cloudflareSystem({
    addresses: () => ({ api: endpoint, auth: endpoint, maybeR2: Option.some(endpoint) }),
    bucketKeyFor,
  });
  const connector = defineConnector({
    providers: PROVIDERS,
    system,
    requireAccountActivation: () => false,
  });
  t = convexTest(schema, {
    "/convex/_generated/api.js": async () => ({}),
    "/convex/connection.ts": async () => connector.connection,
    "/convex/zones.ts": async () => connector.resourceType("zone"),
    "/convex/records.ts": async () => connector.resourceType("record"),
    "/convex/recordSets.ts": async () => connector.resourceType("recordSet"),
    "/convex/servers.ts": async () => connector.resourceType("server"),
    "/convex/deployments.ts": async () => connector.resourceType("deployment"),
    "/convex/buckets.ts": async () => connector.resourceType("bucket"),
    "/convex/bucketKeys.ts": () => import("../src/component/bucketKeys"),
  });
  connection = connectedAs(
    await run("connection:connect", {
      organization: ORGANIZATION,
      reach: ["*"],
      blob: JSON.stringify({ deviceCode: "fake-code" }),
      requested: ALL_REQUESTED,
    }),
  ).connection;
  wire.seen = [];
});

afterEach(async () => {
  delete process.env["CONNECTION_KEY"];
  await server.stop(true);
});

describe("zone pagination and account filtering", () => {
  test("lists multiple pages of zones and filters out zones belonging to other accounts", async () => {
    for (let i = 0; i < 55; i += 1) {
      wire.zones.push({ id: `z${String(i).padStart(31, "0")}`, name: `zone-${i}.example.com`, accountId: ACCOUNT });
    }
    wire.zones.push({ id: "f".repeat(32), name: "foreign.example.com", accountId: "b".repeat(32) });

    const listed = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("listed"), resources: Schema.Array(Schema.Struct({ id: Schema.String })) }))(
      await run("zones:list", { connection, organization: ORGANIZATION, parent: {} }),
    );
    expect(listed.resources).toHaveLength(55);
    expect(listed.resources.some(({ id }) => id === "foreign.example.com")).toBe(false);
    expect(wire.seen.filter(({ path }) => path === "/zones").map(({ query }) => query)).toEqual([
      `?page=1&per_page=50&account.id=${ACCOUNT}`,
      `?page=2&per_page=50&account.id=${ACCOUNT}`,
    ]);
  });

  test("refuses when Cloudflare returns duplicate zones with the same name on one account", async () => {
    wire.zones.push({ id: "1".repeat(32), name: "dup.example.com", accountId: ACCOUNT }, { id: "2".repeat(32), name: "dup.example.com", accountId: ACCOUNT });
    expect(await run("zones:get", { connection, organization: ORGANIZATION, id: "dup.example.com" })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining('more than one zone "dup.example.com"'),
    });
  });

  test("resolves a zone to its 32-hex id and ignores foreign-account zones on opaque id lookup", async () => {
    const ownedId = "1".repeat(32);
    const foreignId = "f".repeat(32);
    wire.zones.push({ id: ownedId, name: "owned.example.com", accountId: ACCOUNT }, { id: foreignId, name: "foreign.example.com", accountId: "b".repeat(32) });

    expect(await run("zones:resolve", { connection, organization: ORGANIZATION, name: "owned.example.com" })).toEqual({
      status: "resolved",
      immutableId: ownedId,
    });
    expect(await run("zones:get", { connection, organization: ORGANIZATION, id: ownedId })).toEqual({
      status: "found",
      resource: { id: "owned.example.com", name: "owned.example.com", nameServers: ["ns1.cloudflare.com"] },
    });
    expect(await run("zones:get", { connection, organization: ORGANIZATION, id: foreignId })).toEqual({ status: "missing" });
  });
});

describe("DNS record pagination, TTL validation, and error contracts", () => {
  beforeEach(() => {
    wire.zones.push({ id: "1".repeat(32), name: "example.com", accountId: ACCOUNT });
  });

  test("lists multiple cursor pages of DNS records and stops safely on repeated cursors", async () => {
    for (let i = 0; i < 55; i += 1) {
      wire.records.push({ id: `rec${i}`, name: `h${i}.example.com`, type: "A", ttl: 300, content: "192.0.2.1" });
    }
    const listed = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("listed"), resources: Schema.Array(Schema.Struct({ id: Schema.String })) }))(
      await run("records:list", { connection, organization: ORGANIZATION, parent: { zone: "example.com" } }),
    );
    expect(listed.resources).toHaveLength(55);
    expect(wire.seen.filter(({ path }) => path.endsWith("/dns_records")).map(({ query }) => query)).toEqual([
      "?cursor=&per_page=50",
      "?cursor=cur-50&per_page=50",
    ]);

    // Cursor loop terminates without infinite paging.
    wire.recordCursorLoop = true;
    wire.seen = [];
    const looped = await run("records:list", { connection, organization: ORGANIZATION, parent: { zone: "example.com" } });
    expect(looped).toMatchObject({ status: "listed" });
    expect(wire.seen.filter(({ path }) => path.endsWith("/dns_records")).length).toBeLessThanOrEqual(2);
  });

  test("refuses unrepresentable record types returned by Cloudflare on get and list", async () => {
    wire.records.push({ id: "rec-cert", name: "cert.example.com", type: "CERT", ttl: 300, content: "raw" });
    expect(await run("records:get", { connection, organization: ORGANIZATION, id: "example.com/rec-cert" })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("isn't a type this connector can write as one value"),
    });
    expect(await run("records:list", { connection, organization: ORGANIZATION, parent: { zone: "example.com" } })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("isn't a type this connector can write as one value"),
    });
  });

  test("validates TTL bounds, skips PATCH on empty update, and handles 404 on PATCH/DELETE", async () => {
    wire.records.push({ id: "rec-a", name: "www.example.com", type: "A", ttl: 300, content: "192.0.2.1" });
    for (const ttlSeconds of [0, 15, 86401, 30.5]) {
      expect(
        await run("records:create", {
          connection,
          organization: ORGANIZATION,
          spec: { zone: "example.com", name: "www", type: "A", value: "192.0.2.1", ttlSeconds },
        }),
      ).toMatchObject({ status: "refused", reason: expect.stringContaining("ttlSeconds") });
    }
    expect(wire.seen.filter(({ method }) => method === "POST")).toEqual([]);

    // Empty update sends no PATCH.
    wire.seen = [];
    expect(await run("records:update", { connection, organization: ORGANIZATION, id: "example.com/rec-a", changes: {} })).toMatchObject({
      status: "ready",
      resource: { id: "example.com/rec-a", value: "192.0.2.1" },
    });
    expect(wire.seen.filter(({ method }) => method === "PATCH")).toEqual([]);

    // 404 on PATCH and DELETE returns missing cleanly.
    wire.recordPatch404 = true;
    expect(await run("records:update", { connection, organization: ORGANIZATION, id: "example.com/rec-a", changes: { value: "192.0.2.9" } })).toEqual({
      status: "missing",
    });
    wire.recordDelete404 = true;
    expect(await run("records:remove", { connection, organization: ORGANIZATION, id: "example.com/rec-a" })).toEqual({ status: "missing" });
  });
});

describe("R2 buckets CRUD, EU jurisdiction header, and object pagination contracts", () => {
  test("reads bucket with EU jurisdiction header, lists multiple bucket pages, refuses cursor loops, and keeps bucket mutations read-only", async () => {
    const euId = `${ACCOUNT}/eu/eu-archive`;
    expect(await run("buckets:get", { connection, organization: ORGANIZATION, id: euId })).toEqual({
      status: "found",
      resource: { id: euId, account: ACCOUNT, location: "eu", name: "eu-archive" },
    });
    expect(wire.seen.some(({ path, maybeJurisdiction }) => path.endsWith("/r2/buckets/eu-archive") && Option.contains(maybeJurisdiction, "eu"))).toBe(true);
    expect(await run("buckets:get", { connection, organization: ORGANIZATION, id: `${ACCOUNT}/default/no-such-bucket` })).toEqual({ status: "missing" });

    // Multi-page buckets:list
    wire.buckets = [
      { name: "b-one", maybeJurisdiction: Option.none() },
      { name: "b-two", maybeJurisdiction: Option.some("eu") },
      { name: "b-three", maybeJurisdiction: Option.some("us") },
    ];
    const listed = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("listed"), resources: Schema.Array(Schema.Struct({ id: Schema.String })) }))(
      await run("buckets:list", { connection, organization: ORGANIZATION, parent: {} }),
    );
    expect(listed.resources.map(({ id }) => id)).toEqual([`${ACCOUNT}/default/b-one`, `${ACCOUNT}/eu/b-two`, `${ACCOUNT}/us/b-three`]);

    // Bucket cursor loop refuses instead of spinning forever.
    wire.bucketCursorLoop = true;
    expect(await run("buckets:list", { connection, organization: ORGANIZATION, parent: {} })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("did not finish"),
    });

    // Bucket create/update/remove are refused read-only.
    expect(
      await run("buckets:create", { connection, organization: ORGANIZATION, spec: { account: ACCOUNT, location: "default", name: "new-b" } }),
    ).toMatchObject({ status: "refused" });
    expect(await run("buckets:update", { connection, organization: ORGANIZATION, id: euId, changes: {} })).toMatchObject({ status: "refused" });
    expect(await run("buckets:remove", { connection, organization: ORGANIZATION, id: euId })).toMatchObject({ status: "refused" });
  });

  test("paginates buckets:listObjects across cursors and rejects malformed object pages", async () => {
    const euId = `${ACCOUNT}/eu/eu-archive`;
    wire.objects = [
      { key: "logs/a.txt", size: 10, etag: "a".repeat(32) },
      { key: "logs/b.txt", size: 20, etag: "b".repeat(32) },
      { key: "logs/c.txt", size: 30, etag: "c".repeat(32) },
    ];
    const page1 = Schema.decodeUnknownSync(
      Schema.Struct({
        status: Schema.Literal("listed"),
        objects: Schema.Array(Schema.Struct({ key: Schema.String })),
        cursor: Schema.String,
      }),
    )(await run("buckets:listObjects", { connection, organization: ORGANIZATION, id: euId, prefix: "logs/" }));
    expect(page1.objects.map(({ key }) => key)).toEqual(["logs/a.txt", "logs/b.txt"]);

    const page2 = await run("buckets:listObjects", { connection, organization: ORGANIZATION, id: euId, prefix: "logs/", cursor: page1.cursor });
    expect(page2).toEqual({
      status: "listed",
      objects: [{ key: "logs/c.txt", size: 30, version: "c".repeat(32) }],
      cursor: JSON.parse("null"),
    });

    // Invalid object pages are refused.
    for (const badResponse of [
      () => ok([], { result_info: { is_truncated: true } }),
      () => ok([{ key: "other/x.txt", size: 1, etag: "a".repeat(32) }], { result_info: { is_truncated: false } }),
      () => ok([{ key: "logs/neg.txt", size: -5, etag: "a".repeat(32) }], { result_info: { is_truncated: false } }),
    ]) {
      wire.maybeObjectPageOverride = Option.some(badResponse);
      expect(await run("buckets:listObjects", { connection, organization: ORGANIZATION, id: euId, prefix: "logs/" })).toMatchObject({
        status: "refused",
        reason: expect.stringContaining("invalid object page"),
      });
    }
  });
});

describe("deployments, servers, and account token policy verification", () => {
  const job = encodeJob({
    repository: { id: "1", owner: "acme", name: "app" },
    environment: "latest",
    step: "deploy",
    idToken: Option.none(),
  });

  test("lists deployments using database_id fallback, skips 404 raced settings, and refuses untagged workers or missing D1 ids", async () => {
    wire.workers = [
      { id: "api-worker", maybeTag: Option.some("1".repeat(32)), bindings: [{ type: "d1", database_id: "db-111" }], settings404: false },
      { id: "raced-worker", maybeTag: Option.some("2".repeat(32)), bindings: [], settings404: true },
    ];
    expect(await run("deployments:list", { connection, organization: ORGANIZATION, parent: {} })).toEqual({
      status: "listed",
      resources: [
        {
          id: "api-worker",
          name: "api-worker",
          accountId: ACCOUNT,
          compute: { type: "worker", immutableId: "1".repeat(32) },
          storage: [{ type: "d1", immutableId: "db-111" }],
        },
      ],
    });
    expect(await run("deployments:resolve", { connection, organization: ORGANIZATION, name: "api-worker" })).toEqual({
      status: "resolved",
      immutableId: "1".repeat(32),
    });
    expect(await run("servers:resolve", { connection, organization: ORGANIZATION, name: "x" })).toEqual({
      status: "resolved",
      immutableId: "x",
    });

    // Worker without valid 32-hex tag fails.
    wire.workers = [{ id: "bad-tag", maybeTag: Option.some("short"), bindings: [], settings404: false }];
    expect(await run("deployments:list", { connection, organization: ORGANIZATION, parent: {} })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("has no tag"),
    });

    // D1 binding missing both id and database_id fails.
    wire.workers = [{ id: "bad-d1", maybeTag: Option.some("1".repeat(32)), bindings: [{ type: "d1" }], settings404: false }];
    expect(await run("deployments:get", { connection, organization: ORGANIZATION, id: "bad-d1" })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("names no database"),
    });

    // Deployment and server mutations are refused cleanly.
    expect(
      await run("deployments:create", {
        connection,
        organization: ORGANIZATION,
        spec: { name: "x", accountId: ACCOUNT, compute: { type: "worker", immutableId: "1".repeat(32) }, storage: [] },
      }),
    ).toMatchObject({ status: "refused" });
    expect(await run("deployments:update", { connection, organization: ORGANIZATION, id: "x", changes: {} })).toMatchObject({ status: "refused" });
    expect(await run("deployments:remove", { connection, organization: ORGANIZATION, id: "x" })).toMatchObject({ status: "refused" });
    expect(await run("servers:get", { connection, organization: ORGANIZATION, id: "x" })).toEqual({ status: "missing" });
    expect(await run("servers:list", { connection, organization: ORGANIZATION, parent: {} })).toEqual({ status: "listed", resources: [] });
    expect(
      await run("servers:create", { connection, organization: ORGANIZATION, spec: { name: "x", hosting: { kind: "managed", region: "us" } } }),
    ).toMatchObject({ status: "refused" });
  });

  test("refuses non-selectable permission groups and deletes tokens whose readback expiry or resource diverges", async () => {
    wire.workers = [{ id: "api-worker", maybeTag: Option.some("1".repeat(32)), bindings: [], settings404: false }];
    const issue = () =>
      run("connection:issue", {
        connection,
        organization: ORGANIZATION,
        grant: { resourceType: "deployment", instance: "api-worker", permission: "deploy" },
        job,
      });

    // Non-selectable group refused before creating any token.
    wire.permissionGroups = [
      { id: SCRIPTS_GROUP, name: "Workers Scripts Write", scopes: ["com.cloudflare.api.account"], is_selectable: false },
      { id: D1_GROUP, name: "D1 Write", scopes: ["com.cloudflare.api.account"], is_selectable: true },
      { id: WORKERS_ROUTES_GROUP, name: "Workers Routes Write", scopes: ["com.cloudflare.api.account.zone"], is_selectable: true },
    ];
    expect(await issue()).toMatchObject({ status: "refused", reason: expect.stringContaining("doesn't let this sign-in") });
    expect(wire.createdTokens).toEqual([]);

    // Restore selectable groups, but return wrong resource scope on readback -> token is deleted!
    wire.permissionGroups = [
      { id: SCRIPTS_GROUP, name: "Workers Scripts Write", scopes: ["com.cloudflare.api.account"], is_selectable: true },
      { id: D1_GROUP, name: "D1 Write", scopes: ["com.cloudflare.api.account"], is_selectable: true },
      { id: WORKERS_ROUTES_GROUP, name: "Workers Routes Write", scopes: ["com.cloudflare.api.account.zone"], is_selectable: true },
    ];
    wire.maybeStoredTokenOverride = Option.some({
      expiresOn: new Date(Date.now() + 60_000).toISOString(),
      resource: "com.cloudflare.api.account.other",
      groups: [SCRIPTS_GROUP, D1_GROUP],
    });
    const wrongResource = await issue();
    expect(wrongResource).toMatchObject({ status: "refused", reason: expect.stringContaining("stored a different policy or expiry") });
    const firstTokenId = Option.getOrThrow(Arr.head(wire.createdTokens)).id;
    expect(wire.deletedTokens).toEqual([firstTokenId]);
    expect(JSON.stringify(wrongResource)).not.toContain("cf-minted-secret");

    // Expired/too-long expiry on readback -> token is deleted!
    wire.maybeStoredTokenOverride = Option.some({
      expiresOn: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
      resource: `com.cloudflare.api.account.${ACCOUNT}`,
      groups: [SCRIPTS_GROUP, D1_GROUP],
    });
    expect(await issue()).toMatchObject({ status: "refused", reason: expect.stringContaining("stored a different policy or expiry") });
    expect(wire.deletedTokens).toHaveLength(2);
  });
});
