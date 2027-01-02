import { afterEach, expect, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Array as Arr, Effect, Option } from "effect";
import { runConnectorConformance } from "jive-abstract-connector";
import schema from "../src/component/schema";
import { ACCOUNT_ID, ACCOUNT_NAME, DEVICE_CODE, FakeCloudflare } from "./fake-cloudflare";
import { connectedAs, connectionKey, empty } from "./json";

const organization = "r2-owner";
const requested = [{ provider: "object-store", resourceType: "bucket" }];
const objectsPath = `/accounts/${ACCOUNT_ID}/r2/buckets/archive/objects`;
const version = "a".repeat(32);
const page = (key: string) => () => Response.json({ success: true, errors: [], messages: [], result: [{ key, size: 7, etag: version }] });
const authenticationError = (status: number) => () =>
  Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }], messages: [] }, { status });

type Caller = { readonly connection: string; readonly organization: string };

const environment = ["CONNECTION_KEY", "CLOUDFLARE_API_URL", "CLOUDFLARE_AUTH_URL"] as const;
const previous = environment.map((name) => ({ name, maybeValue: Option.fromUndefinedOr(process.env[name]) }));
let cloudflare: FakeCloudflare;

afterEach(async () => {
  for (const { name, maybeValue } of previous) {
    if (Option.isSome(maybeValue)) process.env[name] = maybeValue.value;
    else delete process.env[name];
  }
  await cloudflare.stop();
});

test("Cloudflare account lifecycle through device code exchange and R2 over loopback HTTP", async () => {
  cloudflare = new FakeCloudflare();
  cloudflare.approvesEveryDeviceCode = true;
  cloudflare.maybeGrantedScope = Option.none();
  cloudflare.expiresIn = 30;
  process.env["CONNECTION_KEY"] = connectionKey(53);
  process.env["CLOUDFLARE_API_URL"] = cloudflare.address;
  process.env["CLOUDFLARE_AUTH_URL"] = cloudflare.address;

  const t = convexTest(schema, {
    "/convex/_generated/api.js": async () => ({}),
    "/convex/connection.ts": () => import("../src/component/connection"),
    "/convex/buckets.ts": () => import("../src/component/buckets"),
    "/convex/bucketKeys.ts": () => import("../src/component/bucketKeys"),
  });
  const stored = () => t.run(({ db }) => db.query("connections").withIndex("by_creation_time").take(2));
  const connect = async () => {
    const reply = await t.action(makeFunctionReference<"action">("connection:connect"), {
      organization,
      requested,
      reach: [ACCOUNT_ID],
      blob: JSON.stringify({ deviceCode: DEVICE_CODE }),
    });
    expect(reply).toMatchObject({ status: "connected", account: { id: ACCOUNT_ID, name: ACCOUNT_NAME } });
    return connectedAs(reply).connection;
  };
  const list = (caller: Caller, account = ACCOUNT_ID) =>
    t.action(makeFunctionReference<"action">("buckets:listObjects"), { ...caller, id: `${account}/default/archive`, prefix: "logs/" });
  const currentToken = () => Option.getOrThrow(Arr.last(cloudflare.issued));
  const currentRefreshToken = () => Option.getOrThrow(currentToken().maybeRefreshToken);
  const restore = async () => {
    cloudflare.maybeEveryCall = Option.none();
  };
  const verifyRead = async (caller: Caller) => {
    cloudflare.maybeEveryCall = Option.some(page("logs/example.txt"));
    const before = cloudflare.seen.length;
    const reply = await list(caller);
    await restore();
    expect(reply).toMatchObject({ status: "listed", objects: [{ key: "logs/example.txt", size: 7, version }] });
    const reads = cloudflare.seen.slice(before).filter(({ method }) => method === "GET");
    expect(reads.map(({ path }) => path)).toEqual([objectsPath]);
    expect(reads.map(({ maybeAuthorization }) => maybeAuthorization)).toEqual([Option.some(`Bearer ${currentToken().accessToken}`)]);
    return reply;
  };

  // Code 10000 can mean a missing permission. Only invalid_grant on renewal ends this sign-in.
  const nonExpiryErrors = [
    { name: "HTTP 401", answer: authenticationError(401) },
    { name: "HTTP 403", answer: authenticationError(403) },
    { name: "rate limit", answer: () => empty(429, { "retry-after": "60" }) },
    { name: "outage", answer: () => empty(503) },
  ].map(({ name, answer }) => ({
    name,
    trigger: async () => {
      cloudflare.maybeEveryCall = Option.some(answer);
    },
    restore,
  }));

  await Effect.runPromise(
    runConnectorConformance({
      backend: {
        action: t.action.bind(t),
        mutation: t.mutation.bind(t),
        query: t.query.bind(t),
        maybeStoredRows: Option.some(stored),
      },
      httpCallCount: () => cloudflare.seen.length,
      secrets: () => cloudflare.secrets(),
      accountKinds: [
        {
          kind: "account",
          method: "default",
          organization,
          otherOrganization: "other-owner",
          requested,
          connect,
          maybeSetupStep: Option.none(),
          maybeOutOfReachCall: Option.some((caller: Caller) => list(caller, "f".repeat(32))),
          callProtectedResource: async (caller) => {
            const before = cloudflare.seen.length;
            const reply = await list(caller);
            expect(reply).toMatchObject({ status: "refused" });
            if (caller.organization === organization) {
              const calls = cloudflare.seen.slice(before);
              if (Option.isSome(cloudflare.maybeEveryCall)) {
                expect(calls.map(({ path }) => path)).toEqual([objectsPath]);
              } else {
                expect(calls.map(({ path }) => path)).toEqual(["/oauth2/token"]);
                const form = Object.fromEntries(new URLSearchParams(Option.getOrThrow(Arr.head(calls)).body));
                expect(form).toMatchObject({ grant_type: "refresh_token", refresh_token: currentRefreshToken() });
              }
            }
            return reply;
          },
          verifyAuthorizedCall: async (caller) => {
            cloudflare.expiresIn = 3600;
            const reply = await verifyRead(caller);
            expect(cloudflare.issued).toHaveLength(2);
            expect(cloudflare.tokens.size).toBe(1);
            return reply;
          },
          maybeSecretLeakCheck: Option.some({
            triggerLeak: async () => {
              cloudflare.maybeEveryCall = Option.some(page(`logs/${currentToken().accessToken}`));
            },
            restore,
          }),
          maybeExpiryFlow: Option.some({
            nonExpiryErrors,
            triggerExpiry: async () => {
              const row = Option.getOrThrow(Arr.head(await stored()));
              await t.run(({ db }) => db.patch(row._id, { expiresAt: Date.now() + 1000 }));
              cloudflare.refreshTokens.clear();
            },
            restoreAfterExpiry: restore,
            reconnect: async () => {
              const connection = await connect();
              await verifyRead({ connection, organization });
              return connection;
            },
          }),
          maybeVerifyDisconnected: Option.some(async () => {
            expect(Arr.last(cloudflare.revoked)).toEqual(Option.some({ token: currentRefreshToken(), hint: "refresh_token" }));
            expect(cloudflare.tokens.size).toBe(0);
            expect(cloudflare.refreshTokens.size).toBe(0);
            expect(await stored()).toEqual([]);
          }),
        },
      ],
    }),
  );
});
