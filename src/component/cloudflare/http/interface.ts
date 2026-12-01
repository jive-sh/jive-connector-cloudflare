import { Context, type Effect } from "effect";
import type { CloudflareFailure } from "../failure";

/** The API token the person created, and the one account it acts as. */
export interface CloudflareToken {
  readonly token: string;
  /** From `GET /user/tokens/verify`, so ending the sign-in can name the token. Never sent as a credential. */
  readonly tokenId: string;
  readonly accountId: string;
  readonly accountName: string;
}

/** A path as segments, each escaped on its own, so no value in one can reach another part of Cloudflare's API. */
export interface ApiRequest {
  readonly token: CloudflareToken;
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly path: ReadonlyArray<string>;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: Readonly<Record<string, unknown>>;
}

export interface CloudflareAnswer {
  readonly status: number;
  /** `retry-after`, when Cloudflare answers 429. The address is never requested here. */
  readonly retryAfter: string | null;
  readonly text: string;
}

/**
 * Cloudflare's API v4 over HTTPS.
 * https://developers.cloudflare.com/api/resources/zones/methods/create/
 * No redirect is followed, so a token reaches only the host a request names.
 */
export interface ICloudflareHttp {
  api(request: ApiRequest): Effect.fn.Return<CloudflareAnswer, CloudflareFailure>;
}

export class CloudflareHttp extends Context.Service<CloudflareHttp, ICloudflareHttp>()("CloudflareHttp") {}
