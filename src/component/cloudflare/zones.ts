import { Option, Schema, type Effect } from "effect";
import { decoded, isMissing, succeeded, unexpected } from "./answers";
import { CloudflareFailure } from "./failure";
import { CloudflareHttp, type CloudflareToken } from "./http/interface";
import { isZoneName } from "./names";

/**
 * Zones on the token's one account.
 * https://developers.cloudflare.com/api/resources/zones/methods/list/
 * https://developers.cloudflare.com/api/resources/zones/methods/create/
 * https://developers.cloudflare.com/api/resources/zones/methods/get/
 * https://developers.cloudflare.com/api/resources/zones/methods/delete/
 */

const PER_PAGE = 50;
const MOST_PAGES = 40;

const Envelope = <A extends Schema.ConstraintDecoder<unknown>>(result: A) => Schema.fromJsonString(Schema.Struct({
  success: Schema.Boolean,
  errors: Schema.Array(Schema.Struct({ code: Schema.Number, message: Schema.String })),
  result: Schema.optionalKey(result),
  result_info: Schema.optionalKey(Schema.Struct({
    page: Schema.optionalKey(Schema.Number),
    total_pages: Schema.optionalKey(Schema.Number),
  })),
}));

const ZoneBody = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  name_servers: Schema.Array(Schema.String),
  account: Schema.Struct({ id: Schema.optionalKey(Schema.String), name: Schema.optionalKey(Schema.String) }),
});
const ZoneList = Envelope(Schema.Array(ZoneBody));
const ZoneOne = Envelope(ZoneBody);

export interface Zone {
  readonly id: string;
  readonly name: string;
  readonly nameServers: string[];
  /** Cloudflare's own zone id. Compared with a pin. Not a field of the resource. */
  readonly lastingId: string;
}

interface FoundZone {
  readonly zone: Zone;
}

const allows = (maybeImmutableIds: Option.Option<ReadonlyArray<string>>, lastingId: string): boolean =>
  Option.match(maybeImmutableIds, { onNone: () => true, onSome: (pinned) => pinned.includes(lastingId) });

const zoneOf = (body: { readonly id: string; readonly name: string; readonly name_servers: ReadonlyArray<string> }): Zone => ({
  id: body.name.toLowerCase(),
  name: body.name,
  nameServers: [...body.name_servers],
  lastingId: body.id,
});

const ready = (zone: Zone): { readonly status: "ready"; readonly resource: { readonly id: string; readonly name: string; readonly nameServers: string[] } } => ({
  status: "ready",
  resource: { id: zone.id, name: zone.name, nameServers: zone.nameServers },
});

function* pages({ token, name }: { readonly token: CloudflareToken; readonly name?: string }): Effect.fn.Return<ReadonlyArray<Zone>, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const doing = "listing the zones";
  const found: Array<Zone> = [];
  for (let page = 1; page <= MOST_PAGES; page += 1) {
    const answer = yield* http.api({
      token,
      method: "GET",
      path: ["zones"],
      query: { page: String(page), per_page: String(PER_PAGE), "account.id": token.accountId, ...(name === undefined ? {} : { name }) },
    });
    if (!succeeded(answer)) return yield* unexpected({ answer, doing });
    const body = yield* decoded({ schema: ZoneList, answer, doing });
    // success false is a failure. An empty result is a real empty page, including when a scope would have hidden the zone.
    if (!body.success || body.result === undefined) return yield* new CloudflareFailure({ message: `${doing}: ${body.errors[0]?.message ?? "Cloudflare refused"}` });
    for (const one of body.result) {
      if (one.account.id === token.accountId) found.push(zoneOf(one));
    }
    const total = body.result_info?.total_pages;
    if ((total !== undefined && page >= total) || body.result.length < PER_PAGE) return found;
  }
  return yield* new CloudflareFailure({ message: `${doing}: there are more than ${PER_PAGE * MOST_PAGES}` });
}

/** The zone of this name on the token's account, or none. */
export function* found({ token, name }: { readonly token: CloudflareToken; readonly name: string }): Effect.fn.Return<Option.Option<FoundZone>, CloudflareFailure, CloudflareHttp> {
  if (!isZoneName(name)) return Option.none();
  const matches = (yield* pages({ token, name })).filter((zone) => zone.name.toLowerCase() === name.toLowerCase());
  const zone = matches[0];
  if (zone === undefined) return Option.none();
  if (matches.length !== 1) return yield* new CloudflareFailure({ message: `reading the zone: Cloudflare named more than one zone "${name}" on this account` });
  return Option.some({ zone });
}

const refusedPin = "the grant pins a Cloudflare zone id, and this zone's id isn't one of them";

export function* create({ token, spec, maybeImmutableIds }: {
  readonly token: CloudflareToken;
  readonly spec: { readonly name: string };
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}): Effect.fn.Return<
  { readonly status: "ready"; readonly resource: { readonly id: string; readonly name: string; readonly nameServers: string[] } } | { readonly status: "refused"; readonly reason: string },
  CloudflareFailure,
  CloudflareHttp
> {
  if (!isZoneName(spec.name)) return { status: "refused", reason: `"${spec.name}" isn't a zone name Cloudflare accepts` };
  if (token.accountId === "") return { status: "refused", reason: "the credential names no Cloudflare account" };
  const maybe = yield* found({ token, name: spec.name });
  if (Option.isSome(maybe)) {
    if (!allows(maybeImmutableIds, maybe.value.zone.lastingId)) return { status: "refused", reason: refusedPin };
    return ready(maybe.value.zone);
  }
  // A new zone's Cloudflare id can't already be one of the pins.
  if (Option.isSome(maybeImmutableIds)) return { status: "refused", reason: "the grant pins a Cloudflare zone id, and a new zone has none of them yet" };
  const http = yield* CloudflareHttp;
  const doing = "creating the zone";
  const answer = yield* http.api({
    token,
    method: "POST",
    path: ["zones"],
    body: { name: spec.name, type: "full", account: { id: token.accountId } },
  });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const body = yield* decoded({ schema: ZoneOne, answer, doing });
  if (!body.success || body.result === undefined) return yield* new CloudflareFailure({ message: `${doing}: ${body.errors[0]?.message ?? "Cloudflare refused"}` });
  if (body.result.account.id !== token.accountId) return yield* new CloudflareFailure({ message: `${doing}: Cloudflare put the zone on another account` });
  return ready(zoneOf(body.result));
}

export function* get({ token, parts, maybeImmutableIds }: {
  readonly token: CloudflareToken;
  readonly parts: Readonly<Record<string, string>>;
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}): Effect.fn.Return<{ readonly status: "found"; readonly resource: { readonly id: string; readonly name: string; readonly nameServers: string[] } } | { readonly status: "missing" }, CloudflareFailure, CloudflareHttp> {
  const name = parts["zone"];
  if (name === undefined) return { status: "missing" };
  const maybe = yield* found({ token, name });
  if (Option.isNone(maybe) || !allows(maybeImmutableIds, maybe.value.zone.lastingId)) return { status: "missing" };
  return { status: "found", resource: ready(maybe.value.zone).resource };
}

export function* list({ token }: { readonly token: CloudflareToken }): Effect.fn.Return<ReadonlyArray<{ readonly id: string; readonly name: string; readonly nameServers: string[] }>, CloudflareFailure, CloudflareHttp> {
  return (yield* pages({ token })).map((zone) => ready(zone).resource);
}

/** A zone has nothing to change: `changes` is empty. Read it again. */
export function* update(input: {
  readonly token: CloudflareToken;
  readonly parts: Readonly<Record<string, string>>;
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}): Effect.fn.Return<{ readonly status: "ready"; readonly resource: { readonly id: string; readonly name: string; readonly nameServers: string[] } } | { readonly status: "missing" }, CloudflareFailure, CloudflareHttp> {
  const read = yield* get(input);
  return read.status === "missing" ? read : { status: "ready", resource: read.resource };
}

export function* remove({ token, parts, maybeImmutableIds }: {
  readonly token: CloudflareToken;
  readonly parts: Readonly<Record<string, string>>;
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}): Effect.fn.Return<{ readonly status: "removed" } | { readonly status: "missing" }, CloudflareFailure, CloudflareHttp> {
  const name = parts["zone"];
  if (name === undefined) return { status: "missing" };
  const maybe = yield* found({ token, name });
  if (Option.isNone(maybe) || !allows(maybeImmutableIds, maybe.value.zone.lastingId)) return { status: "missing" };
  const http = yield* CloudflareHttp;
  const doing = "deleting the zone";
  const answer = yield* http.api({ token, method: "DELETE", path: ["zones", maybe.value.zone.lastingId] });
  if (isMissing(answer)) return { status: "missing" };
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const body = yield* decoded({ schema: Envelope(Schema.Unknown), answer, doing });
  if (!body.success) return yield* new CloudflareFailure({ message: `${doing}: ${body.errors[0]?.message ?? "Cloudflare refused"}` });
  return { status: "removed" };
}
