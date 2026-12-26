# jive-connector-cloudflare

Connect a Cloudflare account to [Jive](https://jive.sh) once so your organization can manage DNS, deploy existing Workers with D1 bindings, and browse R2 buckets from its pipelines and workflows. Install the connector as a [Convex component](https://docs.convex.dev/components) on the organization's server. The component seals the Cloudflare sign-in and checks the caller's organization and grant before each operation.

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

If you selected **Deployments**, open **Sensitive scopes** on that page and turn on **Account API Token Provisioning** before you approve. Cloudflare leaves it off by default. The connector needs this permission to create a five-minute token for each deployment. If you already approved without it, start a new sign-in in Jive and turn it on.

Once you approve, the component exchanges the device code, verifies the granted scopes, and stores the credential for the one account Cloudflare returned. It refreshes the access token before expiry using the sealed refresh token. Disconnecting revokes that refresh token.

If your organization already has a sign-in from `jive-connector-domain-host-cloudflare`, it covers zones and DNS records. Sign in again to enable Worker deployments or R2 buckets. Select zones and DNS records too if the organization still uses them.

A Jive workflow declares named resources and their required permissions. Its organization binds each name to an instance on its own Cloudflare connector, such as a DNS record with `write` or an R2 bucket with `read`.

### Call the component directly

An installing app calls `connection.offers` for the resource labels and `connection.request({ requested, replacing })` for the warning. Each selection is a `{ provider, resourceType }` pair. When replacing a sign-in, pass `{ connection, organization }` as `replacing`. Start the device sign-in with `deviceSignIn.start({ owner, organization, requested })`, show the returned approval page, then call `deviceSignIn.poll` at the returned interval with the same owner and organization. For this connector, pass `uses: [{ organization, reach: ["*"] }]`. A successful poll returns the connection ID.

For a direct call, the installing app verifies the caller and assigns the appropriate grant. Here the CI job for `repository:1234` has `write` on the `record` resource for `example.com` and creates an A record.

```ts
const result = await ctx.runAction(components.cloudflare.records.create, {
  connection,
  caller: { holder: "repository:1234", organization },
  spec: { zone: "example.com", name: "www", type: "A", value: "192.0.2.1" },
});
```

## Resource reference

Implements `jive-resource-provider-domain-host`, `jive-resource-provider-backend-host`, and `jive-resource-provider-object-store`. Query `connection.schema` to inspect the serialized provider and resource type schemas at runtime.

| Provider and resource | Operations |
| --- | --- |
| Domain host · `zone` | List, read, add, or delete zones. Updating a zone reads it again. |
| Domain host · `record` | List, read, add, update, or delete DNS records within a zone. |
| Backend host · `deployment` | Read existing Workers and the D1 databases they bind. A job with a deploy grant can request a five-minute token. |
| Backend host · `server` | Reports an empty server inventory. Workers are exposed as deployments. |
| Object store · `bucket` | List and read bucket metadata and list objects by prefix. |

Zone IDs are domain names. Record IDs are `<zone>/<Cloudflare record id>`. Use `@` for the zone apex and Punycode for internationalized names. Omit `ttlSeconds` for automatic TTL or pass `1` or a whole number from 30 to 86,400.

| DNS type | Record `value` |
| --- | --- |
| A, AAAA, CNAME, NS, TXT, PTR, OPENPGPKEY | Record content |
| MX | `priority content` |
| SRV | `priority weight port target` |
| CAA | `flags tag value` |

Deployment IDs are Worker names. For a deployment grant, the connector verifies the Worker and any pinned ID before minting a job token. It reads back the token's expiry and permission groups before returning `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Cloudflare's Workers Scripts Write and D1 Write groups apply to the whole account until the token expires. The merged deployment path currently relies on expiry and has no signed completion callback for early revocation or audit-log review. [Cloudflare account token API](https://developers.cloudflare.com/api/resources/accounts/subresources/tokens/methods/create/)

R2 bucket IDs are `<account>/<jurisdiction>/<bucket>`. The mounted component lists objects through the Cloudflare REST API. The signed-download code requires an R2 S3 signing key, which the device sign-in does not supply. Live calls to `buckets.getObject` therefore cannot issue a URL. [Cloudflare List Objects](https://developers.cloudflare.com/api/r2/objects/methods/list/) · [R2 authentication](https://developers.cloudflare.com/r2/api/tokens/)

## Account status

`connection.forOrganization` answers each account's `status`: `Connected` or `SignInExpired`. A sign-in expires when Cloudflare refuses to renew it with `invalid_grant` ([RFC 6749](https://www.rfc-editor.org/rfc/rfc6749#section-5.2)). The person signs in again to clear it. A refused API call never expires it, because Cloudflare gives its error 10000 for a missing permission too ([Cloudflare D1](https://developers.cloudflare.com/d1/observability/debug-d1/)). So a sign-in a person ends at Cloudflare keeps reading `Connected` until its access token is due for renewal. The status changes when a call finds out: nothing asks Cloudflare on a schedule.

## Development

Run `bun run codegen` after changing the component's functions and commit the generated API. The CI pipeline runs the build and audit, including tests against a fake Cloudflare. Use a branch other than `main` for a pipeline run without publishing. The merged sign-in, deployment token, and signed R2 download have been exercised with test credentials.
