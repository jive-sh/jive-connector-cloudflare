import { AwsV4Signer } from "aws4fetch";
import { Effect } from "effect";
import type { GetObjectResult } from "jive-resource-provider-object-store";
import { failure, type CloudflareFailure } from "./failure";
import type { R2Bucket } from "./r2";

export interface R2SigningCredential {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly expiresAt: number;
}

const LINK_SECONDS = 300;

export const validObjectKey = (key: string): boolean =>
  !/[\uD800-\uDFFF]/u.test(key) &&
  key.length > 0 &&
  new TextEncoder().encode(key).length <= 1024 &&
  !key.split("/").some((segment) => segment === "." || segment === "..");

export function* signDownload({
  bucket,
  key,
  credential,
}: {
  readonly bucket: R2Bucket;
  readonly key: string;
  readonly credential: R2SigningCredential;
}): Effect.fn.Return<GetObjectResult, CloudflareFailure> {
  const now = Date.now();
  const expiresIn = Math.min(LINK_SECONDS, Math.floor((credential.expiresAt - now) / 1000));
  if (!Number.isFinite(expiresIn) || expiresIn <= 0) {
    return { status: "unavailable", reason: "The R2 signing credential expired" };
  }

  const jurisdiction = bucket.location === "default" ? "" : `.${bucket.location}`;
  const objectPath = key.split("/").map(encodeURIComponent).join("/");
  const url = new URL(`https://${bucket.account}${jurisdiction}.r2.cloudflarestorage.com/${bucket.name}/${objectPath}`);
  url.searchParams.set("X-Amz-Expires", String(expiresIn));
  const signed = yield* Effect.tryPromise({
    try: () =>
      new AwsV4Signer({
        url: url.href,
        method: "GET",
        accessKeyId: credential.accessKeyId,
        secretAccessKey: credential.secretAccessKey,
        service: "s3",
        region: "auto",
        signQuery: true,
        datetime: new Date(now).toISOString().replace(/[-:]|\.\d{3}/g, ""),
      }).sign(),
    catch: () => failure("Could not sign the R2 download"),
  });

  return { status: "ready", url: signed.url.href, expiresAt: Math.floor(now / 1000) * 1000 + expiresIn * 1000 };
}
