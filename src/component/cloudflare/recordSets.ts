import type { Infer } from "convex/values";
import { Array as Arr, Option, Record, Result, Schema, pipe, type Effect } from "effect";
import { reachIncludes } from "jive-abstract-connector";
import { recordSetId, type domainHost } from "jive-resource-provider-domain-host";
import { bodyOf, enveloped, isMissing, refusalIn, resultOf } from "./answers";
import { failure, type CloudflareFailure } from "./failure";
import { CloudflareHttp, USUAL_REQUEST, type CloudflareToken } from "./http/interface";
import { isZoneName } from "./names";
import { formatRecord, givenTtl, parseValue, ttlToWrite, type RecordWrite } from "./values";
import { CLOUDFLARE_ZONE_ID, found as foundZone, foundById as foundZoneById } from "./zones";

/**
 * DNS record sets (RRsets) in one zone, addressed by `<zone>/<relative owner name>/<type>`.
 * Uses Cloudflare's `GET /zones/{zone_id}/dns_records` with `name` and `type` filters for O(1) lookups and
 * reconciles multi-value RRsets without exposing or mutating unrelated hostnames or record types.
 */

const PER_PAGE = 50;
const MOST_PAGES = 40;
const AUTOMATIC_TTL = 1;
const RECORD_PART = /^[A-Za-z0-9_-]+$/;
const RECORD_NAME = /^[A-Za-z0-9_.-]+$/;
const WRONG_TTL = "ttlSeconds is 1 for automatic, or a whole number of seconds from 30 to 86400";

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
type RawDnsRecord = (typeof DnsRecord)["Type"];

const RecordList = enveloped({ result: Schema.Array(DnsRecord), info: PageInfo });
const RecordOne = enveloped({ result: DnsRecord, info: PageInfo });
const Removed = enveloped({ result: Schema.Unknown, info: PageInfo });

/** A record set as the provider answers it: null for Cloudflare's automatic TTL. */
const encodeTtl = Schema.encodeSync(Schema.Struct({ ttlSeconds: Schema.OptionFromNullOr(Schema.Number) }));
type DnsRecordSetResource = Infer<typeof domainHost.resourceTypes.recordSet.resource>;
type FoundRecordSet = { readonly status: "found"; readonly resource: DnsRecordSetResource } | { readonly status: "missing" };
type CreatedRecordSet = { readonly status: "ready"; readonly resource: DnsRecordSetResource } | { readonly status: "refused"; readonly reason: string };
type UpdatedRecordSet = CreatedRecordSet | { readonly status: "missing" };
type ReconciledRecordSet = { readonly status: "ready"; readonly resource: DnsRecordSetResource } | { readonly status: "missing" };
type RemovedRecordSet = { readonly status: "removed" } | { readonly status: "missing" };

interface KeptRecord {
  readonly lastingId: string;
  readonly name: string;
  readonly type: string;
  readonly value: string;
  readonly maybeTtlSeconds: Option.Option<number>;
}

interface RecordSetPlace {
  readonly id: string;
  readonly zone: string;
  readonly name: string;
  readonly type: string;
  readonly fqdn: string;
}

interface ParsedValue {
  readonly value: string;
  readonly written: RecordWrite;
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

const keptRecord = (body: RawDnsRecord): Option.Option<KeptRecord> =>
  pipe(
    formatRecord(body),
    Option.filter(() => RECORD_PART.test(body.id)),
    Option.map((value) => ({ lastingId: body.id, name: body.name, type: body.type.toUpperCase(), value, maybeTtlSeconds: givenTtl(body.ttl) })),
  );

const ttlOf = (record: KeptRecord): number => Option.getOrElse(record.maybeTtlSeconds, () => AUTOMATIC_TTL);

const fqdnInZone = (relativeName: string, zone: string): Option.Option<string> => {
  const lowerZone = zone.toLowerCase();
  const lowerName = relativeName.toLowerCase();
  if (!isZoneName(lowerZone)) return Option.none();
  const fqdn = lowerName === "@" ? lowerZone : `${lowerName}.${lowerZone}`;
  if (fqdn.length < 1 || fqdn.length > 255 || !RECORD_NAME.test(fqdn)) return Option.none();
  if (fqdn.split(".").some((label) => label.length < 1)) return Option.none();
  return Option.some(fqdn);
};

const relativeNameInZone = (fqdn: string, zone: string): Option.Option<string> => {
  const lowerFqdn = fqdn.toLowerCase();
  const lowerZone = zone.toLowerCase();
  if (lowerFqdn === lowerZone) return Option.some("@");
  const suffix = `.${lowerZone}`;
  return lowerFqdn.endsWith(suffix) ? Option.some(lowerFqdn.slice(0, -suffix.length)) : Option.none();
};

const placeFromParts = (parts: Readonly<Record<string, string>>): Option.Option<RecordSetPlace> =>
  pipe(
    Option.all({ zone: Record.get(parts, "zone"), name: Record.get(parts, "name"), type: Record.get(parts, "type") }),
    Option.flatMap((named) => recordSetId.fromParts(named)),
    Option.flatMap((parsed) => {
      const lowerZone = parsed.parts.zone.toLowerCase();
      const lowerName = parsed.parts.name.toLowerCase();
      const upperType = parsed.parts.type.toUpperCase();
      return Option.map(fqdnInZone(lowerName, lowerZone), (fqdn) => ({ id: parsed.id, zone: lowerZone, name: lowerName, type: upperType, fqdn }));
    }),
  );

const resourceOf = (place: RecordSetPlace, records: ReadonlyArray<KeptRecord>): DnsRecordSetResource => ({
  id: place.id,
  zone: place.zone,
  name: place.name,
  type: place.type,
  values: records.map(({ value }) => value),
  ...encodeTtl({ ttlSeconds: Option.flatMap(Arr.head(records), ({ maybeTtlSeconds }) => maybeTtlSeconds) }),
});

const validateValues = (type: string, values: ReadonlyArray<string>): Result.Result<ReadonlyArray<ParsedValue>, string> => {
  if (values.length === 0) return Result.fail("a DNS record set must have at least one value");
  if (type === "CNAME" && values.length !== 1) return Result.fail("a CNAME record set must have exactly one value");
  const seen = new Set<string>();
  const items: Array<ParsedValue> = [];
  for (const value of values) {
    if (seen.has(value)) return Result.fail(`duplicate value "${value}" in DNS ${type} record set`);
    seen.add(value);
    const maybeWritten = parseValue(type, value);
    if (Option.isNone(maybeWritten)) {
      return Result.fail(
        `"${type}" can't be written as one value: content types use the value itself, MX is "priority content", SRV is "priority weight port target", and CAA is "flags tag value"`,
      );
    }
    items.push({ value, written: maybeWritten.value });
  }
  return Result.succeed(items);
};

/** Checks whether a CNAME write conflicts with existing A/AAAA records or duplicate CNAMEs without leaking record values. */
const cnameConflictReason = (fqdn: string, rawRecords: ReadonlyArray<RawDnsRecord>): Option.Option<string> => {
  const atName = rawRecords.filter((one) => one.name.toLowerCase() === fqdn.toLowerCase());
  const conflicting = atName.map((one) => one.type.toUpperCase()).filter((recordType) => recordType === "A" || recordType === "AAAA");
  const conflictingTypes = [...new Set(conflicting)].sort();
  if (conflictingTypes.length > 0) {
    return Option.some(`cannot set CNAME record set for "${fqdn}": conflicting ${conflictingTypes.join("/")} record already exists at "${fqdn}"`);
  }
  const existingCnames = atName.filter((one) => one.type.toUpperCase() === "CNAME");
  if (existingCnames.length > 1) {
    return Option.some(`cannot reconcile CNAME record set for "${fqdn}": multiple CNAME records already exist at "${fqdn}"`);
  }
  return Option.none();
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

/** Pages through Cloudflare's DNS records endpoint with optional `name` and `type` filters. */
function* queryRawRecords({
  token,
  cloudflareZoneId,
  maybeName,
  maybeType,
  doing,
}: {
  readonly token: CloudflareToken;
  readonly cloudflareZoneId: string;
  readonly maybeName: Option.Option<string>;
  readonly maybeType: Option.Option<string>;
  readonly doing: string;
}): Effect.fn.Return<ReadonlyArray<RawDnsRecord>, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const found: Array<RawDnsRecord> = [];
  let cursor = "";
  const seen = new Set([cursor]);
  for (let page = 0; page < MOST_PAGES; page += 1) {
    const query: Record<string, string> = { cursor, per_page: String(PER_PAGE) };
    if (Option.isSome(maybeName)) query["name"] = maybeName.value;
    if (Option.isSome(maybeType)) query["type"] = maybeType.value;
    const answer = yield* http.api({ ...USUAL_REQUEST, token, path: ["zones", cloudflareZoneId, "dns_records"], query });
    const body = yield* bodyOf({ schema: RecordList, answer, doing });
    const result = yield* resultOf({ body, doing });
    found.push(...result);
    const maybeCursor = Option.flatMap(body.result_info, (info) => info.cursor);
    const maybeNext = Option.filter(maybeCursor, (next) => !seen.has(next));
    if (Option.isNone(maybeNext) || result.length < PER_PAGE) return found;
    cursor = maybeNext.value;
    seen.add(cursor);
  }
  return yield* failure(`${doing}: there are more than ${PER_PAGE * MOST_PAGES}`);
}

function* keptMatching({
  rawRecords,
  place,
  doing,
}: {
  readonly rawRecords: ReadonlyArray<RawDnsRecord>;
  readonly place: RecordSetPlace;
  readonly doing: string;
}): Effect.fn.Return<ReadonlyArray<KeptRecord>, CloudflareFailure> {
  const kept: Array<KeptRecord> = [];
  for (const one of rawRecords) {
    if (one.name.toLowerCase() !== place.fqdn || one.type.toUpperCase() !== place.type) continue;
    const maybeRecord = keptRecord(one);
    if (Option.isNone(maybeRecord)) return yield* failure(`${doing}: a record isn't a type this connector can write as one value`);
    kept.push(maybeRecord.value);
  }
  return kept;
}

function* createOne({
  token,
  cloudflareZoneId,
  place,
  item,
  ttl,
  doing,
}: {
  readonly token: CloudflareToken;
  readonly cloudflareZoneId: string;
  readonly place: RecordSetPlace;
  readonly item: ParsedValue;
  readonly ttl: number;
  readonly doing: string;
}): Effect.fn.Return<KeptRecord, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const answer = yield* http.api({
    ...USUAL_REQUEST,
    token,
    method: "POST",
    path: ["zones", cloudflareZoneId, "dns_records"],
    maybeBody: Option.some(writeBody(place.type, place.fqdn, ttl, item.written)),
  });
  const body = yield* bodyOf({ schema: RecordOne, answer, doing });
  const maybeRecord = keptRecord(yield* resultOf({ body, doing }));
  if (Option.isNone(maybeRecord)) return yield* failure(`${doing}: Cloudflare's record isn't a type this connector can write as one value`);
  return maybeRecord.value;
}

function* patchOne({
  token,
  cloudflareZoneId,
  recordId,
  place,
  item,
  ttl,
  doing,
}: {
  readonly token: CloudflareToken;
  readonly cloudflareZoneId: string;
  readonly recordId: string;
  readonly place: RecordSetPlace;
  readonly item: ParsedValue;
  readonly ttl: number;
  readonly doing: string;
}): Effect.fn.Return<Option.Option<KeptRecord>, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const answer = yield* http.api({
    ...USUAL_REQUEST,
    token,
    method: "PATCH",
    path: ["zones", cloudflareZoneId, "dns_records", recordId],
    maybeBody: Option.some(writeBody(place.type, place.fqdn, ttl, item.written)),
  });
  if (isMissing(answer)) return Option.none();
  const body = yield* bodyOf({ schema: RecordOne, answer, doing });
  const maybeRecord = keptRecord(yield* resultOf({ body, doing }));
  if (Option.isNone(maybeRecord)) return yield* failure(`${doing}: Cloudflare's record isn't a type this connector can write as one value`);
  return maybeRecord;
}

function* deleteOne({
  token,
  cloudflareZoneId,
  recordId,
  doing,
}: {
  readonly token: CloudflareToken;
  readonly cloudflareZoneId: string;
  readonly recordId: string;
  readonly doing: string;
}): Effect.fn.Return<{ readonly status: "removed" }, CloudflareFailure, CloudflareHttp> {
  const http = yield* CloudflareHttp;
  const answer = yield* http.api({ ...USUAL_REQUEST, token, method: "DELETE", path: ["zones", cloudflareZoneId, "dns_records", recordId] });
  if (isMissing(answer)) return { status: "removed" };
  const { success, errors } = yield* bodyOf({ schema: Removed, answer, doing });
  if (!success) return yield* refusalIn({ errors, doing });
  return { status: "removed" };
}

/**
 * Reconciles `existing` records for `place` to match `desired` values and `desiredTtl`.
 * Single-record replacements update in place via `PATCH`; multi-value RRsets create new records before deleting stale ones.
 */
function* reconcileRecords({
  token,
  cloudflareZoneId,
  place,
  existing,
  desired,
  desiredTtl,
  createWhenPatchMissing,
  doing,
}: {
  readonly token: CloudflareToken;
  readonly cloudflareZoneId: string;
  readonly place: RecordSetPlace;
  readonly existing: ReadonlyArray<KeptRecord>;
  readonly desired: ReadonlyArray<ParsedValue>;
  readonly desiredTtl: number;
  readonly createWhenPatchMissing: boolean;
  readonly doing: string;
}): Effect.fn.Return<ReconciledRecordSet, CloudflareFailure, CloudflareHttp> {
  const maybeOnlyExisting = existing.length === 1 ? Arr.head(existing) : Option.none<KeptRecord>();
  const maybeOnlyDesired = desired.length === 1 ? Arr.head(desired) : Option.none<ParsedValue>();
  if (Option.isSome(maybeOnlyExisting) && Option.isSome(maybeOnlyDesired)) {
    const current = maybeOnlyExisting.value;
    const target = maybeOnlyDesired.value;
    if (current.value === target.value && ttlOf(current) === desiredTtl) {
      return { status: "ready", resource: resourceOf(place, [current]) };
    }
    const maybePatched = yield* patchOne({ token, cloudflareZoneId, recordId: current.lastingId, place, item: target, ttl: desiredTtl, doing });
    if (Option.isSome(maybePatched)) return { status: "ready", resource: resourceOf(place, [maybePatched.value]) };
    if (!createWhenPatchMissing) return { status: "missing" };
    const created = yield* createOne({ token, cloudflareZoneId, place, item: target, ttl: desiredTtl, doing });
    return { status: "ready", resource: resourceOf(place, [created]) };
  }

  const remaining = [...existing];
  const byValue = new Map<string, KeptRecord>();
  const toCreate: Array<ParsedValue> = [];
  const toPatch: Array<{ readonly current: KeptRecord; readonly target: ParsedValue }> = [];

  for (const target of desired) {
    const matchIndex = remaining.findIndex((one) => one.value === target.value);
    if (matchIndex >= 0) {
      const maybeMatched = Arr.head(remaining.splice(matchIndex, 1));
      if (Option.isSome(maybeMatched)) {
        const matched = maybeMatched.value;
        if (ttlOf(matched) === desiredTtl) {
          byValue.set(target.value, matched);
        } else {
          toPatch.push({ current: matched, target });
        }
      }
    } else {
      toCreate.push(target);
    }
  }

  for (const item of toCreate) {
    const created = yield* createOne({ token, cloudflareZoneId, place, item, ttl: desiredTtl, doing });
    byValue.set(item.value, created);
  }
  for (const { current, target } of toPatch) {
    const maybePatched = yield* patchOne({ token, cloudflareZoneId, recordId: current.lastingId, place, item: target, ttl: desiredTtl, doing });
    if (Option.isSome(maybePatched)) {
      byValue.set(target.value, maybePatched.value);
    } else if (createWhenPatchMissing) {
      const created = yield* createOne({ token, cloudflareZoneId, place, item: target, ttl: desiredTtl, doing });
      byValue.set(target.value, created);
    } else {
      return { status: "missing" };
    }
  }
  for (const stale of remaining) {
    yield* deleteOne({ token, cloudflareZoneId, recordId: stale.lastingId, doing });
  }

  const ordered = desired.flatMap(({ value }) => Option.toArray(Option.fromUndefinedOr(byValue.get(value))));
  return { status: "ready", resource: resourceOf(place, ordered) };
}

export interface OnRecordSet {
  readonly token: CloudflareToken;
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
  readonly reach: ReadonlyArray<string>;
}

/** An opaque immutable record set id (`<32-hex zoneId>/<name>/<type>`), or none when it isn't one. */
const opaqueRecordSetOf = (id: string): Option.Option<{ readonly cloudflareZoneId: string; readonly name: string; readonly type: string }> => {
  const segments = id.split("/");
  if (segments.length !== 3) return Option.none();
  const [cloudflareZoneId = "", name = "", type = ""] = segments;
  if (!CLOUDFLARE_ZONE_ID.test(cloudflareZoneId) || name === "" || type === "") return Option.none();
  return Option.some({ cloudflareZoneId, name, type });
};

/** Resolves a record set target from `<zone>/<name>/<type>` or opaque `<zoneId>/<name>/<type>`, enforcing reach. */
function* recordSetTarget({
  token,
  id,
  parts,
  reach,
}: OnRecordSet): Effect.fn.Return<Option.Option<{ readonly place: RecordSetPlace; readonly cloudflareZoneId: string }>, CloudflareFailure, CloudflareHttp> {
  const maybeOpaque = opaqueRecordSetOf(id);
  if (Option.isSome(maybeOpaque)) {
    const { cloudflareZoneId, name, type } = maybeOpaque.value;
    const maybeZone = yield* foundZoneById({ token, zoneId: cloudflareZoneId });
    if (Option.isNone(maybeZone)) return Option.none();
    if (!reachIncludes(reach, maybeZone.value.name)) {
      return yield* failure(`the connection doesn't reach "${maybeZone.value.name.toLowerCase()}"`);
    }
    const maybeResolved = placeFromParts({ zone: maybeZone.value.id, name, type });
    if (Option.isNone(maybeResolved)) return yield* failure("that is no recordSet id");
    return Option.some({ place: maybeResolved.value, cloudflareZoneId: maybeZone.value.lastingId });
  }
  const maybePlace = placeFromParts(parts);
  if (Option.isNone(maybePlace)) return yield* failure("that is no recordSet id");
  const place = maybePlace.value;
  const maybeZone = yield* foundZone({ token, name: place.zone });
  if (Option.isNone(maybeZone)) return Option.none();
  if (!reachIncludes(reach, maybeZone.value.name)) {
    return yield* failure(`the connection doesn't reach "${maybeZone.value.name.toLowerCase()}"`);
  }
  return Option.some({ place, cloudflareZoneId: maybeZone.value.lastingId });
}

export function* resolve({
  token,
  parts,
}: {
  readonly token: CloudflareToken;
  readonly parts: Readonly<Record<string, string>>;
}): Effect.fn.Return<{ readonly status: "resolved"; readonly immutableId: string } | { readonly status: "not_found" }, CloudflareFailure, CloudflareHttp> {
  const maybePlace = placeFromParts(parts);
  if (Option.isNone(maybePlace)) return { status: "not_found" };
  const place = maybePlace.value;
  const maybeZone = yield* foundZone({ token, name: place.zone });
  if (Option.isNone(maybeZone)) return { status: "not_found" };
  const doing = "resolving the record set";
  const rawRecords = yield* queryRawRecords({
    token,
    cloudflareZoneId: maybeZone.value.lastingId,
    maybeName: Option.some(place.fqdn),
    maybeType: Option.some(place.type),
    doing,
  });
  const matching = yield* keptMatching({ rawRecords, place, doing });
  if (matching.length === 0) return { status: "not_found" };
  return { status: "resolved", immutableId: `${maybeZone.value.lastingId}/${place.name}/${place.type.toLowerCase()}` };
}

export function* create({
  token,
  spec,
}: {
  readonly token: CloudflareToken;
  readonly spec: Infer<typeof domainHost.resourceTypes.recordSet.spec>;
}): Effect.fn.Return<CreatedRecordSet, CloudflareFailure, CloudflareHttp> {
  const maybePlace = placeFromParts({ zone: spec.zone, name: spec.name, type: spec.type });
  if (Option.isNone(maybePlace)) return { status: "refused", reason: `"${spec.zone}/${spec.name}/${spec.type}" isn't a DNS record set Cloudflare accepts` };
  const place = maybePlace.value;
  const validated = validateValues(place.type, spec.values);
  if (Result.isFailure(validated)) return { status: "refused", reason: validated.failure };
  const maybeTtl = ttlToWrite(Option.fromUndefinedOr(spec.ttlSeconds));
  if (Option.isNone(maybeTtl)) return { status: "refused", reason: WRONG_TTL };
  const maybeZone = yield* zoneId({ token, zone: place.zone });
  if (Option.isNone(maybeZone)) return { status: "refused", reason: `Cloudflare listed no zone named "${place.zone}" on this account` };

  const doing = "creating the record set";
  const rawRecords = yield* queryRawRecords({
    token,
    cloudflareZoneId: maybeZone.value,
    maybeName: Option.some(place.fqdn),
    maybeType: place.type === "CNAME" ? Option.none() : Option.some(place.type),
    doing,
  });
  if (place.type === "CNAME") {
    const maybeConflict = cnameConflictReason(place.fqdn, rawRecords);
    if (Option.isSome(maybeConflict)) return { status: "refused", reason: maybeConflict.value };
  }
  const existing = yield* keptMatching({ rawRecords, place, doing });
  const reconciled = yield* reconcileRecords({
    token,
    cloudflareZoneId: maybeZone.value,
    place,
    existing,
    desired: validated.success,
    desiredTtl: maybeTtl.value,
    createWhenPatchMissing: true,
    doing,
  });
  if (reconciled.status === "missing") return { status: "refused", reason: `DNS record set "${place.id}" disappeared while reconciling` };
  return reconciled;
}

export function* get(input: OnRecordSet): Effect.fn.Return<FoundRecordSet, CloudflareFailure, CloudflareHttp> {
  const maybeTarget = yield* recordSetTarget(input);
  if (Option.isNone(maybeTarget)) return { status: "missing" };
  const { place, cloudflareZoneId } = maybeTarget.value;
  const doing = "reading the record set";
  const rawRecords = yield* queryRawRecords({
    token: input.token,
    cloudflareZoneId,
    maybeName: Option.some(place.fqdn),
    maybeType: Option.some(place.type),
    doing,
  });
  const matching = yield* keptMatching({ rawRecords, place, doing });
  if (matching.length === 0) return { status: "missing" };
  return { status: "found", resource: resourceOf(place, matching) };
}

export function* list({
  token,
  parent,
}: {
  readonly token: CloudflareToken;
  readonly parent: { readonly zone: string };
}): Effect.fn.Return<ReadonlyArray<DnsRecordSetResource>, CloudflareFailure, CloudflareHttp> {
  const lowerZone = parent.zone.toLowerCase();
  const maybeZone = yield* zoneId({ token, zone: lowerZone });
  if (Option.isNone(maybeZone)) return yield* failure(`listing the record sets: Cloudflare listed no zone named "${parent.zone}" on this account`);
  const doing = "listing the record sets";
  const rawRecords = yield* queryRawRecords({ token, cloudflareZoneId: maybeZone.value, maybeName: Option.none(), maybeType: Option.none(), doing });
  const grouped = new Map<string, { readonly place: RecordSetPlace; readonly records: Array<KeptRecord> }>();
  for (const one of rawRecords) {
    const maybeRelative = relativeNameInZone(one.name, lowerZone);
    if (Option.isNone(maybeRelative)) continue;
    const maybePlace = placeFromParts({ zone: lowerZone, name: maybeRelative.value, type: one.type });
    if (Option.isNone(maybePlace)) continue;
    const maybeRecord = keptRecord(one);
    if (Option.isNone(maybeRecord)) return yield* failure(`${doing}: a record isn't a type this connector can write as one value`);
    const place = maybePlace.value;
    const maybeExisting = Option.fromUndefinedOr(grouped.get(place.id));
    if (Option.isSome(maybeExisting)) {
      maybeExisting.value.records.push(maybeRecord.value);
    } else {
      grouped.set(place.id, { place, records: [maybeRecord.value] });
    }
  }
  return [...grouped.values()].map(({ place, records }) => resourceOf(place, records));
}

export function* update({
  changes,
  ...on
}: OnRecordSet & {
  readonly changes: Infer<typeof domainHost.resourceTypes.recordSet.changes>;
}): Effect.fn.Return<UpdatedRecordSet, CloudflareFailure, CloudflareHttp> {
  const maybeTarget = yield* recordSetTarget(on);
  if (Option.isNone(maybeTarget)) return { status: "missing" };
  const { place, cloudflareZoneId } = maybeTarget.value;
  const maybeNewValues = Option.fromUndefinedOr(changes.values);
  const maybeNewTtl = Option.fromUndefinedOr(changes.ttlSeconds);
  const maybeValidatedValues = Option.map(maybeNewValues, (values) => validateValues(place.type, values));
  if (Option.isSome(maybeValidatedValues) && Result.isFailure(maybeValidatedValues.value)) {
    return { status: "refused", reason: maybeValidatedValues.value.failure };
  }
  if (Option.isSome(maybeNewTtl) && Option.isNone(ttlToWrite(maybeNewTtl))) return { status: "refused", reason: WRONG_TTL };

  const doing = "updating the record set";
  const rawRecords = yield* queryRawRecords({
    token: on.token,
    cloudflareZoneId,
    maybeName: Option.some(place.fqdn),
    maybeType: place.type === "CNAME" ? Option.none() : Option.some(place.type),
    doing,
  });
  if (place.type === "CNAME") {
    const maybeConflict = cnameConflictReason(place.fqdn, rawRecords);
    if (Option.isSome(maybeConflict)) return { status: "refused", reason: maybeConflict.value };
  }
  const existing = yield* keptMatching({ rawRecords, place, doing });
  if (existing.length === 0) return { status: "missing" };
  if (Option.isNone(maybeNewValues) && Option.isNone(maybeNewTtl)) return { status: "ready", resource: resourceOf(place, existing) };

  const existingValues = existing.map(({ value }) => value);
  const desiredResult = Option.isSome(maybeValidatedValues) ? maybeValidatedValues.value : validateValues(place.type, existingValues);
  if (Result.isFailure(desiredResult)) return { status: "refused", reason: desiredResult.failure };
  const maybeExistingTtl = Option.flatMap(Arr.head(existing), ({ maybeTtlSeconds }) => maybeTtlSeconds);
  const maybeTtl = ttlToWrite(Option.orElse(maybeNewTtl, () => maybeExistingTtl));
  if (Option.isNone(maybeTtl)) return { status: "refused", reason: WRONG_TTL };

  return yield* reconcileRecords({
    token: on.token,
    cloudflareZoneId,
    place,
    existing,
    desired: desiredResult.success,
    desiredTtl: maybeTtl.value,
    createWhenPatchMissing: false,
    doing,
  });
}

export function* remove(input: OnRecordSet): Effect.fn.Return<RemovedRecordSet, CloudflareFailure, CloudflareHttp> {
  const maybeTarget = yield* recordSetTarget(input);
  if (Option.isNone(maybeTarget)) return { status: "missing" };
  const { place, cloudflareZoneId } = maybeTarget.value;
  const doing = "deleting the record set";
  const rawRecords = yield* queryRawRecords({
    token: input.token,
    cloudflareZoneId,
    maybeName: Option.some(place.fqdn),
    maybeType: Option.some(place.type),
    doing,
  });
  const matching = yield* keptMatching({ rawRecords, place, doing });
  if (matching.length === 0) return { status: "missing" };
  for (const one of matching) {
    yield* deleteOne({ token: input.token, cloudflareZoneId, recordId: one.lastingId, doing });
  }
  return { status: "removed" };
}
