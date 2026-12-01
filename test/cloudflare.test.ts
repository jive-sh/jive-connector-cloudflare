import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { formatRecord, parseValue } from "../src/component/cloudflare/values";

const text = (type: string, value: string) => {
  const parsed = parseValue(type, value);
  return Option.isSome(parsed) ? parsed.value : null;
};

describe("a record value", () => {
  test("keeps content types as the value itself", () => {
    expect(text("A", "192.0.2.1")).toEqual({ kind: "content", content: "192.0.2.1" });
    expect(text("txt", "hello world")).toEqual({ kind: "content", content: "hello world" });
  });

  test("round-trips MX, SRV, and CAA", () => {
    expect(text("MX", "10 mail.example.com")).toEqual({ kind: "mx", priority: 10, content: "mail.example.com" });
    expect(text("SRV", "1 5 443 sip.example.com")).toEqual({ kind: "srv", priority: 1, weight: 5, port: 443, target: "sip.example.com" });
    expect(text("CAA", "0 issue letsencrypt.org")).toEqual({ kind: "caa", flags: 0, tag: "issue", value: "letsencrypt.org" });
    expect(text("CAA", "0 iodef mailto:admin@example.com")).toEqual({ kind: "caa", flags: 0, tag: "iodef", value: "mailto:admin@example.com" });
    expect(formatRecord({ type: "MX", priority: 10, content: "mail.example.com" })).toEqual(Option.some("10 mail.example.com"));
    expect(formatRecord({ type: "SRV", data: { priority: 1, weight: 5, port: 443, target: "sip.example.com" } })).toEqual(Option.some("1 5 443 sip.example.com"));
    expect(formatRecord({ type: "CAA", data: { flags: 0, tag: "issue", value: "letsencrypt.org" } })).toEqual(Option.some("0 issue letsencrypt.org"));
  });

  test("refuses a type or a value that can't round-trip", () => {
    expect(text("CERT", "anything")).toBeNull();
    expect(text("MX", "mail.example.com")).toBeNull();
    expect(text("SRV", "1 5 sip.example.com")).toBeNull();
    expect(text("A", "")).toBeNull();
    expect(formatRecord({ type: "URI", content: "10 https://example.com" })).toEqual(Option.none());
  });
});
