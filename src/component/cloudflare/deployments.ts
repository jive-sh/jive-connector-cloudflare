import { Option, Schema, type Effect } from "effect";
import { decoded, isMissing, succeeded, unexpected } from "./answers";
import { CloudflareFailure } from "./failure";
import { CloudflareHttp, type CloudflareToken } from "./http/interface";

/**
 * A deployment is one Worker script on the token's account, named as the deployment is, with the D1 databases it binds:
 * the code a deploy job ships and the storage it ships against. Its lasting id is the script's tag, which a grant pins.
 * https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/list/
 * https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/settings/methods/get/
 */

const Envelope = <A extends Schema.ConstraintDecoder<unknown>>(result: A) => Schema.fromJsonString(Schema.Struct({
  success: Schema.Boolean,
  result: Schema.optionalKey(result),
}));

const Scripts = Envelope(Schema.Array(Schema.Struct({ id: Schema.String, tag: Schema.optionalKey(Schema.String) })));
const Settings = Envelope(Schema.Struct({
  bindings: Schema.optionalKey(Schema.Array(Schema.Struct({
    type: Schema.String,
    id: Schema.optionalKey(Schema.String),
    database_id: Schema.optionalKey(Schema.String),
  }))),
}));

const LASTING_ID = /^[a-f0-9]{32}$/;

export interface Deployment {
  readonly id: string;
  readonly name: string;
  readonly accountId: string;
  readonly compute: { readonly type: "worker"; readonly immutableId: string };
  readonly storage: Array<{ readonly type: "d1"; readonly immutableId: string }>;
}

const allows = (maybeImmutableIds: Option.Option<ReadonlyArray<string>>, deployment: Deployment): boolean =>
  Option.match(maybeImmutableIds, { onNone: () => true, onSome: (pinned) => pinned.includes(deployment.compute.immutableId) });

function* scriptsOf(token: CloudflareToken): Effect.fn.Return<ReadonlyArray<{ readonly name: string; readonly tag: string }>, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const doing = "listing the Workers";
  const answer = yield* http.api({ token, method: "GET", path: ["accounts", token.accountId, "workers", "scripts"] });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const body = yield* decoded({ schema: Scripts, answer, doing });
  if (!body.success || body.result === undefined) return yield* new CloudflareFailure({ message: `${doing}: Cloudflare refused` });
  const scripts = body.result.flatMap(({ id, tag }) => tag !== undefined && LASTING_ID.test(tag) ? [{ name: id, tag }] : []);
  if (scripts.length !== body.result.length) return yield* new CloudflareFailure({ message: `${doing}: a Worker has no tag` });
  return scripts;
}

function* deploymentOf({ token, script }: {
  readonly token: CloudflareToken;
  readonly script: { readonly name: string; readonly tag: string };
}): Effect.fn.Return<Deployment | null, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const doing = `reading the Worker ${script.name}'s bindings`;
  const answer = yield* http.api({ token, method: "GET", path: ["accounts", token.accountId, "workers", "scripts", script.name, "settings"] });
  // Removed between the listing and this read.
  if (isMissing(answer)) return null;
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const body = yield* decoded({ schema: Settings, answer, doing });
  if (!body.success || body.result === undefined) return yield* new CloudflareFailure({ message: `${doing}: Cloudflare refused` });
  const databases = (body.result.bindings ?? []).filter(({ type }) => type === "d1").map(({ id, database_id }) => id ?? database_id);
  const storage = databases.flatMap((immutableId) => immutableId === undefined ? [] : [{ type: "d1" as const, immutableId }]);
  if (storage.length !== databases.length) return yield* new CloudflareFailure({ message: `${doing}: a D1 binding names no database` });
  return {
    id: script.name.toLowerCase(),
    name: script.name,
    accountId: token.accountId,
    compute: { type: "worker", immutableId: script.tag },
    storage,
  };
}

/** The deployment named `id`, when the account has its Worker and the holder's pins, if any, name its tag. */
export function* get({ token, id, maybeImmutableIds }: {
  readonly token: CloudflareToken;
  readonly id: string;
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}): Effect.fn.Return<{ readonly status: "found"; readonly resource: Deployment } | { readonly status: "missing" }, CloudflareFailure, CloudflareHttp> {
  const script = (yield* scriptsOf(token)).find(({ name }) => name.toLowerCase() === id);
  if (script === undefined) return { status: "missing" };
  const deployment = yield* deploymentOf({ token, script });
  return deployment === null || !allows(maybeImmutableIds, deployment) ? { status: "missing" } : { status: "found", resource: deployment };
}

/** Every Worker on the account, each as a deployment. */
export function* list({ token }: { readonly token: CloudflareToken }): Effect.fn.Return<Array<Deployment>, CloudflareFailure, CloudflareHttp> {
  const found: Array<Deployment> = [];
  for (const script of yield* scriptsOf(token)) {
    const deployment = yield* deploymentOf({ token, script });
    if (deployment !== null) found.push(deployment);
  }
  return found;
}
