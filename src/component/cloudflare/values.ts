import { Option } from "effect";

/**
 * A record's one `value` string, written so it round-trips through Cloudflare's create body.
 * Content types send `content`. MX also sends `priority`. CAA and SRV send `data`, because their `content` is read-only.
 * https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/create/
 */

const CONTENT_TYPES = new Set(["A", "AAAA", "CNAME", "NS", "OPENPGPKEY", "PTR", "TXT"]);

export type RecordWrite =
  | { readonly kind: "content"; readonly content: string }
  | { readonly kind: "mx"; readonly priority: number; readonly content: string }
  | { readonly kind: "srv"; readonly priority: number; readonly weight: number; readonly port: number; readonly target: string }
  | { readonly kind: "caa"; readonly flags: number; readonly tag: string; readonly value: string };

export interface ReadRecord {
  readonly type: string;
  readonly content?: string;
  readonly priority?: number;
  readonly data?: {
    readonly flags?: number;
    readonly tag?: string;
    readonly value?: string;
    readonly priority?: number;
    readonly weight?: number;
    readonly port?: number;
    readonly target?: string;
  };
}

const counted = (text: string, min: number, max: number): number | null => {
  if (!/^(0|[1-9][0-9]*)$/.test(text)) return null;
  const value = Number(text);
  return value >= min && value <= max ? value : null;
};

/** The API type, or none when this connector can't write that type as one value. */
export const apiType = (type: string): string | null => {
  const upper = type.toUpperCase();
  return CONTENT_TYPES.has(upper) || upper === "MX" || upper === "SRV" || upper === "CAA" ? upper : null;
};

/** Parses a value the way this connector writes it. None when it can't round-trip. */
export const parseValue = (type: string, value: string): Option.Option<RecordWrite> => {
  const kind = apiType(type);
  if (kind === null) return Option.none();
  if (CONTENT_TYPES.has(kind)) return value.length > 0 ? Option.some({ kind: "content", content: value }) : Option.none();
  if (kind === "MX") {
    const match = /^(\d+) (\S+)$/.exec(value);
    const priority = match === null ? null : counted(match[1] ?? "", 0, 65535);
    const content = match?.[2];
    return priority === null || content === undefined ? Option.none() : Option.some({ kind: "mx", priority, content });
  }
  if (kind === "SRV") {
    const match = /^(\d+) (\d+) (\d+) (\S+)$/.exec(value);
    const priority = match === null ? null : counted(match[1] ?? "", 0, 65535);
    const weight = match === null ? null : counted(match[2] ?? "", 0, 65535);
    const port = match === null ? null : counted(match[3] ?? "", 0, 65535);
    const target = match?.[4];
    return priority === null || weight === null || port === null || target === undefined
      ? Option.none()
      : Option.some({ kind: "srv", priority, weight, port, target });
  }
  const match = /^(\d+) (\S+) ([\s\S]+)$/.exec(value);
  const flags = match === null ? null : counted(match[1] ?? "", 0, 255);
  const tag = match?.[2];
  const caaValue = match?.[3];
  return flags === null || tag === undefined || caaValue === undefined || caaValue.length === 0
    ? Option.none()
    : Option.some({ kind: "caa", flags, tag, value: caaValue });
};

/** The value string of a record Cloudflare returned, or none when its type has no one-string form. */
export const formatRecord = (record: ReadRecord): Option.Option<string> => {
  const kind = apiType(record.type);
  if (kind === null) return Option.none();
  if (CONTENT_TYPES.has(kind)) return record.content !== undefined && record.content.length > 0 ? Option.some(record.content) : Option.none();
  if (kind === "MX") {
    return record.priority !== undefined && record.content !== undefined ? Option.some(`${record.priority} ${record.content}`) : Option.none();
  }
  const data = record.data;
  if (data === undefined) return Option.none();
  if (kind === "SRV") {
    return data.priority !== undefined && data.weight !== undefined && data.port !== undefined && data.target !== undefined
      ? Option.some(`${data.priority} ${data.weight} ${data.port} ${data.target}`)
      : Option.none();
  }
  return data.flags !== undefined && data.tag !== undefined && data.value !== undefined
    ? Option.some(`${data.flags} ${data.tag} ${data.value}`)
    : Option.none();
};

/** `ttl` 1 is Cloudflare's automatic TTL. Anything else must be the documented 30 to 86400. */
export const ttlSecondsOf = (ttl: number | undefined): number | null => ttl === undefined || ttl === 1 ? null : ttl;

export const ttlToSend = (ttlSeconds: number | undefined): number | null => {
  if (ttlSeconds === undefined) return 1;
  return ttlSeconds === 1 || (Number.isInteger(ttlSeconds) && ttlSeconds >= 30 && ttlSeconds <= 86400) ? ttlSeconds : null;
};
