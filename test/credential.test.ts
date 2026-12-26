import { describe, expect, test } from "bun:test";
import { credentialFor, resourcesCoveredBy, type RequestedResource } from "../src/credential";

const zone = { provider: "domain-host", resourceType: "zone" };
const record = { provider: "domain-host", resourceType: "record" };
const server = { provider: "backend-host", resourceType: "server" };
const deployment = { provider: "backend-host", resourceType: "deployment" };
const bucket = { provider: "object-store", resourceType: "bucket" };

describe("credentialFor", () => {
  test.each<{ readonly name: string; readonly requested: ReadonlyArray<RequestedResource>; readonly scopes: Array<string> }>([
    { name: "zones alone", requested: [zone], scopes: ["zone.read", "zone.write"] },
    { name: "records alone", requested: [record], scopes: ["zone.read", "dns.read", "dns.write"] },
    { name: "what the domain-host connector asked for", requested: [record, zone], scopes: ["zone.read", "zone.write", "dns.read", "dns.write"] },
    { name: "deployments alone", requested: [deployment], scopes: ["account:read", "account_api_tokens:create", "workers-scripts.write", "d1.write"] },
    { name: "buckets alone", requested: [bucket], scopes: ["account:read", "workers-r2.metadata_read", "workers-r2-bucket-item.read"] },
    { name: "servers alone, with account lookup only", requested: [server], scopes: ["account:read"] },
    {
      name: "everything, each scope once",
      requested: [bucket, deployment, server, record, zone],
      scopes: [
        "zone.read",
        "zone.write",
        "dns.read",
        "dns.write",
        "account:read",
        "account_api_tokens:create",
        "workers-scripts.write",
        "d1.write",
        "workers-r2.metadata_read",
        "workers-r2-bucket-item.read",
      ],
    },
    { name: "a type Cloudflare doesn't offer", requested: [{ provider: "git-host", resourceType: "repository" }], scopes: [] },
  ])("asks for $name", ({ requested, scopes }) => {
    const { request, warning } = credentialFor({ requested });
    expect(request).toEqual({ scopes, parameters: {} });
    if (requested.includes(deployment)) {
      expect(warning).toContain("Before approving on Cloudflare, open Sensitive scopes and turn on Account API Token Provisioning.");
      expect(warning).toContain("five minutes");
    } else {
      expect(warning).not.toContain("Account API Token Provisioning");
    }
  });

  test("warns of exactly what each checked type lets Jive do", () => {
    expect(credentialFor({ requested: [bucket] }).warning).toBe(
      "This Cloudflare sign-in lets Jive list every R2 bucket on your Cloudflare account and read every object in them.",
    );
    const both = credentialFor({ requested: [bucket, zone] }).warning;
    expect(both).toBe(
      "This Cloudflare sign-in lets Jive list, add and delete every zone (domain) on your Cloudflare account; list every R2 bucket on your Cloudflare account and read every object in them.",
    );
    expect(credentialFor({ requested: [] }).warning).toBe("This Cloudflare sign-in lets Jive do nothing: no resource is checked.");
  });
});

describe("resourcesCoveredBy", () => {
  test("the domain-host connector's sign-in covers zones, records and servers, and nothing that needs an account scope", () => {
    expect(resourcesCoveredBy(["zone.read", "zone.write", "dns.read", "dns.write"])).toEqual([zone, record, server]);
  });

  test("a sign-in for buckets covers buckets and servers", () => {
    expect(resourcesCoveredBy(["account:read", "workers-r2.metadata_read", "workers-r2-bucket-item.read"])).toEqual([server, bucket]);
  });
});
