import { Option, Schema, type Effect } from "effect";
import { decoded, isMissing, succeeded, unexpected } from "./answers";
import { CloudflareFailure } from "./failure";
import { CloudflareHttp, type CloudflareToken } from "./http/interface";
import { recordName } from "./names";
import { formatRecord, parseValue, ttlSecondsOf, ttlToSend, type RecordWrite } from "./values";
import { found as foundZone } from "./zones";

/**
 * DNS records in one zone. The record's zone is the zone in the request path: record answers no longer carry it.
 * https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/list/
 * https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/create/
 * https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/get/
 * https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/edit/
 * https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/delete/
 */

const PER_PAGE = 50;
const MOST_PAGES = 40;
const RECORD_PART = /^[A-Za-z0-9_-]+$/;

const Envelope = <A extends Schema.ConstraintDecoder<unknown>>(result: A) => Schema.fromJsonString(Schema.Struct({
  success: Schema.Boolean,
  errors: Schema.Array(Schema.Struct({ code: Schema.Number, message: Schema.String })),
  result: Schema.optionalKey(result),
  result_info: Schema.optionalKey(Schema.Struct({ cursor: Schema.optionalKey(Schema.String) })),
}));

const DnsData = Schema.Struct({
  flags: Schema.optionalKey(Schema.Number),
  tag: Schema.optionalKey(Schema.String),
  value: Schema.optionalKey(Schema.String),
  port: Schema.optionalKey(Schema.Number),
  priority: Schema.optionalKey(Schema.Number),
  target: Schema.optionalKey(Schema.String),
  weight: Schema.optionalKey(Schema.Number),
});

const DnsRecord = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  type: Schema.String,
  ttl: Schema.optionalKey(Schema.Number),
  content: Schema.optionalKey(Schema.String),
  priority: Schema.optionalKey(Schema.Number),
  data: Schema.optionalKey(DnsData),
});
const RecordList = Envelope(Schema.Array(DnsRecord));
const RecordOne = Envelope(DnsRecord);

export interface DnsResource {
  readonly id: string;
  readonly zone: string;
  readonly name: string;
  readonly type: string;
  readonly value: string;
  readonly ttlSeconds: number | null;
}

const allows = (maybeImmutableIds: Option.Option<ReadonlyArray<string>>, lastingId: string): boolean =>
  Option.match(maybeImmutableIds, { onNone: () => true, onSome: (pinned) => pinned.includes(lastingId) });

const fieldsOf = (written: RecordWrite): { readonly [key: string]: unknown } => {
  if (written.kind === "content") return { content: written.content };
  if (written.kind === "mx") return { priority: written.priority, content: written.content };
  if (written.kind === "srv") return { data: { priority: written.priority, weight: written.weight, port: written.port, target: written.target } };
  return { data: { flags: written.flags, tag: written.tag, value: written.value } };
};

const bodyOf = (type: string, name: string, ttl: number, written: RecordWrite): { readonly [key: string]: unknown } => ({ type, name, ttl, ...fieldsOf(written) });

interface DnsBody {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly ttl?: number;
  readonly content?: string;
  readonly priority?: number;
  readonly data?: {
    readonly flags?: number;
    readonly tag?: string;
    readonly value?: string;
    readonly port?: number;
    readonly priority?: number;
    readonly target?: string;
    readonly weight?: number;
  };
}

const resourceOf = (zone: string, body: DnsBody): DnsResource | null => {
  if (!RECORD_PART.test(body.id)) return null;
  const value = formatRecord(body);
  if (Option.isNone(value)) return null;
  return { id: `${zone}/${body.id}`, zone, name: body.name, type: body.type, value: value.value, ttlSeconds: ttlSecondsOf(body.ttl) };
};

function* zoneId({ token, zone }: { readonly token: CloudflareToken; readonly zone: string }): Effect.fn.Return<Option.Option<string>, CloudflareFailure, CloudflareHttp> {
  const maybe = yield* foundZone({ token, name: zone });
  return Option.map(maybe, (found) => found.zone.lastingId);
}

function* recordPages({ token, zone, cloudflareZoneId }: {
  readonly token: CloudflareToken;
  readonly zone: string;
  readonly cloudflareZoneId: string;
}): Effect.fn.Return<ReadonlyArray<DnsResource>, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const doing = "listing the records";
  const found: Array<DnsResource> = [];
  let cursor = "";
  const seen = new Set<string>();
  for (let page = 0; page < MOST_PAGES; page += 1) {
    const answer = yield* http.api({
      token,
      method: "GET",
      path: ["zones", cloudflareZoneId, "dns_records"],
      query: { cursor, per_page: String(PER_PAGE) },
    });
    if (!succeeded(answer)) return yield* unexpected({ answer, doing });
    const body = yield* decoded({ schema: RecordList, answer, doing });
    if (!body.success || body.result === undefined) return yield* new CloudflareFailure({ message: `${doing}: ${body.errors[0]?.message ?? "Cloudflare refused"}` });
    for (const one of body.result) {
      const resource = resourceOf(zone, one);
      if (resource === null) return yield* new CloudflareFailure({ message: `${doing}: a record isn't a type this connector can write as one value` });
      found.push(resource);
    }
    const next = body.result_info?.cursor ?? "";
    if (next === "" || seen.has(next) || body.result.length < PER_PAGE) return found;
    seen.add(next);
    cursor = next;
  }
  return yield* new CloudflareFailure({ message: `${doing}: there are more than ${PER_PAGE * MOST_PAGES}` });
}

function* readOne({ token, zone, cloudflareZoneId, recordId }: {
  readonly token: CloudflareToken;
  readonly zone: string;
  readonly cloudflareZoneId: string;
  readonly recordId: string;
}): Effect.fn.Return<Option.Option<DnsResource & { readonly lastingId: string }>, CloudflareFailure, CloudflareHttp> {
  if (!RECORD_PART.test(recordId)) return Option.none();
  const http = yield* CloudflareHttp;
  const doing = "reading the record";
  const answer = yield* http.api({ token, method: "GET", path: ["zones", cloudflareZoneId, "dns_records", recordId] });
  if (isMissing(answer)) return Option.none();
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const body = yield* decoded({ schema: RecordOne, answer, doing });
  if (!body.success || body.result === undefined) return yield* new CloudflareFailure({ message: `${doing}: ${body.errors[0]?.message ?? "Cloudflare refused"}` });
  const resource = resourceOf(zone, body.result);
  if (resource === null) return yield* new CloudflareFailure({ message: `${doing}: the record isn't a type this connector can write as one value` });
  return Option.some({ ...resource, lastingId: body.result.id });
}

export function* create({ token, spec, maybeImmutableIds }: {
  readonly token: CloudflareToken;
  readonly spec: { readonly zone: string; readonly name: string; readonly type: string; readonly value: string; readonly ttlSeconds?: number };
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}): Effect.fn.Return<
  { readonly status: "ready"; readonly resource: DnsResource } | { readonly status: "refused"; readonly reason: string },
  CloudflareFailure,
  CloudflareHttp
> {
  const name = recordName(spec.name, spec.zone);
  const written = parseValue(spec.type, spec.value);
  const ttl = ttlToSend(spec.ttlSeconds);
  if (name === null) return { status: "refused", reason: `"${spec.name}" isn't a DNS name Cloudflare accepts in "${spec.zone}"` };
  if (Option.isNone(written)) return { status: "refused", reason: `"${spec.type}" can't be written as one value: content types use the value itself, MX is "priority content", SRV is "priority weight port target", and CAA is "flags tag value"` };
  if (ttl === null) return { status: "refused", reason: "ttlSeconds is 1 for automatic, or a whole number of seconds from 30 to 86400" };
  // Creating a record is authorized on its zone, which can't carry a pin. A pin here would name some other resource.
  if (Option.isSome(maybeImmutableIds)) return { status: "refused", reason: "a grant that creates a record names its zone, which has no record id to pin" };
  const maybeZone = yield* zoneId({ token, zone: spec.zone });
  if (Option.isNone(maybeZone)) return { status: "refused", reason: `Cloudflare listed no zone named "${spec.zone}" on this account` };
  const http = yield* CloudflareHttp;
  const doing = "creating the record";
  const answer = yield* http.api({
    token,
    method: "POST",
    path: ["zones", maybeZone.value, "dns_records"],
    body: bodyOf(spec.type.toUpperCase(), name, ttl, written.value),
  });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const body = yield* decoded({ schema: RecordOne, answer, doing });
  if (!body.success || body.result === undefined) return yield* new CloudflareFailure({ message: `${doing}: ${body.errors[0]?.message ?? "Cloudflare refused"}` });
  const resource = resourceOf(spec.zone, body.result);
  if (resource === null) return yield* new CloudflareFailure({ message: `${doing}: Cloudflare's record isn't a type this connector can write as one value` });
  return { status: "ready", resource };
}

export function* get({ token, parts, maybeImmutableIds }: {
  readonly token: CloudflareToken;
  readonly parts: Readonly<Record<string, string>>;
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}): Effect.fn.Return<{ readonly status: "found"; readonly resource: DnsResource } | { readonly status: "missing" }, CloudflareFailure, CloudflareHttp> {
  const zone = parts["zone"];
  const recordId = parts["record"];
  if (zone === undefined || recordId === undefined) return { status: "missing" };
  const maybeZone = yield* zoneId({ token, zone });
  if (Option.isNone(maybeZone)) return { status: "missing" };
  const maybe = yield* readOne({ token, zone, cloudflareZoneId: maybeZone.value, recordId });
  if (Option.isNone(maybe) || !allows(maybeImmutableIds, maybe.value.lastingId)) return { status: "missing" };
  return { status: "found", resource: { id: maybe.value.id, zone: maybe.value.zone, name: maybe.value.name, type: maybe.value.type, value: maybe.value.value, ttlSeconds: maybe.value.ttlSeconds } };
}

export function* list({ token, parent }: {
  readonly token: CloudflareToken;
  readonly parent: { readonly zone: string };
}): Effect.fn.Return<ReadonlyArray<DnsResource>, CloudflareFailure, CloudflareHttp> {
  const maybeZone = yield* zoneId({ token, zone: parent.zone });
  if (Option.isNone(maybeZone)) return yield* new CloudflareFailure({ message: `listing the records: Cloudflare listed no zone named "${parent.zone}" on this account` });
  return yield* recordPages({ token, zone: parent.zone, cloudflareZoneId: maybeZone.value });
}

export function* update({ token, parts, changes, maybeImmutableIds }: {
  readonly token: CloudflareToken;
  readonly parts: Readonly<Record<string, string>>;
  readonly changes: { readonly value?: string; readonly ttlSeconds?: number };
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}): Effect.fn.Return<
  { readonly status: "ready"; readonly resource: DnsResource } | { readonly status: "missing" } | { readonly status: "refused"; readonly reason: string },
  CloudflareFailure,
  CloudflareHttp
> {
  const current = yield* get({ token, parts, maybeImmutableIds });
  if (current.status === "missing") return current;
  if (changes.value === undefined && changes.ttlSeconds === undefined) return { status: "ready", resource: current.resource };
  // The edit body documents name, ttl, and type together, so a change resends the fields it does not change.
  const nextValue = changes.value ?? current.resource.value;
  const parsed = parseValue(current.resource.type, nextValue);
  const ttl = ttlToSend(changes.ttlSeconds ?? (current.resource.ttlSeconds === null ? undefined : current.resource.ttlSeconds));
  if (Option.isNone(parsed)) return { status: "refused", reason: `"${current.resource.type}" can't be written as one value` };
  if (ttl === null) return { status: "refused", reason: "ttlSeconds is 1 for automatic, or a whole number of seconds from 30 to 86400" };
  const zone = parts["zone"];
  const recordId = parts["record"];
  if (zone === undefined || recordId === undefined) return { status: "missing" };
  const maybeZone = yield* zoneId({ token, zone });
  if (Option.isNone(maybeZone)) return { status: "missing" };
  const patch = bodyOf(current.resource.type, current.resource.name, ttl, parsed.value);
  const http = yield* CloudflareHttp;
  const doing = "updating the record";
  const answer = yield* http.api({ token, method: "PATCH", path: ["zones", maybeZone.value, "dns_records", recordId], body: patch });
  if (isMissing(answer)) return { status: "missing" };
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const body = yield* decoded({ schema: RecordOne, answer, doing });
  if (!body.success || body.result === undefined) return yield* new CloudflareFailure({ message: `${doing}: ${body.errors[0]?.message ?? "Cloudflare refused"}` });
  const resource = resourceOf(zone, body.result);
  if (resource === null) return yield* new CloudflareFailure({ message: `${doing}: Cloudflare's record isn't a type this connector can write as one value` });
  return { status: "ready", resource };
}

export function* remove({ token, parts, maybeImmutableIds }: {
  readonly token: CloudflareToken;
  readonly parts: Readonly<Record<string, string>>;
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}): Effect.fn.Return<{ readonly status: "removed" } | { readonly status: "missing" }, CloudflareFailure, CloudflareHttp> {
  const current = yield* get({ token, parts, maybeImmutableIds });
  if (current.status === "missing") return current;
  const zone = parts["zone"];
  const recordId = parts["record"];
  if (zone === undefined || recordId === undefined) return { status: "missing" };
  const maybeZone = yield* zoneId({ token, zone });
  if (Option.isNone(maybeZone)) return { status: "missing" };
  const http = yield* CloudflareHttp;
  const doing = "deleting the record";
  const answer = yield* http.api({ token, method: "DELETE", path: ["zones", maybeZone.value, "dns_records", recordId] });
  if (isMissing(answer)) return { status: "missing" };
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const body = yield* decoded({ schema: Envelope(Schema.Unknown), answer, doing });
  if (!body.success) return yield* new CloudflareFailure({ message: `${doing}: ${body.errors[0]?.message ?? "Cloudflare refused"}` });
  return { status: "removed" };
}
