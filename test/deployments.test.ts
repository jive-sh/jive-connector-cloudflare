import { afterEach, beforeEach, expect, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { convexTest, type TestConvex } from "convex-test";
import { Array as Arr, Effect, Option, Schema } from "effect";
import { defineConnector } from "jive-abstract-connector";
import { backendHostWithDeployments } from "jive-resource-provider-backend-host";
import { domainHost } from "jive-resource-provider-domain-host";
import { objectStore } from "jive-resource-provider-object-store";
import { cloudflareSystem } from "../src/component/cloudflare/system";
import schema from "../src/component/schema";
import { bodyOf, connectedAs, connectionKey, empty, encodeJob, headerOf } from "./json";

/** A fake Cloudflare with one Worker bound to one D1 database, and the account token API a deploy job's token comes from. */

const account = "0123456789abcdef0123456789abcdef";
const workerTag = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const databaseId = "dfdfeddf-7624-4bb9-84f5-4044c2518736";
const scriptsGroup = "11111111111111111111111111111111";
const d1Group = "22222222222222222222222222222222";
const deployTokenId = "33333333333333333333333333333333";
const oauthAccess = "fake-oauth-access";
const deployValue = "fake-deploy-token-value";
const caller = { holder: "repository:1", organization: "jive-sh" };
const job = encodeJob({
  repository: { id: "1", owner: "jive-sh", name: "skill-sync-service" },
  environment: "Production",
  step: "deploy",
  idToken: Option.none(),
});
const DEPLOYMENT_SCOPES = ["account:read", "account_api_tokens:create", "workers-scripts.write", "d1.write"];

const Created = Schema.Struct({
  expires_on: Schema.String,
  policies: Schema.Array(
    Schema.Struct({
      effect: Schema.String,
      permission_groups: Schema.Array(Schema.Struct({ id: Schema.String })),
      resources: Schema.Record(Schema.String, Schema.String),
    }),
  ),
});
const Issued = Schema.Struct({
  status: Schema.Literal("issued"),
  expiresAt: Schema.Number,
  variables: Schema.Record(Schema.String, Schema.String),
});

let fake: ReturnType<typeof Bun.serve>;
let t: TestConvex<typeof schema>;
let connection: string;
let created: Array<(typeof Created)["Type"]>;
let deleted: Array<string>;
/** What the token details endpoint answers, so a test can make Cloudflare store something else. */
let storedPolicyGroups: ReadonlyArray<string>;

beforeEach(async () => {
  created = [];
  deleted = [];
  storedPolicyGroups = [scriptsGroup, d1Group];
  fake = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
      if (pathname === "/oauth2/token")
        return Response.json({
          access_token: oauthAccess,
          refresh_token: "fake-refresh",
          expires_in: 7200,
          token_type: "bearer",
          scope: DEPLOYMENT_SCOPES.join(" "),
        });
      if (!Option.contains(headerOf(request, "authorization"), `Bearer ${oauthAccess}`)) return empty(401);
      const base = `/accounts/${account}`;
      if (pathname === "/accounts") return ok([{ id: account, name: "Jive" }]);
      if (pathname === `${base}/workers/scripts`) return ok([{ id: "skill-sync", tag: workerTag }]);
      if (pathname === `${base}/workers/scripts/skill-sync/settings`)
        return ok({
          bindings: [
            { name: "DB", type: "d1", id: databaseId },
            { name: "KEY", type: "secret_text" },
          ],
        });
      if (pathname === `${base}/tokens/permission_groups`) {
        return ok([
          { id: scriptsGroup, name: "Workers Scripts Write", scopes: ["com.cloudflare.api.account"] },
          { id: d1Group, name: "D1 Write", scopes: ["com.cloudflare.api.account"] },
          { id: "44444444444444444444444444444444", name: "D1 Write", scopes: ["com.cloudflare.api.account.zone"] },
        ]);
      }
      if (pathname === `${base}/tokens` && request.method === "POST") {
        created.push(bodyOf(Created, await request.text()));
        return ok({ id: deployTokenId, value: deployValue });
      }
      if (pathname === `${base}/tokens/${deployTokenId}` && request.method === "GET") {
        return ok({
          id: deployTokenId,
          expires_on: Option.getOrThrow(Arr.last(created)).expires_on,
          policies: [
            { effect: "allow", permission_groups: storedPolicyGroups.map((id) => ({ id })), resources: { [`com.cloudflare.api.account.${account}`]: "*" } },
          ],
        });
      }
      if (pathname === `${base}/tokens/${deployTokenId}` && request.method === "DELETE") {
        deleted.push(deployTokenId);
        return ok({ id: deployTokenId });
      }
      return empty(404);
    },
  });
  process.env["CONNECTION_KEY"] = connectionKey(9);
  const endpoint = fake.url.origin;
  const system = cloudflareSystem({
    addresses: () => ({ api: endpoint, auth: endpoint }),
    signingCredentialFor: function* () {
      return yield* Effect.die("no R2 download in these tests");
    },
  });
  const connector = defineConnector({ providers: [domainHost, backendHostWithDeployments, objectStore], system, requireAccountActivation: () => false });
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
  await fake.stop(true);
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
      accountId: account,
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
  expect(variables).toEqual({ CLOUDFLARE_API_TOKEN: deployValue, CLOUDFLARE_ACCOUNT_ID: account });
  expect(expiresAt).toBeLessThanOrEqual(before + 5 * 60_000 + 1_000);
  expect(created.map(({ policies }) => policies)).toEqual([
    [{ effect: "allow", permission_groups: [{ id: scriptsGroup }, { id: d1Group }], resources: { [`com.cloudflare.api.account.${account}`]: "*" } }],
  ]);
  expect(JSON.stringify(answer)).not.toContain(oauthAccess);
});

test("deletes a token whose stored policy isn't the one asked for, and gives the job nothing", async () => {
  await allow({ permission: "deploy" });
  storedPolicyGroups = [scriptsGroup];
  const answer = await issue();
  expect(answer).toMatchObject({ status: "refused" });
  expect(JSON.stringify(answer)).not.toContain(deployValue);
  expect(deleted).toEqual([deployTokenId]);
});

test("refuses a grant pinned to another Worker, before any token is made", async () => {
  await allow({ permission: "deploy", immutableId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" });
  expect(await issue()).toMatchObject({ status: "refused" });
  expect(created).toHaveLength(0);
});
