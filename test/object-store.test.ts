import { expect, test } from "bun:test";
import { AwsV4Signer } from "aws4fetch";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Array as Arr, Option, Schema } from "effect";
import { defineConnector } from "jive-abstract-connector";
import { backendHostWithDeployments } from "jive-resource-provider-backend-host";
import { domainHost } from "jive-resource-provider-domain-host";
import { objectStore } from "jive-resource-provider-object-store";
import { cloudflareSystem } from "../src/component/cloudflare/system";
import schema from "../src/component/schema";
import { connectedAs, connectionKey, empty, headerOf } from "./json";

const account = "0123456789abcdef0123456789abcdef";
const id = `${account}/default/compile-inputs`;
const caller = { holder: "workflow:compile", organization: "open-empires" };
const key = "toolchain/MSVC 2022 + résumé.zip";
const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
const oauthAccess = "fake-R2-OAuth-access-token";
const oauthRefresh = "fake-R2-OAuth-refresh-token";
const accessKeyId = "0123456789abcdefabcdef0123456789";
const secretAccessKey = "fake-R2-S3-secret-key-for-the-gate-test";
const Ready = Schema.Struct({ status: Schema.Literal("ready"), url: Schema.String, expiresAt: Schema.Number });
const parameterOf = (url: URL, name: string): Option.Option<string> => Option.fromNullOr(url.searchParams.get(name));

test("reads a fake R2 object through a workflow's bucket grant and a signed URL", async () => {
  const requests: Array<URL> = [];
  const fake = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const { pathname } = url;
      requests.push(url);
      if (pathname === "/oauth2/token") {
        return Response.json({ access_token: oauthAccess, refresh_token: oauthRefresh, expires_in: 7200, token_type: "bearer" });
      }
      if (!Option.contains(headerOf(request, "authorization"), `Bearer ${oauthAccess}`)) return empty(401);
      if (pathname === "/accounts") return Response.json({ success: true, errors: [], result: [{ id: account, name: "Open Empires" }] });
      if (pathname === `/accounts/${account}/r2/buckets/compile-inputs/objects`) {
        return Response.json({ success: true, result: [{ key, size: bytes.length }], result_info: { cursor: "page-two", is_truncated: true } });
      }
      return empty(404);
    },
  });

  process.env["CONNECTION_KEY"] = connectionKey(51);
  try {
    const endpoint = fake.url.origin;
    let signingCalls = 0;
    let signingKeyId = accessKeyId;
    const system = cloudflareSystem({
      addresses: () => ({ api: endpoint, auth: endpoint }),
      signingCredentialFor: function* () {
        signingCalls += 1;
        return { accessKeyId: signingKeyId, secretAccessKey, expiresAt: Date.now() + 10 * 60_000 };
      },
    });
    const connector = defineConnector({ providers: [domainHost, backendHostWithDeployments, objectStore], system, requireAccountActivation: () => false });
    const t = convexTest(schema, {
      "/convex/_generated/api.js": async () => ({}),
      "/convex/connection.ts": async () => connector.connection,
      "/convex/buckets.ts": async () => connector.resourceType("bucket"),
    });
    const connect = makeFunctionReference<"action">("connection:connect");
    const { connection } = connectedAs(
      await t.action(connect, {
        organization: caller.organization,
        reach: [account],
        blob: JSON.stringify({ deviceCode: "fake-code" }),
        requested: [{ provider: "object-store", resourceType: "bucket" }],
      }),
    );

    const getObject = makeFunctionReference<"action">("buckets:getObject");
    const args = { connection, caller, id, key };
    expect(await t.action(getObject, args)).toMatchObject({ status: "refused" });
    expect(signingCalls).toBe(0);

    await t.mutation(makeFunctionReference<"mutation">("connection:allow"), {
      connection,
      organization: caller.organization,
      holder: caller.holder,
      grants: [{ resourceType: "bucket", instance: id, permission: "read" }],
    });
    expect(await t.action(getObject, { ...args, id: `${account}/default/another-bucket` })).toMatchObject({ status: "refused" });
    expect(await t.action(getObject, { ...args, key: "toolchain/../secret.zip" })).toMatchObject({ status: "unavailable" });
    expect(signingCalls).toBe(0);

    const answer = Schema.decodeUnknownSync(Ready)(await t.action(getObject, args));
    expect(signingCalls).toBe(1);
    expect(answer.expiresAt).toBeGreaterThan(Date.now());
    expect(answer.expiresAt).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
    const serialized = JSON.stringify(answer);
    for (const secret of [oauthAccess, oauthRefresh, secretAccessKey]) expect(serialized).not.toContain(secret);

    const url = new URL(answer.url);
    expect(url.origin).toBe(`https://${account}.r2.cloudflarestorage.com`);
    expect(decodeURIComponent(url.pathname)).toBe(`/compile-inputs/${key}`);
    expect(Option.getOrThrow(parameterOf(url, "X-Amz-Credential"))).toStartWith(`${accessKeyId}/`);

    // A separate GET handler matches the object and verifies the signature before serving bytes.
    const downloaded = await fakeDownload(new Request(url));
    expect(downloaded.status).toBe(200);
    expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(bytes);
    const changed = new URL(url);
    changed.pathname += ".other";
    expect((await fakeDownload(new Request(changed))).status).toBe(403);

    const listObjects = makeFunctionReference<"action">("buckets:listObjects");
    expect(await t.action(listObjects, { connection, caller, id, prefix: "toolchain/" })).toEqual({
      status: "listed",
      objects: [{ key, size: bytes.length }],
      cursor: "page-two",
    });
    expect(Option.flatMap(Arr.last(requests), (asked) => parameterOf(asked, "prefix"))).toEqual(Option.some("toolchain/"));
    expect(signingCalls).toBe(1);

    signingKeyId = oauthAccess;
    const leaking: unknown = await t.action(getObject, args);
    expect(leaking).toMatchObject({ status: "refused" });
    expect(JSON.stringify(leaking)).not.toContain(oauthAccess);
  } finally {
    delete process.env["CONNECTION_KEY"];
    await fake.stop(true);
  }
});

async function fakeDownload(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const signature = Option.getOrThrow(parameterOf(url, "X-Amz-Signature"));
  const datetime = Option.getOrThrow(parameterOf(url, "X-Amz-Date"));
  url.searchParams.delete("X-Amz-Signature");
  url.searchParams.delete("X-Amz-Date");
  url.searchParams.delete("X-Amz-Algorithm");
  url.searchParams.delete("X-Amz-Credential");
  url.searchParams.delete("X-Amz-SignedHeaders");
  const { url: signed } = await new AwsV4Signer({
    url: url.href,
    method: request.method,
    datetime,
    accessKeyId,
    secretAccessKey,
    service: "s3",
    region: "auto",
    signQuery: true,
  }).sign();
  if (!Option.contains(parameterOf(signed, "X-Amz-Signature"), signature) || decodeURIComponent(url.pathname) !== `/compile-inputs/${key}`) return empty(403);
  return new Response(bytes);
}
