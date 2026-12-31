import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { formatRecord, parseValue, type ReadRecord } from "../src/component/cloudflare/values";

/** A record without a value, and the data of one without any. */
const BARE = { content: Option.none(), priority: Option.none(), data: Option.none() } as const satisfies Omit<ReadRecord, "type">;
const NO_DATA = {
  flags: Option.none(),
  tag: Option.none(),
  value: Option.none(),
  priority: Option.none(),
  weight: Option.none(),
  port: Option.none(),
  target: Option.none(),
};

describe("a record value", () => {
  test("keeps content types as the value itself", () => {
    expect(parseValue("A", "192.0.2.1")).toEqual(Option.some({ kind: "content", content: "192.0.2.1" }));
    expect(parseValue("AAAA", "2001:db8::1")).toEqual(Option.some({ kind: "content", content: "2001:db8::1" }));
    expect(parseValue("CNAME", "jive-sh-docs.pages.dev")).toEqual(Option.some({ kind: "content", content: "jive-sh-docs.pages.dev" }));
    expect(parseValue("NS", "ns1.example.com")).toEqual(Option.some({ kind: "content", content: "ns1.example.com" }));
    expect(parseValue("txt", "hello world")).toEqual(Option.some({ kind: "content", content: "hello world" }));
  });

  test("round-trips MX, SRV, and CAA", () => {
    expect(parseValue("MX", "10 mail.example.com")).toEqual(Option.some({ kind: "mx", priority: 10, content: "mail.example.com" }));
    expect(parseValue("SRV", "1 5 443 sip.example.com")).toEqual(Option.some({ kind: "srv", priority: 1, weight: 5, port: 443, target: "sip.example.com" }));
    expect(parseValue("CAA", "0 issue letsencrypt.org")).toEqual(Option.some({ kind: "caa", flags: 0, tag: "issue", value: "letsencrypt.org" }));
    expect(parseValue("CAA", "0 iodef mailto:admin@example.com")).toEqual(
      Option.some({ kind: "caa", flags: 0, tag: "iodef", value: "mailto:admin@example.com" }),
    );
    expect(formatRecord({ ...BARE, type: "MX", priority: Option.some(10), content: Option.some("mail.example.com") })).toEqual(
      Option.some("10 mail.example.com"),
    );
    const srv = { ...NO_DATA, priority: Option.some(1), weight: Option.some(5), port: Option.some(443), target: Option.some("sip.example.com") };
    expect(formatRecord({ ...BARE, type: "SRV", data: Option.some(srv) })).toEqual(Option.some("1 5 443 sip.example.com"));
    const caa = { ...NO_DATA, flags: Option.some(0), tag: Option.some("issue"), value: Option.some("letsencrypt.org") };
    expect(formatRecord({ ...BARE, type: "CAA", data: Option.some(caa) })).toEqual(Option.some("0 issue letsencrypt.org"));
  });

  test("refuses a type or a value that can't round-trip", () => {
    expect(parseValue("CERT", "anything")).toEqual(Option.none());
    expect(parseValue("MX", "mail.example.com")).toEqual(Option.none());
    expect(parseValue("SRV", "1 5 sip.example.com")).toEqual(Option.none());
    expect(parseValue("A", "")).toEqual(Option.none());
    expect(formatRecord({ ...BARE, type: "URI", content: Option.some("10 https://example.com") })).toEqual(Option.none());
  });
});
