import { Array as Arr, Option, Schema, type Effect } from "effect";
import { reachIncludes } from "jive-abstract-connector";
import { bodyOf, isMissing, resultOf, unexpected } from "./answers";
import { failure, type CloudflareFailure } from "./failure";
import { CloudflareHttp, USUAL_REQUEST, type CloudflareToken } from "./http/interface";

/**
 * A deployment is one Worker script on the token's account, named as the deployment is, with the D1 databases it binds:
 * the code a deploy job ships and the storage it ships against. Its lasting id is the script's tag, which a grant pins.
 * https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/list/
 * https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/settings/methods/get/
 */

const Envelope = <A extends Schema.ConstraintDecoder<unknown>>(result: A) =>
  Schema.fromJsonString(
    Schema.Struct({
      success: Schema.Boolean,
      result: Schema.OptionFromOptionalKey(result),
    }),
  );

const ScriptEntry = Schema.Struct({ id: Schema.String, tag: Schema.OptionFromOptionalKey(Schema.String) });
const Scripts = Envelope(Schema.Array(ScriptEntry));
const ScriptOne = Envelope(ScriptEntry);
const Settings = Envelope(
  Schema.Struct({
    bindings: Schema.OptionFromOptionalKey(
      Schema.Array(
        Schema.Struct({
          type: Schema.String,
          id: Schema.OptionFromOptionalKey(Schema.String),
          database_id: Schema.OptionFromOptionalKey(Schema.String),
        }),
      ),
    ),
  }),
);

const LASTING_ID = /^[a-f0-9]{32}$/;
const WORKER_SCRIPT_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62})$/;
const BOOTSTRAP_WORKER_MAIN_MODULE = "index.js";
const BOOTSTRAP_WORKER_COMPATIBILITY_DATE = "2026-01-01";
const BOOTSTRAP_WORKER_SOURCE = 'export default { fetch() { return new Response("Not yet deployed", { status: 503 }); } };\n';
const DEPLOYMENTS_ARE_WORKERS = "A deployment is a Worker that already exists; this connector doesn't create, change or delete Workers";

export interface Deployment {
  readonly id: string;
  readonly name: string;
  readonly accountId: string;
  readonly compute: { readonly type: "worker"; readonly immutableId: string };
  readonly storage: Array<{ readonly type: "d1"; readonly immutableId: string }>;
}

function* scriptsOf(
  token: CloudflareToken,
): Effect.fn.Return<ReadonlyArray<{ readonly name: string; readonly tag: string }>, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const doing = "listing the Workers";
  const answer = yield* http.api({ ...USUAL_REQUEST, token, path: ["accounts", token.accountId, "workers", "scripts"] });
  const body = yield* bodyOf({ schema: Scripts, answer, doing });
  const scripts = yield* resultOf({ body: { ...body, errors: [] }, doing });
  const maybeTagged = Option.all(
    scripts.map(({ id, tag }) =>
      Option.map(
        Option.filter(tag, (one) => LASTING_ID.test(one)),
        (one) => ({ name: id, tag: one }),
      ),
    ),
  );
  if (Option.isNone(maybeTagged)) return yield* failure(`${doing}: a Worker has no tag`);
  return maybeTagged.value;
}

function* deploymentOf({
  token,
  script,
}: {
  readonly token: CloudflareToken;
  readonly script: { readonly name: string; readonly tag: string };
}): Effect.fn.Return<Option.Option<Deployment>, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const doing = `reading the Worker ${script.name}'s bindings`;
  const answer = yield* http.api({ ...USUAL_REQUEST, token, path: ["accounts", token.accountId, "workers", "scripts", script.name, "settings"] });
  // Removed between the listing and this read.
  if (isMissing(answer)) return Option.none();
  const body = yield* bodyOf({ schema: Settings, answer, doing });
  const settings = yield* resultOf({ body: { ...body, errors: [] }, doing });
  const bindings = Option.getOrElse(settings.bindings, () => []);
  const maybeDatabases = Option.all(bindings.filter(({ type }) => type === "d1").map((binding) => Option.orElse(binding.id, () => binding.database_id)));
  if (Option.isNone(maybeDatabases)) return yield* failure(`${doing}: a D1 binding names no database`);
  return Option.some({
    id: script.name.toLowerCase(),
    name: script.name,
    accountId: token.accountId,
    compute: { type: "worker", immutableId: script.tag },
    storage: maybeDatabases.value.map((immutableId) => ({ type: "d1", immutableId })),
  });
}

/** Finds a Worker script by script name or 32-hex `tag`, enforcing connection reach. */
function* scriptAt({
  token,
  id,
  reach,
}: {
  readonly token: CloudflareToken;
  readonly id: string;
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<Option.Option<{ readonly name: string; readonly tag: string }>, CloudflareFailure, CloudflareHttp> {
  const scripts = yield* scriptsOf(token);
  const lowerId = id.toLowerCase();
  const maybeScript = Option.orElse(
    Arr.findFirst(scripts, ({ name }) => name.toLowerCase() === lowerId),
    () => (LASTING_ID.test(lowerId) ? Arr.findFirst(scripts, ({ tag }) => tag.toLowerCase() === lowerId) : Option.none()),
  );
  if (Option.isSome(maybeScript) && !reachIncludes(reach, maybeScript.value.name)) {
    return yield* failure(`the connection doesn't reach "${maybeScript.value.name.toLowerCase()}"`);
  }
  return maybeScript;
}

/** Resolves a Worker script name to its lasting 32-hex Cloudflare script tag. */
export function* resolve({
  token,
  name,
}: {
  readonly token: CloudflareToken;
  readonly name: string;
}): Effect.fn.Return<{ readonly status: "resolved"; readonly immutableId: string } | { readonly status: "not_found" }, CloudflareFailure, CloudflareHttp> {
  const lowerName = name.toLowerCase();
  const maybeScript = Arr.findFirst(yield* scriptsOf(token), (script) => script.name.toLowerCase() === lowerName);
  return Option.isNone(maybeScript) ? { status: "not_found" } : { status: "resolved", immutableId: maybeScript.value.tag };
}

/** The deployment named `id` (Worker script name or 32-hex `tag`), enforcing connection reach. */
export function* get({
  token,
  id,
  reach,
}: {
  readonly token: CloudflareToken;
  readonly id: string;
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<{ readonly status: "found"; readonly resource: Deployment } | { readonly status: "missing" }, CloudflareFailure, CloudflareHttp> {
  const maybeScript = yield* scriptAt({ token, id, reach });
  if (Option.isNone(maybeScript)) return { status: "missing" };
  const maybeDeployment = yield* deploymentOf({ token, script: maybeScript.value });
  return Option.isNone(maybeDeployment) ? { status: "missing" } : { status: "found", resource: maybeDeployment.value };
}

/** Refuses direct Worker mutations while enforcing reach checks for opaque 32-hex tags. */
export function* refuseMutation({
  token,
  id,
  reach,
}: {
  readonly token: CloudflareToken;
  readonly id: string;
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<{ readonly status: "refused"; readonly reason: string }, CloudflareFailure, CloudflareHttp> {
  if (LASTING_ID.test(id.toLowerCase()) && !reachIncludes(reach, "*")) {
    yield* scriptAt({ token, id, reach });
  }
  return { status: "refused", reason: DEPLOYMENTS_ARE_WORKERS };
}

/** Every Worker on the account, each as a deployment. */
export function* list({ token }: { readonly token: CloudflareToken }): Effect.fn.Return<Array<Deployment>, CloudflareFailure, CloudflareHttp> {
  const found: Array<Option.Option<Deployment>> = [];
  for (const script of yield* scriptsOf(token)) found.push(yield* deploymentOf({ token, script }));
  return Arr.getSomes(found);
}

/**
 * Ensures the deployment's Worker exists on the account, idempotently bootstrapping a minimal placeholder Worker when
 * missing.
 * https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/update/
 */
export function* ensure({
  token,
  id,
  reach,
}: {
  readonly token: CloudflareToken;
  readonly id: string;
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<
  { readonly status: "ready"; readonly resource: Deployment } | { readonly status: "refused"; readonly reason: string },
  CloudflareFailure,
  CloudflareHttp
> {
  const scriptName = id.toLowerCase();
  if (!WORKER_SCRIPT_NAME.test(scriptName)) {
    return { status: "refused", reason: `"${id}" isn't a Worker name Cloudflare accepts` };
  }
  if (!reachIncludes(reach, scriptName)) {
    return yield* failure(`the connection doesn't reach "${scriptName}"`);
  }
  const maybeScript = Arr.findFirst(yield* scriptsOf(token), ({ name }) => name.toLowerCase() === scriptName);
  if (Option.isSome(maybeScript)) {
    const maybeDeployment = yield* deploymentOf({ token, script: maybeScript.value });
    if (Option.isSome(maybeDeployment)) return { status: "ready", resource: maybeDeployment.value };
  }
  const http = yield* CloudflareHttp;
  const doing = `provisioning placeholder Worker "${scriptName}"`;
  const answer = yield* http.apiMultipart({
    token,
    method: "PUT",
    path: ["accounts", token.accountId, "workers", "scripts", scriptName],
    parts: [
      {
        name: "metadata",
        kind: "text",
        value: JSON.stringify({ main_module: BOOTSTRAP_WORKER_MAIN_MODULE, compatibility_date: BOOTSTRAP_WORKER_COMPATIBILITY_DATE }),
      },
      {
        name: BOOTSTRAP_WORKER_MAIN_MODULE,
        kind: "file",
        filename: BOOTSTRAP_WORKER_MAIN_MODULE,
        contentType: "application/javascript+module",
        content: BOOTSTRAP_WORKER_SOURCE,
      },
    ],
  });
  if (answer.status === 409) {
    const raced = yield* get({ token, id: scriptName, reach });
    if (raced.status === "found") return { status: "ready", resource: raced.resource };
    return yield* unexpected({ answer, doing });
  }
  const body = yield* bodyOf({ schema: ScriptOne, answer, doing });
  const created = yield* resultOf({ body: { ...body, errors: [] }, doing });
  const maybeTag = Option.filter(created.tag, (one) => LASTING_ID.test(one));
  if (Option.isSome(maybeTag)) {
    return {
      status: "ready",
      resource: {
        id: created.id.toLowerCase(),
        name: created.id,
        accountId: token.accountId,
        compute: { type: "worker", immutableId: maybeTag.value },
        storage: [],
      },
    };
  }
  const fetched = yield* get({ token, id: scriptName, reach });
  if (fetched.status === "found") return { status: "ready", resource: fetched.resource };
  return yield* failure(`${doing}: Cloudflare created the Worker without returning a valid tag`);
}
