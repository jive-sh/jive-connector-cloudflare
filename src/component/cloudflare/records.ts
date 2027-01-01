import type { Infer } from "convex/values";
import { Option, Record, Schema, pipe, type Effect } from "effect";
import { reachIncludes } from "jive-abstract-connector";
import type { domainHost } from "jive-resource-provider-domain-host";
import { bodyOf, enveloped, isMissing, refusalIn, resultOf } from "./answers";
import { failure, type CloudflareFailure } from "./failure";
import { CloudflareHttp, USUAL_REQUEST, type CloudflareToken } from "./http/interface";
import { recordNameIn } from "./names";
import { formatRecord, givenTtl, parseValue, ttlToWrite, type RecordWrite } from "./values";
import { CLOUDFLARE_ZONE_ID, found as foundZone, foundById as foundZoneById } from "./zones";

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

const PageInfo = Schema.Struct({ cursor: Schema.OptionFromOptionalKey(Schema.String) });

const DnsData = Schema.Struct({
  flags: Schema.OptionFromOptionalKey(Schema.Number),
  tag: Schema.OptionFromOptionalKey(Schema.String),
  value: Schema.OptionFromOptionalKey(Schema.String),
  port: Schema.OptionFromOptionalKey(Schema.Number),
  priority: Schema.OptionFromOptionalKey(Schema.Number),
  target: Schema.OptionFromOptionalKey(Schema.String),
  weight: Schema.OptionFromOptionalKey(Schema.Number),
});

const DnsRecord = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  type: Schema.String,
  ttl: Schema.OptionFromOptionalKey(Schema.Number),
  content: Schema.OptionFromOptionalKey(Schema.String),
  priority: Schema.OptionFromOptionalKey(Schema.Number),
  data: Schema.OptionFromOptionalKey(DnsData),
});
const RecordList = enveloped({ result: Schema.Array(DnsRecord), info: PageInfo });
const RecordOne = enveloped({ result: DnsRecord, info: PageInfo });
const Removed = enveloped({ result: Schema.Unknown, info: PageInfo });

/** A record as the provider answers it: null for Cloudflare's automatic TTL. */
const DnsResource = Schema.Struct({
  id: Schema.String,
  zone: Schema.String,
  name: Schema.String,
  type: Schema.String,
  value: Schema.String,
  ttlSeconds: Schema.OptionFromNullOr(Schema.Number),
});
type DnsResource = typeof DnsResource.Encoded;
const encodeResource = Schema.encodeSync(DnsResource);

/** A record Cloudflare keeps in `zone`. */
interface KeptRecord {
  readonly zone: string;
  /** Cloudflare's own record id. */
  readonly lastingId: string;
  readonly name: string;
  readonly type: string;
  readonly value: string;
  readonly maybeTtlSeconds: Option.Option<number>;
}

const fieldsOf = (written: RecordWrite): { readonly [key: string]: unknown } => {
  if (written.kind === "content") return { content: written.content };
  if (written.kind === "mx") return { priority: written.priority, content: written.content };
  if (written.kind === "srv") return { data: { priority: written.priority, weight: written.weight, port: written.port, target: written.target } };
  return { data: { flags: written.flags, tag: written.tag, value: written.value } };
};

const writeBody = (type: string, name: string, ttl: number, written: RecordWrite): { readonly [key: string]: unknown } => ({
  type,
  name,
  ttl,
  ...fieldsOf(written),
});

/** The record Cloudflare answered, or none when this connector can't write its type as one value. */
const keptRecord = (zone: string, body: (typeof DnsRecord)["Type"]): Option.Option<KeptRecord> =>
  pipe(
    formatRecord(body),
    Option.filter(() => RECORD_PART.test(body.id)),
    Option.map((value) => ({ zone, lastingId: body.id, name: body.name, type: body.type, value, maybeTtlSeconds: givenTtl(body.ttl) })),
  );

const resourceOf = ({ zone, lastingId, name, type, value, maybeTtlSeconds }: KeptRecord): DnsResource =>
  encodeResource({ id: `${zone}/${lastingId}`, zone, name, type, value, ttlSeconds: maybeTtlSeconds });

/** The zone and record an id names, or none when it isn't a record's. */
const placeOf = (parts: Readonly<Record<string, string>>): Option.Option<{ readonly zone: string; readonly recordId: string }> =>
  Option.all({ zone: Record.get(parts, "zone"), recordId: Record.get(parts, "record") });

/** An opaque immutable record id (`<32-hex zoneId>/<recordId>`), or none when it isn't one. */
const opaqueRecordOf = (id: string): Option.Option<{ readonly cloudflareZoneId: string; readonly recordId: string }> => {
  const segments = id.split("/");
  if (segments.length !== 2) return Option.none();
  const [cloudflareZoneId = "", recordId = ""] = segments;
  if (!CLOUDFLARE_ZONE_ID.test(cloudflareZoneId) || !RECORD_PART.test(recordId)) return Option.none();
  return Option.some({ cloudflareZoneId, recordId });
};

function* zoneId({
  token,
  zone,
}: {
  readonly token: CloudflareToken;
  readonly zone: string;
}): Effect.fn.Return<Option.Option<string>, CloudflareFailure, CloudflareHttp> {
  const maybeZone = yield* foundZone({ token, name: zone });
  return Option.map(maybeZone, ({ lastingId }) => lastingId);
}

function* recordPages({
  token,
  zone,
  cloudflareZoneId,
}: {
  readonly token: CloudflareToken;
  readonly zone: string;
  readonly cloudflareZoneId: string;
}): Effect.fn.Return<ReadonlyArray<DnsResource>, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const doing = "listing the records";
  const found: Array<DnsResource> = [];
  // Cloudflare answers the first page to an empty cursor.
  let cursor = "";
  const seen = new Set([cursor]);
  for (let page = 0; page < MOST_PAGES; page += 1) {
    const answer = yield* http.api({
      ...USUAL_REQUEST,
      token,
      path: ["zones", cloudflareZoneId, "dns_records"],
      query: { cursor, per_page: String(PER_PAGE) },
    });
    const body = yield* bodyOf({ schema: RecordList, answer, doing });
    const result = yield* resultOf({ body, doing });
    for (const one of result) {
      const maybeRecord = keptRecord(zone, one);
      if (Option.isNone(maybeRecord)) return yield* failure(`${doing}: a record isn't a type this connector can write as one value`);
      found.push(resourceOf(maybeRecord.value));
    }
    const maybeNext = Option.filter(
      Option.flatMap(body.result_info, (info) => info.cursor),
      (next) => !seen.has(next),
    );
    if (Option.isNone(maybeNext) || result.length < PER_PAGE) return found;
    cursor = maybeNext.value;
    seen.add(cursor);
  }
  return yield* failure(`${doing}: there are more than ${PER_PAGE * MOST_PAGES}`);
}

function* readOne({
  token,
  zone,
  cloudflareZoneId,
  recordId,
}: {
  readonly token: CloudflareToken;
  readonly zone: string;
  readonly cloudflareZoneId: string;
  readonly recordId: string;
}): Effect.fn.Return<Option.Option<KeptRecord>, CloudflareFailure, CloudflareHttp> {
  if (!RECORD_PART.test(recordId)) return Option.none();
  const http = yield* CloudflareHttp;
  const doing = "reading the record";
  const answer = yield* http.api({ ...USUAL_REQUEST, token, path: ["zones", cloudflareZoneId, "dns_records", recordId] });
  if (isMissing(answer)) return Option.none();
  const body = yield* bodyOf({ schema: RecordOne, answer, doing });
  const maybeRecord = keptRecord(zone, yield* resultOf({ body, doing }));
  if (Option.isNone(maybeRecord)) return yield* failure(`${doing}: the record isn't a type this connector can write as one value`);
  return maybeRecord;
}

/** The record a write answered with. */
function* written({
  answer,
  zone,
  doing,
}: {
  readonly answer: Parameters<typeof isMissing>[0];
  readonly zone: string;
  readonly doing: string;
}): Effect.fn.Return<{ readonly status: "ready"; readonly resource: DnsResource }, CloudflareFailure> {
  const body = yield* bodyOf({ schema: RecordOne, answer, doing });
  const maybeRecord = keptRecord(zone, yield* resultOf({ body, doing }));
  if (Option.isNone(maybeRecord)) return yield* failure(`${doing}: Cloudflare's record isn't a type this connector can write as one value`);
  return { status: "ready", resource: resourceOf(maybeRecord.value) };
}

const WRONG_TTL = "ttlSeconds is 1 for automatic, or a whole number of seconds from 30 to 86400";

export function* create({
  token,
  spec,
}: {
  readonly token: CloudflareToken;
  readonly spec: Infer<typeof domainHost.resourceTypes.record.spec>;
}): Effect.fn.Return<
  { readonly status: "ready"; readonly resource: DnsResource } | { readonly status: "refused"; readonly reason: string },
  CloudflareFailure,
  CloudflareHttp
> {
  const maybeName = recordNameIn(spec.name, spec.zone);
  const maybeValue = parseValue(spec.type, spec.value);
  const maybeTtl = ttlToWrite(Option.fromUndefinedOr(spec.ttlSeconds));
  if (Option.isNone(maybeName)) return { status: "refused", reason: `"${spec.name}" isn't a DNS name Cloudflare accepts in "${spec.zone}"` };
  if (Option.isNone(maybeValue))
    return {
      status: "refused",
      reason: `"${spec.type}" can't be written as one value: content types use the value itself, MX is "priority content", SRV is "priority weight port target", and CAA is "flags tag value"`,
    };
  if (Option.isNone(maybeTtl)) return { status: "refused", reason: WRONG_TTL };
  const maybeZone = yield* zoneId({ token, zone: spec.zone });
  if (Option.isNone(maybeZone)) return { status: "refused", reason: `Cloudflare listed no zone named "${spec.zone}" on this account` };
  const http = yield* CloudflareHttp;
  const answer = yield* http.api({
    ...USUAL_REQUEST,
    token,
    method: "POST",
    path: ["zones", maybeZone.value, "dns_records"],
    maybeBody: Option.some(writeBody(spec.type.toUpperCase(), maybeName.value, maybeTtl.value, maybeValue.value)),
  });
  return yield* written({ answer, zone: spec.zone, doing: "creating the record" });
}

export interface OnRecord {
  readonly token: CloudflareToken;
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
  readonly reach: ReadonlyArray<string>;
}

/** The record an id (`<zone>/<record>` or `<zoneId>/<recordId>`) names, enforcing connection reach. */
function* recordAt({
  token,
  id,
  parts,
  reach,
}: OnRecord): Effect.fn.Return<Option.Option<{ readonly cloudflareZoneId: string; readonly record: KeptRecord }>, CloudflareFailure, CloudflareHttp> {
  const maybeOpaque = opaqueRecordOf(id);
  if (Option.isSome(maybeOpaque)) {
    const { cloudflareZoneId, recordId } = maybeOpaque.value;
    const maybeZone = yield* foundZoneById({ token, zoneId: cloudflareZoneId });
    if (Option.isNone(maybeZone)) return Option.none();
    if (!reachIncludes(reach, maybeZone.value.name)) {
      return yield* failure(`the connection doesn't reach "${maybeZone.value.name.toLowerCase()}"`);
    }
    const maybeRecord = yield* readOne({ token, zone: maybeZone.value.id, cloudflareZoneId: maybeZone.value.lastingId, recordId });
    return Option.map(maybeRecord, (record) => ({ cloudflareZoneId: maybeZone.value.lastingId, record }));
  }
  const maybePlace = placeOf(parts);
  if (Option.isNone(maybePlace)) return yield* failure("that is no record id");
  const { zone, recordId } = maybePlace.value;
  const maybeZone = yield* foundZone({ token, name: zone });
  if (Option.isNone(maybeZone)) return Option.none();
  if (!reachIncludes(reach, maybeZone.value.name)) {
    return yield* failure(`the connection doesn't reach "${maybeZone.value.name.toLowerCase()}"`);
  }
  const maybeRecord = yield* readOne({ token, zone: maybeZone.value.id, cloudflareZoneId: maybeZone.value.lastingId, recordId });
  return Option.map(maybeRecord, (record) => ({ cloudflareZoneId: maybeZone.value.lastingId, record }));
}

export function* resolve({
  token,
  parts,
}: {
  readonly token: CloudflareToken;
  readonly parts: Readonly<Record<string, string>>;
}): Effect.fn.Return<{ readonly status: "resolved"; readonly immutableId: string } | { readonly status: "not_found" }, CloudflareFailure, CloudflareHttp> {
  const maybePlace = placeOf(parts);
  if (Option.isNone(maybePlace)) return { status: "not_found" };
  const { zone, recordId } = maybePlace.value;
  const maybeZone = yield* foundZone({ token, name: zone });
  if (Option.isNone(maybeZone)) return { status: "not_found" };
  const maybeRecord = yield* readOne({ token, zone: maybeZone.value.id, cloudflareZoneId: maybeZone.value.lastingId, recordId });
  if (Option.isNone(maybeRecord)) return { status: "not_found" };
  return { status: "resolved", immutableId: `${maybeZone.value.lastingId}/${maybeRecord.value.lastingId}` };
}

export function* get(
  input: OnRecord,
): Effect.fn.Return<{ readonly status: "found"; readonly resource: DnsResource } | { readonly status: "missing" }, CloudflareFailure, CloudflareHttp> {
  const maybeFound = yield* recordAt(input);
  return Option.isNone(maybeFound) ? { status: "missing" } : { status: "found", resource: resourceOf(maybeFound.value.record) };
}

export function* list({
  token,
  parent,
}: {
  readonly token: CloudflareToken;
  readonly parent: { readonly zone: string };
}): Effect.fn.Return<ReadonlyArray<DnsResource>, CloudflareFailure, CloudflareHttp> {
  const maybeZone = yield* zoneId({ token, zone: parent.zone });
  if (Option.isNone(maybeZone)) return yield* failure(`listing the records: Cloudflare listed no zone named "${parent.zone}" on this account`);
  return yield* recordPages({ token, zone: parent.zone, cloudflareZoneId: maybeZone.value });
}

export function* update({
  changes,
  ...on
}: OnRecord & {
  readonly changes: Infer<typeof domainHost.resourceTypes.record.changes>;
}): Effect.fn.Return<
  { readonly status: "ready"; readonly resource: DnsResource } | { readonly status: "missing" } | { readonly status: "refused"; readonly reason: string },
  CloudflareFailure,
  CloudflareHttp
> {
  const maybeFound = yield* recordAt(on);
  if (Option.isNone(maybeFound)) return { status: "missing" };
  const { cloudflareZoneId, record: current } = maybeFound.value;
  const maybeNewValue = Option.fromUndefinedOr(changes.value);
  const maybeNewTtl = Option.fromUndefinedOr(changes.ttlSeconds);
  if (Option.isNone(maybeNewValue) && Option.isNone(maybeNewTtl)) return { status: "ready", resource: resourceOf(current) };
  // The edit body documents name, ttl, and type together, so a change resends the fields it does not change.
  const maybeValue = parseValue(
    current.type,
    Option.getOrElse(maybeNewValue, () => current.value),
  );
  const maybeTtl = ttlToWrite(Option.orElse(maybeNewTtl, () => current.maybeTtlSeconds));
  if (Option.isNone(maybeValue)) return { status: "refused", reason: `"${current.type}" can't be written as one value` };
  if (Option.isNone(maybeTtl)) return { status: "refused", reason: WRONG_TTL };
  const http = yield* CloudflareHttp;
  const answer = yield* http.api({
    ...USUAL_REQUEST,
    token: on.token,
    method: "PATCH",
    path: ["zones", cloudflareZoneId, "dns_records", current.lastingId],
    maybeBody: Option.some(writeBody(current.type, current.name, maybeTtl.value, maybeValue.value)),
  });
  if (isMissing(answer)) return { status: "missing" };
  return yield* written({ answer, zone: current.zone, doing: "updating the record" });
}

export function* remove(on: OnRecord): Effect.fn.Return<{ readonly status: "removed" } | { readonly status: "missing" }, CloudflareFailure, CloudflareHttp> {
  const maybeFound = yield* recordAt(on);
  if (Option.isNone(maybeFound)) return { status: "missing" };
  const { cloudflareZoneId, record: current } = maybeFound.value;
  const http = yield* CloudflareHttp;
  const doing = "deleting the record";
  const answer = yield* http.api({ ...USUAL_REQUEST, token: on.token, method: "DELETE", path: ["zones", cloudflareZoneId, "dns_records", current.lastingId] });
  if (isMissing(answer)) return { status: "missing" };
  const { success, errors } = yield* bodyOf({ schema: Removed, answer, doing });
  if (!success) return yield* refusalIn({ errors, doing });
  return { status: "removed" };
}
