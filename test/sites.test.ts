import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { convexTest, type TestConvex } from "convex-test";
import { Array as Arr, Effect, Option, Schema } from "effect";
import { defineConnector } from "jive-abstract-connector";
import { backendHostWithDeployments } from "jive-resource-provider-backend-host";
import { domainHost } from "jive-resource-provider-domain-host";
import { objectStore } from "jive-resource-provider-object-store";
import { staticSiteHost } from "jive-resource-provider-static-site-host";
import { pagesAssetHash } from "../src/component/cloudflare/blake3";
import { cloudflareSystem } from "../src/component/cloudflare/system";
import schema from "../src/component/schema";
import { FakeAccount, OAUTH_ACCESS } from "./fake-account";
import { connectedAs, connectionKey } from "./json";

/**
 * End-to-end tests of `static-site-host` on Cloudflare Pages: setup, CRUD, custom domains, production Direct Upload
 * (`publishedFiles`, `stageFiles`, `publish`, `publication`), and production-isolated PR previews (`stagePreviewFiles`,
 * `publishPreview`, `previewPublication`) under least-privilege `preview`-only grants.
 */

const SITE_SCOPES = ["account:read", "pages:write"];
const ADMIN = { holder: "deploy:jive-sh/docs", organization: "jive-sh" };
const PUBLISHER = { holder: "ci-main:jive-sh/docs", organization: "jive-sh" };
const PREVIEWER = { holder: "ci-job:repo-123", organization: "jive-sh" };
const NO_DOMAIN = Schema.encodeSync(Schema.Struct({ domain: Schema.OptionFromNullOr(Schema.String) }))({ domain: Option.none() });
const NO_REVISION = Schema.encodeSync(Schema.Struct({ revision: Schema.OptionFromNullOr(Schema.String) }))({ revision: Option.none() });
const NO_HEAD_SHA = Schema.encodeSync(Schema.Struct({ headSha: Schema.OptionFromNullOr(Schema.String) }))({ headSha: Option.none() });
const EXPECT_NO_HEAD = Schema.encodeSync(Schema.Struct({ expectedHeadSha: Schema.OptionFromNullOr(Schema.String) }))({ expectedHeadSha: Option.none() });

const gitBlobSha1 = (content: string): string => {
  const bytes = new TextEncoder().encode(content);
  return new Bun.CryptoHasher("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
};
const base64Of = (content: string): string => Buffer.from(content, "utf8").toString("base64");

const Published = Schema.Struct({ status: Schema.Literal("published"), revision: Schema.String });
const PublishedPreview = Schema.Struct({ status: Schema.Literal("published"), revision: Schema.String, url: Schema.String });
const Staged = Schema.Struct({
  status: Schema.Literal("staged"),
  files: Schema.Array(Schema.Struct({ path: Schema.String, sha: Schema.String })),
});

let fake: FakeAccount;
let t: TestConvex<typeof schema>;
let connection: string;

const run = async (name: string, args: Readonly<Record<string, unknown>>): Promise<unknown> => t.action(makeFunctionReference<"action">(name), args);

const allow = (
  holder: string,
  grants: ReadonlyArray<{ readonly instance: string; readonly permission: string; readonly maybeImmutableId: Option.Option<string> }>,
) =>
  t.mutation(makeFunctionReference<"mutation">("connection:allow"), {
    connection,
    organization: "jive-sh",
    holder,
    grants: grants.map(({ instance, permission, maybeImmutableId }) => ({
      resourceType: "site",
      instance,
      permission,
      ...Option.match(maybeImmutableId, { onNone: () => ({}), onSome: (immutableId) => ({ immutableId }) }),
    })),
  });

beforeEach(async () => {
  fake = new FakeAccount();
  fake.maybeGrantedScope = Option.some(SITE_SCOPES.join(" "));
  process.env["CONNECTION_KEY"] = connectionKey(11);
  const endpoint = fake.address;
  const system = cloudflareSystem({
    addresses: () => ({ api: endpoint, auth: endpoint, maybeR2: Option.none() }),
    signingCredentialFor: function* () {
      return yield* Effect.die("no R2 call in site tests");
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
    "/convex/sites.ts": async () => connector.resourceType("site"),
    "/convex/siteState.ts": () => import("../src/component/siteState"),
  });
  connection = connectedAs(
    await run("connection:connect", {
      organization: "jive-sh",
      reach: ["*"],
      blob: JSON.stringify({ deviceCode: "fake-code" }),
      requested: [{ provider: "static-site-host", resourceType: "site" }],
    }),
  ).connection;
});

afterEach(async () => {
  await fake.stop();
  delete process.env["CONNECTION_KEY"];
});

describe("site lifecycle and setup", () => {
  test("setup idempotently ensures a Cloudflare Pages project and manages custom domains", async () => {
    await allow(ADMIN.holder, [{ instance: "jive-sh/docs", permission: "administer", maybeImmutableId: Option.none() }]);
    const repository = { provider: "git-host", resourceType: "repository", id: "jive-sh/docs" };

    const first = await run("sites:setup", { connection, caller: ADMIN, id: "jive-sh/docs", repository, domain: "docs.jive.sh" });
    expect(first).toEqual({
      status: "ready",
      resource: { id: "jive-sh/docs", url: "https://docs.jive.sh", domain: "docs.jive.sh", ...NO_REVISION },
    });
    expect(fake.pagesProjects.map((project) => project.name)).toEqual(["jive-sh-docs"]);

    // Omitting domain leaves existing custom domain unchanged.
    const unchanged = await run("sites:setup", { connection, caller: ADMIN, id: "jive-sh/docs", repository });
    expect(unchanged).toEqual(first);
    expect(fake.pagesProjects).toHaveLength(1);

    // Passing domain: null clears the custom domain and falls back to *.pages.dev.
    const cleared = await run("sites:setup", { connection, caller: ADMIN, id: "jive-sh/docs", repository, ...NO_DOMAIN });
    expect(cleared).toEqual({
      status: "ready",
      resource: { id: "jive-sh/docs", url: "https://jive-sh-docs.pages.dev", ...NO_DOMAIN, ...NO_REVISION },
    });

    // Mismatched repository ref is refused.
    expect(
      await run("sites:setup", {
        connection,
        caller: ADMIN,
        id: "jive-sh/docs",
        repository: { provider: "git-host", resourceType: "repository", id: "jive-sh/other" },
      }),
    ).toMatchObject({ status: "refused" });
  });

  test("create, get, list, update, and remove manage Cloudflare Pages projects including names with dots", async () => {
    await allow(ADMIN.holder, [{ instance: "*", permission: "administer", maybeImmutableId: Option.none() }]);
    await allow(PUBLISHER.holder, [{ instance: "*", permission: "publish", maybeImmutableId: Option.none() }]);

    const created = await run("sites:create", {
      connection,
      caller: ADMIN,
      spec: { repository: { owner: "jive-sh", name: "docs.site" }, domain: "docs.example.org" },
    });
    expect(created).toEqual({
      status: "ready",
      resource: { id: "jive-sh/docs.site", url: "https://docs.example.org", domain: "docs.example.org", ...NO_REVISION },
    });
    const project = Option.getOrThrow(Arr.head(fake.pagesProjects));
    expect(project.name).toMatch(/^jive-sh-docs-site-[0-9a-f]{8}$/);

    expect(await run("sites:get", { connection, caller: PUBLISHER, id: "Jive-Sh/Docs.Site" })).toEqual({
      status: "found",
      resource: { id: "jive-sh/docs.site", url: "https://docs.example.org", domain: "docs.example.org", ...NO_REVISION },
    });

    expect(await run("sites:list", { connection, caller: ADMIN, parent: { owner: "jive-sh" } })).toEqual({
      status: "listed",
      resources: [{ id: "jive-sh/docs.site", url: "https://docs.example.org", domain: "docs.example.org", ...NO_REVISION }],
    });

    expect(await run("sites:update", { connection, caller: ADMIN, id: "jive-sh/docs.site", changes: { domain: "v2.example.org" } })).toEqual({
      status: "ready",
      resource: { id: "jive-sh/docs.site", url: "https://v2.example.org", domain: "v2.example.org", ...NO_REVISION },
    });

    expect(await run("sites:remove", { connection, caller: ADMIN, id: "jive-sh/docs.site" })).toEqual({ status: "removed" });
    expect(fake.pagesProjects).toEqual([]);
    expect(await run("sites:get", { connection, caller: PUBLISHER, id: "jive-sh/docs.site" })).toEqual({ status: "missing" });
  });

  test("respects pinned Cloudflare Pages project immutableIds", async () => {
    await allow(ADMIN.holder, [{ instance: "jive-sh/docs", permission: "administer", maybeImmutableId: Option.none() }]);
    await run("sites:create", { connection, caller: ADMIN, spec: { repository: { owner: "jive-sh", name: "docs" } } });
    const project = Option.getOrThrow(Arr.head(fake.pagesProjects));

    await allow(PUBLISHER.holder, [{ instance: "jive-sh/docs", permission: "publish", maybeImmutableId: Option.some("ffffffffffffffffffffffffffffffff") }]);
    expect(await run("sites:get", { connection, caller: PUBLISHER, id: "jive-sh/docs" })).toEqual({ status: "missing" });

    await allow(PUBLISHER.holder, [{ instance: "jive-sh/docs", permission: "publish", maybeImmutableId: Option.some(project.id) }]);
    expect(await run("sites:get", { connection, caller: PUBLISHER, id: "jive-sh/docs" })).toMatchObject({ status: "found" });
  });
});

describe("production publishing via Direct Upload", () => {
  test("stages assets with BLAKE3 deduplication, publishes production with optimistic concurrency, and polls status", async () => {
    await allow(ADMIN.holder, [{ instance: "jive-sh/docs", permission: "administer", maybeImmutableId: Option.none() }]);
    await allow(PUBLISHER.holder, [{ instance: "jive-sh/docs", permission: "publish", maybeImmutableId: Option.none() }]);
    await run("sites:create", { connection, caller: ADMIN, spec: { repository: { owner: "jive-sh", name: "docs" }, domain: "docs.jive.sh" } });

    expect(await run("sites:publishedFiles", { connection, caller: PUBLISHER, id: "jive-sh/docs" })).toEqual({
      status: "found",
      ...NO_HEAD_SHA,
      files: [],
    });

    const indexHtml = "<!doctype html><h1>Jive Docs</h1>";
    const appCss = "body { color: #111; }";
    const staged = Schema.decodeUnknownSync(Staged)(
      await run("sites:stageFiles", {
        connection,
        caller: PUBLISHER,
        id: "jive-sh/docs",
        files: [
          { path: "index.html", contentBase64: base64Of(indexHtml) },
          { path: "assets/app.css", contentBase64: base64Of(appCss) },
        ],
      }),
    );
    expect(staged.files).toEqual([
      { path: "index.html", sha: gitBlobSha1(indexHtml) },
      { path: "assets/app.css", sha: gitBlobSha1(appCss) },
    ]);
    expect(fake.pagesUploadCalls).toEqual([
      [
        { key: pagesAssetHash(base64Of(indexHtml), "index.html"), contentType: "text/html; charset=utf-8" },
        { key: pagesAssetHash(base64Of(appCss), "assets/app.css"), contentType: "text/css; charset=utf-8" },
      ],
    ]);

    // Re-staging identical content skips uploading because check-missing reports it present.
    await run("sites:stageFiles", {
      connection,
      caller: PUBLISHER,
      id: "jive-sh/docs",
      files: [{ path: "index.html", contentBase64: base64Of(indexHtml) }],
    });
    expect(fake.pagesUploadCalls).toHaveLength(1);

    fake.defaultPagesStage = { name: "deploy", status: "active" };
    const first = Schema.decodeUnknownSync(Published)(
      await run("sites:publish", {
        connection,
        caller: PUBLISHER,
        id: "jive-sh/docs",
        files: staged.files,
        message: "Initial docs release",
        ...EXPECT_NO_HEAD,
      }),
    );
    const deployment = Option.getOrThrow(Arr.head(fake.pagesDeployments));
    expect(deployment.environment).toBe("production");
    expect(deployment.branch).toBe("main");
    expect(deployment.commitMessage).toBe("Initial docs release");
    expect(deployment.manifest).toEqual({
      "/index.html": pagesAssetHash(base64Of(indexHtml), "index.html"),
      "/assets/app.css": pagesAssetHash(base64Of(appCss), "assets/app.css"),
    });

    // Status transitions: building -> served -> failed.
    expect(await run("sites:publication", { connection, caller: PUBLISHER, id: "jive-sh/docs", revision: first.revision })).toEqual({
      status: "building",
    });
    deployment.latestStage = { name: "deploy", status: "success" };
    expect(await run("sites:publication", { connection, caller: PUBLISHER, id: "jive-sh/docs", revision: first.revision })).toEqual({
      status: "served",
    });
    deployment.latestStage = { name: "deploy", status: "failure" };
    expect(await run("sites:publication", { connection, caller: PUBLISHER, id: "jive-sh/docs", revision: first.revision })).toMatchObject({
      status: "failed",
    });

    // publishedFiles now reflects the published revision and files.
    expect(await run("sites:publishedFiles", { connection, caller: PUBLISHER, id: "jive-sh/docs" })).toEqual({
      status: "found",
      headSha: first.revision,
      files: staged.files,
    });

    // Stale expectedHeadSha is refused so concurrent deploys never overwrite each other.
    expect(
      await run("sites:publish", {
        connection,
        caller: PUBLISHER,
        id: "jive-sh/docs",
        files: staged.files,
        message: "Stale deploy",
        ...EXPECT_NO_HEAD,
      }),
    ).toMatchObject({ status: "refused" });
    expect(fake.pagesDeployments).toHaveLength(1);

    // Unstaged blob SHA is refused before calling Cloudflare deployments.
    expect(
      await run("sites:publish", {
        connection,
        caller: PUBLISHER,
        id: "jive-sh/docs",
        files: [{ path: "missing.html", sha: gitBlobSha1("never staged") }],
        message: "Unstaged",
        expectedHeadSha: first.revision,
      }),
    ).toMatchObject({ status: "refused" });
    expect(fake.pagesDeployments).toHaveLength(1);
  });
});

describe("isolated PR preview deployments under preview-only permission", () => {
  test("a caller with only preview permission can publish isolated previews and can never touch production", async () => {
    await allow(ADMIN.holder, [{ instance: "jive-sh/docs", permission: "administer", maybeImmutableId: Option.none() }]);
    await allow(PUBLISHER.holder, [{ instance: "jive-sh/docs", permission: "publish", maybeImmutableId: Option.none() }]);
    await allow(PREVIEWER.holder, [{ instance: "jive-sh/docs", permission: "preview", maybeImmutableId: Option.none() }]);

    await run("sites:create", { connection, caller: ADMIN, spec: { repository: { owner: "jive-sh", name: "docs" }, domain: "docs.jive.sh" } });

    // Publish production first.
    const prodHtml = "<h1>Production v1</h1>";
    const prodStaged = Schema.decodeUnknownSync(Staged)(
      await run("sites:stageFiles", {
        connection,
        caller: PUBLISHER,
        id: "jive-sh/docs",
        files: [{ path: "index.html", contentBase64: base64Of(prodHtml) }],
      }),
    );
    const prod = Schema.decodeUnknownSync(Published)(
      await run("sites:publish", {
        connection,
        caller: PUBLISHER,
        id: "jive-sh/docs",
        files: prodStaged.files,
        message: "Prod v1",
        ...EXPECT_NO_HEAD,
      }),
    );

    // Preview-only caller is refused on every production & admin operation by the grant gate.
    const deniedCalls: ReadonlyArray<readonly [string, Readonly<Record<string, unknown>>]> = [
      ["sites:get", { id: "jive-sh/docs" }],
      ["sites:publishedFiles", { id: "jive-sh/docs" }],
      ["sites:stageFiles", { id: "jive-sh/docs", files: [] }],
      ["sites:publish", { id: "jive-sh/docs", files: prodStaged.files, message: "Hijack prod" }],
      ["sites:publication", { id: "jive-sh/docs", revision: prod.revision }],
      ["sites:update", { id: "jive-sh/docs", changes: { domain: "evil.example.com" } }],
      ["sites:remove", { id: "jive-sh/docs" }],
      ["sites:setup", { id: "jive-sh/docs", repository: { provider: "git-host", resourceType: "repository", id: "jive-sh/docs" } }],
    ];
    for (const [fn, args] of deniedCalls) {
      expect(await run(fn, { connection, caller: PREVIEWER, ...args })).toMatchObject({ status: "refused" });
    }

    // Preview-only caller stages and publishes an isolated PR preview.
    const prHtml = "<h1>PR #42 Preview</h1>";
    const prStaged = Schema.decodeUnknownSync(Staged)(
      await run("sites:stagePreviewFiles", {
        connection,
        caller: PREVIEWER,
        id: "jive-sh/docs",
        files: [{ path: "index.html", contentBase64: base64Of(prHtml) }],
      }),
    );
    expect(prStaged.files).toEqual([{ path: "index.html", sha: gitBlobSha1(prHtml) }]);

    // Attempting to target the production branch via publishPreview is refused!
    for (const badBranch of ["main", "MAIN", "", "  pr-42  "]) {
      expect(
        await run("sites:publishPreview", {
          connection,
          caller: PREVIEWER,
          id: "jive-sh/docs",
          branch: badBranch,
          files: prStaged.files,
          message: "Attempt production branch",
        }),
      ).toMatchObject({ status: "refused" });
    }

    fake.defaultPagesStage = { name: "deploy", status: "active" };
    const preview = Schema.decodeUnknownSync(PublishedPreview)(
      await run("sites:publishPreview", {
        connection,
        caller: PREVIEWER,
        id: "jive-sh/docs",
        branch: "pr-42",
        files: prStaged.files,
        message: "Preview for PR #42",
      }),
    );
    expect(preview.url).toMatch(/^https:\/\/[0-9a-f]{8}\.jive-sh-docs\.pages\.dev$/);
    expect(JSON.stringify(preview)).not.toContain(OAUTH_ACCESS);
    expect(JSON.stringify(preview)).not.toContain(fake.pagesUploadJwt);

    // Production site, publishedFiles, and custom domain are completely untouched!
    expect(await run("sites:get", { connection, caller: PUBLISHER, id: "jive-sh/docs" })).toEqual({
      status: "found",
      resource: { id: "jive-sh/docs", url: "https://docs.jive.sh", domain: "docs.jive.sh", revision: prod.revision },
    });
    expect(await run("sites:publishedFiles", { connection, caller: PUBLISHER, id: "jive-sh/docs" })).toEqual({
      status: "found",
      headSha: prod.revision,
      files: prodStaged.files,
    });

    // previewPublication polls the preview deployment and returns missing for a production revision!
    expect(await run("sites:previewPublication", { connection, caller: PREVIEWER, id: "jive-sh/docs", revision: preview.revision })).toEqual({
      status: "building",
    });
    const previewDeployment = Option.getOrThrow(Arr.findFirst(fake.pagesDeployments, ({ id }) => id === preview.revision));
    previewDeployment.latestStage = { name: "deploy", status: "success" };
    expect(await run("sites:previewPublication", { connection, caller: PREVIEWER, id: "jive-sh/docs", revision: preview.revision })).toEqual({
      status: "served",
    });
    expect(await run("sites:previewPublication", { connection, caller: PREVIEWER, id: "jive-sh/docs", revision: prod.revision })).toEqual({
      status: "missing",
    });

    // Unsafe paths and unstaged blobs are refused.
    expect(
      await run("sites:stagePreviewFiles", {
        connection,
        caller: PREVIEWER,
        id: "jive-sh/docs",
        files: [{ path: "../escape.html", contentBase64: base64Of("nope") }],
      }),
    ).toMatchObject({ status: "refused" });
    expect(
      await run("sites:publishPreview", {
        connection,
        caller: PREVIEWER,
        id: "jive-sh/docs",
        branch: "pr-42",
        files: [{ path: "other.html", sha: gitBlobSha1("not staged") }],
        message: "Missing blob",
      }),
    ).toMatchObject({ status: "refused" });
  });
});

describe("idempotent auto-provisioning on deploy", () => {
  test("a fresh first preview deploy auto-provisions the Pages project without administer or domain changes", async () => {
    await allow(ADMIN.holder, [{ instance: "*", permission: "administer", maybeImmutableId: Option.none() }]);
    await allow(PREVIEWER.holder, [{ instance: "jive-sh/docs.site", permission: "preview", maybeImmutableId: Option.none() }]);

    expect(fake.pagesProjects).toEqual([]);

    // Refusing production branch on a missing site must not create a project as a side effect.
    expect(
      await run("sites:publishPreview", {
        connection,
        caller: PREVIEWER,
        id: "jive-sh/docs.site",
        branch: "main",
        files: [],
        message: "Attempt main on missing site",
      }),
    ).toMatchObject({ status: "refused" });
    expect(fake.pagesCreateCalls).toEqual([]);
    expect(fake.pagesProjects).toEqual([]);

    // First stagePreviewFiles creates the project idempotently with domainChange = Leave.
    const prHtml = "<h1>First PR preview before any setup</h1>";
    const staged = Schema.decodeUnknownSync(Staged)(
      await run("sites:stagePreviewFiles", {
        connection,
        caller: PREVIEWER,
        id: "jive-sh/docs.site",
        files: [{ path: "index.html", contentBase64: base64Of(prHtml) }],
      }),
    );
    expect(staged.files).toEqual([{ path: "index.html", sha: gitBlobSha1(prHtml) }]);
    expect(fake.pagesProjects).toHaveLength(1);
    expect(fake.pagesCreateCalls).toHaveLength(1);
    expect(fake.pagesDomainCalls).toEqual([]);

    // publishPreview reuses the auto-provisioned project without recreating it or touching domains.
    const preview = Schema.decodeUnknownSync(PublishedPreview)(
      await run("sites:publishPreview", {
        connection,
        caller: PREVIEWER,
        id: "jive-sh/docs.site",
        branch: "pr-7",
        files: staged.files,
        message: "First PR #7 preview",
      }),
    );
    const project = Option.getOrThrow(Arr.head(fake.pagesProjects));
    expect(preview.url).toMatch(new RegExp(`^https://[0-9a-f]{8}\\.${project.name}\\.pages\\.dev$`));
    expect(fake.pagesCreateCalls).toHaveLength(1);
    expect(fake.pagesDomainCalls).toEqual([]);
    expect(project.domains).toEqual([project.subdomain]);
    expect(project.maybeCanonicalDeploymentId).toEqual(Option.none());

    // The recorded mapping lets list discover the auto-provisioned dotted repo immediately.
    expect(await run("sites:list", { connection, caller: ADMIN, parent: { owner: "jive-sh" } })).toEqual({
      status: "listed",
      resources: [{ id: "jive-sh/docs.site", url: `https://${project.subdomain}`, ...NO_DOMAIN, ...NO_REVISION }],
    });

    // Direct publishPreview with an empty manifest also auto-provisions when missing.
    await allow(PREVIEWER.holder, [{ instance: "*", permission: "preview", maybeImmutableId: Option.none() }]);
    const emptyPreview = Schema.decodeUnknownSync(PublishedPreview)(
      await run("sites:publishPreview", {
        connection,
        caller: PREVIEWER,
        id: "jive-sh/brand-new",
        branch: "pr-1",
        files: [],
        message: "Empty preview",
      }),
    );
    expect(emptyPreview.url).toMatch(/^https:\/\/[0-9a-f]{8}\.jive-sh-brand-new\.pages\.dev$/);
    expect(fake.pagesDomainCalls).toEqual([]);
  });

  test("fresh first production operations auto-provision idempotently and never alter custom domains", async () => {
    await allow(ADMIN.holder, [{ instance: "*", permission: "administer", maybeImmutableId: Option.none() }]);
    await allow(PUBLISHER.holder, [{ instance: "*", permission: "publish", maybeImmutableId: Option.none() }]);
    await allow(PREVIEWER.holder, [{ instance: "*", permission: "preview", maybeImmutableId: Option.none() }]);

    // Stale non-null expectedHeadSha on a missing site refuses before creating any project.
    expect(
      await run("sites:publish", {
        connection,
        caller: PUBLISHER,
        id: "jive-sh/docs",
        files: [],
        message: "Stale first deploy",
        expectedHeadSha: "00000000000000000000000000000001",
      }),
    ).toMatchObject({ status: "refused" });
    expect(fake.pagesCreateCalls).toEqual([]);

    // First publishedFiles auto-provisions the project and reports an empty site.
    expect(await run("sites:publishedFiles", { connection, caller: PUBLISHER, id: "jive-sh/docs" })).toEqual({
      status: "found",
      ...NO_HEAD_SHA,
      files: [],
    });
    expect(fake.pagesCreateCalls).toEqual(["jive-sh-docs"]);
    expect(fake.pagesDomainCalls).toEqual([]);

    // stageFiles and publish reuse the auto-provisioned project without recreating it.
    const indexHtml = "<h1>First prod deploy</h1>";
    const staged = Schema.decodeUnknownSync(Staged)(
      await run("sites:stageFiles", {
        connection,
        caller: PUBLISHER,
        id: "jive-sh/docs",
        files: [{ path: "index.html", contentBase64: base64Of(indexHtml) }],
      }),
    );
    const published = Schema.decodeUnknownSync(Published)(
      await run("sites:publish", {
        connection,
        caller: PUBLISHER,
        id: "jive-sh/docs",
        files: staged.files,
        message: "Initial release",
        ...EXPECT_NO_HEAD,
      }),
    );
    expect(fake.pagesCreateCalls).toEqual(["jive-sh-docs"]);
    expect(fake.pagesDomainCalls).toEqual([]);

    // Direct stageFiles and direct publish each auto-provision when called on a fresh site.
    await run("sites:stageFiles", {
      connection,
      caller: PUBLISHER,
      id: "jive-sh/stage-first",
      files: [{ path: "index.html", contentBase64: base64Of("<h1>Stage first</h1>") }],
    });
    expect(fake.pagesProjects.map(({ name }) => name)).toContain("jive-sh-stage-first");

    const directPublish = Schema.decodeUnknownSync(Published)(
      await run("sites:publish", {
        connection,
        caller: PUBLISHER,
        id: "jive-sh/publish-first",
        files: [],
        message: "Direct empty publish",
        ...EXPECT_NO_HEAD,
      }),
    );
    expect(directPublish.revision).not.toBe("");
    expect(fake.pagesProjects.map(({ name }) => name)).toContain("jive-sh-publish-first");
    expect(fake.pagesDomainCalls).toEqual([]);

    // Binding a custom domain later via setup works on the auto-provisioned project, and deploys leave it untouched.
    const repository = { provider: "git-host", resourceType: "repository", id: "jive-sh/docs" };
    expect(await run("sites:setup", { connection, caller: ADMIN, id: "jive-sh/docs", repository, domain: "docs.jive.sh" })).toEqual({
      status: "ready",
      resource: { id: "jive-sh/docs", url: "https://docs.jive.sh", domain: "docs.jive.sh", revision: published.revision },
    });
    const domainCallsAfterSetup = fake.pagesDomainCalls.length;
    await run("sites:publishedFiles", { connection, caller: PUBLISHER, id: "jive-sh/docs" });
    await run("sites:stagePreviewFiles", {
      connection,
      caller: PREVIEWER,
      id: "jive-sh/docs",
      files: [{ path: "index.html", contentBase64: base64Of("<h1>PR after domain</h1>") }],
    });
    expect(fake.pagesDomainCalls).toHaveLength(domainCallsAfterSetup);
    expect(await run("sites:get", { connection, caller: PUBLISHER, id: "jive-sh/docs" })).toEqual({
      status: "found",
      resource: { id: "jive-sh/docs", url: "https://docs.jive.sh", domain: "docs.jive.sh", revision: published.revision },
    });
  });

  test("recovers idempotently when a concurrent first deploy creates the Pages project first (HTTP 409)", async () => {
    await allow(PREVIEWER.holder, [{ instance: "jive-sh/docs", permission: "preview", maybeImmutableId: Option.none() }]);
    fake.beforeCreatePagesProject = (name) => {
      fake.pagesProjects.push({
        id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        name,
        subdomain: `${name}.pages.dev`,
        productionBranch: "main",
        domains: [`${name}.pages.dev`],
        maybeCanonicalDeploymentId: Option.none(),
      });
    };

    const html = "<h1>Concurrent first deploy</h1>";
    const staged = Schema.decodeUnknownSync(Staged)(
      await run("sites:stagePreviewFiles", {
        connection,
        caller: PREVIEWER,
        id: "jive-sh/docs",
        files: [{ path: "index.html", contentBase64: base64Of(html) }],
      }),
    );
    expect(staged.files).toEqual([{ path: "index.html", sha: gitBlobSha1(html) }]);
    expect(fake.pagesProjects).toHaveLength(1);
    expect(fake.pagesCreateCalls).toEqual(["jive-sh-docs"]);
  });

  test("enforces maybeImmutableIds pin refusal on deploy operations for both missing and mismatched projects", async () => {
    await allow(ADMIN.holder, [{ instance: "jive-sh/docs", permission: "administer", maybeImmutableId: Option.none() }]);
    await allow(PUBLISHER.holder, [{ instance: "jive-sh/docs", permission: "publish", maybeImmutableId: Option.some("11111111111111111111111111111111") }]);
    await allow(PREVIEWER.holder, [{ instance: "jive-sh/docs", permission: "preview", maybeImmutableId: Option.some("11111111111111111111111111111111") }]);

    // Pinned grant targeting a missing project refuses before any POST /pages/projects.
    const html = "<h1>Pinned</h1>";
    const file = { path: "index.html", contentBase64: base64Of(html) };
    const manifestFile = { path: "index.html", sha: gitBlobSha1(html) };
    expect(await run("sites:publishedFiles", { connection, caller: PUBLISHER, id: "jive-sh/docs" })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("pins a Cloudflare Pages project id"),
    });
    expect(await run("sites:stageFiles", { connection, caller: PUBLISHER, id: "jive-sh/docs", files: [file] })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("pins a Cloudflare Pages project id"),
    });
    expect(
      await run("sites:publish", {
        connection,
        caller: PUBLISHER,
        id: "jive-sh/docs",
        files: [manifestFile],
        message: "Pinned",
      }),
    ).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("pins a Cloudflare Pages project id"),
    });
    expect(await run("sites:stagePreviewFiles", { connection, caller: PREVIEWER, id: "jive-sh/docs", files: [file] })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("pins a Cloudflare Pages project id"),
    });
    expect(
      await run("sites:publishPreview", {
        connection,
        caller: PREVIEWER,
        id: "jive-sh/docs",
        branch: "pr-9",
        files: [manifestFile],
        message: "Pinned",
      }),
    ).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("pins a Cloudflare Pages project id"),
    });
    expect(fake.pagesCreateCalls).toEqual([]);
    expect(fake.pagesProjects).toEqual([]);

    // Now create the project; pinned grants with a different project ID are still refused with zero writes.
    await run("sites:create", { connection, caller: ADMIN, spec: { repository: { owner: "jive-sh", name: "docs" } } });
    const project = Option.getOrThrow(Arr.head(fake.pagesProjects));
    expect(project.id).not.toBe("11111111111111111111111111111111");

    expect(await run("sites:publishedFiles", { connection, caller: PUBLISHER, id: "jive-sh/docs" })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("isn't one of them"),
    });
    expect(await run("sites:stageFiles", { connection, caller: PUBLISHER, id: "jive-sh/docs", files: [file] })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("isn't one of them"),
    });
    expect(
      await run("sites:publish", {
        connection,
        caller: PUBLISHER,
        id: "jive-sh/docs",
        files: [manifestFile],
        message: "Mismatched pin",
      }),
    ).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("isn't one of them"),
    });
    expect(await run("sites:stagePreviewFiles", { connection, caller: PREVIEWER, id: "jive-sh/docs", files: [file] })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("isn't one of them"),
    });
    expect(
      await run("sites:publishPreview", {
        connection,
        caller: PREVIEWER,
        id: "jive-sh/docs",
        branch: "pr-9",
        files: [manifestFile],
        message: "Mismatched pin",
      }),
    ).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("isn't one of them"),
    });
    expect(fake.pagesUploadCalls).toEqual([]);
    expect(fake.pagesDeployments).toEqual([]);

    // Pinning the actual project ID allows both publish and preview operations.
    await allow(PUBLISHER.holder, [{ instance: "jive-sh/docs", permission: "publish", maybeImmutableId: Option.some(project.id) }]);
    await allow(PREVIEWER.holder, [{ instance: "jive-sh/docs", permission: "preview", maybeImmutableId: Option.some(project.id) }]);
    expect(await run("sites:publishedFiles", { connection, caller: PUBLISHER, id: "jive-sh/docs" })).toEqual({
      status: "found",
      ...NO_HEAD_SHA,
      files: [],
    });
    const stagedRaw = await run("sites:stagePreviewFiles", { connection, caller: PREVIEWER, id: "jive-sh/docs", files: [file] });
    const staged = Schema.decodeUnknownSync(Staged)(stagedRaw);
    expect(
      await run("sites:publishPreview", {
        connection,
        caller: PREVIEWER,
        id: "jive-sh/docs",
        branch: "pr-9",
        files: staged.files,
        message: "Matching pin",
      }),
    ).toMatchObject({ status: "published" });
  });
});

describe("Cloudflare Pages Direct Upload envelopes", () => {
  test("accepts null result_info, null result, null errors, and omitted errors on check-missing, upload, and upsert-hashes", async () => {
    await allow(PREVIEWER.holder, [{ instance: "jive-sh/docs", permission: "preview", maybeImmutableId: Option.none() }]);
    fake.pagesDirectUploadEnvelopeMode = "minimal";

    const html = "<h1>Minimal envelopes</h1>";
    const first = Schema.decodeUnknownSync(Staged)(
      await run("sites:stagePreviewFiles", {
        connection,
        caller: PREVIEWER,
        id: "jive-sh/docs",
        files: [{ path: "index.html", contentBase64: base64Of(html) }],
      }),
    );
    expect(first.files).toEqual([{ path: "index.html", sha: gitBlobSha1(html) }]);
    expect(fake.pagesUploadCalls).toHaveLength(1);
    expect(fake.pagesUpsertCalls).toHaveLength(1);

    // Re-staging hits check-missing returning {"result":null,"success":true,"errors":null,"messages":[],"result_info":null}.
    const second = Schema.decodeUnknownSync(Staged)(
      await run("sites:stagePreviewFiles", {
        connection,
        caller: PREVIEWER,
        id: "jive-sh/docs",
        files: [{ path: "index.html", contentBase64: base64Of(html) }],
      }),
    );
    expect(second.files).toEqual(first.files);
    expect(fake.pagesUploadCalls).toHaveLength(1);
  });

  test("surfaces schema mismatch details when Cloudflare returns an unexpected envelope shape", async () => {
    await allow(PREVIEWER.holder, [{ instance: "jive-sh/docs", permission: "preview", maybeImmutableId: Option.none() }]);
    fake.maybePagesCheckMissingBody = Option.some('{"result":123,"success":true,"errors":[],"result_info":null}');

    expect(
      await run("sites:stagePreviewFiles", {
        connection,
        caller: PREVIEWER,
        id: "jive-sh/docs",
        files: [{ path: "index.html", contentBase64: base64Of("<h1>Bad shape</h1>") }],
      }),
    ).toMatchObject({
      status: "refused",
      reason: expect.stringMatching(/isn't in the shape its API documents \(.*result.*\)/),
    });
  });
});
