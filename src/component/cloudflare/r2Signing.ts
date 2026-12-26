import { AwsV4Signer } from "aws4fetch";
import { Effect, Option } from "effect";
import { failure, type CloudflareFailure } from "./failure";

/** The S3 key one bucket's requests and links are signed with, and when its Cloudflare token was made and ends. */
export interface R2SigningCredential {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly madeAt: number;
  readonly expiresAt: number;
}

/** The `If-Match` value for a version: its ETag in quotes, as R2 compares it. */
export const ifMatchValue = (version: string): string => `"${version}"`;

/**
 * Signs a request to R2's S3 API with AWS Signature Version 4: in its headers, or, for a download link, in its query, good
 * for `expiresIn` seconds from `now`. aws4fetch signs an S3 request's body as UNSIGNED-PAYLOAD, so it is never given one.
 * https://developers.cloudflare.com/r2/api/s3/presigned-urls/
 */
export const signR2 = ({
  url,
  method,
  headers,
  credential,
  maybeLink,
}: {
  readonly url: URL;
  readonly method: "GET" | "HEAD" | "PUT" | "DELETE";
  readonly headers: Readonly<Record<string, string>>;
  readonly credential: R2SigningCredential;
  readonly maybeLink: Option.Option<{ readonly expiresIn: number; readonly now: number }>;
}): Effect.Effect<{ readonly url: URL; readonly headers: Headers }, CloudflareFailure> =>
  Effect.tryPromise({
    try: () => {
      const signed = new URL(url);
      for (const { expiresIn } of Option.toArray(maybeLink)) signed.searchParams.set("X-Amz-Expires", String(expiresIn));
      return new AwsV4Signer({
        url: signed.href,
        method,
        headers,
        accessKeyId: credential.accessKeyId,
        secretAccessKey: credential.secretAccessKey,
        service: "s3",
        region: "auto",
        ...Option.match(maybeLink, {
          onNone: () => ({}),
          onSome: ({ now }) => ({ signQuery: true, datetime: new Date(now).toISOString().replace(/[-:]|\.\d{3}/g, "") }),
        }),
      }).sign();
    },
    catch: () => failure("Could not sign the R2 request"),
  });
