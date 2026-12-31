# jive-connector-cloudflare

Connect a Cloudflare account to [Jive](https://jive.sh) once so your organization can manage DNS, deploy existing Workers with D1 bindings, read and write the objects of R2 buckets, and publish static sites and isolated PR previews on Cloudflare Pages from its pipelines and workflows. Install the connector as a [Convex component](https://docs.convex.dev/components) on the organization's server. The component seals the Cloudflare sign-in and checks the caller's organization and grant before each operation.

## Install

Add `jive-connector-cloudflare` to your server and mount it in `convex/convex.config.ts`.

```ts
import { defineApp } from "convex/server";
import { v } from "convex/values";
import cloudflare from "jive-connector-cloudflare/convex.config.js";

const app = defineApp({ env: { CONNECTION_KEY: v.optional(v.string()) } });
app.use(cloudflare, { env: { CONNECTION_KEY: app.env.CONNECTION_KEY } });
export default app;
```

Set `CONNECTION_KEY` to `<version>:<base64 of 32 random bytes>` on the installing server. Set `REQUIRE_ACCOUNT_ACTIVATION` to `"true"` on the component if the server requires account activation. The package root exports `cloudflareIdentity` for registration with Jive's connector installer.

## Connect an account

Open the organization's Cloudflare connector page and select the resources the new sign-in should enable. The page lists resources from the current sign-in under **Enabled** and starts each new selection unchecked. Review the warning before continuing. If you're replacing a sign-in, it names each previously enabled resource the new sign-in will leave out.

The Cloudflare approval page shows **cf**, the public OAuth client this connector uses.

If you selected **Deployments** or **Buckets**, open **Sensitive scopes** on that page and turn on **Account API Token Provisioning** before you approve. Cloudflare leaves it off by default. The connector needs this permission to create a five-minute token for each deployment, and the ten-minute tokens a bucket's reads and writes are signed with. If you already approved without it, start a new sign-in in Jive and turn it on. **Sites** (Cloudflare Pages) does not require **Account API Token Provisioning**: it uses `account:read` and `pages:write` directly inside the connector and never hands a Cloudflare credential to a CI job.

Once you approve, the component exchanges the device code, verifies the granted scopes, and stores the credential for the one account Cloudflare returned. It refreshes the access token before expiry using the sealed refresh token. On disconnect, the component first tries to delete the connection's R2 bucket tokens, then revokes the refresh token.

If your organization already has a sign-in from an earlier version (without **Sites**), sign in again on the Cloudflare connector page with **Sites** checked (along with any previously enabled resources you still use) so Cloudflare grants `pages:write`.

A sign-in that enabled **Buckets** before version 0.4.0 holds only `account:read`, `workers-r2.metadata_read` and `workers-r2-bucket-item.read`. It still lists buckets and objects. Reading, writing and removing an object answer `refused` with a reason that names the missing permissions, `account_api_tokens:create` and `workers-r2-bucket-item.write`, and says how to grant them: an owner of the organization signs in again on its Cloudflare connector page with **Buckets** checked, and turns on **Account API Token Provisioning** before approving.

A Jive workflow declares named resources and their required permissions. Its organization binds each name to an instance on its own Cloudflare connector, such as a DNS record with `write` or an R2 bucket with `read`.

### Call the component directly

An installing app calls `connection.schema` for the resource types and labels and `connection.request({ requested, replacing })` for the warning. Each selection is a `{ provider, resourceType }` pair. When replacing a sign-in, pass `{ connection, organization }` as `replacing`. Start the device sign-in with `deviceSignIn.start({ owner, organization, requested })`, show the returned approval page, then call `deviceSignIn.poll` at the returned interval with the same owner and organization. For this connector, pass `uses: [{ organization, reach: ["*"] }]`. A successful poll returns the connection ID.

For a direct call, the installing app verifies the caller and assigns the appropriate grant. Here the CI job for `repository:1234` has `write` on the `record` resource for `example.com` and creates an A record.

```ts
const result = await ctx.runAction(components.cloudflare.records.create, {
  connection,
  caller: { holder: "repository:1234", organization },
  spec: { zone: "example.com", name: "www", type: "A", value: "192.0.2.1" },
});
```

## Resource reference

Implements `jive-resource-provider-domain-host`, `jive-resource-provider-backend-host`, `jive-resource-provider-object-store`, and `jive-resource-provider-static-site-host`. Query `connection.schema` to inspect the serialized provider and resource type schemas at runtime.

| Provider and resource | Operations |
| --- | --- |
| Domain host · `zone` | List, read, add, or delete zones. Updating a zone reads it again. |
| Domain host · `record` | List, read, add, update, or delete DNS records within a zone. |
| Domain host · `recordSet` | List, read, create, update, or delete hostname- and type-scoped DNS record sets (`<zone>/<name>/<type>`, using `@` for apex) with server-side CNAME conflict checks. |
| Backend host · `deployment` | Read existing Workers and the D1 databases they bind. A job with a deploy grant can request a five-minute token, idempotently bootstrapping a minimal placeholder Worker when missing and unpinned. |
| Backend host · `server` | Reports an empty server inventory. Workers are exposed as deployments. |
| Object store · `bucket` | List and read buckets. List objects by prefix with each one's version, get a signed download link with the object's version, write an object if it still holds a given version, and remove one if it still holds a given version. Buckets themselves are never created, changed or deleted. |
| Static site host · `site` | List, read, create, update, delete, and idempotently `setup` Cloudflare Pages projects and their custom domains; idempotently auto-provision missing Cloudflare Pages projects on first deploy (without touching custom domains or requiring `administer`); publish production manifests via Direct Upload (`publishedFiles`, `stageFiles`, `publish`, `publication`); and publish isolated non-production PR previews (`stagePreviewFiles`, `publishPreview`, `previewPublication`) under a separate `preview` permission that can never overwrite production. |

Zone IDs are domain names. Record IDs are `<zone>/<Cloudflare record id>`. Use `@` for the zone apex and Punycode for internationalized names. Omit `ttlSeconds` for automatic TTL or pass `1` or a whole number from 30 to 86,400.

| DNS type | Record `value` |
| --- | --- |
| A, AAAA, CNAME, NS, TXT, PTR, OPENPGPKEY | Record content |
| MX | `priority content` |
| SRV | `priority weight port target` |
| CAA | `flags tag value` |

Deployment IDs are Worker names. For an unpinned deployment grant, issuing a deploy token idempotently bootstraps a minimal placeholder Worker (`PUT /accounts/{account_id}/workers/scripts/{script_name}`) when the named Worker does not exist yet (handling concurrent `HTTP 409` races cleanly), while grants pinned via `immutableId` refuse mismatches and refuse creating an unpinned Worker; read operations (`get`, `list`) never create Workers. The connector then mints a five-minute job token and reads back the token's expiry and permission groups before returning `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Cloudflare's Workers Scripts Write and D1 Write groups apply to the whole account until the token expires. The merged deployment path currently relies on expiry and has no signed completion callback for early revocation or audit-log review. [Cloudflare account token API](https://developers.cloudflare.com/api/resources/accounts/subresources/tokens/methods/create/)

R2 bucket IDs are `<account>/<jurisdiction>/<bucket>`.

| Function | What it does on R2 | Grant |
| --- | --- | --- |
| `buckets.listObjects` | Lists the objects under a prefix through Cloudflare's REST API, with the sign-in's own token. Each object's `version` is the `etag` the listing names. Cloudflare's reference marks `etag` optional: for an object listed without one, the version comes from S3 `HeadObject`, signed with the bucket's read key. | `read` |
| `buckets.getObject` | Reads the object's ETag with S3 `HeadObject`, then signs a `GET` link for it over the header `if-match: "<version>"`, which the answer's `headers` holds. Answers `missing` when the key holds no object. | `read` |
| `buckets.putObject` | Sends S3 `PutObject` with `If-Match: "<ifVersion>"`, or `If-None-Match: *` when `ifVersion` is null. R2 checks the condition in the same step as the write. A `412` answers `conflict` with the version the key holds now. | `write` |
| `buckets.removeObject` | Removes the object only if it still holds `ifVersion`, as below. | `write` |
| `buckets.create`, `buckets.update`, `buckets.remove` | Refused: this connector never creates, changes or deletes a bucket. The grant gate refuses a holder without `write` first. | `write` |

A version is R2's ETag without its quotes: the listing gives it bare, and `HeadObject` and `PutObject` give it quoted. So the version a write answers is the one a following listing and read give. [Cloudflare List Objects](https://developers.cloudflare.com/api/resources/r2/subresources/buckets/subresources/objects/methods/list/) · [R2 conditional operations](https://developers.cloudflare.com/r2/api/s3/conditional-operations/)

A call that reads, writes or removes an object signs its S3 requests with a key for that one bucket. A key is an account API token whose only policy grants **Workers R2 Storage Bucket Item Read** (for `getObject`) or **Workers R2 Storage Bucket Item Write** (for `putObject` and `removeObject`) on `com.cloudflare.edge.r2.bucket.<account>_<jurisdiction>_<bucket>`, for ten minutes. The connector reads the token's stored policy and expiry back before using it, and it refuses when Cloudflare says the sign-in may not grant that permission. The key's access key ID is the token's ID, and its secret is the SHA-256 of the token's value. [R2 authentication](https://developers.cloudflare.com/r2/api/tokens/)

Keys are kept between calls, one row per connection, bucket and access (`read` or `write`):

- **Who makes them.** One call at a time makes a key, under a two-minute lease on the row, the same way jive-abstract-connector lets one call at a time renew a connection's sign-in. Other calls meanwhile sign with a key already kept, or wait for the new one, half a second at a time.
- **Which signs.** A new token can take up to a minute to work everywhere ([R2 consistency](https://developers.cloudflare.com/r2/reference/consistency/#operations-and-consistency)). So a call signs with the newest key that is at least a minute old and has more than five and a half minutes left, so a link lasts its full five minutes. If no key that old has that much time left, it signs with the newest one that does.
- **When the next is made.** The next key is made once the newest is three and a half minutes old, so it is a minute old by the time the current one stops signing. A row keeps the two newest keys.
- **When R2 rejects one.** A key at least a minute old that R2 rejects, as it does for a revoked token, is replaced once, and the request is sent once more. A key younger than a minute is never replaced because of a rejection: the call answers `unavailable`, "Cloudflare doesn't accept the bucket's new key yet", and its caller tries again.

| What is kept | Where | How | For how long |
| --- | --- | --- | --- |
| Each key's secret | The component's own `bucketKeys` table, which the installing app can't read | Sealed with `CONNECTION_KEY` (AES-256-GCM, as the sign-in itself is), bound to its connection, bucket and access, so it opens on no other row | Until disconnect or token expiry. A scheduled function drops expired keys |
| Each key's token ID, when it was made and when it ends, and the IDs and ends of tokens the row held before | The same row | Unsealed: an ID alone signs nothing | Until disconnect or the first new key after the retired token expires |

During normal rotation the connector waits for expiry before deleting a token so existing links keep working. Cloudflare doesn't document whether an expired token still counts toward the 500 an account may hold, and a bucket in steady use makes a read token and a write token every three and a half minutes.

This costs few Cloudflare API calls. Making a key takes up to four: reading the permission groups, creating the token, reading it back, and deleting an expired one. Calls that overlap make one key between them, as the tests show for six reads at once. So a bucket in steady use with reads and writes costs about 12 API calls every five minutes, however many objects are read or written. Cloudflare allows 1,200 API requests per five minutes for each user, the person who signed in included, and 500 account API tokens per account. A bucket in use holds at most four tokens per access at once: three that haven't expired, and at most one expired one waiting to be deleted. [Cloudflare API limits](https://developers.cloudflare.com/fundamentals/api/reference/limits/)

**Disconnecting can invalidate existing download links.** Before revoking the sign-in, the connector pauses new keys and asks Cloudflare to delete every current and retired R2 token for that connection. It then removes the corresponding rows. Other connections on the same account keep their keys. If revoking the sign-in fails, the connection can make new keys and the owner can retry.

Cleanup is best effort. The connector waits up to 20 seconds for keys already being made and spends at most 27 seconds on cleanup. If Cloudflare refuses a deletion, cleanup runs out of time, or a token arrives after revocation, that token can still work until its original expiry, at most ten minutes after creation.

A signed link lets anyone who holds it download that one object, with a plain HTTPS `GET`, while both the link and its key are valid. It expires within five minutes, and never later than its key. It is signed for that object's path only, and for no other method. Keep links out of logs and saved workflow outputs. [R2 presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/)

A link serves only the version `getObject` answered. It is signed over the header `if-match: "<version>"`, which the answer's `headers` holds, and the downloader sends that header with the `GET` exactly as answered:

| The download answers | When |
| --- | --- |
| 200 with the object's bytes | The object is still at that version |
| 412 | A write changed the object, or a removal's marker stands, since the link was issued |
| 404 | The object is gone |
| 403 | The `if-match` header was left out or changed, the link expired, or its key no longer works |

The header is part of the signature, so a link alone, without its headers, downloads nothing. [Object store provider: downloading an object](https://github.com/jive-sh/jive-resource-provider-object-store#downloading-an-object)

### How a removal stays conditional

R2's `DeleteObject` takes no condition ([R2 S3 API](https://developers.cloudflare.com/r2/api/s3/api/)). So `removeObject` takes two steps:

1. It writes a marker over the object with `PutObject` and `If-Match: "<ifVersion>"`. The marker is 16 random bytes and carries the custom metadata `jive-removal: in-progress` (header `x-amz-meta-jive-removal`), and `jive-removal-at`, the time it was written in Unix milliseconds. If the object changed since `ifVersion`, R2 answers `412`, nothing is written, and the call answers `conflict`.
2. It deletes the key with `DeleteObject`. If R2 refuses with a 4xx, the call sends the delete once more.
   - **No answer:** the delete isn't sent again, because R2 may still carry it out later ([consistency model](https://developers.cloudflare.com/r2/reference/consistency/#negative-reads-and-in-flight-writes)).
   - **A 5xx answer:** the delete isn't sent again either, because Cloudflare doesn't document whether such a delete can still land.
   - **Why:** a second delete landing first would let a create in before the late one, which would then remove that create.

While the marker stands, nothing can be written over it. Its version is one no caller has seen, so every `If-Match` fails, and a create's `If-None-Match: *` finds the key taken. So step 2 deletes only the marker, never a newer write. Listings leave markers out, `getObject` answers `missing` for one, and a conflict reports a marker as no object (`currentVersion: null`). A create that meets a marker answers `unavailable`, because the removal is still finishing.

If step 2 doesn't delete the marker, the call still answers `removed`, because every read already treats the key as empty. It logs one warning, "A removal's marker wasn't deleted", which names no key or credential. The marker is then a leftover: a 16-byte object at the removed key, carrying `jive-removal: in-progress`. One remains in two cases: R2 refused both deletes with a 4xx, or the one delete got no answer or a 5xx and never landed. Nothing retries it later and no scheduled job cleans it up. It stays until the next create of that key, which may replace it once it is an hour old by its `jive-removal-at`, or by its Last-Modified if that is missing (an hour is longer than any removal's delete takes to land). That create replaces it with `If-Match` on the marker's version, so only one create can take its place. A key that is never created again keeps its leftover marker: the connector's own reads and listings never show it, but other readers of the bucket see it.

Another reader of the bucket sees a removal as a short-lived object followed by its deletion: R2 event notifications report an `object-create` for the marker and then an `object-delete`. Any reader that works on the bucket's objects directly, an R2 event consumer above all, must treat an object carrying the custom metadata `jive-removal` as a removal in progress, never as content.

## Static sites on Cloudflare Pages

Site IDs are `<owner>/<name>`. Simple repository names map directly to the Cloudflare Pages project `<owner>-<name>` (for example, `jive-sh/docs` maps to `jive-sh-docs`, served at `https://jive-sh-docs.pages.dev`); names with dots, underscores, or more than 58 characters receive a deterministic 8-hex-character SHA-256 suffix.

- **Idempotent auto-provisioning on deploy:** `publishedFiles`, `stageFiles`, `stagePreviewFiles`, `publish`, and `publishPreview` idempotently create the Cloudflare Pages project (`production_branch: "main"`) when missing without requiring `administer` permission and without ever modifying custom domains or DNS (custom domain changes remain strictly on `administer` operations: `create`, `update`, and `setup`). Concurrent first deploys that race on project creation (`HTTP 409`) re-fetch the project idempotently. Grants pinned via `immutableId` still refuse mismatches and refuse creating an unpinned project. Read and lifecycle operations (`get`, `list`, `update`, `remove`, `publication`, `previewPublication`) never create projects.
- **Staging & Direct Upload:** `stageFiles` (requiring `publish`) and `stagePreviewFiles` (requiring `preview`) compute each file's git blob SHA-1 and Cloudflare Pages 32-character BLAKE3 asset key (`blake3(base64(bytes) + ext).slice(0, 32)`), fetch a short-lived project upload JWT via `GET .../upload-token`, deduplicate with `POST /pages/assets/check-missing`, upload missing files via `POST /pages/assets/upload`, register hashes via `POST /pages/assets/upsert-hashes`, and record the `(path, sha) -> assetHash` mapping in the component's internal `siteAssets` table.
- **Production publishing:** `publish` (requiring `publish`) checks optional `expectedHeadSha` against the project's `canonical_deployment`, verifies every manifest blob is staged, and deploys via `POST .../deployments` with `branch` set to the project's `production_branch` (`main` by default).
- **Isolated PR previews:** `publishPreview` (requiring only `preview`) refuses any `branch` matching the project's `production_branch`, never writes production state or custom domains, verifies Cloudflare created a `preview` deployment, and returns its isolated preview URL (`https://<short-id>.<project>.pages.dev`). `previewPublication` only reports status for `preview` deployments and answers `missing` for production revisions.

## Account status

`connection.forOrganization` answers each account's `status`: `Connected` or `SignInExpired`. A sign-in expires when Cloudflare refuses to renew it with `invalid_grant` ([RFC 6749](https://www.rfc-editor.org/rfc/rfc6749#section-5.2)). The person signs in again to clear it. A refused API call never expires it, because Cloudflare gives its error 10000 for a missing permission too ([Cloudflare D1](https://developers.cloudflare.com/d1/observability/debug-d1/)). So a sign-in a person ends at Cloudflare keeps reading `Connected` until its access token is due for renewal. The status changes when a call finds out: nothing asks Cloudflare on a schedule.

## Development

Run `bun run codegen` after changing the component's functions and commit the generated API. The CI pipeline runs the build and audit, including tests against a fake Cloudflare (`test/fake-cloudflare.ts` for zones and DNS, `test/fake-account.ts` for the token API, Workers, R2, and Pages). Tests point the component at a fake with `CLOUDFLARE_API_URL`, `CLOUDFLARE_AUTH_URL` and `CLOUDFLARE_R2_URL`, which must be HTTPS or this machine. Use a branch other than `main` for a pipeline run without publishing.

### Contract verification

`jive-abstract-connector` owns generic connector lifecycle, sealing, refresh, and grant-enforcement invariants; Cloudflare-specific OAuth and wire-contract verification lives in this package across three layers:

1. **Offline OAuth catalog contract (`test/oauth-contract.test.ts` and `test/fake-cloudflare.ts`):** Runs on every `bun test` and `bun run jive:cicd:audit` with no network access. Verifies `OAUTH_CLIENT_ID`, `CLOUDFLARE.auth`, `AUTH_PATHS`, `REFRESH_SCOPE`, `DEVICE_GRANT`, every scope across `SCOPES_BY_RESOURCE`, `PROVISIONING_SCOPE`, `BUCKET_WRITE_SCOPE`, `DOMAIN_HOST_SCOPES`, and `credentialFor(...)` against Cloudflare's published `@cloudflare/workers-auth/cf` catalog at both TypeScript compile time and runtime. `test/fake-cloudflare.ts` enforces that same upstream scope catalog on `POST /oauth2/device/auth` and returns HTTP 400 `invalid_scope` for any unlisted or ungrantable scope.
2. **Live unauthenticated OAuth device-auth probe (`test/oauth-live.test.ts`):** Opt-in via `CLOUDFLARE_LIVE_OAUTH_TEST=1 bun test test/oauth-live.test.ts`. Requires no credentials and creates no tokens. Exercises the connector's own `startDevice` against live `POST https://dash.cloudflare.com/oauth2/device/auth` for each resource type individually, all resource types combined, and a negative invalid-scope check (`pages.write` → HTTP 400 `invalid_scope`). Standard offline runs stay isolated to `127.0.0.1` via `test/this-machine-only.ts`.
3. **Wire contracts and sandbox integration boundary:** Offline wire-contract tests (`test/http-contracts.test.ts`, `test/component.test.ts`, `test/deployments.test.ts`, `test/object-store.test.ts`, `test/sites.test.ts`) verify Cloudflare REST, S3, and Pages Direct Upload envelopes, pagination, headers, and refusal paths against local fakes. Authenticated end-to-end operations that require a consented Cloudflare account (device-code token exchange, short-lived deploy and bucket tokens, live R2 conditional writes/removals, and live Pages Direct Upload) remain outside the unauthenticated package audit and are exercised against a dedicated sandbox account. The merged sign-in, deployment token, and signed R2 download have been exercised with test credentials; object writes, removals and the kept bucket keys have run only against the fakes.
