import { Array as Arr, Option, String as Str, pipe } from "effect";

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

/** What Cloudflare answers a record's value in: the fields its type has. */
export interface ReadRecord {
  readonly type: string;
  readonly content: Option.Option<string>;
  readonly priority: Option.Option<number>;
  readonly data: Option.Option<{
    readonly flags: Option.Option<number>;
    readonly tag: Option.Option<string>;
    readonly value: Option.Option<string>;
    readonly priority: Option.Option<number>;
    readonly weight: Option.Option<number>;
    readonly port: Option.Option<number>;
    readonly target: Option.Option<string>;
  }>;
}

const MOST_16_BIT = 65535;
const MOST_8_BIT = 255;

/** The word at `index` as a whole number up to `most`, written without a leading zero. */
const countAt = (words: ReadonlyArray<string>, index: number, most: number): Option.Option<number> =>
  pipe(
    Arr.get(words, index),
    Option.filter((word) => /^(0|[1-9][0-9]*)$/.test(word)),
    Option.map(Number),
    Option.filter((count) => count <= most),
  );
const wordAt = (words: ReadonlyArray<string>, index: number): Option.Option<string> => Option.filter(Arr.get(words, index), (word) => /^\S+$/.test(word));

/** Parses a value the way this connector writes it. None when it can't round-trip, or when its type has no one-string form. */
export const parseValue = (type: string, value: string): Option.Option<RecordWrite> => {
  const upper = type.toUpperCase();
  if (CONTENT_TYPES.has(upper)) return Option.map(Option.liftPredicate(value, Str.isNonEmpty), (content) => ({ kind: "content", content }));
  const words = value.split(" ");
  switch (upper) {
    case "MX":
      return words.length === 2
        ? Option.map(Option.all({ priority: countAt(words, 0, MOST_16_BIT), content: wordAt(words, 1) }), (fields) => ({ kind: "mx", ...fields }))
        : Option.none();
    case "SRV":
      return words.length === 4
        ? Option.map(
            Option.all({
              priority: countAt(words, 0, MOST_16_BIT),
              weight: countAt(words, 1, MOST_16_BIT),
              port: countAt(words, 2, MOST_16_BIT),
              target: wordAt(words, 3),
            }),
            (fields) => ({ kind: "srv", ...fields }),
          )
        : Option.none();
    case "CAA":
      // The value is the rest of the text, spaces included.
      return Option.map(
        Option.all({ flags: countAt(words, 0, MOST_8_BIT), tag: wordAt(words, 1), value: Option.liftPredicate(words.slice(2).join(" "), Str.isNonEmpty) }),
        (fields) => ({ kind: "caa", ...fields }),
      );
    default:
      return Option.none();
  }
};

/** The value string of a record Cloudflare returned, or none when its type has no one-string form or a field is absent. */
export const formatRecord = ({ type, content, priority, data }: ReadRecord): Option.Option<string> => {
  const upper = type.toUpperCase();
  if (CONTENT_TYPES.has(upper)) return Option.filter(content, Str.isNonEmpty);
  const inWords = (maybeWords: Option.Option<ReadonlyArray<string | number>>) => Option.map(maybeWords, (words) => words.join(" "));
  switch (upper) {
    case "MX":
      return inWords(Option.all([priority, content]));
    case "SRV":
      return Option.flatMap(data, (srv) => inWords(Option.all([srv.priority, srv.weight, srv.port, srv.target])));
    case "CAA":
      return Option.flatMap(data, (caa) => inWords(Option.all([caa.flags, caa.tag, caa.value])));
    default:
      return Option.none();
  }
};

/** Cloudflare's number for its automatic TTL. */
const AUTOMATIC_TTL = 1;

/** The TTL a record was given, or none for Cloudflare's automatic one. */
export const givenTtl = (maybeTtl: Option.Option<number>): Option.Option<number> => Option.filter(maybeTtl, (ttl) => ttl !== AUTOMATIC_TTL);

/** The TTL to send: automatic when none is asked for, and none when it isn't the documented 30 to 86400. */
export const ttlToWrite = (maybeTtlSeconds: Option.Option<number>): Option.Option<number> =>
  Option.liftPredicate(
    Option.getOrElse(maybeTtlSeconds, () => AUTOMATIC_TTL),
    (ttl) => ttl === AUTOMATIC_TTL || (Number.isInteger(ttl) && ttl >= 30 && ttl <= 86400),
  );
