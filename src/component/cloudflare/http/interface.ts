import { Context, Option, type Effect } from "effect";
import type { CloudflareFailure } from "../failure";

/** The sign-in Cloudflare issued through the `cf` CLI's client, and the one account it acts as. */
export interface CloudflareToken {
  readonly accessToken: string;
  /** Only the token endpoint and the revoke endpoint receive it; no call of Cloudflare's API carries it. */
  readonly maybeRefreshToken: Option.Option<string>;
  readonly accountId: string;
  readonly accountName: string;
  /** The scopes Cloudflare granted the sign-in: exactly the ones it asked for. */
  readonly scopes: ReadonlyArray<string>;
}

/** A path as segments, each escaped on its own, so no value in one can reach another part of Cloudflare's API. */
export interface ApiRequest {
  readonly token: CloudflareToken;
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly path: ReadonlyArray<string>;
  readonly query: Readonly<Record<string, string>>;
  /** Where an R2 bucket is kept, when that isn't the default. */
  readonly maybeJurisdiction: Option.Option<string>;
  readonly maybeBody: Option.Option<Readonly<Record<string, unknown>>>;
}

/** A multipart/form-data POST to Cloudflare's API v4, used by Cloudflare Pages Direct Upload deployments. */
export interface ApiFormRequest {
  readonly token: CloudflareToken;
  readonly path: ReadonlyArray<string>;
  readonly fields: Readonly<Record<string, string>>;
}

/** One part of a multipart/form-data request to Cloudflare's API v4. */
export type MultipartPart =
  | { readonly name: string; readonly kind: "text"; readonly value: string }
  | { readonly name: string; readonly kind: "file"; readonly filename: string; readonly contentType: string; readonly content: string };

/** A multipart/form-data POST or PUT carrying text and/or file parts (e.g., Worker script bootstrap). */
export interface ApiMultipartRequest {
  readonly token: CloudflareToken;
  readonly method: "POST" | "PUT";
  readonly path: ReadonlyArray<string>;
  readonly parts: ReadonlyArray<MultipartPart>;
}

/** A Cloudflare Pages asset store call (`/pages/assets/*`), authenticated with the project's short-lived upload JWT. */
export interface PagesAssetsRequest {
  readonly jwt: string;
  readonly path: ReadonlyArray<string>;
  readonly body: unknown;
}

/** What a request has unless it says otherwise. */
export const USUAL_REQUEST = {
  method: "GET",
  query: {},
  maybeJurisdiction: Option.none(),
  maybeBody: Option.none(),
} as const satisfies Omit<ApiRequest, "token" | "path">;

export interface CloudflareAnswer {
  readonly status: number;
  readonly text: string;
}

/** An object of an R2 bucket, as R2's S3 API addresses it. */
export interface R2Object {
  readonly account: string;
  /** Where the bucket is kept, when that isn't the default. */
  readonly maybeJurisdiction: Option.Option<string>;
  readonly bucket: string;
  readonly key: string;
}

/** A request to R2's S3 API, already signed with a bucket's key: no Cloudflare sign-in goes with it. */
export interface R2Request {
  readonly method: "HEAD" | "PUT" | "DELETE";
  readonly url: URL;
  readonly headers: Headers;
  readonly maybeBody: Option.Option<Uint8Array>;
}

/** What R2 answered, with its headers by lowercase name. */
export interface R2Answer extends CloudflareAnswer {
  readonly headers: Readonly<Record<string, string>>;
}

/**
 * Cloudflare's API v4 and its OAuth server, over HTTPS. Every OAuth request names the `cf` CLI's client and no secret.
 * https://developers.cloudflare.com/api/resources/zones/methods/create/
 * No redirect is followed, so a token reaches only the host a request names.
 */
export interface ICloudflareHttp {
  api(request: ApiRequest): Effect.fn.Return<CloudflareAnswer, CloudflareFailure>;
  /** Multipart form POST carrying plain text fields (e.g., Pages Direct Upload `manifest`, `branch`, `commit_message`). */
  apiForm(request: ApiFormRequest): Effect.fn.Return<CloudflareAnswer, CloudflareFailure>;
  /** Multipart form POST/PUT carrying text and/or file parts (e.g., Worker ES module bootstrap upload). */
  apiMultipart(request: ApiMultipartRequest): Effect.fn.Return<CloudflareAnswer, CloudflareFailure>;
  /** Cloudflare Pages Direct Upload asset endpoint, authenticated with the short-lived upload JWT. */
  pagesAssets(request: PagesAssetsRequest): Effect.fn.Return<CloudflareAnswer, CloudflareFailure>;
  /** The token endpoint, with the client id added to `form`. */
  oauthToken(form: Readonly<Record<string, string>>): Effect.fn.Return<CloudflareAnswer, CloudflareFailure>;
  /** Starts a device sign-in for `scope`. */
  deviceAuthorization(scope: string): Effect.fn.Return<CloudflareAnswer, CloudflareFailure>;
  /** Revokes one token (RFC 7009), as `cf auth logout` does with its refresh token. Never the person's other sign-ins to `cf`. */
  revoke(input: { readonly token: string; readonly hint: "refresh_token" | "access_token" }): Effect.fn.Return<CloudflareAnswer, CloudflareFailure>;
  /** Where R2's S3 API keeps an object, which a request or a download link for it is signed for. */
  r2Url(object: R2Object): URL;
  r2(request: R2Request): Effect.fn.Return<R2Answer, CloudflareFailure>;
}

export class CloudflareHttp extends Context.Service<CloudflareHttp, ICloudflareHttp>()("CloudflareHttp") {}
