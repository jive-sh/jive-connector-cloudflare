import { Array as Arr, Option, Record, Schema, type Effect } from "effect";
import { reachIncludes } from "jive-abstract-connector";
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
export const CLOUDFLARE_ZONE_ID = /^[a-f0-9]{32}$/;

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
  /** Cloudflare's own 32-hex zone id. Not a field of the resource. */
  readonly lastingId: string;
}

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

/** The zone with Cloudflare id `zoneId` on the token's account, or none. */
export function* foundById({
  token,
  zoneId,
}: {
  readonly token: CloudflareToken;
  readonly zoneId: string;
}): Effect.fn.Return<Option.Option<Zone>, CloudflareFailure, CloudflareHttp> {
  if (!CLOUDFLARE_ZONE_ID.test(zoneId)) return Option.none();
  const http = yield* CloudflareHttp;
  const doing = "reading the zone";
  const answer = yield* http.api({ ...USUAL_REQUEST, token, path: ["zones", zoneId] });
  if (isMissing(answer)) return Option.none();
  const zone = yield* resultOf({ body: yield* bodyOf({ schema: ZoneOne, answer, doing }), doing });
  if (!Option.contains(zone.account.id, token.accountId)) return Option.none();
  return Option.some(zoneOf(zone));
}

export function* create({
  token,
  spec,
}: {
  readonly token: CloudflareToken;
  readonly spec: { readonly name: string };
}): Effect.fn.Return<
  | { readonly status: "ready"; readonly resource: { readonly id: string; readonly name: string; readonly nameServers: string[] } }
  | { readonly status: "refused"; readonly reason: string },
  CloudflareFailure,
  CloudflareHttp
> {
  if (!isZoneName(spec.name)) return { status: "refused", reason: `"${spec.name}" isn't a zone name Cloudflare accepts` };
  if (token.accountId === "") return { status: "refused", reason: "the credential names no Cloudflare account" };
  const maybeZone = yield* found({ token, name: spec.name });
  if (Option.isSome(maybeZone)) return ready(maybeZone.value);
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
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
  readonly reach: ReadonlyArray<string>;
}

/** The zone an id (domain name or 32-hex Cloudflare zone id) names on the account, enforcing connection reach. */
function* zoneAt({ token, id, parts, reach }: OnZone): Effect.fn.Return<Option.Option<Zone>, CloudflareFailure, CloudflareHttp> {
  const maybeName = Record.get(parts, "zone");
  const maybeZone = CLOUDFLARE_ZONE_ID.test(id)
    ? yield* foundById({ token, zoneId: id })
    : Option.isSome(maybeName)
      ? yield* found({ token, name: maybeName.value })
      : yield* failure("that is no zone id");
  if (Option.isSome(maybeZone) && !reachIncludes(reach, maybeZone.value.name)) {
    return yield* failure(`the connection doesn't reach "${maybeZone.value.name.toLowerCase()}"`);
  }
  return maybeZone;
}

export function* resolve({
  token,
  name,
  parts,
}: {
  readonly token: CloudflareToken;
  readonly name: string;
  readonly parts: Readonly<Record<string, string>>;
}): Effect.fn.Return<{ readonly status: "resolved"; readonly immutableId: string } | { readonly status: "not_found" }, CloudflareFailure, CloudflareHttp> {
  const zoneName = Option.getOrElse(Record.get(parts, "zone"), () => name);
  const maybeZone = yield* found({ token, name: zoneName });
  return Option.isNone(maybeZone) ? { status: "not_found" } : { status: "resolved", immutableId: maybeZone.value.lastingId };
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
