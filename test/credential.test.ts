import { describe, expect, test } from "bun:test";
import { credentialFor, resourcesCoveredBy, type RequestedResource } from "../src/credential";

const zone = { provider: "domain-host", resourceType: "zone" };
const record = { provider: "domain-host", resourceType: "record" };
const recordSet = { provider: "domain-host", resourceType: "recordSet" };
const server = { provider: "backend-host", resourceType: "server" };
const deployment = { provider: "backend-host", resourceType: "deployment" };
const bucket = { provider: "object-store", resourceType: "bucket" };
const site = { provider: "static-site-host", resourceType: "site" };

describe("credentialFor", () => {
  test.each<{ readonly name: string; readonly requested: ReadonlyArray<RequestedResource>; readonly scopes: Array<string> }>([
    { name: "zones alone", requested: [zone], scopes: ["zone.read", "zone.write"] },
    { name: "records alone", requested: [record], scopes: ["zone.read", "dns.read", "dns.write"] },
    { name: "record sets alone", requested: [recordSet], scopes: ["zone.read", "dns.read", "dns.write"] },
    { name: "what the domain-host connector asked for", requested: [recordSet, record, zone], scopes: ["zone.read", "zone.write", "dns.read", "dns.write"] },
    {
      name: "deployments alone",
      requested: [deployment],
      scopes: ["account:read", "account_api_tokens:create", "workers-scripts.write", "d1.write", "workers-routes.write"],
    },
    {
      name: "buckets alone",
      requested: [bucket],
      scopes: ["account:read", "account_api_tokens:create", "workers-r2.metadata_read", "workers-r2-bucket-item.read", "workers-r2-bucket-item.write"],
    },
    { name: "sites alone", requested: [site], scopes: ["account:read", "pages:write"] },
    { name: "servers alone, with account lookup only", requested: [server], scopes: ["account:read"] },
    {
      name: "everything, each scope once",
      requested: [site, bucket, deployment, server, recordSet, record, zone],
      scopes: [
        "zone.read",
        "zone.write",
        "dns.read",
        "dns.write",
        "account:read",
        "account_api_tokens:create",
        "workers-scripts.write",
        "d1.write",
        "workers-routes.write",
        "workers-r2.metadata_read",
        "workers-r2-bucket-item.read",
        "workers-r2-bucket-item.write",
        "pages:write",
      ],
    },
    { name: "a type Cloudflare doesn't offer", requested: [{ provider: "git-host", resourceType: "repository" }], scopes: [] },
  ])("asks for $name", ({ requested, scopes }) => {
    const { request, warning } = credentialFor({ requested });
    expect(request).toEqual({ scopes, parameters: {} });
    expect(warning).not.toContain("Account API Token Provisioning");
    if (requested.includes(deployment)) {
      expect(warning).toContain("five minutes");
      expect(warning).toContain("Worker Route");
    }
    if (requested.includes(bucket)) expect(warning).toContain("ten minutes");
  });

  test("warns of exactly what each checked type lets Jive do", () => {
    const deployments =
      "read and change every Worker, D1 database and Worker Route across the zones on your Cloudflare account, and create Cloudflare API tokens on it; a deploy job gets one that can change every Worker, D1 database and Worker Route on the account's zones and lasts five minutes";
    expect(credentialFor({ requested: [deployment] }).warning).toBe(`This Cloudflare sign-in lets Jive ${deployments}.`);
    const buckets =
      "list every R2 bucket on your Cloudflare account and read, write and delete every object in them, and create Cloudflare API tokens on it; each bucket's reads and its writes get one that reaches only that bucket and lasts ten minutes";
    expect(credentialFor({ requested: [bucket] }).warning).toBe(`This Cloudflare sign-in lets Jive ${buckets}.`);
    const both = credentialFor({ requested: [bucket, zone] }).warning;
    expect(both).toBe(`This Cloudflare sign-in lets Jive list, add and delete every zone (domain) on your Cloudflare account; ${buckets}.`);
    expect(credentialFor({ requested: [] }).warning).toBe("This Cloudflare sign-in lets Jive do nothing: no resource is checked.");
  });
});

describe("resourcesCoveredBy", () => {
  test("the domain-host connector's sign-in covers zones, records, record sets and servers, and nothing that needs an account scope", () => {
    expect(resourcesCoveredBy(["zone.read", "zone.write", "dns.read", "dns.write"])).toEqual([zone, record, recordSet, server]);
  });

  test("a sign-in for deployments covers deployments and servers only when it includes workers-routes.write", () => {
    const scopes = ["account:read", "account_api_tokens:create", "workers-scripts.write", "d1.write", "workers-routes.write"];
    expect(resourcesCoveredBy(scopes)).toEqual([server, deployment]);
    expect(resourcesCoveredBy(["account:read", "account_api_tokens:create", "workers-scripts.write", "d1.write"])).toEqual([server]);
  });

  test("a sign-in for buckets covers buckets and servers", () => {
    const scopes = ["account:read", "account_api_tokens:create", "workers-r2.metadata_read", "workers-r2-bucket-item.read", "workers-r2-bucket-item.write"];
    expect(resourcesCoveredBy(scopes)).toEqual([server, bucket]);
  });

  test("a sign-in made for buckets before they were written covers servers alone, so a new one can't be kept with it", () => {
    expect(resourcesCoveredBy(["account:read", "workers-r2.metadata_read", "workers-r2-bucket-item.read"])).toEqual([server]);
  });

  test("a sign-in for sites covers sites and servers without requiring token provisioning", () => {
    expect(resourcesCoveredBy(["account:read", "pages:write"])).toEqual([server, site]);
  });
});
