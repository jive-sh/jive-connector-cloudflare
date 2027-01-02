import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import {
  CLOUDFLARE_ALLOWED_HOSTS as CLIENT_CLOUDFLARE_ALLOWED_HOSTS,
  CLOUDFLARE_WORKER_MANIFEST as CLIENT_CLOUDFLARE_WORKER_MANIFEST,
  cloudflareIdentity,
} from "../src/client/index";
import { CLOUDFLARE } from "../src/component/cloudflare/http/impl";
import {
  CLOUDFLARE_ALLOWED_HOSTS,
  CLOUDFLARE_API_HOST,
  CLOUDFLARE_AUTH_HOST,
  CLOUDFLARE_R2_ALLOWED_HOSTS,
  CLOUDFLARE_R2_JURISDICTIONS,
  CLOUDFLARE_WORKER_COMPATIBILITY_DATE,
  CLOUDFLARE_WORKER_MANIFEST,
  MAX_WORKER_ALLOWED_HOSTS,
  cloudflareServiceUrlOf,
  isHostAllowedForCloudflareWorker,
  isSafePublicHostname,
  isValidAllowedHost,
  matchesAllowedHost,
  r2HostnameFor,
} from "../src/worker-manifest";

const FORBIDDEN_MANIFEST_FIELDS = ["bindings", "scriptName", "entrypoint", "readinessPath", "additionalModules"] as const;
const SAMPLE_ACCOUNT_ID = "0123456789abcdef0123456789abcdef";

describe("CLOUDFLARE_WORKER_MANIFEST", () => {
  test("declares the zero-binding Dynamic Workers descriptor with exact API, OAuth, and R2 jurisdiction hosts", () => {
    expect(CLOUDFLARE_WORKER_MANIFEST).toEqual({
      connector: "cloudflare",
      mainModule: "dist/worker.mjs",
      compatibilityDate: CLOUDFLARE_WORKER_COMPATIBILITY_DATE,
      allowedHosts: [
        "api.cloudflare.com",
        "dash.cloudflare.com",
        "*.r2.cloudflarestorage.com",
        "*.eu.r2.cloudflarestorage.com",
        "*.fedramp.r2.cloudflarestorage.com",
        "*.us.r2.cloudflarestorage.com",
      ],
      allowDynamicConnectionHost: false,
    });
    expect(CLOUDFLARE_WORKER_MANIFEST.connector).toBe(cloudflareIdentity.system);
    expect(CLOUDFLARE_WORKER_MANIFEST.compatibilityDate).toBe("2026-04-01");
    expect(CLOUDFLARE_WORKER_MANIFEST.compatibilityDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(new URL(CLOUDFLARE.api).hostname).toBe(CLOUDFLARE_API_HOST);
    expect(new URL(CLOUDFLARE.auth).hostname).toBe(CLOUDFLARE_AUTH_HOST);
    expect(cloudflareIdentity.signIn.declaration.signInHost).toBe(CLOUDFLARE_AUTH_HOST);
    expect(CLIENT_CLOUDFLARE_WORKER_MANIFEST).toBe(CLOUDFLARE_WORKER_MANIFEST);
    expect(CLIENT_CLOUDFLARE_ALLOWED_HOSTS).toBe(CLOUDFLARE_ALLOWED_HOSTS);

    for (const forbidden of FORBIDDEN_MANIFEST_FIELDS) {
      expect(Object.hasOwn(CLOUDFLARE_WORKER_MANIFEST, forbidden)).toBe(false);
    }

    expect(CLOUDFLARE_ALLOWED_HOSTS.length).toBeGreaterThanOrEqual(1);
    expect(CLOUDFLARE_ALLOWED_HOSTS.length).toBeLessThanOrEqual(MAX_WORKER_ALLOWED_HOSTS);
    expect(new Set(CLOUDFLARE_ALLOWED_HOSTS).size).toBe(CLOUDFLARE_ALLOWED_HOSTS.length);
    for (const entry of CLOUDFLARE_ALLOWED_HOSTS) {
      expect(isValidAllowedHost(entry)).toBe(true);
    }
    expect(CLOUDFLARE_R2_ALLOWED_HOSTS).toEqual([
      "*.r2.cloudflarestorage.com",
      "*.eu.r2.cloudflarestorage.com",
      "*.fedramp.r2.cloudflarestorage.com",
      "*.us.r2.cloudflarestorage.com",
    ]);
  });

  test("src/worker-manifest.ts has zero convex/*, _generated/*, or process.env dependencies", async () => {
    const source = await Bun.file(new URL("../src/worker-manifest.ts", import.meta.url)).text();
    const codeOnly = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(codeOnly).not.toContain('"convex/');
    expect(codeOnly).not.toContain("'convex/");
    expect(codeOnly).not.toContain("_generated");
    expect(codeOnly).not.toContain("process.env");
  });
});

describe("host allowlist and single-level R2 wildcard matching", () => {
  test("allows Cloudflare API, OAuth, and every supported R2 jurisdiction endpoint", () => {
    const allowedHosts = [
      new URL(CLOUDFLARE.api).hostname,
      new URL(CLOUDFLARE.auth).hostname,
      `${SAMPLE_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      `${SAMPLE_ACCOUNT_ID}.eu.r2.cloudflarestorage.com`,
      `${SAMPLE_ACCOUNT_ID}.fedramp.r2.cloudflarestorage.com`,
      `${SAMPLE_ACCOUNT_ID}.us.r2.cloudflarestorage.com`,
    ];
    for (const host of allowedHosts) {
      expect(isSafePublicHostname(host)).toBe(true);
      expect(isHostAllowedForCloudflareWorker(host)).toBe(true);
    }
  });

  test("enforces single-level R2 wildcards strictly and rejects non-fetched Cloudflare hosts", () => {
    expect(matchesAllowedHost("*.r2.cloudflarestorage.com", `${SAMPLE_ACCOUNT_ID}.r2.cloudflarestorage.com`)).toBe(true);
    expect(matchesAllowedHost("*.r2.cloudflarestorage.com", "r2.cloudflarestorage.com")).toBe(false);
    expect(matchesAllowedHost("*.r2.cloudflarestorage.com", `${SAMPLE_ACCOUNT_ID}.eu.r2.cloudflarestorage.com`)).toBe(false);
    expect(matchesAllowedHost("*.eu.r2.cloudflarestorage.com", `${SAMPLE_ACCOUNT_ID}.eu.r2.cloudflarestorage.com`)).toBe(true);
    expect(matchesAllowedHost("*.eu.r2.cloudflarestorage.com", "eu.r2.cloudflarestorage.com")).toBe(false);
    expect(matchesAllowedHost("*.fedramp.r2.cloudflarestorage.com", "fedramp.r2.cloudflarestorage.com")).toBe(false);
    expect(matchesAllowedHost("*.us.r2.cloudflarestorage.com", "us.r2.cloudflarestorage.com")).toBe(false);
    expect(matchesAllowedHost("*.eu.r2.cloudflarestorage.com", `bucket.${SAMPLE_ACCOUNT_ID}.eu.r2.cloudflarestorage.com`)).toBe(false);

    for (const deniedHost of [
      "r2.cloudflarestorage.com",
      `bucket.${SAMPLE_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      `bucket.${SAMPLE_ACCOUNT_ID}.eu.r2.cloudflarestorage.com`,
      `${SAMPLE_ACCOUNT_ID}.mars.r2.cloudflarestorage.com`,
      "acme.pages.dev",
      "preview.acme.pages.dev",
      "worker.acme.workers.dev",
      "developers.cloudflare.com",
      "sub.api.cloudflare.com",
      "sub.dash.cloudflare.com",
      "evil.example.com",
    ]) {
      expect(isHostAllowedForCloudflareWorker(deniedHost)).toBe(false);
    }
  });

  test("rejects malformed, wildcard-abusing, private, loopback, IP-literal, reserved-TLD, and non-lowercase host patterns", () => {
    const longLabel = `${"a".repeat(64)}.example.com`;
    const oversizedHost = `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.example.com`;
    for (const invalidPattern of [
      "",
      " ",
      "*",
      "*.com",
      "*.cloudflarestorage",
      "*.*.r2.cloudflarestorage.com",
      "a.*.r2.cloudflarestorage.com",
      "*-foo.r2.cloudflarestorage.com",
      "https://api.cloudflare.com",
      "api.cloudflare.com:443",
      "api.cloudflare.com/client/v4",
      "API.CLOUDFLARE.COM",
      "api.cloudflare.com\r\n",
      "127.0.0.1",
      "10.0.0.1",
      "169.254.169.254",
      "0x7f000001",
      "2130706433",
      "[::1]",
      "::1",
      "localhost",
      "api.localhost",
      "*.localhost",
      "cf.internal",
      "*.internal",
      "cf.local",
      "cf.lan",
      "cf.corp",
      "cf.arpa",
      "cf.home.arpa",
      "cf.localdomain",
      "cf.invalid",
      "cf.intranet",
      "singlelabel",
      ".api.cloudflare.com",
      "api.cloudflare.com.",
      "api..cloudflare.com",
      "-api.cloudflare.com",
      "api-.cloudflare.com",
      "api_v4.cloudflare.com",
      longLabel,
      oversizedHost,
    ]) {
      expect(isValidAllowedHost(invalidPattern)).toBe(false);
      expect(isSafePublicHostname(invalidPattern)).toBe(false);
      expect(isHostAllowedForCloudflareWorker(invalidPattern)).toBe(false);
    }
  });
});

describe("r2HostnameFor and cloudflareServiceUrlOf", () => {
  test("derives validated R2 hostnames for default and every supported jurisdiction", () => {
    expect(r2HostnameFor({ accountId: SAMPLE_ACCOUNT_ID, maybeJurisdiction: Option.none() })).toEqual(
      Option.some(`${SAMPLE_ACCOUNT_ID}.r2.cloudflarestorage.com`),
    );
    for (const jurisdiction of CLOUDFLARE_R2_JURISDICTIONS) {
      expect(r2HostnameFor({ accountId: SAMPLE_ACCOUNT_ID, maybeJurisdiction: Option.some(jurisdiction) })).toEqual(
        Option.some(`${SAMPLE_ACCOUNT_ID}.${jurisdiction}.r2.cloudflarestorage.com`),
      );
    }
    for (const invalidAccount of ["", "short", "g".repeat(32), SAMPLE_ACCOUNT_ID.toUpperCase(), `${SAMPLE_ACCOUNT_ID}.evil`]) {
      expect(r2HostnameFor({ accountId: invalidAccount, maybeJurisdiction: Option.none() })).toEqual(Option.none());
    }
  });

  test("cloudflareServiceUrlOf defaults when omitted and accepts valid HTTPS or loopback 127.0.0.1 URLs", () => {
    expect(cloudflareServiceUrlOf(Option.none(), CLOUDFLARE.api)).toEqual(Option.some(CLOUDFLARE.api));
    expect(cloudflareServiceUrlOf(Option.none(), CLOUDFLARE.auth)).toEqual(Option.some(CLOUDFLARE.auth));
    expect(cloudflareServiceUrlOf(Option.some("https://api.cloudflare.com/client/v4"), CLOUDFLARE.api)).toEqual(
      Option.some("https://api.cloudflare.com/client/v4"),
    );
    expect(cloudflareServiceUrlOf(Option.some("http://127.0.0.1:4100"), CLOUDFLARE.auth)).toEqual(Option.some("http://127.0.0.1:4100"));
    expect(cloudflareServiceUrlOf(Option.some("http://127.0.0.1:4100/client/v4"), CLOUDFLARE.api)).toEqual(Option.some("http://127.0.0.1:4100/client/v4"));
  });

  test("cloudflareServiceUrlOf rejects insecure non-loopback, credentialed, query/hash, whitespace, and malformed service URLs", () => {
    for (const invalidUrl of [
      "",
      "not-a-url",
      "http://api.cloudflare.com/client/v4",
      "http://localhost:4100",
      "http://127.0.0.1",
      "http://127.0.0.1:4100@evil.example",
      "https://user:pass@api.cloudflare.com/client/v4",
      "https://@api.cloudflare.com/client/v4",
      "https://api.cloudflare.com/client/v4?x=1",
      "https://api.cloudflare.com/client/v4#frag",
      " https://api.cloudflare.com/client/v4",
      "https://api.cloudflare.com/client/v4\n",
    ]) {
      expect(cloudflareServiceUrlOf(Option.some(invalidUrl), CLOUDFLARE.api)).toEqual(Option.none());
    }
  });
});
