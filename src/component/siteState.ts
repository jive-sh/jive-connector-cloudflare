import { makeFunctionReference } from "convex/server";
import { v, type Infer } from "convex/values";
import { Option } from "effect";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";

/**
 * Internal state for Cloudflare Pages sites managed by this connector (schema.ts: `siteProjects`,
 * `sitePublishedFiles`, `siteAssets`). Internal only: installing apps cannot read or write these tables directly.
 */

const siteKeyArgs = v.object({ connection: v.string(), site: v.string() });
const connectionArgs = v.object({ connection: v.string() });
const recordProjectArgs = v.object({ connection: v.string(), site: v.string(), projectName: v.string() });
const projectEntry = v.object({ site: v.string(), projectName: v.string() });
const siteFileEntry = v.object({ path: v.string(), sha: v.string() });
const stagedAssetEntry = v.object({ path: v.string(), sha: v.string(), assetHash: v.string() });
const recordStagedAssetsArgs = v.object({
  connection: v.string(),
  site: v.string(),
  files: v.array(stagedAssetEntry),
  now: v.number(),
});
const lookupAssetsArgs = v.object({
  connection: v.string(),
  site: v.string(),
  files: v.array(siteFileEntry),
});
const publishedStateResult = v.object({
  headSha: v.optional(v.string()),
  files: v.array(siteFileEntry),
});
const recordPublicationArgs = v.object({
  connection: v.string(),
  site: v.string(),
  projectName: v.string(),
  headSha: v.string(),
  files: v.array(siteFileEntry),
});

export type SiteProjectEntry = Infer<typeof projectEntry>;
export type StagedAssetEntry = Infer<typeof stagedAssetEntry>;
export type PublishedState = Infer<typeof publishedStateResult>;

const MOST_PROJECTS = 4096;
const MOST_PUBLISHED_FILES = 5001;
const DELETE_BATCH = 500;

/** How the Cloudflare system code calls these internal Convex functions from inside the component. */
export const SITE_STATE = {
  recordProject: makeFunctionReference<"mutation", Infer<typeof recordProjectArgs>>("siteState:recordProject"),
  projectsForConnection: makeFunctionReference<"query", Infer<typeof connectionArgs>, ReadonlyArray<SiteProjectEntry>>("siteState:projectsForConnection"),
  recordStagedAssets: makeFunctionReference<"mutation", Infer<typeof recordStagedAssetsArgs>>("siteState:recordStagedAssets"),
  lookupAssets: makeFunctionReference<"query", Infer<typeof lookupAssetsArgs>, ReadonlyArray<StagedAssetEntry>>("siteState:lookupAssets"),
  publishedState: makeFunctionReference<"query", Infer<typeof siteKeyArgs>, PublishedState>("siteState:publishedState"),
  recordPublication: makeFunctionReference<"mutation", Infer<typeof recordPublicationArgs>>("siteState:recordPublication"),
  clearSite: makeFunctionReference<"mutation", Infer<typeof siteKeyArgs>>("siteState:clearSite"),
};

const projectRowOf = async (ctx: QueryCtx | MutationCtx, args: Infer<typeof siteKeyArgs>) =>
  Option.fromNullOr(
    await ctx.db
      .query("siteProjects")
      .withIndex("by_connection_and_site", (q) => q.eq("connection", args.connection).eq("site", args.site))
      .unique(),
  );

/** Records or updates the Cloudflare Pages project name mapped to a site. */
export const recordProject = internalMutation({
  args: recordProjectArgs.fields,
  returns: v.null(),
  handler: async (ctx, { connection, site, projectName }) => {
    const maybeRow = await projectRowOf(ctx, { connection, site });
    if (Option.isNone(maybeRow)) {
      await ctx.db.insert("siteProjects", { connection, site, projectName });
      return;
    }
    if (maybeRow.value.projectName !== projectName) {
      await ctx.db.patch(maybeRow.value._id, { projectName });
    }
  },
});

/** Lists the known site-to-project mappings for a connection. */
export const projectsForConnection = internalQuery({
  args: connectionArgs.fields,
  returns: v.array(projectEntry),
  handler: async (ctx, { connection }) => {
    const rows = await ctx.db
      .query("siteProjects")
      .withIndex("by_connection_and_site", (q) => q.eq("connection", connection))
      .take(MOST_PROJECTS);
    return rows.map(({ site, projectName }) => ({ site, projectName }));
  },
});

/** Records staged `(path, git blob SHA-1) -> Cloudflare Pages BLAKE3 assetHash` entries for a site. */
export const recordStagedAssets = internalMutation({
  args: recordStagedAssetsArgs.fields,
  returns: v.null(),
  handler: async (ctx, { connection, site, files, now }) => {
    for (const { path, sha, assetHash } of files) {
      const maybeExisting = Option.fromNullOr(
        await ctx.db
          .query("siteAssets")
          .withIndex("by_connection_site_path_and_sha", (q) => q.eq("connection", connection).eq("site", site).eq("path", path).eq("sha", sha))
          .unique(),
      );
      if (Option.isNone(maybeExisting)) {
        await ctx.db.insert("siteAssets", { connection, site, path, sha, assetHash, stagedAt: now });
      } else {
        await ctx.db.patch(maybeExisting.value._id, { assetHash, stagedAt: now });
      }
    }
  },
});

/** Resolves the Cloudflare Pages asset hash for each requested `{ path, sha }` pair already staged on the site. */
export const lookupAssets = internalQuery({
  args: lookupAssetsArgs.fields,
  returns: v.array(stagedAssetEntry),
  handler: async (ctx, { connection, site, files }) => {
    const found: Array<StagedAssetEntry> = [];
    for (const { path, sha } of files) {
      const maybeRow = Option.fromNullOr(
        await ctx.db
          .query("siteAssets")
          .withIndex("by_connection_site_path_and_sha", (q) => q.eq("connection", connection).eq("site", site).eq("path", path).eq("sha", sha))
          .unique(),
      );
      for (const row of Option.toArray(maybeRow)) {
        found.push({ path: row.path, sha: row.sha, assetHash: row.assetHash });
      }
    }
    return found;
  },
});

/** Returns the last production deployment revision and file manifest recorded for a site. */
export const publishedState = internalQuery({
  args: siteKeyArgs.fields,
  returns: publishedStateResult,
  handler: async (ctx, args) => {
    const maybeProject = await projectRowOf(ctx, args);
    const maybeHeadSha = Option.flatMap(maybeProject, (project) => Option.fromUndefinedOr(project.headSha));
    if (Option.isNone(maybeHeadSha)) return { files: [] };
    const rows = await ctx.db
      .query("sitePublishedFiles")
      .withIndex("by_connection_and_site", (q) => q.eq("connection", args.connection).eq("site", args.site))
      .take(MOST_PUBLISHED_FILES);
    return {
      headSha: maybeHeadSha.value,
      files: rows.map(({ path, sha }) => ({ path, sha })),
    };
  },
});

/** Records a new production deployment revision and syncs the site's published file manifest. */
export const recordPublication = internalMutation({
  args: recordPublicationArgs.fields,
  returns: v.null(),
  handler: async (ctx, { connection, site, projectName, headSha, files }) => {
    const maybeRow = await projectRowOf(ctx, { connection, site });
    if (Option.isNone(maybeRow)) {
      await ctx.db.insert("siteProjects", { connection, site, projectName, headSha });
    } else {
      await ctx.db.patch(maybeRow.value._id, { projectName, headSha });
    }
    const existing = await ctx.db
      .query("sitePublishedFiles")
      .withIndex("by_connection_and_site", (q) => q.eq("connection", connection).eq("site", site))
      .take(MOST_PUBLISHED_FILES);
    const nextByPath = new Map(files.map(({ path, sha }) => [path, sha]));
    const keptPaths = new Set<string>();
    for (const row of existing) {
      const maybeNextSha = Option.fromUndefinedOr(nextByPath.get(row.path));
      if (Option.isNone(maybeNextSha)) {
        await ctx.db.delete(row._id);
      } else if (maybeNextSha.value !== row.sha) {
        await ctx.db.patch(row._id, { sha: maybeNextSha.value });
        keptPaths.add(row.path);
      } else {
        keptPaths.add(row.path);
      }
    }
    for (const { path, sha } of files) {
      if (!keptPaths.has(path)) {
        await ctx.db.insert("sitePublishedFiles", { connection, site, path, sha });
      }
    }
  },
});

/** Deletes all tracked project, published-file, and staged-asset rows for a removed site. */
export const clearSite = internalMutation({
  args: siteKeyArgs.fields,
  returns: v.null(),
  handler: async (ctx, { connection, site }) => {
    for (const row of Option.toArray(await projectRowOf(ctx, { connection, site }))) {
      await ctx.db.delete(row._id);
    }
    for (;;) {
      const batch = await ctx.db
        .query("sitePublishedFiles")
        .withIndex("by_connection_and_site", (q) => q.eq("connection", connection).eq("site", site))
        .take(DELETE_BATCH);
      if (batch.length === 0) break;
      for (const row of batch) await ctx.db.delete(row._id);
    }
    for (;;) {
      const batch = await ctx.db
        .query("siteAssets")
        .withIndex("by_connection_and_site", (q) => q.eq("connection", connection).eq("site", site))
        .take(DELETE_BATCH);
      if (batch.length === 0) break;
      for (const row of batch) await ctx.db.delete(row._id);
    }
  },
});
