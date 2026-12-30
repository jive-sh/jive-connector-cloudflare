import { describe, expect, test } from "bun:test";
import { blake3Hex, extensionWithoutDot, pagesAssetHash } from "../src/component/cloudflare/blake3";

/** Official BLAKE3-256 test vectors (https://github.com/BLAKE3-team/BLAKE3/blob/master/test_vectors/test_vectors.json). */
describe("blake3Hex", () => {
  test("matches official BLAKE3-256 vectors for empty and short inputs", () => {
    expect(blake3Hex(new Uint8Array(0))).toBe("af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262");
    expect(blake3Hex(new TextEncoder().encode("abc"))).toBe("6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85");
  });

  test("handles multi-block and multi-chunk Merkle trees deterministically", () => {
    const seq = (length: number): Uint8Array => {
      const bytes = new Uint8Array(length);
      for (let i = 0; i < length; i += 1) bytes[i] = i % 251;
      return bytes;
    };
    // Official BLAKE3 test vector for input_len = 1 (byte 0x00) and input_len = 1025 (2 chunks).
    expect(blake3Hex(seq(1))).toBe("2d3adedff11b61f14c886e35afa036736dcd87a74d27b5c1510225d0f592e213");
    expect(blake3Hex(seq(1025))).toBe("d00278ae47eb27b34faecf67b4fe263f82d5412916c1ffd97c8cb7fb814b8444");
    // Exercises 3-chunk and 5-chunk parent tree merges as well.
    for (const length of [64, 65, 1024, 2048, 2049, 3073, 5000]) {
      const hash = blake3Hex(seq(length));
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
      expect(blake3Hex(seq(length))).toBe(hash);
    }
  });
});

describe("extensionWithoutDot and pagesAssetHash", () => {
  test("extracts extensions matching Node path.extname without its leading dot", () => {
    expect(extensionWithoutDot("index.html")).toBe("html");
    expect(extensionWithoutDot("assets/app.min.js")).toBe("js");
    expect(extensionWithoutDot("README")).toBe("");
    expect(extensionWithoutDot(".htaccess")).toBe("");
    expect(extensionWithoutDot("dir.v1/file")).toBe("");
    expect(extensionWithoutDot("foo.")).toBe("");
  });

  test("hashes base64 + extension into a 32-char lowercase hex Cloudflare Pages asset key", () => {
    const base64 = Buffer.from("<h1>Hello</h1>").toString("base64");
    const htmlHash = pagesAssetHash(base64, "index.html");
    const txtHash = pagesAssetHash(base64, "index.txt");
    expect(htmlHash).toMatch(/^[0-9a-f]{32}$/);
    expect(txtHash).toMatch(/^[0-9a-f]{32}$/);
    expect(htmlHash).not.toBe(txtHash);
    expect(htmlHash).toBe(blake3Hex(new TextEncoder().encode(`${base64}html`)).slice(0, 32));
  });
});
