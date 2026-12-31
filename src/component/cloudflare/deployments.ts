import { Array as Arr, Option, Schema, type Effect } from "effect";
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
const REFUSED_PIN = "the grant pins a Worker tag, and this Worker's tag isn't one of them";
const REFUSED_NEW_PIN = "the grant pins a Worker tag, and a new Worker has none of them yet";

export interface Deployment {
  readonly id: string;
  readonly name: string;
  readonly accountId: string;
  readonly compute: { readonly type: "worker"; readonly immutableId: string };
  readonly storage: Array<{ readonly type: "d1"; readonly immutableId: string }>;
}

const allows = (maybeImmutableIds: Option.Option<ReadonlyArray<string>>, deployment: Deployment): boolean =>
  Option.match(maybeImmutableIds, { onNone: () => true, onSome: (pinned) => pinned.includes(deployment.compute.immutableId) });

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

/** The deployment named `id`, when the account has its Worker and the holder's pins, if any, name its tag. */
export function* get({
  token,
  id,
  maybeImmutableIds,
}: {
  readonly token: CloudflareToken;
  readonly id: string;
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}): Effect.fn.Return<{ readonly status: "found"; readonly resource: Deployment } | { readonly status: "missing" }, CloudflareFailure, CloudflareHttp> {
  const maybeScript = Arr.findFirst(yield* scriptsOf(token), ({ name }) => name.toLowerCase() === id);
  if (Option.isNone(maybeScript)) return { status: "missing" };
  const maybeDeployment = yield* deploymentOf({ token, script: maybeScript.value });
  return Option.isNone(maybeDeployment) || !allows(maybeImmutableIds, maybeDeployment.value)
    ? { status: "missing" }
    : { status: "found", resource: maybeDeployment.value };
}

/** Every Worker on the account, each as a deployment. */
export function* list({ token }: { readonly token: CloudflareToken }): Effect.fn.Return<Array<Deployment>, CloudflareFailure, CloudflareHttp> {
  const found: Array<Option.Option<Deployment>> = [];
  for (const script of yield* scriptsOf(token)) found.push(yield* deploymentOf({ token, script }));
  return Arr.getSomes(found);
}

/**
 * Ensures the deployment's Worker exists on the account, idempotently bootstrapping a minimal placeholder Worker when
 * missing and the grant is not pinned to specific immutable Worker tags.
 * https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/update/
 */
export function* ensure({
  token,
  id,
  maybeImmutableIds,
}: {
  readonly token: CloudflareToken;
  readonly id: string;
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}): Effect.fn.Return<
  { readonly status: "ready"; readonly resource: Deployment } | { readonly status: "refused"; readonly reason: string },
  CloudflareFailure,
  CloudflareHttp
> {
  const scriptName = id.toLowerCase();
  if (!WORKER_SCRIPT_NAME.test(scriptName)) {
    return { status: "refused", reason: `"${id}" isn't a Worker name Cloudflare accepts` };
  }
  const maybeScript = Arr.findFirst(yield* scriptsOf(token), ({ name }) => name.toLowerCase() === scriptName);
  if (Option.isSome(maybeScript)) {
    const maybeDeployment = yield* deploymentOf({ token, script: maybeScript.value });
    if (Option.isSome(maybeDeployment)) {
      if (!allows(maybeImmutableIds, maybeDeployment.value)) {
        return { status: "refused", reason: REFUSED_PIN };
      }
      return { status: "ready", resource: maybeDeployment.value };
    }
  }
  if (Option.isSome(maybeImmutableIds)) {
    return { status: "refused", reason: REFUSED_NEW_PIN };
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
    const raced = yield* get({ token, id: scriptName, maybeImmutableIds });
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
  const fetched = yield* get({ token, id: scriptName, maybeImmutableIds });
  if (fetched.status === "found") return { status: "ready", resource: fetched.resource };
  return yield* failure(`${doing}: Cloudflare created the Worker without returning a valid tag`);
}
