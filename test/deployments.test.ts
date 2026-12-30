import { afterEach, beforeEach, expect, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { convexTest, type TestConvex } from "convex-test";
import { Array as Arr, Effect, Option, Schema } from "effect";
import { defineConnector } from "jive-abstract-connector";
import { backendHostWithDeployments } from "jive-resource-provider-backend-host";
import { domainHost } from "jive-resource-provider-domain-host";
import { objectStore } from "jive-resource-provider-object-store";
import { staticSiteHost } from "jive-resource-provider-static-site-host";
import { cloudflareSystem } from "../src/component/cloudflare/system";
import schema from "../src/component/schema";
import { ACCOUNT, D1_GROUP, FakeAccount, OAUTH_ACCESS, SCRIPTS_GROUP } from "./fake-account";
import { connectedAs, connectionKey, encodeJob } from "./json";

/** The fake Cloudflare account with one Worker bound to one D1 database, and the account token API a deploy job's token comes from. */

const workerTag = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const databaseId = "dfdfeddf-7624-4bb9-84f5-4044c2518736";
const caller = { holder: "repository:1", organization: "jive-sh" };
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
    signingCredentialFor: function* () {
      return yield* Effect.die("no R2 download in these tests");
    },
  });
  const connector = defineConnector({
    providers: [domainHost, backendHostWithDeployments, objectStore, staticSiteHost],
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
      organization: caller.organization,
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

const allow = (grant: { readonly permission: string } | { readonly permission: string; readonly immutableId: string }) =>
  t.mutation(makeFunctionReference<"mutation">("connection:allow"), {
    connection,
    organization: caller.organization,
    holder: caller.holder,
    grants: [{ resourceType: "deployment", instance: "skill-sync", ...grant }],
  });
const issue = async (): Promise<unknown> =>
  t.action(makeFunctionReference<"action">("connection:issue"), {
    connection,
    caller,
    job,
    grant: { resourceType: "deployment", instance: "skill-sync", permission: "deploy" },
  });

test("reads a deployment as its Worker and the D1 databases it binds", async () => {
  await allow({ permission: "deploy" });
  expect(await t.action(makeFunctionReference<"action">("deployments:get"), { connection, caller, id: "skill-sync" })).toEqual({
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

test("gives a deploy job a token for the account's Workers and D1 that lasts five minutes, after reading its policy back", async () => {
  await allow({ permission: "deploy", immutableId: workerTag });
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
  await allow({ permission: "deploy" });
  fake.maybeStoredGroups = Option.some([SCRIPTS_GROUP]);
  const answer = await issue();
  expect(answer).toMatchObject({ status: "refused" });
  for (const secret of fake.secrets()) expect(JSON.stringify(answer)).not.toContain(secret);
  expect(fake.deletedTokens).toEqual(fake.made.map(({ id }) => id));
  expect(fake.deletedTokens).toHaveLength(1);
});

test("refuses a grant pinned to another Worker, before any token is made", async () => {
  await allow({ permission: "deploy", immutableId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" });
  expect(await issue()).toMatchObject({ status: "refused" });
  expect(fake.made).toHaveLength(0);
});
