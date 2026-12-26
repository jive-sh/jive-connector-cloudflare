import { Option } from "effect";

/**
 * A zone name Cloudflare documents for `POST /zones`: dotted, at most 253 characters, each label at most 63.
 * https://developers.cloudflare.com/api/resources/zones/methods/create/
 */
const ZONE_NAME = /^([a-zA-Z0-9][-a-zA-Z0-9]*\.)+[-a-zA-Z0-9]{2,20}$/;

/** A DNS record name: printable ASCII, no spaces, at most 255 characters, which is the documented FQDN limit. */
const RECORD_NAME = /^[A-Za-z0-9_*.-]+$/;

export const isZoneName = (name: string): boolean =>
  name.length <= 253 && ZONE_NAME.test(name) && name.split(".").every((label) => label.length >= 1 && label.length <= 63);

/**
 * The complete name Cloudflare stores, or none when it wouldn't take it. `@` is the zone apex. A name that doesn't already end with the zone gets the zone appended.
 * A name that isn't ASCII is refused: Cloudflare requires Punycode, and this connector doesn't rewrite it.
 */
export const recordNameIn = (name: string, zone: string): Option.Option<string> => {
  if (!isZoneName(zone)) return Option.none();
  const written = name === "@" || name.toLowerCase() === zone.toLowerCase()
    ? zone
    : name.toLowerCase().endsWith(`.${zone.toLowerCase()}`) ? name : `${name}.${zone}`;
  if (written.length < 1 || written.length > 255 || !RECORD_NAME.test(written)) return Option.none();
  if (written.split(".").some((label) => label.length < 1)) return Option.none();
  return Option.some(written);
};
