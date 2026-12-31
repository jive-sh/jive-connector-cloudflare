import { Effect, Layer, Option, Result, Schema, pipe } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import type { ConnectorSystem, SystemCtx, SystemResource } from "jive-abstract-connector";
import { credentialFor, resourcesCoveredBy, type RequestedResource } from "../../credential";
import type { CloudflareResources, PROVIDERS } from "../../providers";
import * as deployments from "./deployments";
import { issueDeployToken } from "./deployToken";
import { signDownload, validObjectKey } from "./download";
import { failure, ofConnection, REFUSALS, type CloudflareFailure } from "./failure";
import { cloudflareHttpLayer, type CloudflareAddresses } from "./http/impl";
import type { CloudflareHttp, CloudflareToken, R2Object } from "./http/interface";
import { atKey, objectVersion, putObject, removeObject } from "./objects";
import { getBucket, listBuckets, listObjects, r2BucketOf, r2ObjectOf, type R2Bucket } from "./r2";
import * as records from "./records";
import * as recordSets from "./recordSets";
import { bucketDisconnects, type BucketAccess, type BucketKey, type BucketKeyUnavailable, type DisconnectInput } from "./signingKey";
import * as signIn from "./signIn";
import * as sites from "./sites";
import * as zones from "./zones";

type ExchangeInput = Parameters<ConnectorSystem<typeof PROVIDERS, CloudflareToken>["exchange"]>[0];
type Bucket = SystemResource<CloudflareResources["bucket"], CloudflareToken>;
type Server = SystemResource<CloudflareResources["server"], CloudflareToken>;
type Site = SystemResource<CloudflareResources["site"], CloudflareToken>;

/** What every call to Cloudflare runs with. */
type CloudflareServices = CloudflareHttp | Digest.Digest | SecureRandom.SecureRandom;

/** The key a call on one bucket's objects signs with, kept by the connection between calls. */
export type BucketKeyFor = (input: {
  readonly ctx: SystemCtx;
  readonly connection: string;
  readonly token: CloudflareToken;
  readonly bucket: R2Bucket;
  readonly access: BucketAccess;
}) => Effect.fn.Return<BucketKey, CloudflareFailure>;

/** The resource types a sign-in made by jive-connector-domain-host-cloudflare covers, which its imported connections serve. */
const LEGACY_RESOURCES: ReadonlyArray<RequestedResource> = [
  { provider: "domain-host", resourceType: "zone" },
  { provider: "domain-host", resourceType: "record" },
  { provider: "domain-host", resourceType: "recordSet" },
];

const NO_SERVERS = "Cloudflare runs no Jive server; a Worker and its D1 databases are a deployment";
const READ_ONLY_BUCKETS = "This connector writes R2 objects, not buckets; it doesn't create, change or delete buckets";
const DEPLOYMENTS_ARE_WORKERS = "A deployment is a Worker that already exists; this connector doesn't create, change or delete Workers";
const ISSUED_THROUGH_FUNCTIONS = "Cloudflare makes no narrower credential for this grant; a job asks the connector to do the operation";
const UNIDENTIFIED_BUCKET = "The R2 bucket could not be identified from the grant";
const UNUSABLE_KEY = "The object key cannot be used in an R2 request";

const refused = (reason: string) => Effect.succeed({ status: "refused" as const, reason });
const unavailable = (reason: string) => ({ status: "unavailable" as const, reason });
const decodeBytes = Schema.decodeUnknownOption(Schema.Uint8ArrayFromBase64);

/** The bucket and object a call names, or why it names none this connector can reach. */
const objectNamed = ({
  token,
  id,
  maybeImmutableIds,
  key,
}: {
  readonly token: CloudflareToken;
  readonly id: string;
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
  readonly key: string;
}): Result.Result<{ readonly bucket: R2Bucket; readonly object: R2Object }, ReturnType<typeof unavailable>> => {
  const maybeBucket = r2BucketOf(id, token);
  if (Option.isNone(maybeBucket) || Option.isSome(maybeImmutableIds)) return Result.fail(unavailable(UNIDENTIFIED_BUCKET));
  if (!validObjectKey(key)) return Result.fail(unavailable(UNUSABLE_KEY));
  return Result.succeed({ bucket: maybeBucket.value, object: r2ObjectOf(maybeBucket.value, key) });
};

/**
 * Cloudflare as the connector's one system: one sign-in to one account, serving zones and DNS records (domain-host),
 * Worker deployments (backend-host), R2 buckets (object-store), and Cloudflare Pages sites (static-site-host).
 * `defineConnector` runs each function after the grant it needs was checked. The token is only ever in memory, and no
 * function answers with it.
 */
export const cloudflareSystem = ({ addresses, bucketKeyFor }: { readonly addresses: () => CloudflareAddresses; readonly bucketKeyFor: BucketKeyFor }) => {
  const run = <A>(step: () => Effect.fn.Return<A, CloudflareFailure, CloudflareServices>): Effect.Effect<A, CloudflareFailure> =>
    pipe(
      Effect.gen(step),
      Effect.provide(
        Layer.mergeAll(
          Layer.suspend(() => cloudflareHttpLayer(addresses())),
          Digest.layerWebCrypto,
          SecureRandom.layerWebCrypto,
        ),
      ),
    );
  const call =
    <Input, A>(step: (input: Input) => Effect.fn.Return<A, CloudflareFailure, CloudflareServices>) =>
    (input: Input): Effect.Effect<A, CloudflareFailure> =>
      run(() => step(input));
  const disconnects = bucketDisconnects();
  /** A call on a bucket's objects, which answers `unavailable` when no key can sign it now. */
  const onObjects = <A>(step: () => Effect.fn.Return<A, CloudflareFailure | BucketKeyUnavailable, CloudflareServices>) =>
    run(function* () {
      return yield* pipe(
        Effect.gen(step),
        Effect.catchTag("BucketKeyUnavailable", ({ reason }) => Effect.succeed(unavailable(reason))),
      );
    });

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
    listObjects: (input) =>
      onObjects(function* () {
        const maybeBucket = r2BucketOf(input.id, input.token);
        if (Option.isNone(maybeBucket) || Option.isSome(input.maybeImmutableIds)) return unavailable(UNIDENTIFIED_BUCKET);
        const bucket = maybeBucket.value;
        // An object listed without an etag gets its version from a HEAD, signed with the bucket's read key.
        const versionAtKey = (key: string) =>
          Effect.gen(function* () {
            const readKey = yield* bucketKeyFor({ ...input, bucket, access: "read" });
            return objectVersion(yield* atKey({ object: r2ObjectOf(bucket, key), key: readKey }));
          });
        return yield* listObjects({ token: input.token, bucket, prefix: input.prefix, maybeCursor: Option.fromUndefinedOr(input.cursor), versionAtKey });
      }),
    getObject: (input) =>
      onObjects(function* () {
        const found = objectNamed(input);
        if (Result.isFailure(found)) return found.failure;
        const { bucket, object } = found.success;
        const key = yield* bucketKeyFor({ ...input, bucket, access: "read" });
        const maybeVersion = objectVersion(yield* atKey({ object, key }));
        if (Option.isNone(maybeVersion)) return { status: "missing" as const };
        // The key the read was signed with, a new one if R2 rejected the kept one.
        return yield* signDownload({ object, version: maybeVersion.value, credential: yield* key.current });
      }),
    putObject: (input) =>
      onObjects(function* () {
        const maybeIfVersion = Option.fromNullOr(input.ifVersion);
        const found = objectNamed(input);
        if (Result.isFailure(found)) return found.failure;
        const maybeBytes = decodeBytes(input.bytesBase64);
        if (Option.isNone(maybeBytes)) return yield* failure("The object's bytes aren't base64");
        const { bucket, object } = found.success;
        const key = yield* bucketKeyFor({ ...input, bucket, access: "write" });
        return yield* putObject({ object, key, bytes: maybeBytes.value, maybeIfVersion });
      }),
    removeObject: (input) =>
      onObjects(function* () {
        const found = objectNamed(input);
        if (Result.isFailure(found)) return found.failure;
        const { bucket, object } = found.success;
        const key = yield* bucketKeyFor({ ...input, bucket, access: "write" });
        return yield* removeObject({ object, key, ifVersion: input.ifVersion });
      }),
  };

  const site: Site = {
    create: call(sites.create),
    get: call(sites.get),
    list: call(sites.list),
    update: call(sites.update),
    remove: call(sites.remove),
    setup: call(sites.setup),
    publishedFiles: call(sites.publishedFiles),
    stageFiles: call(sites.stageFiles),
    publish: call(sites.publish),
    publication: call(sites.publication),
    stagePreviewFiles: call(sites.stagePreviewFiles),
    publishPreview: call(sites.publishPreview),
    previewPublication: call(sites.previewPublication),
  };

  return {
    system: "cloudflare",
    refusals: REFUSALS,
    credentialFor,
    legacyResources: LEGACY_RESOURCES,
    setupSteps: [],
    startDevice: (input: { readonly scopes: ReadonlyArray<string> }) => run(() => signIn.startDevice(input)),
    exchange: ({ blob, requested }: ExchangeInput) =>
      run(function* () {
        const {
          request: { scopes },
        } = credentialFor({ requested });
        const exchanged = yield* signIn.exchange({ blob, scopes });
        return { ...exchanged, covers: resourcesCoveredBy(signIn.tokenOf(exchanged.credential.blob).scopes) };
      }),
    refresh: (input: { readonly blob: string }) => ofConnection(run(() => signIn.refresh(input))),
    // Leave time for the abstract to finish cleanup before its 30-second deadline.
    beforeEnd: (input: DisconnectInput) => Effect.ignore(run(() => disconnects.beforeEnd(input)).pipe(Effect.timeout("27 seconds"))),
    end: ({ token }: { readonly token: CloudflareToken }) =>
      run(() => signIn.endToken(token)).pipe(Effect.onError(() => disconnects.resumeAfterFailure(token))),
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
        const ensured = yield* deployments.ensure({ token, id: grant.instance, maybeImmutableIds });
        if (ensured.status === "refused") return ensured;
        const issued = yield* issueDeployToken({ token, deployment: ensured.resource, now: Date.now() });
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
      recordSet: {
        create: call(recordSets.create),
        get: call(recordSets.get),
        list: call(recordSets.list),
        update: call(recordSets.update),
        remove: call(recordSets.remove),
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
      site,
    },
  };
};
