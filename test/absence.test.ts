import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Effect, Option, Schema } from "effect";
import { cloudflareSystem } from "../src/component/cloudflare/system";
import schema from "../src/component/schema";

/**
 * What Cloudflare leaves out of an answer, and what a caller or a sealed sign-in leaves out: each is refused or read as
 * absent, and is sealed, sent and answered as the exact text below. One server answers every request with what the test gives it.
 */

interface Asked {
  readonly method: string;
  /** The path and query. */
  readonly path: string;
  readonly jurisdiction: Option.Option<string>;
  readonly body: string;
}

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const ORGANIZATION = "acme-organization";
const CALLER = { holder: "repository:1", organization: ORGANIZATION };
const PERSON = { owner: "person", organization: ORGANIZATION };
const EVERYTHING = [
  { provider: "domain-host", resourceType: "zone" },
  { provider: "domain-host", resourceType: "record" },
  { provider: "backend-host", resourceType: "deployment" },
  { provider: "object-store", resourceType: "bucket" },
];
const BUCKETS = [{ provider: "object-store", resourceType: "bucket" }];
const BUCKET_SCOPES = '["account:read","account_api_tokens:create","workers-r2.metadata_read","workers-r2-bucket-item.read","workers-r2-bucket-item.write"]';
const DEVICE = '{"deviceCode":"code-1"}';
const TOKEN = '{"access_token":"access-1","refresh_token":"refresh-1","expires_in":7200}';
const VARIABLES = ["CONNECTION_KEY", "CLOUDFLARE_API_URL", "CLOUDFLARE_AUTH_URL"];

const answered =
  (body: string, status = 200) =>
  () =>
    new Response(body, { status });
/** A successful answer of Cloudflare's API around `result`, with `info` as its `result_info`. */
const ok = (result: string, info = "") => answered(`{"success":true,"errors":[],"result":${result}${info === "" ? "" : `,"result_info":${info}`}}`);
const REFUSED = answered('{"success":false,"errors":[{"code":1000,"message":"not this time"}]}');
const NO_RESULT = answered('{"success":true,"errors":[]}');
const ACCOUNTS = ok(`[{"id":"${ACCOUNT}","name":"Demo"}]`);

let asked: Array<Asked> = [];
/** What each `METHOD /path` answers: the first answer to the first request, and the last one to all that follow. */
let answers: Readonly<Record<string, ReadonlyArray<() => Response>>> = {};
let server: ReturnType<typeof serve>;
let t: TestConvex<typeof schema>;
let connection: string;

const serve = () => {
  const count = new Map<string, number>();
  return {
    forget: () => count.clear(),
    http: Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const { pathname, search } = new URL(request.url);
        const { method, headers } = request;
        asked.push({ method, path: `${pathname}${search}`, jurisdiction: Option.fromNullOr(headers.get("cf-r2-jurisdiction")), body: await request.text() });
        const route = `${method} ${pathname}`;
        const given = Option.getOrElse(Option.fromUndefinedOr(answers[route]), () => [answered('{"success":false,"errors":[]}', 404)]);
        const before = Option.getOrElse(Option.fromUndefinedOr(count.get(route)), () => 0);
        count.set(route, before + 1);
        const [answer = answered("", 500)] = given.slice(Math.min(before, given.length - 1));
        return answer();
      },
    }),
  };
};
const answering = (given: typeof answers) => {
  answers = { "POST /oauth2/token": [answered(TOKEN)], "POST /oauth2/revoke": [answered("")], "GET /accounts": [ACCOUNTS], ...given };
  asked = [];
  server.forget();
};
const call = async (name: string, args: Readonly<Record<string, unknown>>): Promise<unknown> => t.action(makeFunctionReference<"action">(name), args);
const write = async (name: string, args: Readonly<Record<string, unknown>>): Promise<unknown> => t.mutation(makeFunctionReference<"mutation">(name), args);
/** Gives the caller these grants alone. */
const pinned = (grants: ReadonlyArray<Readonly<Record<string, string>>>) =>
  write("connection:allow", { organization: ORGANIZATION, connection, holder: CALLER.holder, grants });
const on = (name: string, args: Readonly<Record<string, unknown>>) => call(name, { connection, caller: CALLER, ...args });
const sent = (method: string): ReadonlyArray<string> => asked.filter((one) => one.method === method).map(({ body }) => body);
const paths = (): ReadonlyArray<string> => asked.map(({ path }) => path);
const because = (reason: string) => ({ status: "refused", reason: expect.stringContaining(reason) });
const many = (count: number, one: (index: number) => string) => `[${Array.from({ length: count }, (_, index) => one(index)).join(",")}]`;

beforeAll(() => {
  server = serve();
});
afterAll(async () => {
  for (const name of VARIABLES) delete process.env[name];
  await server.http.stop(true);
});
beforeEach(async () => {
  process.env["CONNECTION_KEY"] = `1:${Buffer.alloc(32, 7).toString("base64")}`;
  process.env["CLOUDFLARE_API_URL"] = server.http.url.origin;
  process.env["CLOUDFLARE_AUTH_URL"] = server.http.url.origin;
  answering({});
  t = convexTest(schema, {
    "/convex/_generated/api.js": async () => ({}),
    "/convex/connection.ts": () => import("../src/component/connection"),
    "/convex/deviceSignIn.ts": () => import("../src/component/deviceSignIn"),
    "/convex/zones.ts": () => import("../src/component/zones"),
    "/convex/records.ts": () => import("../src/component/records"),
    "/convex/deployments.ts": () => import("../src/component/deployments"),
    "/convex/buckets.ts": () => import("../src/component/buckets"),
  });
  const Connected = Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String });
  const connected = await call("connection:connect", { organization: ORGANIZATION, reach: ["*"], requested: EVERYTHING, blob: DEVICE });
  ({ connection } = Schema.decodeUnknownSync(Connected)(connected));
  await write("connection:allow", {
    organization: ORGANIZATION,
    connection,
    holder: CALLER.holder,
    grants: [
      ...["zone", "record"].flatMap((resourceType) => ["read", "write"].map((permission) => ({ resourceType, instance: "*", permission }))),
      ...["deploy", "administer"].map((permission) => ({ resourceType: "deployment", instance: "*", permission })),
      { resourceType: "bucket", instance: "*", permission: "read" },
    ],
  });
  answering({});
});

/** Cloudflare without the component's grant check in front of it. */
const system = (address = server.http.url.origin) =>
  cloudflareSystem({
    addresses: () => ({ api: address, auth: address, maybeR2: Option.none() }),
    signingCredentialFor: function* () {
      return yield* Effect.die("no download here");
    },
  });
const sealed = (refreshToken: string, rest = `,"scopes":${BUCKET_SCOPES}`) =>
  `{"accessToken":"old","refreshToken":${refreshToken},"accountId":"${ACCOUNT}","accountName":"Demo"${rest}}`;

describe("a sealed sign-in", () => {
  const bucketExchange = { blob: DEVICE, requested: BUCKETS, organization: ORGANIZATION, maybeMethod: Option.none<string>() };

  /** The reason a sign-in or renewal is refused, as the component names it. */
  const refusal = async <A, E extends { readonly maybeCode: Option.Option<string> } | { readonly _tag: "SignInExpired" }>(attempt: Effect.Effect<A, E>) => {
    const failure = await Effect.runPromise(Effect.flip(attempt));
    return "maybeCode" in failure ? Option.getOrElse(failure.maybeCode, () => "no code") : failure._tag;
  };

  test.each([
    { name: "a refresh token", token: TOKEN, refreshToken: '"refresh-1"', refreshable: true },
    { name: "no refresh token", token: '{"access_token":"access-1","expires_in":7200,"token_type":"Bearer"}', refreshToken: "null", refreshable: false },
  ])("made with $name is these exact bytes", async ({ token, refreshToken, refreshable }) => {
    answering({ "POST /oauth2/token": [answered(token)] });
    const { credential, account, covers } = await Effect.runPromise(system().exchange(bucketExchange));
    expect(credential.blob).toBe(
      `{"accessToken":"access-1","refreshToken":${refreshToken},"accountId":"${ACCOUNT}","accountName":"Demo","scopes":${BUCKET_SCOPES}}`,
    );
    expect(credential.refreshable).toBe(refreshable);
    expect(account).toEqual({ id: ACCOUNT, name: "Demo" });
    expect(covers).toEqual([{ provider: "backend-host", resourceType: "server" }, ...BUCKETS]);
  });

  test.each([
    { name: "a new refresh token", token: TOKEN, kept: '"refresh-1"' },
    { name: "no refresh token", token: '{"access_token":"access-1","expires_in":7200}', kept: '"old-refresh"' },
  ])("renewed with $name is these exact bytes, and one that names no scopes gets the older connector's", async ({ token, kept }) => {
    answering({ "POST /oauth2/token": [answered(token)] });
    const { blob } = await Effect.runPromise(system().refresh({ blob: sealed('"old-refresh"', "") }));
    expect(blob).toBe(
      `{"accessToken":"access-1","refreshToken":${kept},"accountId":"${ACCOUNT}","accountName":"Demo","scopes":["zone.read","zone.write","dns.read","dns.write"]}`,
    );
  });

  test.each([
    { name: "a null refresh token", blob: sealed("null") },
    { name: "an empty refresh token", blob: sealed('""') },
    { name: "text that is no sign-in", blob: "nonsense" },
    { name: "no refresh token at all", blob: '{"accessToken":"old","accountId":"1","accountName":"Demo"}' },
  ])("with $name isn't renewed, and Cloudflare isn't asked", async ({ blob }) => {
    expect(await refusal(system().refresh({ blob }))).toBe("noRefreshToken");
    expect(asked).toEqual([]);
  });

  test("with as many scopes as were asked for, but another among them, is ended, made or renewed", async () => {
    const scope = "account:read account_api_tokens:create workers-r2.metadata_read workers-r2-bucket-item.read zone.read offline_access";
    answering({ "POST /oauth2/token": [answered(`{"access_token":"access-1","refresh_token":"refresh-1","expires_in":7200,"scope":"${scope}"}`)] });
    expect(await refusal(system().exchange(bucketExchange))).toBe("scopesDiffer");
    expect(await refusal(system().refresh({ blob: sealed('"old-refresh"') }))).toBe("scopesDiffer");
    expect(paths()).toEqual(["/oauth2/token", "/oauth2/revoke", "/oauth2/token", "/oauth2/revoke"]);
  });

  test("isn't made when it would ask for nothing, and Cloudflare isn't asked", async () => {
    expect(await refusal(system().exchange({ ...bucketExchange, requested: [] }))).toBe("notASignIn");
    expect(asked).toEqual([]);
  });

  test("goes to no address without HTTPS but this machine's own", async () => {
    const failed = await Effect.runPromise(
      Effect.flip(system(server.http.url.origin.replace("127.0.0.1", "localhost")).end({ token: system().tokenOf(sealed("null")) })),
    );
    expect(failed.message).toBe("Cloudflare's address isn't HTTPS, so nothing was sent");
    expect(asked).toEqual([]);
  });

  test("is ended by its refresh token, or by its access token when it has none", async () => {
    for (const refreshToken of ['"old-refresh"', "null", '""']) await Effect.runPromise(system().end({ token: system().tokenOf(sealed(refreshToken)) }));
    const client = "client_id=cbca97e7-c331-4cdd-8fd8-e25a451b98bf";
    expect(sent("POST")).toEqual([
      `${client}&token_type_hint=refresh_token&token=old-refresh`,
      `${client}&token_type_hint=access_token&token=old`,
      `${client}&token_type_hint=access_token&token=old`,
    ]);
    expect(['"old-refresh"', "null", '""'].map((refreshToken) => system().secretsOf(system().tokenOf(sealed(refreshToken))))).toEqual([
      ["old", "old-refresh"],
      ["old"],
      ["old"],
    ]);
    expect(system().secretsOf(system().tokenOf("nonsense"))).toEqual([]);
  });

  test.each([
    { name: "nothing", token: "{}" },
    { name: "an empty token", token: '{"access_token":"","expires_in":7200}' },
    { name: "no end", token: '{"access_token":"access-1"}' },
    { name: "an end that is now", token: '{"access_token":"access-1","expires_in":0}' },
    { name: "another kind of token", token: '{"access_token":"access-1","expires_in":7200,"token_type":"mac"}' },
    { name: "a null refresh token", token: '{"access_token":"access-1","expires_in":7200,"refresh_token":null}' },
    { name: "text that isn't JSON", token: "no" },
  ])("isn't made or renewed from an answer with $name", async ({ token }) => {
    answering({ "POST /oauth2/token": [answered(token)] });
    expect(await refusal(system().exchange(bucketExchange))).toBe("notTheShape");
    expect(await refusal(system().refresh({ blob: sealed('"old-refresh"') }))).toBe("notTheShape");
  });

  test.each([
    { error: "authorization_pending", signIn: "pending", renewal: "refreshRefused" },
    { error: "expired_token", signIn: "expired", renewal: "refreshRefused" },
    { error: "invalid_grant", signIn: "signInRefused", renewal: "SignInExpired" },
    { error: "server_error", signIn: "signInRefused", renewal: "refreshRefused" },
  ])("answered $error is $signIn, and a renewal is $renewal", async ({ error, signIn, renewal }) => {
    answering({ "POST /oauth2/token": [answered(`{"error":"${error}"}`, 400)] });
    expect(await refusal(system().exchange(bucketExchange))).toBe(signIn);
    expect(await refusal(system().refresh({ blob: sealed('"old-refresh"') }))).toBe(renewal);
  });

  test.each([
    { name: "nothing", accounts: [NO_RESULT], code: "cloudflareRefused" },
    { name: "a refusal", accounts: [REFUSED], code: "cloudflareRefused" },
    { name: "no account", accounts: [ok("[]")], code: "noAccount" },
    { name: "an account whose id isn't Cloudflare's", accounts: [ok('[{"id":"nope","name":"Demo"}]')], code: "noAccount" },
    { name: "a full page and another account", accounts: [ok(many(50, () => `{"id":"${ACCOUNT}","name":"Demo"}`)), ACCOUNTS], code: "severalAccounts" },
  ])("is ended when Cloudflare lists $name", async ({ accounts, code }) => {
    answering({ "GET /accounts": accounts });
    expect(await refusal(system().exchange(bucketExchange))).toBe(code);
    expect(paths().filter((path) => path.startsWith("/accounts"))).toEqual(accounts.map((_, index) => `/accounts?page=${index + 1}&per_page=50`));
    expect(paths().slice(-1)).toEqual(["/oauth2/revoke"]);
  });
});

describe("a device sign-in", () => {
  const PAGE = "https://dash.cloudflare.com/oauth2/device";
  const device = (rest: string) => `{"device_code":"code-1","user_code":"ABCD-2345","verification_uri":"${PAGE}"${rest}}`;
  // The component accepts a page on Cloudflare's own sign-in server alone.
  const start = async (rest: string) => {
    answering({ "POST /oauth2/device/auth": [answered(device(rest))] });
    return await call("deviceSignIn:start", { ...PERSON, requested: BUCKETS });
  };

  test("with no interval waits five seconds, and with no complete page answers the plain one", async () => {
    const started = await start(',"expires_in":600');
    expect(started).toMatchObject({ status: "started", userCode: "ABCD-2345", verificationUrl: PAGE, pollAfterMs: 5000 });
    expect(JSON.stringify(started)).not.toContain("user_code=");
    expect(Object.keys(Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(started)).sort()).toEqual([
      "expiresAt",
      "pollAfterMs",
      "requestId",
      "status",
      "userCode",
      "verificationUrl",
    ]);
  });

  test("with an interval and a complete page answers both", async () => {
    expect(await start(`,"expires_in":600,"interval":7,"verification_uri_complete":"${PAGE}?user_code=ABCD-2345"`)).toMatchObject({
      status: "started",
      verificationUrl: PAGE,
      verificationUrlComplete: `${PAGE}?user_code=ABCD-2345`,
      pollAfterMs: 7000,
    });
  });

  test.each([
    { name: "a null interval", rest: ',"expires_in":600,"interval":null' },
    { name: "an interval of none", rest: ',"expires_in":600,"interval":0' },
    { name: "half a second", rest: ',"expires_in":600,"interval":0.5' },
    { name: "no end", rest: "" },
    { name: "an end hours away", rest: ',"expires_in":7200' },
  ])("with $name doesn't start", async ({ rest }) => {
    expect(await start(rest)).toMatchObject({ status: "refused" });
  });
});

const zone = (name: string, id = "z1", account = `{"id":"${ACCOUNT}"}`) => `{"id":"${id}","name":"${name}","name_servers":["a.ns"],"account":${account}}`;
const ZONES = ok(`[${zone("Example.com")}]`);

describe("a zone", () => {
  const get = () => on("zones:get", { id: "example.com" });

  test("is answered with these keys, and its Cloudflare id isn't one", async () => {
    answering({ "GET /zones": [ZONES] });
    const resource = { id: "example.com", name: "Example.com", nameServers: ["a.ns"] };
    expect(await get()).toEqual({ status: "found", resource });
    expect(await on("zones:list", { parent: {} })).toEqual({ status: "listed", resources: [resource] });
    const page = `/zones?page=1&per_page=50&account.id=${ACCOUNT}`;
    expect(paths()).toEqual([`${page}&name=example.com`, page]);
  });

  test.each([
    { name: "an account without an id", list: ok(`[${zone("example.com", "z1", "{}")}]`) },
    { name: "another account", list: ok(`[${zone("example.com", "z1", '{"id":"other"}')}]`) },
    { name: "a name that only contains it", list: ok(`[${zone("www.example.com")}]`) },
    { name: "nothing", list: ok("[]") },
  ])("listed with $name is missing", async ({ list }) => {
    answering({ "GET /zones": [list] });
    expect(await get()).toEqual({ status: "missing" });
  });

  test.each([
    { name: "no result", list: NO_RESULT, reason: "listing the zones: Cloudflare refused" },
    { name: "a refusal", list: REFUSED, reason: "listing the zones: not this time" },
    { name: "an error with no body", list: answered("", 500), reason: "listing the zones: Cloudflare answered 500 (HTTP 500)" },
    { name: "an error that lists none", list: answered('{"errors":[]}', 500), reason: "listing the zones: Cloudflare answered 500 (HTTP 500)" },
    { name: "an error without a list", list: answered("{}", 500), reason: "listing the zones: Cloudflare answered 500 (HTTP 500)" },
    { name: "an error's own words", list: answered('{"errors":[{"message":"no"},{"message":"never"}]}', 403), reason: "listing the zones: no (HTTP 403)" },
    { name: "a long reason", list: answered(`{"errors":[{"message":"${"x".repeat(400)}"}]}`, 403), reason: `listing the zones: ${"x".repeat(300)} (HTTP 403)` },
    { name: "two of the name", list: ok(`[${zone("example.com")},${zone("EXAMPLE.com", "z2")}]`), reason: 'more than one zone "example.com"' },
    { name: "a null result", list: ok("null"), reason: "isn't in the shape its API documents" },
  ])("listed with $name is refused with its reason", async ({ list, reason }) => {
    answering({ "GET /zones": [list] });
    expect(await get()).toMatchObject(because(reason));
  });

  test.each([
    { name: "no count of pages", info: "", asks: 2 },
    { name: "a count without pages", info: '{"page":1}', asks: 2 },
    { name: "one page in all", info: '{"page":1,"total_pages":1}', asks: 1 },
  ])("is looked for on $asks page(s) when a full page names $name", async ({ info, asks }) => {
    answering({
      "GET /zones": [
        ok(
          many(50, (index) => zone(`a${index}.com`, `z${index}`)),
          info,
        ),
        ok("[]"),
      ],
    });
    expect(await get()).toEqual({ status: "missing" });
    expect(asked).toHaveLength(asks);
  });

  test("isn't looked for where Cloudflare redirects to", async () => {
    answering({ "GET /zones": [() => Response.redirect(`${server.http.url.origin}/elsewhere`, 302)], "GET /elsewhere": [ZONES] });
    expect(await get()).toMatchObject(because("listing the zones: Cloudflare answered 302 (HTTP 302)"));
    expect(paths().filter((path) => path.startsWith("/elsewhere"))).toEqual([]);
  });

  test("created is asked for in one text, and refused on another account or without a result", async () => {
    const create = () => on("zones:create", { spec: { name: "new.com" } });
    answering({ "GET /zones": [ok("[]")], "POST /zones": [ok(zone("new.com"))] });
    expect(await create()).toEqual({ status: "ready", resource: { id: "new.com", name: "new.com", nameServers: ["a.ns"] } });
    expect(sent("POST")).toEqual([`{"name":"new.com","type":"full","account":{"id":"${ACCOUNT}"}}`]);
    for (const [posted, reason] of [
      [ok(zone("new.com", "z1", "{}")), "Cloudflare put the zone on another account"],
      [NO_RESULT, "creating the zone: Cloudflare refused"],
      [REFUSED, "creating the zone: not this time"],
    ] as const) {
      answering({ "GET /zones": [ok("[]")], "POST /zones": [posted] });
      expect(await create()).toMatchObject(because(reason));
    }
  });

  test("removed answers removed with or without a result, and missing when it was gone", async () => {
    for (const [deleted, expected] of [
      [ok('{"id":"z1"}'), { status: "removed" }],
      [NO_RESULT, { status: "removed" }],
      [REFUSED, because("deleting the zone: not this time")],
      [answered("{}", 404), { status: "missing" }],
    ] as const) {
      answering({ "GET /zones": [ZONES], "DELETE /zones/z1": [deleted] });
      expect(await on("zones:remove", { id: "example.com" })).toMatchObject(expected);
    }
  });
});

describe("a DNS record", () => {
  const RECORDS = "/zones/z1/dns_records";
  const record = (fields: string, id = "r1") => `{"id":"${id}","name":"www.example.com",${fields}}`;
  const get = async (one: () => Response) => {
    answering({ "GET /zones": [ZONES], [`GET ${RECORDS}/r1`]: [one] });
    return await on("records:get", { id: "example.com/r1" });
  };
  /** The answer's TTL is null when Cloudflare's is its automatic one. */
  const encodeTtl = Schema.encodeSync(Schema.Struct({ ttlSeconds: Schema.OptionFromNullOr(Schema.Number) }));
  const resource = (type: string, value: string, maybeTtl: Option.Option<number>) => ({
    id: "example.com/r1",
    zone: "example.com",
    name: "www.example.com",
    type,
    value,
    ...encodeTtl({ ttlSeconds: maybeTtl }),
  });

  test.each([
    { fields: '"type":"A","content":"192.0.2.1"', type: "A", value: "192.0.2.1", maybeTtl: Option.none() },
    { fields: '"type":"A","content":"192.0.2.1","ttl":1', type: "A", value: "192.0.2.1", maybeTtl: Option.none() },
    { fields: '"type":"txt","content":"a b","ttl":300', type: "txt", value: "a b", maybeTtl: Option.some(300) },
    { fields: '"type":"MX","content":"mail.example.com","priority":0', type: "MX", value: "0 mail.example.com", maybeTtl: Option.none() },
    {
      fields: '"type":"SRV","data":{"priority":0,"weight":0,"port":443,"target":"sip.example.com"}',
      type: "SRV",
      value: "0 0 443 sip.example.com",
      maybeTtl: Option.none(),
    },
    { fields: '"type":"CAA","data":{"flags":0,"tag":"issue","value":"ca.example"}', type: "CAA", value: "0 issue ca.example", maybeTtl: Option.none() },
  ])("of $fields is answered as one value", async ({ fields, type, value, maybeTtl }) => {
    expect(await get(ok(record(fields)))).toEqual({ status: "found", resource: resource(type, value, maybeTtl) });
  });

  test.each([
    '"type":"A"',
    '"type":"A","content":""',
    '"type":"MX","content":"mail.example.com"',
    '"type":"MX","priority":10',
    '"type":"SRV"',
    '"type":"SRV","data":{"priority":0,"weight":0,"port":443}',
    '"type":"SRV","data":{"weight":0,"port":443,"target":"sip.example.com"}',
    '"type":"CAA","data":{"flags":0,"tag":"issue"}',
    '"type":"CAA","data":{"tag":"issue","value":"ca.example"}',
    '"type":"URI","content":"10 https://example.com"',
  ])("of %s has no one value, so it is refused, alone or in a list", async (fields) => {
    expect(await get(ok(record(fields)))).toMatchObject(because("reading the record: the record isn't a type this connector can write as one value"));
    answering({ "GET /zones": [ZONES], [`GET ${RECORDS}`]: [ok(`[${record(fields)}]`)] });
    expect(await on("records:list", { parent: { zone: "example.com" } })).toMatchObject(because("listing the records: a record isn't a type"));
  });

  test.each([
    { name: "without a result", one: NO_RESULT, expected: because("reading the record: Cloudflare refused") },
    { name: "refused", one: REFUSED, expected: because("reading the record: not this time") },
    { name: "that is gone", one: answered("", 404), expected: { status: "missing" } },
    { name: "with a null content", one: ok(record('"type":"A","content":null')), expected: because("isn't in the shape its API documents") },
  ])("answered $name", async ({ one, expected }) => {
    expect(await get(one)).toMatchObject(expected);
  });

  test("is missing in a zone the account doesn't have, and refused under an id Cloudflare can't have made", async () => {
    answering({ "GET /zones": [ok("[]")] });
    expect(await on("records:get", { id: "example.com/r1" })).toEqual({ status: "missing" });
    expect(await on("records:update", { id: "example.com/r1", changes: { ttlSeconds: 60 } })).toEqual({ status: "missing" });
    expect(await on("records:remove", { id: "example.com/r1" })).toEqual({ status: "missing" });
    expect(await on("records:list", { parent: { zone: "example.com" } })).toMatchObject(because('no zone named "example.com"'));
    answering({ "GET /zones": [ZONES] });
    expect(await on("records:get", { id: "example.com/r.1" })).toMatchObject(because("that is no record id"));
    expect(paths().filter((path) => path.startsWith(RECORDS))).toEqual([]);
  });

  test.each([
    { name: "no cursor", pages: [ok(many(50, (index) => record('"type":"A","content":"1"', `r${index}`)))], cursors: [""] },
    {
      name: "an empty cursor",
      pages: [
        ok(
          many(50, (index) => record('"type":"A","content":"1"', `r${index}`)),
          '{"cursor":""}',
        ),
      ],
      cursors: [""],
    },
    { name: "a short page's cursor", pages: [ok("[]", '{"cursor":"next"}')], cursors: [""] },
    {
      name: "a cursor, until one comes again",
      pages: [
        ok(
          many(50, (index) => record('"type":"A","content":"1"', `r${index}`)),
          '{"cursor":"one"}',
        ),
        ok(
          many(50, (index) => record('"type":"A","content":"1"', `s${index}`)),
          '{"cursor":"two"}',
        ),
        ok(
          many(50, (index) => record('"type":"A","content":"1"', `t${index}`)),
          '{"cursor":"one"}',
        ),
      ],
      cursors: ["", "one", "two"],
    },
  ])("listed with $name asks for the pages it names", async ({ pages, cursors }) => {
    answering({ "GET /zones": [ZONES], [`GET ${RECORDS}`]: pages });
    expect(await on("records:list", { parent: { zone: "example.com" } })).toMatchObject({ status: "listed" });
    expect(paths().filter((path) => path.startsWith(RECORDS))).toEqual(cursors.map((cursor) => `${RECORDS}?cursor=${cursor}&per_page=50`));
  });

  const create = async (spec: Readonly<Record<string, unknown>>, posted = ok(record('"type":"A","content":"192.0.2.1"'))) => {
    answering({ "GET /zones": [ZONES], [`POST ${RECORDS}`]: [posted] });
    return await on("records:create", { spec: { zone: "example.com", name: "www", type: "A", value: "192.0.2.1", ...spec } });
  };

  test.each([
    { spec: {}, body: '{"type":"A","name":"www.example.com","ttl":1,"content":"192.0.2.1"}' },
    { spec: { name: "@", type: "txt", value: "a b", ttlSeconds: 1 }, body: '{"type":"TXT","name":"example.com","ttl":1,"content":"a b"}' },
    { spec: { name: "WWW.Example.com", ttlSeconds: 30 }, body: '{"type":"A","name":"WWW.Example.com","ttl":30,"content":"192.0.2.1"}' },
    {
      spec: { type: "MX", value: "0 mail.example.com", ttlSeconds: 86400 },
      body: '{"type":"MX","name":"www.example.com","ttl":86400,"priority":0,"content":"mail.example.com"}',
    },
    {
      spec: { type: "SRV", value: "0 65535 443 sip.example.com" },
      body: '{"type":"SRV","name":"www.example.com","ttl":1,"data":{"priority":0,"weight":65535,"port":443,"target":"sip.example.com"}}',
    },
    {
      spec: { type: "CAA", value: "255 issue ca.example; a=b" },
      body: '{"type":"CAA","name":"www.example.com","ttl":1,"data":{"flags":255,"tag":"issue","value":"ca.example; a=b"}}',
    },
  ])("created from $spec is sent as $body", async ({ spec, body }) => {
    expect(await create(spec)).toEqual({ status: "ready", resource: resource("A", "192.0.2.1", Option.none()) });
    expect(sent("POST")).toEqual([body]);
  });

  const ONE_VALUE = "can't be written as one value";
  const TTL = "ttlSeconds is 1 for automatic, or a whole number of seconds from 30 to 86400";
  test.each([
    { spec: { name: "wäw" }, reason: "isn't a DNS name Cloudflare accepts" },
    { spec: { name: "a..b" }, reason: "isn't a DNS name Cloudflare accepts" },
    { spec: { name: "" }, reason: "isn't a DNS name Cloudflare accepts" },
    { spec: { name: "x".repeat(255) }, reason: "isn't a DNS name Cloudflare accepts" },
    { spec: { value: "" }, reason: ONE_VALUE },
    { spec: { type: "URI" }, reason: ONE_VALUE },
    { spec: { type: "MX", value: "65536 mail.example.com" }, reason: ONE_VALUE },
    { spec: { type: "MX", value: "010 mail.example.com" }, reason: ONE_VALUE },
    { spec: { type: "MX", value: "mail.example.com" }, reason: ONE_VALUE },
    { spec: { type: "SRV", value: "1 65536 443 sip.example.com" }, reason: ONE_VALUE },
    { spec: { type: "SRV", value: "1 5 443" }, reason: ONE_VALUE },
    { spec: { type: "CAA", value: "256 issue ca.example" }, reason: ONE_VALUE },
    { spec: { type: "CAA", value: "0 issue" }, reason: ONE_VALUE },
    { spec: { ttlSeconds: 0 }, reason: TTL },
    { spec: { ttlSeconds: 29 }, reason: TTL },
    { spec: { ttlSeconds: 30.5 }, reason: TTL },
    { spec: { ttlSeconds: 86401 }, reason: TTL },
  ])("isn't created from $spec, and Cloudflare isn't asked", async ({ spec, reason }) => {
    expect(await create(spec)).toMatchObject(because(reason));
    expect(asked).toEqual([]);
  });

  // The component keeps no grant to create that pins an id, so the system is asked itself.
  test("isn't created where an id is pinned, which a new record can't have yet", async () => {
    const spec = { zone: "example.com", name: "www", type: "A", value: "192.0.2.1" };
    const answer = await Effect.runPromise(
      system().resources.record.create({ token: system().tokenOf(sealed("null")), spec, maybeImmutableIds: Option.some(["z1"]) }),
    );
    expect(answer).toEqual({ status: "refused", reason: "a grant that creates a record names its zone, which has no record id to pin" });
    expect(asked).toEqual([]);
  });

  test("created without a result, or as one with no value, is refused", async () => {
    expect(await create({}, NO_RESULT)).toMatchObject(because("creating the record: Cloudflare refused"));
    expect(await create({}, REFUSED)).toMatchObject(because("creating the record: not this time"));
    expect(await create({}, ok(record('"type":"A"')))).toMatchObject(because("creating the record: Cloudflare's record isn't a type"));
    answering({ "GET /zones": [ok("[]")] });
    expect(await on("records:create", { spec: { zone: "example.com", name: "www", type: "A", value: "192.0.2.1" } })).toMatchObject(
      because('no zone named "example.com"'),
    );
  });

  test.each([
    { stored: '"ttl":300', changes: { value: "192.0.2.9" }, bodies: ['{"type":"A","name":"www.example.com","ttl":300,"content":"192.0.2.9"}'] },
    { stored: '"ttl":1', changes: { value: "192.0.2.9" }, bodies: ['{"type":"A","name":"www.example.com","ttl":1,"content":"192.0.2.9"}'] },
    { stored: '"ttl":300', changes: { ttlSeconds: 60 }, bodies: ['{"type":"A","name":"www.example.com","ttl":60,"content":"192.0.2.1"}'] },
    { stored: '"ttl":300', changes: { ttlSeconds: 1 }, bodies: ['{"type":"A","name":"www.example.com","ttl":1,"content":"192.0.2.1"}'] },
    { stored: '"ttl":300', changes: {}, bodies: [] },
  ])("stored with $stored and changed by $changes sends $bodies", async ({ stored, changes, bodies }) => {
    const one = ok(record(`"type":"A","content":"192.0.2.1",${stored}`));
    answering({ "GET /zones": [ZONES], [`GET ${RECORDS}/r1`]: [one], [`PATCH ${RECORDS}/r1`]: [one] });
    expect(await on("records:update", { id: "example.com/r1", changes })).toMatchObject({ status: "ready", resource: { value: "192.0.2.1" } });
    expect(sent("PATCH")).toEqual(bodies);
  });

  test("isn't changed to an empty value or an unknown ttl, and a change without a result is refused", async () => {
    const one = ok(record('"type":"A","content":"192.0.2.1"'));
    const update = async (changes: Readonly<Record<string, unknown>>, patched: () => Response) => {
      answering({ "GET /zones": [ZONES], [`GET ${RECORDS}/r1`]: [one], [`PATCH ${RECORDS}/r1`]: [patched] });
      return await on("records:update", { id: "example.com/r1", changes });
    };
    expect(await update({ value: "" }, one)).toMatchObject(because(ONE_VALUE));
    expect(await update({ ttlSeconds: 2 }, one)).toMatchObject(because(TTL));
    expect(sent("PATCH")).toEqual([]);
    expect(await update({ ttlSeconds: 60 }, NO_RESULT)).toMatchObject(because("updating the record: Cloudflare refused"));
    expect(await update({ ttlSeconds: 60 }, ok(record('"type":"A"')))).toMatchObject(because("updating the record: Cloudflare's record isn't a type"));
    expect(await update({ ttlSeconds: 60 }, answered("", 404))).toEqual({ status: "missing" });
  });

  test("removed answers removed with or without a result, and missing when it was gone", async () => {
    const one = ok(record('"type":"A","content":"192.0.2.1"'));
    for (const [deleted, expected] of [
      [NO_RESULT, { status: "removed" }],
      [REFUSED, because("deleting the record: not this time")],
      [answered("", 404), { status: "missing" }],
    ] as const) {
      answering({ "GET /zones": [ZONES], [`GET ${RECORDS}/r1`]: [one], [`DELETE ${RECORDS}/r1`]: [deleted] });
      expect(await on("records:remove", { id: "example.com/r1" })).toMatchObject(expected);
    }
  });
});

describe("a deployment", () => {
  const TAG = "a".repeat(32);
  const SCRIPTS = `/accounts/${ACCOUNT}/workers/scripts`;
  const WORKER = ok(`[{"id":"Site","tag":"${TAG}"}]`);
  const get = async (settings: () => Response, scripts = WORKER) => {
    answering({ [`GET ${SCRIPTS}`]: [scripts], [`GET ${SCRIPTS}/Site/settings`]: [settings] });
    return await on("deployments:get", { id: "site" });
  };
  const found = (databases: ReadonlyArray<string>) => ({
    id: "site",
    name: "Site",
    accountId: ACCOUNT,
    compute: { type: "worker", immutableId: TAG },
    storage: databases.map((immutableId) => ({ type: "d1", immutableId })),
  });

  test.each([
    { name: "no bindings key", settings: "{}", databases: [] },
    { name: "no bindings", settings: '{"bindings":[]}', databases: [] },
    { name: "a binding that is no database", settings: '{"bindings":[{"type":"secret_text"}]}', databases: [] },
    {
      name: "both names of a database's id",
      settings: '{"bindings":[{"type":"d1","id":"one"},{"type":"d1","database_id":"two"},{"type":"d1","id":"three","database_id":"four"}]}',
      databases: ["one", "two", "three"],
    },
  ])("with $name is answered with its databases", async ({ settings, databases }) => {
    expect(await get(ok(settings))).toEqual({ status: "found", resource: found(databases) });
  });

  test.each([
    {
      name: "a database binding without an id",
      settings: ok('{"bindings":[{"type":"d1"}]}'),
      scripts: WORKER,
      expected: because("reading the Worker Site's bindings: a D1 binding names no database"),
    },
    { name: "no settings", settings: NO_RESULT, scripts: WORKER, expected: because("reading the Worker Site's bindings: Cloudflare refused") },
    { name: "settings that are gone", settings: answered("", 404), scripts: WORKER, expected: { status: "missing" } },
    { name: "no tag", settings: ok("{}"), scripts: ok('[{"id":"Site"}]'), expected: because("listing the Workers: a Worker has no tag") },
    {
      name: "a tag that isn't Cloudflare's",
      settings: ok("{}"),
      scripts: ok('[{"id":"Site","tag":"x"}]'),
      expected: because("listing the Workers: a Worker has no tag"),
    },
    { name: "no list", settings: ok("{}"), scripts: NO_RESULT, expected: because("listing the Workers: Cloudflare refused") },
    { name: "another name", settings: ok("{}"), scripts: ok(`[{"id":"Other","tag":"${TAG}"}]`), expected: { status: "missing" } },
  ])("with $name", async ({ settings, scripts, expected }) => {
    expect(await get(settings, scripts)).toMatchObject(expected);
  });

  test("removed while the others are listed is left out", async () => {
    answering({
      [`GET ${SCRIPTS}`]: [ok(`[{"id":"Gone","tag":"${TAG}"},{"id":"Site","tag":"${TAG}"}]`)],
      [`GET ${SCRIPTS}/Site/settings`]: [ok("{}")],
    });
    expect(await on("deployments:list", { parent: {} })).toEqual({ status: "listed", resources: [found([])] });
  });

  const GROUPS = [
    ["1", "Workers Scripts Write"],
    ["2", "D1 Write"],
  ].map(([digit = "", name = ""]) => `{"id":"${digit.repeat(32)}","name":"${name}","scopes":["com.cloudflare.api.account"]}`);
  const TOKEN_ID = "3".repeat(32);
  const encodeJob = Schema.encodeSync(Schema.Struct({ environment: Schema.String, step: Schema.String, idToken: Schema.OptionFromNullOr(Schema.String) }));
  const EXPIRY = "EXPIRY";
  const stored = (fields: string) => `{"id":"${TOKEN_ID}"${fields}}`;
  const POLICY = `{"effect":"allow","permission_groups":[{"id":"${"1".repeat(32)}"},{"id":"${"2".repeat(32)}"}],"resources":{"com.cloudflare.api.account.${ACCOUNT}":"*"}}`;
  const issue = async (given: { readonly groups: string; readonly made: string; readonly saved: string }) => {
    const tokens = `/accounts/${ACCOUNT}/tokens`;
    const soon = new Date(Date.now() + 60_000).toISOString();
    answering({
      [`GET ${SCRIPTS}`]: [WORKER],
      [`GET ${SCRIPTS}/Site/settings`]: [ok("{}")],
      [`GET ${tokens}/permission_groups`]: [ok(given.groups)],
      [`POST ${tokens}`]: [ok(given.made)],
      [`GET ${tokens}/${TOKEN_ID}`]: [ok(given.saved.replace(EXPIRY, soon))],
      [`DELETE ${tokens}/${TOKEN_ID}`]: [NO_RESULT],
    });
    const answer = await on("connection:issue", {
      grant: { resourceType: "deployment", instance: "site", permission: "deploy" },
      job: { repository: { id: "1", owner: "acme", name: "site" }, ...encodeJob({ environment: "latest", step: "deploy", idToken: Option.none() }) },
    });
    return { answer, deleted: sent("DELETE").length };
  };
  const USUAL = {
    groups: `[${GROUPS.join(",")}]`,
    made: `{"id":"${TOKEN_ID}","value":"deploy-value"}`,
    saved: stored(`,"expires_on":"${EXPIRY}","policies":[${POLICY}]`),
  };

  test("gets a job its token when Cloudflare kept what was asked", async () => {
    const { answer, deleted } = await issue(USUAL);
    expect(answer).toMatchObject({ status: "issued", variables: { CLOUDFLARE_API_TOKEN: "deploy-value", CLOUDFLARE_ACCOUNT_ID: ACCOUNT } });
    expect(deleted).toBe(0);
    const [body = ""] = sent("POST");
    expect(body.replace(/"expires_on":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ"/, '"expires_on":"…"')).toBe(
      `{"name":"Jive deploy of Site","expires_on":"…","policies":[${POLICY}]}`,
    );
  });

  test.each([
    { name: "made without a value", change: { made: stored("") } },
    { name: "made with an empty value", change: { made: stored(',"value":""') } },
    { name: "kept without an end", change: { saved: stored(`,"policies":[${POLICY}]`) } },
    { name: "kept with an end that is no date", change: { saved: stored(`,"expires_on":"soon","policies":[${POLICY}]`) } },
    { name: "kept with an end that is past", change: { saved: stored(`,"expires_on":"2020-01-01T00:00:00Z","policies":[${POLICY}]`) } },
    { name: "kept with an end a day away", change: { saved: stored(`,"expires_on":"2999-01-01T00:00:00Z","policies":[${POLICY}]`) } },
    { name: "kept without policies", change: { saved: stored(`,"expires_on":"${EXPIRY}"`) } },
    { name: "kept with no policy", change: { saved: stored(`,"expires_on":"${EXPIRY}","policies":[]`) } },
    { name: "kept with two policies", change: { saved: stored(`,"expires_on":"${EXPIRY}","policies":[${POLICY},${POLICY}]`) } },
    { name: "kept with a policy that denies", change: { saved: stored(`,"expires_on":"${EXPIRY}","policies":[${POLICY.replace("allow", "deny")}]`) } },
    { name: "kept for another account", change: { saved: stored(`,"expires_on":"${EXPIRY}","policies":[${POLICY.replace(ACCOUNT, "f".repeat(32))}]`) } },
    {
      name: "kept for a second account too",
      change: { saved: stored(`,"expires_on":"${EXPIRY}","policies":[${POLICY.replace('":"*"', '":"*","more":"*"')}]`) },
    },
    { name: "kept for part of the account", change: { saved: stored(`,"expires_on":"${EXPIRY}","policies":[${POLICY.replace('":"*"', '":"some"')}]`) } },
    { name: "kept under another id", change: { saved: `{"id":"other","expires_on":"${EXPIRY}","policies":[${POLICY}]}` } },
  ])("gets a job nothing when its token is $name, and the token is deleted", async ({ change }) => {
    const { answer, deleted } = await issue({ ...USUAL, ...change });
    expect(answer).toMatchObject({ status: "refused" });
    expect(JSON.stringify(answer)).not.toContain("deploy-value");
    expect(deleted).toBe(1);
  });

  test.each([
    { name: "lacks one", groups: `[${GROUPS.slice(0, 1).join(",")}]` },
    { name: "has one twice", groups: `[${[...GROUPS, ...GROUPS].join(",")}]` },
    { name: "names one by another id", groups: `[${GROUPS.join(",").replace("1".repeat(32), "short")}]` },
  ])("gets a job nothing, and no token is made, when Cloudflare's permission groups $name", async ({ groups }) => {
    const { answer } = await issue({ ...USUAL, groups });
    expect(answer).toMatchObject({ status: "refused" });
    expect(sent("POST")).toEqual([]);
  });
});

describe("a bucket", () => {
  const COLLECTION = `/accounts/${ACCOUNT}/r2/buckets`;
  const id = (location: string, name = "files") => `${ACCOUNT}/${location}/${name}`;
  const bucket = (location: string, name = "files") => ({ id: id(location, name), account: ACCOUNT, location, name });
  const jurisdictions = () => asked.map(({ jurisdiction }) => jurisdiction);

  test.each([
    { location: "default", info: '{"name":"files"}', header: Option.none() },
    { location: "eu", info: '{"name":"files"}', header: Option.some("eu") },
    { location: "eu", info: '{"name":"files","jurisdiction":"eu"}', header: Option.some("eu") },
  ])("in $location answered as $info is found, asked with its jurisdiction", async ({ location, info, header }) => {
    answering({ [`GET ${COLLECTION}/files`]: [ok(info)] });
    expect(await on("buckets:get", { id: id(location) })).toEqual({ status: "found", resource: bucket(location) });
    expect(jurisdictions()).toEqual([header]);
  });

  test("under a grant that pins an id isn't asked for, since R2 has none", async () => {
    await pinned([{ resourceType: "bucket", instance: id("eu"), permission: "read", immutableId: "b1" }]);
    answering({ [`GET ${COLLECTION}/files`]: [ok('{"name":"files"}')], [`GET ${COLLECTION}/files/objects`]: [ok("[]")] });
    expect(await on("buckets:get", { id: id("eu") })).toEqual({ status: "missing" });
    const unidentified = { status: "unavailable", reason: "The R2 bucket could not be identified from the grant" };
    expect(await on("buckets:listObjects", { id: id("eu"), prefix: "" })).toEqual(unidentified);
    expect(await on("buckets:getObject", { id: id("eu"), key: "a" })).toEqual(unidentified);
    expect(asked).toEqual([]);
  });

  test("answered as another is refused, and one that is gone or can't be is missing", async () => {
    for (const info of ['{"name":"other"}', '{"name":"files","jurisdiction":"us"}']) {
      answering({ [`GET ${COLLECTION}/files`]: [ok(info)] });
      expect(await on("buckets:get", { id: id("eu") })).toMatchObject(because("Cloudflare returned a different R2 bucket"));
    }
    answering({});
    expect(await on("buckets:get", { id: id("eu") })).toEqual({ status: "missing" });
    asked = [];
    for (const wrong of [id("mars"), id("eu", "a.b"), `${"f".repeat(32)}/eu/files`])
      expect(await on("buckets:get", { id: wrong })).toMatchObject({ status: "missing" });
    expect(asked).toEqual([]);
  });

  test("is listed over the pages its cursors name, in the default jurisdiction when none is named", async () => {
    answering({
      [`GET ${COLLECTION}`]: [ok('{"buckets":[{"name":"files"}]}', '{"cursor":"two"}'), ok('{"buckets":[{"name":"more","jurisdiction":"eu"}]}', "{}")],
    });
    expect(await on("buckets:list", { parent: {} })).toEqual({ status: "listed", resources: [bucket("default"), bucket("eu", "more")] });
    expect(paths()).toEqual([COLLECTION, `${COLLECTION}?cursor=two`]);
    for (const [pages, reason] of [
      [[ok('{"buckets":[]}', '{"cursor":"two"}')], "Cloudflare's bucket listing did not finish"],
      [[ok('{"buckets":[{"name":"files","jurisdiction":"mars"}]}')], "Cloudflare returned an invalid bucket identifier"],
      [[ok('{"buckets":[{"name":"a/b"}]}')], "Cloudflare returned an invalid bucket identifier"],
    ] as const) {
      answering({ [`GET ${COLLECTION}`]: pages });
      expect(await on("buckets:list", { parent: {} })).toMatchObject(because(reason));
    }
  });

  const list = async (page: () => Response, given: Readonly<Record<string, unknown>> = {}) => {
    answering({ [`GET ${COLLECTION}/files/objects`]: [page] });
    return await on("buckets:listObjects", { id: id("eu"), prefix: "a/", ...given });
  };
  /** The answer's cursor is null after the last page. */
  const encodeCursor = Schema.encodeSync(Schema.Struct({ cursor: Schema.OptionFromNullOr(Schema.String) }));
  /** An object's ETag as Cloudflare's listing names it: bare hex. */
  const ETAG = "d41d8cd98f00b204e9800998ecf8427e";

  test.each([
    { name: "no page at all", info: "", next: Option.none() },
    { name: "an empty page", info: "{}", next: Option.none() },
    { name: "a cursor alone", info: '{"cursor":"two"}', next: Option.some("two") },
    { name: "an empty cursor", info: '{"cursor":""}', next: Option.none() },
    { name: "a cursor and more to come", info: '{"cursor":"two","is_truncated":true}', next: Option.some("two") },
    { name: "a cursor and no more to come", info: '{"cursor":"two","is_truncated":false}', next: Option.none() },
  ])("lists its objects, and names the next page after $name", async ({ info, next }) => {
    expect(await list(ok(`[{"key":"a/b","size":0,"etag":"${ETAG}"}]`, info))).toEqual({
      status: "listed",
      objects: [{ key: "a/b", size: 0, version: ETAG }],
      ...encodeCursor({ cursor: next }),
    });
    expect(paths()).toEqual([`${COLLECTION}/files/objects?prefix=a%2F`]);
    expect(jurisdictions()).toEqual([Option.some("eu")]);
  });

  test("is asked for the page a caller names", async () => {
    expect(await list(ok("[]"), { cursor: "two" })).toMatchObject({ status: "listed" });
    expect(paths()).toEqual([`${COLLECTION}/files/objects?prefix=a%2F&cursor=two`]);
  });

  test.each([
    { name: "more to come and no cursor", page: ok("[]", '{"is_truncated":true}'), given: {} },
    { name: "more to come and an empty cursor", page: ok("[]", '{"is_truncated":true,"cursor":""}'), given: {} },
    { name: "the cursor it was asked with", page: ok("[]", '{"cursor":"two"}'), given: { cursor: "two" } },
    { name: "an object outside the prefix", page: ok(`[{"key":"b","size":1,"etag":"${ETAG}"}]`), given: {} },
    { name: "an object of a negative size", page: ok(`[{"key":"a/b","size":-1,"etag":"${ETAG}"}]`), given: {} },
    { name: "an ETag that couldn't be sent back as a version", page: ok('[{"key":"a/b","size":1,"etag":"a\\", \\"b"}]'), given: {} },
  ])("whose page has $name is refused", async ({ page, given }) => {
    expect(await list(page, given)).toMatchObject(because("Cloudflare returned an invalid object page"));
  });

  test("lists no removal's marker, whatever its other metadata", async () => {
    const marker = `{"key":"a/gone","size":16,"etag":"${"9".repeat(32)}","custom_metadata":{"jive-removal":"in-progress","other":"x"}}`;
    const kept = `{"key":"a/kept","size":1,"etag":"${ETAG}","custom_metadata":{"other":"x"}}`;
    expect(await list(ok(`[${marker},${kept}]`))).toEqual({
      status: "listed",
      objects: [{ key: "a/kept", size: 1, version: ETAG }],
      ...encodeCursor({ cursor: Option.none() }),
    });
  });
});
