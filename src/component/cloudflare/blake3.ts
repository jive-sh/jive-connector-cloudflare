import { Option } from "effect";

/**
 * Pure TypeScript BLAKE3-256 implementation per the official BLAKE3 specification
 * (https://github.com/BLAKE3-team/BLAKE3-specs/blob/master/blake3.pdf), used to compute the 32-char lowercase hex
 * asset keys required by Cloudflare Pages Direct Upload (`blake3(base64(bytes) + ext).slice(0, 32)`).
 * Zero external dependencies so it runs natively inside Convex's V8 isolate runtime.
 */

const IV: ReadonlyArray<number> = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
const MSG_PERMUTATION: ReadonlyArray<number> = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];

const BLOCK_LEN = 64;
const CHUNK_LEN = 1024;
const CHUNK_START = 1;
const CHUNK_END = 2;
const PARENT = 4;
const ROOT = 8;

const get32 = (view: DataView, wordIndex: number): number => view.getUint32(wordIndex * 4, true);
const set32 = (view: DataView, wordIndex: number, value: number): void => view.setUint32(wordIndex * 4, value >>> 0, true);
const rotr32 = (value: number, shift: number): number => ((value >>> shift) | (value << (32 - shift))) >>> 0;

const ivBytes = (): Uint8Array => {
  const bytes = new Uint8Array(32);
  const view = new DataView(bytes.buffer);
  for (const [index, word] of IV.entries()) set32(view, index, word);
  return bytes;
};

const IV_BYTES = ivBytes();

const g = (state: DataView, a: number, b: number, c: number, d: number, mx: number, my: number): void => {
  const a1 = (get32(state, a) + get32(state, b) + mx) >>> 0;
  set32(state, a, a1);
  const d1 = rotr32(get32(state, d) ^ a1, 16);
  set32(state, d, d1);
  const c1 = (get32(state, c) + d1) >>> 0;
  set32(state, c, c1);
  const b1 = rotr32(get32(state, b) ^ c1, 12);
  set32(state, b, b1);
  const a2 = (a1 + b1 + my) >>> 0;
  set32(state, a, a2);
  const d2 = rotr32(d1 ^ a2, 8);
  set32(state, d, d2);
  const c2 = (c1 + d2) >>> 0;
  set32(state, c, c2);
  const b2 = rotr32(b1 ^ c2, 7);
  set32(state, b, b2);
};

const round = (state: DataView, msg: DataView): void => {
  g(state, 0, 4, 8, 12, get32(msg, 0), get32(msg, 1));
  g(state, 1, 5, 9, 13, get32(msg, 2), get32(msg, 3));
  g(state, 2, 6, 10, 14, get32(msg, 4), get32(msg, 5));
  g(state, 3, 7, 11, 15, get32(msg, 6), get32(msg, 7));
  g(state, 0, 5, 10, 15, get32(msg, 8), get32(msg, 9));
  g(state, 1, 6, 11, 12, get32(msg, 10), get32(msg, 11));
  g(state, 2, 7, 8, 13, get32(msg, 12), get32(msg, 13));
  g(state, 3, 4, 9, 14, get32(msg, 14), get32(msg, 15));
};

const permute = (msg: DataView, scratch: DataView): void => {
  for (const [index, source] of MSG_PERMUTATION.entries()) set32(scratch, index, get32(msg, source));
  for (let index = 0; index < 16; index += 1) set32(msg, index, get32(scratch, index));
};

const compress = (cv: Uint8Array, block: Uint8Array, counterLow: number, counterHigh: number, blockLen: number, flags: number): Uint8Array => {
  const stateBytes = new Uint8Array(64);
  const state = new DataView(stateBytes.buffer);
  const cvView = new DataView(cv.buffer, cv.byteOffset, 32);
  for (let i = 0; i < 8; i += 1) set32(state, i, get32(cvView, i));
  for (let i = 0; i < 4; i += 1) set32(state, 8 + i, get32(new DataView(IV_BYTES.buffer), i));
  set32(state, 12, counterLow);
  set32(state, 13, counterHigh);
  set32(state, 14, blockLen);
  set32(state, 15, flags);

  const msgBytes = new Uint8Array(64);
  msgBytes.set(block);
  const msg = new DataView(msgBytes.buffer);
  const scratch = new DataView(new ArrayBuffer(64));

  for (let r = 0; r < 7; r += 1) {
    round(state, msg);
    if (r < 6) permute(msg, scratch);
  }
  for (let i = 0; i < 8; i += 1) {
    set32(state, i, (get32(state, i) ^ get32(state, i + 8)) >>> 0);
  }
  return stateBytes.slice(0, 32);
};

const chunkCv = (chunk: Uint8Array, chunkIndex: number, extraRootFlag: number): Uint8Array => {
  const counterLow = chunkIndex >>> 0;
  const counterHigh = Math.floor(chunkIndex / 0x100000000) >>> 0;
  if (chunk.byteLength === 0) {
    return compress(IV_BYTES, new Uint8Array(BLOCK_LEN), counterLow, counterHigh, 0, CHUNK_START | CHUNK_END | extraRootFlag);
  }
  let cv = IV_BYTES;
  const blockCount = Math.ceil(chunk.byteLength / BLOCK_LEN);
  for (let blockIndex = 0; blockIndex < blockCount; blockIndex += 1) {
    const start = blockIndex * BLOCK_LEN;
    const slice = chunk.subarray(start, Math.min(chunk.byteLength, start + BLOCK_LEN));
    const block = new Uint8Array(BLOCK_LEN);
    block.set(slice);
    const flags = (blockIndex === 0 ? CHUNK_START : 0) | (blockIndex === blockCount - 1 ? CHUNK_END | extraRootFlag : 0);
    cv = compress(cv, block, counterLow, counterHigh, slice.byteLength, flags);
  }
  return cv;
};

const parentCv = (left: Uint8Array, right: Uint8Array, flags: number): Uint8Array => {
  const block = new Uint8Array(BLOCK_LEN);
  block.set(left, 0);
  block.set(right, 32);
  return compress(IV_BYTES, block, 0, 0, BLOCK_LEN, flags);
};

const hexOf = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Computes the standard 256-bit (64 lowercase hex character) BLAKE3 digest of `input`. */
export const blake3Hex = (input: Uint8Array): string => {
  if (input.byteLength <= CHUNK_LEN) {
    return hexOf(chunkCv(input, 0, ROOT));
  }
  const totalChunks = Math.ceil(input.byteLength / CHUNK_LEN);
  const stack: Array<Uint8Array> = [];
  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
    const start = chunkIndex * CHUNK_LEN;
    const chunk = input.subarray(start, Math.min(input.byteLength, start + CHUNK_LEN));
    let cv = chunkCv(chunk, chunkIndex, 0);
    if (chunkIndex < totalChunks - 1) {
      let total = chunkIndex + 1;
      while ((total & 1) === 0) {
        const maybeLeft = Option.fromUndefinedOr(stack.pop());
        if (Option.isNone(maybeLeft)) break;
        cv = parentCv(maybeLeft.value, cv, PARENT);
        total >>>= 1;
      }
      stack.push(cv);
    } else {
      while (stack.length > 0) {
        const maybeLeft = Option.fromUndefinedOr(stack.pop());
        if (Option.isNone(maybeLeft)) break;
        cv = parentCv(maybeLeft.value, cv, stack.length === 0 ? PARENT | ROOT : PARENT);
      }
      return hexOf(cv);
    }
  }
  return hexOf(chunkCv(new Uint8Array(0), 0, ROOT));
};

/**
 * The file extension without its leading dot, matching Node's `path.extname(filePath).substring(1)` as Wrangler's
 * Cloudflare Pages Direct Upload uses it. Dotfiles without a second dot (e.g. `.htaccess`) have an empty extension.
 */
export const extensionWithoutDot = (path: string): string => {
  const baseName = path.slice(path.lastIndexOf("/") + 1);
  const dot = baseName.lastIndexOf(".");
  return dot > 0 ? baseName.slice(dot + 1) : "";
};

/**
 * Computes the 32-character lowercase hex Cloudflare Pages asset key:
 * `blake3(base64(bytes) + extensionWithoutDot(path)).slice(0, 32)`.
 */
export const pagesAssetHash = (contentBase64: string, path: string): string =>
  blake3Hex(new TextEncoder().encode(contentBase64 + extensionWithoutDot(path))).slice(0, 32);
