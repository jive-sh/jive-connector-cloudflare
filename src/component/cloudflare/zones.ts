import { Array as Arr, Option, Record, Schema, type Effect } from "effect";
import { bodyOf, enveloped, isMissing, refusalIn, resultOf } from "./answers";
import { failure, type CloudflareFailure } from "./failure";
import { CloudflareHttp, USUAL_REQUEST, type CloudflareToken } from "./http/interface";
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

const PageInfo = Schema.Struct({
  page: Schema.OptionFromOptionalKey(Schema.Number),
  total_pages: Schema.OptionFromOptionalKey(Schema.Number),
});
const ZoneBody = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  name_servers: Schema.Array(Schema.String),
  account: Schema.Struct({ id: Schema.OptionFromOptionalKey(Schema.String), name: Schema.OptionFromOptionalKey(Schema.String) }),
});
const ZoneList = enveloped({ result: Schema.Array(ZoneBody), info: PageInfo });
const ZoneOne = enveloped({ result: ZoneBody, info: PageInfo });
const Removed = enveloped({ result: Schema.Unknown, info: PageInfo });

export interface Zone {
  readonly id: string;
  readonly name: string;
  readonly nameServers: string[];
  /** Cloudflare's own zone id. Compared with a pin. Not a field of the resource. */
  readonly lastingId: string;
}

const allows = (maybeImmutableIds: Option.Option<ReadonlyArray<string>>, lastingId: string): boolean =>
  Option.match(maybeImmutableIds, { onNone: () => true, onSome: (pinned) => pinned.includes(lastingId) });

const zoneOf = (body: { readonly id: string; readonly name: string; readonly name_servers: ReadonlyArray<string> }): Zone => ({
  id: body.name.toLowerCase(),
  name: body.name,
  nameServers: [...body.name_servers],
  lastingId: body.id,
});

const ready = (
  zone: Zone,
): { readonly status: "ready"; readonly resource: { readonly id: string; readonly name: string; readonly nameServers: string[] } } => ({
  status: "ready",
  resource: { id: zone.id, name: zone.name, nameServers: zone.nameServers },
});

/** The account's zones, or those Cloudflare lists under one name. */
function* pages({
  token,
  maybeName,
}: {
  readonly token: CloudflareToken;
  readonly maybeName: Option.Option<string>;
}): Effect.fn.Return<ReadonlyArray<Zone>, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const doing = "listing the zones";
  const found: Array<Zone> = [];
  for (let page = 1; page <= MOST_PAGES; page += 1) {
    const query = { page: String(page), per_page: String(PER_PAGE), "account.id": token.accountId };
    const answer = yield* http.api({
      ...USUAL_REQUEST,
      token,
      path: ["zones"],
      query: Option.match(maybeName, { onNone: () => query, onSome: (name) => ({ ...query, name }) }),
    });
    const body = yield* bodyOf({ schema: ZoneList, answer, doing });
    // success false is a failure. An empty result is a real empty page, including when a scope would have hidden the zone.
    const result = yield* resultOf({ body, doing });
    found.push(...result.filter(({ account }) => Option.contains(account.id, token.accountId)).map(zoneOf));
    const maybeTotal = Option.flatMap(body.result_info, ({ total_pages }) => total_pages);
    if (Option.exists(maybeTotal, (total) => page >= total) || result.length < PER_PAGE) return found;
  }
  return yield* failure(`${doing}: there are more than ${PER_PAGE * MOST_PAGES}`);
}

/** The zone of this name on the token's account, or none. */
export function* found({
  token,
  name,
}: {
  readonly token: CloudflareToken;
  readonly name: string;
}): Effect.fn.Return<Option.Option<Zone>, CloudflareFailure, CloudflareHttp> {
  if (!isZoneName(name)) return Option.none();
  const matches = (yield* pages({ token, maybeName: Option.some(name) })).filter((zone) => zone.name.toLowerCase() === name.toLowerCase());
  if (matches.length > 1) return yield* failure(`reading the zone: Cloudflare named more than one zone "${name}" on this account`);
  return Arr.head(matches);
}

const refusedPin = "the grant pins a Cloudflare zone id, and this zone's id isn't one of them";

export function* create({
  token,
  spec,
  maybeImmutableIds,
}: {
  readonly token: CloudflareToken;
  readonly spec: { readonly name: string };
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}): Effect.fn.Return<
  | { readonly status: "ready"; readonly resource: { readonly id: string; readonly name: string; readonly nameServers: string[] } }
  | { readonly status: "refused"; readonly reason: string },
  CloudflareFailure,
  CloudflareHttp
> {
  if (!isZoneName(spec.name)) return { status: "refused", reason: `"${spec.name}" isn't a zone name Cloudflare accepts` };
  if (token.accountId === "") return { status: "refused", reason: "the credential names no Cloudflare account" };
  const maybeZone = yield* found({ token, name: spec.name });
  if (Option.isSome(maybeZone)) {
    if (!allows(maybeImmutableIds, maybeZone.value.lastingId)) return { status: "refused", reason: refusedPin };
    return ready(maybeZone.value);
  }
  // A new zone's Cloudflare id can't already be one of the pins.
  if (Option.isSome(maybeImmutableIds)) return { status: "refused", reason: "the grant pins a Cloudflare zone id, and a new zone has none of them yet" };
  const http = yield* CloudflareHttp;
  const doing = "creating the zone";
  const answer = yield* http.api({
    ...USUAL_REQUEST,
    token,
    method: "POST",
    path: ["zones"],
    maybeBody: Option.some({ name: spec.name, type: "full", account: { id: token.accountId } }),
  });
  const zone = yield* resultOf({ body: yield* bodyOf({ schema: ZoneOne, answer, doing }), doing });
  if (!Option.contains(zone.account.id, token.accountId)) return yield* failure(`${doing}: Cloudflare put the zone on another account`);
  return ready(zoneOf(zone));
}

export interface OnZone {
  readonly token: CloudflareToken;
  readonly parts: Readonly<Record<string, string>>;
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}

/** The zone an id names, when the account has it and the holder's pins, if any, name its lasting id. */
function* zoneAt({ token, parts, maybeImmutableIds }: OnZone): Effect.fn.Return<Option.Option<Zone>, CloudflareFailure, CloudflareHttp> {
  const maybeName = Record.get(parts, "zone");
  if (Option.isNone(maybeName)) return Option.none();
  return Option.filter(yield* found({ token, name: maybeName.value }), ({ lastingId }) => allows(maybeImmutableIds, lastingId));
}

export function* get(
  input: OnZone,
): Effect.fn.Return<
  | { readonly status: "found"; readonly resource: { readonly id: string; readonly name: string; readonly nameServers: string[] } }
  | { readonly status: "missing" },
  CloudflareFailure,
  CloudflareHttp
> {
  const maybeZone = yield* zoneAt(input);
  return Option.isNone(maybeZone) ? { status: "missing" } : { status: "found", resource: ready(maybeZone.value).resource };
}

export function* list({
  token,
}: {
  readonly token: CloudflareToken;
}): Effect.fn.Return<ReadonlyArray<{ readonly id: string; readonly name: string; readonly nameServers: string[] }>, CloudflareFailure, CloudflareHttp> {
  return (yield* pages({ token, maybeName: Option.none() })).map((zone) => ready(zone).resource);
}

/** A zone has nothing to change: `changes` is empty. Read it again. */
export function* update(
  input: OnZone,
): Effect.fn.Return<
  | { readonly status: "ready"; readonly resource: { readonly id: string; readonly name: string; readonly nameServers: string[] } }
  | { readonly status: "missing" },
  CloudflareFailure,
  CloudflareHttp
> {
  const read = yield* get(input);
  return read.status === "missing" ? read : { status: "ready", resource: read.resource };
}

export function* remove(input: OnZone): Effect.fn.Return<{ readonly status: "removed" } | { readonly status: "missing" }, CloudflareFailure, CloudflareHttp> {
  const maybeZone = yield* zoneAt(input);
  if (Option.isNone(maybeZone)) return { status: "missing" };
  const http = yield* CloudflareHttp;
  const doing = "deleting the zone";
  const answer = yield* http.api({ ...USUAL_REQUEST, token: input.token, method: "DELETE", path: ["zones", maybeZone.value.lastingId] });
  if (isMissing(answer)) return { status: "missing" };
  const { success, errors } = yield* bodyOf({ schema: Removed, answer, doing });
  if (!success) return yield* refusalIn({ errors, doing });
  return { status: "removed" };
}
