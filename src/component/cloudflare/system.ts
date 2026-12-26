import { Effect, Layer, Option, pipe } from "effect";
import type { SystemResource } from "jive-abstract-connector";
import type { backendHostWithDeployments } from "jive-resource-provider-backend-host";
import type { objectStore } from "jive-resource-provider-object-store";
import { credentialFor, resourcesCoveredBy, type RequestedResource } from "../../credential";
import * as deployments from "./deployments";
import { issueDeployToken } from "./deployToken";
import { signDownload, validObjectKey, type R2SigningCredential } from "./download";
import { ofConnection, REFUSALS, type CloudflareFailure } from "./failure";
import { cloudflareHttpLayer, type CloudflareAddresses } from "./http/impl";
import type { CloudflareHttp, CloudflareToken } from "./http/interface";
import { getBucket, listBuckets, listObjects, r2BucketOf, type R2Bucket } from "./r2";
import * as records from "./records";
import * as signIn from "./signIn";
import * as zones from "./zones";

type Bucket = SystemResource<typeof objectStore.resourceTypes.bucket, CloudflareToken>;
type Server = SystemResource<typeof backendHostWithDeployments.resourceTypes.server, CloudflareToken>;

/** The S3 key an R2 download link is signed with, for one bucket. */
export type SigningCredentialFor = (input: {
  readonly bucket: R2Bucket;
  readonly token: CloudflareToken;
}) => Effect.fn.Return<R2SigningCredential, CloudflareFailure, CloudflareHttp>;

/** The resource types a sign-in made by jive-connector-domain-host-cloudflare covers, which its imported connections serve. */
const LEGACY_RESOURCES: ReadonlyArray<RequestedResource> = [
  { provider: "domain-host", resourceType: "zone" },
  { provider: "domain-host", resourceType: "record" },
];

const NO_SERVERS = "Cloudflare runs no Jive server; a Worker and its D1 databases are a deployment";
const READ_ONLY_BUCKETS = "This connector reads R2; it doesn't create, change or delete buckets";
const DEPLOYMENTS_ARE_WORKERS = "A deployment is a Worker that already exists; this connector doesn't create, change or delete Workers";
const ISSUED_THROUGH_FUNCTIONS = "Cloudflare makes no narrower credential for this grant; a job asks the connector to do the operation";
const UNIDENTIFIED_BUCKET = "The R2 bucket could not be identified from the grant";

const refused = (reason: string) => Effect.succeed({ status: "refused" as const, reason });
const unavailable = (reason: string) => ({ status: "unavailable" as const, reason });

/**
 * Cloudflare as the connector's one system: one sign-in to one account, serving zones and DNS records (domain-host),
 * Worker deployments (backend-host) and R2 buckets (object-store). `defineConnector` runs each function after the grant it
 * needs was checked. The token is only ever in memory, and no function answers with it.
 */
export const cloudflareSystem = ({
  addresses,
  signingCredentialFor,
}: {
  readonly addresses: () => CloudflareAddresses;
  readonly signingCredentialFor: SigningCredentialFor;
}) => {
  const run = <A>(step: () => Effect.fn.Return<A, CloudflareFailure, CloudflareHttp>): Effect.Effect<A, CloudflareFailure> =>
    pipe(Effect.gen(step), Effect.provide(Layer.suspend(() => cloudflareHttpLayer(addresses()))));
  const call =
    <Input, A>(step: (input: Input) => Effect.fn.Return<A, CloudflareFailure, CloudflareHttp>) =>
    (input: Input): Effect.Effect<A, CloudflareFailure> =>
      run(() => step(input));

  const server: Server = {
    create: () => refused(NO_SERVERS),
    update: () => refused(NO_SERVERS),
    remove: () => refused(NO_SERVERS),
    get: () => Effect.succeed({ status: "missing" as const }),
    list: () => Effect.succeed([]),
  };

  const bucket: Bucket = {
    create: () => refused(READ_ONLY_BUCKETS),
    update: () => refused(READ_ONLY_BUCKETS),
    remove: () => refused(READ_ONLY_BUCKETS),
    get: ({ token, id, maybeImmutableIds }) =>
      run(function* () {
        const maybeBucket = r2BucketOf(id, token);
        if (Option.isNone(maybeBucket) || Option.isSome(maybeImmutableIds)) return { status: "missing" as const };
        return yield* getBucket({ token, id, bucket: maybeBucket.value });
      }),
    list: ({ token }) => run(() => listBuckets(token)),
    listObjects: ({ token, id, maybeImmutableIds, prefix, ...page }) =>
      run(function* () {
        const maybeBucket = r2BucketOf(id, token);
        if (Option.isNone(maybeBucket) || Option.isSome(maybeImmutableIds)) return unavailable(UNIDENTIFIED_BUCKET);
        return yield* listObjects({ token, bucket: maybeBucket.value, prefix, maybeCursor: Option.fromUndefinedOr(page.cursor) });
      }),
    getObject: ({ token, id, maybeImmutableIds, key }) =>
      run(function* () {
        const maybeBucket = r2BucketOf(id, token);
        if (Option.isNone(maybeBucket) || Option.isSome(maybeImmutableIds)) return unavailable(UNIDENTIFIED_BUCKET);
        if (!validObjectKey(key)) return unavailable("The object key cannot be used in a download URL");
        const bucket = maybeBucket.value;
        const credential = yield* signingCredentialFor({ bucket, token });
        return yield* signDownload({ bucket, key, credential });
      }),
  };

  return {
    system: "cloudflare",
    refusals: REFUSALS,
    credentialFor,
    legacyResources: LEGACY_RESOURCES,
    setupSteps: [],
    startDevice: (input: { readonly scopes: ReadonlyArray<string> }) => run(() => signIn.startDevice(input)),
    exchange: ({ blob, requested }: { readonly blob: string; readonly requested: ReadonlyArray<RequestedResource> }) =>
      run(function* () {
        const {
          request: { scopes },
        } = credentialFor({ requested });
        const exchanged = yield* signIn.exchange({ blob, scopes });
        return { ...exchanged, covers: resourcesCoveredBy(signIn.tokenOf(exchanged.credential.blob).scopes) };
      }),
    refresh: (input: { readonly blob: string }) => ofConnection(run(() => signIn.refresh(input))),
    end: (input: { readonly token: CloudflareToken }) => run(() => signIn.endToken(input.token)),
    secretsOf: (token: CloudflareToken): ReadonlyArray<string> => signIn.secretsOf(token),
    tokenOf: (blob: string): CloudflareToken => signIn.tokenOf(blob),
    /**
     * A deploy job's grant on a deployment gets a Cloudflare API token that lasts five minutes. Every other grant is
     * served through the connector's own functions.
     */
    issue: ({
      token,
      grant,
      maybeImmutableIds,
    }: {
      readonly token: CloudflareToken;
      readonly grant: { readonly resourceType: string; readonly instance: string; readonly permission: string };
      readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
    }) =>
      run(function* () {
        if (grant.resourceType !== "deployment" || grant.permission !== "deploy") return { status: "refused" as const, reason: ISSUED_THROUGH_FUNCTIONS };
        const found = yield* deployments.get({ token, id: grant.instance, maybeImmutableIds });
        if (found.status === "missing") return { status: "refused" as const, reason: `The account has no Worker "${grant.instance}" that the grant names` };
        const issued = yield* issueDeployToken({ token, deployment: found.resource, now: Date.now() });
        return {
          status: "issued" as const,
          maybeExpiresAt: Option.some(issued.expiresAt),
          variables: { CLOUDFLARE_API_TOKEN: issued.value, CLOUDFLARE_ACCOUNT_ID: token.accountId },
        };
      }),
    resources: {
      zone: {
        create: call(zones.create),
        get: call(zones.get),
        list: call(zones.list),
        update: call(zones.update),
        remove: call(zones.remove),
      },
      record: {
        create: call(records.create),
        get: call(records.get),
        list: call(records.list),
        update: call(records.update),
        remove: call(records.remove),
      },
      server,
      deployment: {
        create: () => refused(DEPLOYMENTS_ARE_WORKERS),
        update: () => refused(DEPLOYMENTS_ARE_WORKERS),
        remove: () => refused(DEPLOYMENTS_ARE_WORKERS),
        get: call(deployments.get),
        list: call(deployments.list),
      },
      bucket,
    },
  };
};
