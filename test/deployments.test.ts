import { afterEach, beforeEach, expect, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { convexTest, type TestConvex } from "convex-test";
import { Array as Arr, Effect, Option, Schema } from "effect";
import { defineConnector } from "jive-abstract-connector";
import { cloudflareSystem } from "../src/component/cloudflare/system";
import schema from "../src/component/schema";
import { PROVIDERS } from "../src/providers";
import { ACCOUNT, D1_GROUP, FakeAccount, OAUTH_ACCESS, SCRIPTS_GROUP } from "./fake-account";
import { connectedAs, connectionKey, encodeJob } from "./json";

/** The fake Cloudflare account with one Worker bound to one D1 database, and the account token API a deploy job's token comes from. */

const workerTag = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const databaseId = "dfdfeddf-7624-4bb9-84f5-4044c2518736";
const organization = "jive-sh";
const job = encodeJob({
  repository: { id: "1", owner: "jive-sh", name: "skill-sync-service" },
  environment: "Production",
  step: "deploy",
  idToken: Option.none(),
});
const DEPLOYMENT_SCOPES = ["account:read", "account_api_tokens:create", "workers-scripts.write", "d1.write"];

const Issued = Schema.Struct({
  status: Schema.Literal("issued"),
  expiresAt: Schema.Number,
  variables: Schema.Record(Schema.String, Schema.String),
});

let fake: FakeAccount;
let t: TestConvex<typeof schema>;
let connection: string;

beforeEach(async () => {
  fake = new FakeAccount();
  fake.maybeGrantedScope = Option.some(DEPLOYMENT_SCOPES.join(" "));
  fake.workers = [
    {
      name: "skill-sync",
      tag: workerTag,
      bindings: [
        { name: "DB", type: "d1", id: databaseId },
        { name: "KEY", type: "secret_text" },
      ],
    },
  ];
  process.env["CONNECTION_KEY"] = connectionKey(9);
  const endpoint = fake.address;
  const system = cloudflareSystem({
    addresses: () => ({ api: endpoint, auth: endpoint, maybeR2: Option.none() }),
    bucketKeyFor: function* () {
      return yield* Effect.die("no R2 download in these tests");
    },
  });
  const connector = defineConnector({
    providers: PROVIDERS,
    system,
    requireAccountActivation: () => false,
  });
  t = convexTest(schema, {
    "/convex/_generated/api.js": async () => ({}),
    "/convex/connection.ts": async () => connector.connection,
    "/convex/deployments.ts": async () => connector.resourceType("deployment"),
  });
  connection = connectedAs(
    await t.action(makeFunctionReference<"action">("connection:connect"), {
      organization,
      reach: ["*"],
      blob: JSON.stringify({ deviceCode: "fake-code" }),
      requested: [{ provider: "backend-host", resourceType: "deployment" }],
    }),
  ).connection;
});

afterEach(async () => {
  await fake.stop();
  delete process.env["CONNECTION_KEY"];
});

const issue = async (
  instance = "skill-sync",
  target: { readonly connection: string; readonly organization: string } = { connection, organization },
): Promise<unknown> =>
  t.action(makeFunctionReference<"action">("connection:issue"), {
    connection: target.connection,
    organization: target.organization,
    job,
    grant: { resourceType: "deployment", instance, permission: "deploy" },
  });

test("reads a deployment as its Worker and the D1 databases it binds", async () => {
  expect(await t.action(makeFunctionReference<"action">("deployments:get"), { connection, organization, id: "skill-sync" })).toEqual({
    status: "found",
    resource: {
      id: "skill-sync",
      name: "skill-sync",
      accountId: ACCOUNT,
      compute: { type: "worker", immutableId: workerTag },
      storage: [{ type: "d1", immutableId: databaseId }],
    },
  });
});

test("resolves a deployment name to its 32-hex Worker tag and accepts that opaque tag on get, update, and remove", async () => {
  expect(await t.action(makeFunctionReference<"action">("deployments:resolve"), { connection, organization, name: "skill-sync" })).toEqual({
    status: "resolved",
    immutableId: workerTag,
  });
  expect(await t.action(makeFunctionReference<"action">("deployments:resolve"), { connection, organization, name: "missing-worker" })).toEqual({
    status: "not_found",
  });

  expect(await t.action(makeFunctionReference<"action">("deployments:get"), { connection, organization, id: workerTag })).toEqual({
    status: "found",
    resource: {
      id: "skill-sync",
      name: "skill-sync",
      accountId: ACCOUNT,
      compute: { type: "worker", immutableId: workerTag },
      storage: [{ type: "d1", immutableId: databaseId }],
    },
  });
  expect(await t.action(makeFunctionReference<"action">("deployments:get"), { connection, organization, id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" })).toEqual({
    status: "missing",
  });
  expect(await t.action(makeFunctionReference<"action">("deployments:update"), { connection, organization, id: workerTag, changes: {} })).toMatchObject({
    status: "refused",
  });
  expect(await t.action(makeFunctionReference<"action">("deployments:remove"), { connection, organization, id: workerTag })).toMatchObject({
    status: "refused",
  });
});

test("enforces connection reach and organization ownership on deployment resolve, opaque tag reads/writes, and issue", async () => {
  const narrow = connectedAs(
    await t.action(makeFunctionReference<"action">("connection:connect"), {
      organization: "narrow-org",
      reach: ["other-worker"],
      blob: JSON.stringify({ deviceCode: "fake-code" }),
      requested: [{ provider: "backend-host", resourceType: "deployment" }],
    }),
  ).connection;

  expect(
    await t.action(makeFunctionReference<"action">("deployments:resolve"), { connection: narrow, organization: "narrow-org", name: "skill-sync" }),
  ).toMatchObject({ status: "refused" });
  expect(
    await t.action(makeFunctionReference<"action">("deployments:get"), { connection: narrow, organization: "narrow-org", id: "skill-sync" }),
  ).toMatchObject({ status: "refused" });
  expect(
    await t.action(makeFunctionReference<"action">("deployments:get"), { connection: narrow, organization: "narrow-org", id: workerTag }),
  ).toMatchObject({ status: "refused" });
  expect(
    await t.action(makeFunctionReference<"action">("deployments:update"), { connection: narrow, organization: "narrow-org", id: workerTag, changes: {} }),
  ).toMatchObject({ status: "refused" });
  expect(
    await t.action(makeFunctionReference<"action">("deployments:remove"), { connection: narrow, organization: "narrow-org", id: workerTag }),
  ).toMatchObject({ status: "refused" });
  expect(await issue("skill-sync", { connection: narrow, organization: "narrow-org" })).toMatchObject({ status: "refused" });
  expect(await issue("skill-sync", { connection, organization: "other-org" })).toMatchObject({ status: "refused" });
  expect(fake.made).toEqual([]);
});

test("gives a deploy job a token for the account's Workers and D1 that lasts five minutes, after reading its policy back", async () => {
  const before = Date.now();
  const answer = await issue();
  const { variables, expiresAt } = Schema.decodeUnknownSync(Issued)(answer);
  const made = Option.getOrThrow(Arr.head(fake.made));
  expect(variables).toEqual({ CLOUDFLARE_API_TOKEN: made.value, CLOUDFLARE_ACCOUNT_ID: ACCOUNT });
  expect(expiresAt).toBeLessThanOrEqual(before + 5 * 60_000 + 1_000);
  expect(fake.createdBodies.map(({ policies }) => policies)).toEqual([
    [{ effect: "allow", permission_groups: [{ id: SCRIPTS_GROUP }, { id: D1_GROUP }], resources: { [`com.cloudflare.api.account.${ACCOUNT}`]: "*" } }],
  ]);
  expect(JSON.stringify(answer)).not.toContain(OAUTH_ACCESS);
});

test("deletes a token whose stored policy isn't the one asked for, and gives the job nothing", async () => {
  fake.maybeStoredGroups = Option.some([SCRIPTS_GROUP]);
  const answer = await issue();
  expect(answer).toMatchObject({ status: "refused" });
  for (const secret of fake.secrets()) expect(JSON.stringify(answer)).not.toContain(secret);
  expect(fake.deletedTokens).toEqual(fake.made.map(({ id }) => id));
  expect(fake.deletedTokens).toHaveLength(1);
});

test("idempotently provisions a missing Worker on deploy token issuance and reuses it on subsequent deploys", async () => {
  fake.workers = [];

  // Read-only deployments:get never creates a missing Worker.
  expect(await t.action(makeFunctionReference<"action">("deployments:get"), { connection, organization, id: "jive-edge" })).toEqual({ status: "missing" });
  expect(fake.workerPutCalls).toEqual([]);

  const first = await issue("jive-edge");
  const issued = Schema.decodeUnknownSync(Issued)(first);
  expect(Option.fromUndefinedOr(issued.variables["CLOUDFLARE_ACCOUNT_ID"])).toEqual(Option.some(ACCOUNT));
  expect(fake.workerPutCalls).toHaveLength(1);
  const putCall = Option.getOrThrow(Arr.head(fake.workerPutCalls));
  expect(putCall.name).toBe("jive-edge");
  expect(putCall.metadata).toBe('{"main_module":"index.js","compatibility_date":"2026-01-01"}');
  expect(putCall.rawMultipart).toContain("Content-Type: application/javascript+module");
  expect(putCall.mainSource).toContain("export default");
  expect(fake.made).toHaveLength(1);

  const createdWorker = Option.getOrThrow(Arr.head(fake.workers));
  expect(await t.action(makeFunctionReference<"action">("deployments:get"), { connection, organization, id: "jive-edge" })).toEqual({
    status: "found",
    resource: {
      id: "jive-edge",
      name: "jive-edge",
      accountId: ACCOUNT,
      compute: { type: "worker", immutableId: createdWorker.tag },
      storage: [],
    },
  });

  // Second deploy finds the Worker and issues a token without re-uploading a placeholder.
  const second = await issue("jive-edge");
  Schema.decodeUnknownSync(Issued)(second);
  expect(fake.workerPutCalls).toHaveLength(1);
  expect(fake.made).toHaveLength(2);
});

test("recovers idempotently when a concurrent deploy races on placeholder Worker creation (HTTP 409)", async () => {
  fake.workers = [];
  fake.workerPutConflictOnExisting = true;
  const racedTag = "cccccccccccccccccccccccccccccccc";
  fake.beforeCreateWorker = (name) => {
    fake.workers.push({ name, tag: racedTag, bindings: [] });
  };

  const answer = await issue("jive-edge");
  Schema.decodeUnknownSync(Issued)(answer);
  expect(fake.workerPutCalls).toHaveLength(1);
  expect(fake.made).toHaveLength(1);
});

test("falls back to reading the Worker when Cloudflare's PUT response omits tag", async () => {
  fake.workers = [];
  fake.workerPutOmitTag = true;

  const answer = await issue("jive-edge");
  Schema.decodeUnknownSync(Issued)(answer);
  expect(fake.workerPutCalls).toHaveLength(1);
  expect(fake.made).toHaveLength(1);
});
