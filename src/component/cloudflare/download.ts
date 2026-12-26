import { Option, type Effect } from "effect";
import type { GetObjectResult } from "jive-resource-provider-object-store";
import type { CloudflareFailure } from "./failure";
import { CloudflareHttp, type R2Object } from "./http/interface";
import { ifMatchValue, signR2, type R2SigningCredential } from "./r2Signing";

export const LINK_SECONDS = 300;

export const validObjectKey = (key: string): boolean =>
  !/[\uD800-\uDFFF]/u.test(key) &&
  key.length > 0 &&
  new TextEncoder().encode(key).length <= 1024 &&
  !key.split("/").some((segment) => segment === "." || segment === "..");

export function* signDownload({
  object,
  version,
  credential,
}: {
  readonly object: R2Object;
  readonly version: string;
  readonly credential: R2SigningCredential;
}): Effect.fn.Return<GetObjectResult, CloudflareFailure, CloudflareHttp> {
  const now = Date.now();
  const expiresIn = Math.min(LINK_SECONDS, Math.floor((credential.expiresAt - now) / 1000));
  if (!Number.isFinite(expiresIn) || expiresIn <= 0) {
    return { status: "unavailable", reason: "The R2 signing credential expired" };
  }
  const http = yield* CloudflareHttp;
  // The link is signed over `if-match`, so a download must send it, and R2 serves only the answered version: 412 for any other.
  const headers = { "if-match": ifMatchValue(version) };
  const signed = yield* signR2({ url: http.r2Url(object), method: "GET", headers, credential, maybeLink: Option.some({ expiresIn, now }) });
  return { status: "ready", url: signed.url.href, expiresAt: Math.floor(now / 1000) * 1000 + expiresIn * 1000, headers, version };
}
