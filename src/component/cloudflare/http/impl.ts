import { Effect, Layer, Option, pipe } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { AUTH_PATHS, OAUTH_CLIENT_ID } from "../../../oauth-app";
import { failure, type CloudflareFailure } from "../failure";
import {
  CloudflareHttp,
  type ApiFormRequest,
  type ApiMultipartRequest,
  type ApiRequest,
  type CloudflareAnswer,
  type ICloudflareHttp,
  type PagesAssetsRequest,
  type R2Answer,
  type R2Object,
  type R2Request,
} from "./interface";

const TIMEOUT = "20 seconds";

export interface CloudflareAddresses {
  readonly api: string;
  /** Where the `cf` CLI signs in. */
  readonly auth: string;
  /** One address for every bucket's S3 API. None: each bucket's own at Cloudflare. */
  readonly maybeR2: Option.Option<string>;
}

export const CLOUDFLARE: CloudflareAddresses = { api: "https://api.cloudflare.com/client/v4", auth: "https://dash.cloudflare.com", maybeR2: Option.none() };

/**
 * A bucket's S3 API at Cloudflare. A bucket kept in a jurisdiction is reached only at that jurisdiction's address.
 * https://developers.cloudflare.com/r2/api/tokens/
 */
const r2Origin = ({ account, maybeJurisdiction }: R2Object): string =>
  `https://${account}${Option.match(maybeJurisdiction, { onNone: () => "", onSome: (jurisdiction) => `.${jurisdiction}` })}.r2.cloudflarestorage.com`;

/** An address a token may be sent to: HTTPS, or this machine, where tests serve a fake. */
export const mayReceiveToken = (address: string): boolean => {
  if (!URL.canParse(address)) return false;
  const url = new URL(address);
  return url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1");
};

class CloudflareHttpImpl implements ICloudflareHttp {
  constructor(
    private readonly client: HttpClient.HttpClient,
    private readonly addresses: CloudflareAddresses,
  ) {}

  *api({ token, method, path, query, maybeJurisdiction, maybeBody }: ApiRequest): Effect.fn.Return<CloudflareAnswer, CloudflareFailure> {
    const address = `${this.addresses.api}/${path.map(encodeURIComponent).join("/")}`;
    const request = pipe(
      HttpClientRequest.make(method)(address),
      HttpClientRequest.setUrlParams(query),
      HttpClientRequest.setHeaders(Option.match(maybeJurisdiction, { onNone: () => ({}), onSome: (jurisdiction) => ({ "cf-r2-jurisdiction": jurisdiction }) })),
      HttpClientRequest.bearerToken(token.accessToken),
    );
    return yield* this.send({
      request: Option.match(maybeBody, {
        onNone: () => request,
        onSome: (body) => pipe(request, HttpClientRequest.bodyText(JSON.stringify(body), "application/json")),
      }),
      named: `${method} /${path.join("/")}`,
    });
  }

  *apiForm({ token, path, fields }: ApiFormRequest): Effect.fn.Return<CloudflareAnswer, CloudflareFailure> {
    const address = `${this.addresses.api}/${path.map(encodeURIComponent).join("/")}`;
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.append(name, value);
    const request = pipe(HttpClientRequest.post(address), HttpClientRequest.bearerToken(token.accessToken), HttpClientRequest.bodyFormData(form));
    return yield* this.send({ request, named: `POST /${path.join("/")}` });
  }

  *apiMultipart({ token, method, path, parts }: ApiMultipartRequest): Effect.fn.Return<CloudflareAnswer, CloudflareFailure> {
    const address = `${this.addresses.api}/${path.map(encodeURIComponent).join("/")}`;
    const form = new FormData();
    for (const part of parts) {
      if (part.kind === "text") {
        form.append(part.name, part.value);
      } else {
        form.append(part.name, new Blob([part.content], { type: part.contentType }), part.filename);
      }
    }
    const request = pipe(HttpClientRequest.make(method)(address), HttpClientRequest.bearerToken(token.accessToken), HttpClientRequest.bodyFormData(form));
    return yield* this.send({ request, named: `${method} /${path.join("/")}` });
  }

  *pagesAssets({ jwt, path, body }: PagesAssetsRequest): Effect.fn.Return<CloudflareAnswer, CloudflareFailure> {
    const address = `${this.addresses.api}/pages/assets/${path.map(encodeURIComponent).join("/")}`;
    const request = pipe(
      HttpClientRequest.post(address),
      HttpClientRequest.bearerToken(jwt),
      HttpClientRequest.bodyText(JSON.stringify(body), "application/json"),
    );
    return yield* this.send({ request, named: `POST /pages/assets/${path.join("/")}` });
  }

  *oauthToken(form: Readonly<Record<string, string>>): Effect.fn.Return<CloudflareAnswer, CloudflareFailure> {
    return yield* this.oauth(AUTH_PATHS.token, form);
  }

  *deviceAuthorization(scope: string): Effect.fn.Return<CloudflareAnswer, CloudflareFailure> {
    return yield* this.oauth(AUTH_PATHS.device, { scope });
  }

  *revoke({ token, hint }: { readonly token: string; readonly hint: "refresh_token" | "access_token" }): Effect.fn.Return<CloudflareAnswer, CloudflareFailure> {
    return yield* this.oauth(AUTH_PATHS.revoke, { token_type_hint: hint, token });
  }

  r2Url(object: R2Object): URL {
    const path = [object.bucket, ...object.key.split("/")].map(encodeURIComponent).join("/");
    return new URL(`${Option.getOrElse(this.addresses.maybeR2, () => r2Origin(object))}/${path}`);
  }

  *r2({ method, url, headers, maybeBody }: R2Request): Effect.fn.Return<R2Answer, CloudflareFailure> {
    if (!mayReceiveToken(url.href)) return yield* failure("R2's address isn't HTTPS, so nothing was sent");
    const fields: Record<string, string> = {};
    headers.forEach((value, name) => {
      fields[name] = value;
    });
    const request = pipe(HttpClientRequest.make(method)(url.href), HttpClientRequest.setHeaders(fields));
    return yield* this.send({
      request: Option.match(maybeBody, { onNone: () => request, onSome: (body) => pipe(request, HttpClientRequest.bodyUint8Array(body)) }),
      named: `${method} of an R2 object`,
    });
  }

  private *oauth(path: string, form: Readonly<Record<string, string>>): Effect.fn.Return<CloudflareAnswer, CloudflareFailure> {
    return yield* this.send({
      request: pipe(HttpClientRequest.post(this.addresses.auth + path), HttpClientRequest.bodyUrlParams({ client_id: OAUTH_CLIENT_ID, ...form })),
      named: `POST ${path}`,
    });
  }

  private *send({
    request,
    named,
  }: {
    readonly request: HttpClientRequest.HttpClientRequest;
    readonly named: string;
  }): Effect.fn.Return<R2Answer, CloudflareFailure> {
    if (!mayReceiveToken(this.addresses.api) || !mayReceiveToken(this.addresses.auth)) {
      return yield* failure("Cloudflare's address isn't HTTPS, so nothing was sent");
    }
    const exchange = Effect.gen({ self: this }, function* () {
      const response = yield* this.client.execute(pipe(request, HttpClientRequest.setHeaders({ accept: "application/json", "user-agent": "jive-connector" })));
      return { status: response.status, headers: response.headers, text: yield* response.text };
    });
    return yield* pipe(
      exchange,
      Effect.timeout(TIMEOUT),
      // The cause is dropped: an HTTP client's error can print its request, headers and form included.
      Effect.mapError(() => failure(`Cloudflare didn't answer ${named}`)),
    );
  }
}

export const cloudflareHttpLayer = (addresses: CloudflareAddresses): Layer.Layer<CloudflareHttp> =>
  pipe(
    Layer.effect(
      CloudflareHttp,
      Effect.map(HttpClient.HttpClient, (client) => new CloudflareHttpImpl(client, addresses)),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" })),
  );
