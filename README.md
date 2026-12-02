# jive-connector-domain-host-cloudflare

Connects a Cloudflare account to [Jive](https://jive.sh) and lets an organization's pipelines and workflows use its zones and DNS records without ever holding the token. It is a [Convex component](https://docs.convex.dev/components): the component keeps the token sealed, and every use of it is one function call, checked against a grant before Cloudflare is asked anything.

A job gets no Cloudflare credential. It asks for one operation on one zone or record, the component does it, and a job without a grant for that operation is refused.

It implements the domain-host provider of [jive-abstract-connector-domain-host](https://github.com/jive-sh/jive-abstract-connector-domain-host) 0.1.3. What checks grants, seals the token, refreshes it and runs the device sign-in is [jive-abstract-connector](https://github.com/jive-sh/jive-abstract-connector) 0.8.1.

```ts
// An installing app's function: one DNS record, for a job allowed to write records.
const created = await ctx.runAction(components.domainHostCloudflare.records.create, {
  connection, // from deviceSignIn.poll
  caller: { holder: "repository:1234", organization }, // who asks and for which organization, as the app verified both
  spec: { zone: "example.com", name: "www", type: "A", value: "192.0.2.1" },
});
// { status: "ready", resource: { id: "example.com/372e67954025e0ba6aaa6d586b9e0b59", name: "www.example.com", ... } }
// { status: "refused", reason: "repository:1234 has no grant of \"write\" on the record \"example.com\"" }
```

The calls are Cloudflare API v4, `Authorization: Bearer`, and only over HTTPS (or `127.0.0.1` in tests):

| | Cloudflare | |
| --- | --- | --- |
| Zones | [list](https://developers.cloudflare.com/api/resources/zones/methods/list/), [create](https://developers.cloudflare.com/api/resources/zones/methods/create/), [get by listing the name](https://developers.cloudflare.com/api/resources/zones/methods/list/), [delete](https://developers.cloudflare.com/api/resources/zones/methods/delete/) | A zone has nothing to change, so update reads it again |
| DNS records | [list](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/list/), [create](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/create/), [get](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/get/), [edit](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/edit/), [delete](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/delete/) | |
| The sign-in | [accounts](https://developers.cloudflare.com/api/resources/accounts/methods/list/), and `/oauth2/device/auth`, `/oauth2/token` and `/oauth2/revoke` on `dash.cloudflare.com` | As the `cf` CLI calls them |

`connection.issue` refuses. Cloudflare is not asked, and the connection's token is given to nobody.

## Install it

```ts
// convex/convex.config.ts
import { defineApp } from "convex/server";
import { v } from "convex/values";
import domainHostCloudflare from "jive-connector-domain-host-cloudflare/convex.config.js";

const app = defineApp({ env: { CONNECTION_KEY: v.optional(v.string()) } });
app.use(domainHostCloudflare, { env: { CONNECTION_KEY: app.env.CONNECTION_KEY } });
export default app;
```

`CONNECTION_KEY` is `<version>:<base64 of 32 random bytes>`. Without a usable one nothing connects. `REQUIRE_ACCOUNT_ACTIVATION: "true"` turns on jive-abstract-connector's account activation, as for GitHub. `CLOUDFLARE_API_URL` overrides `https://api.cloudflare.com/client/v4` and `CLOUDFLARE_AUTH_URL` overrides `https://dash.cloudflare.com` for a fake. Tests do that. A real connection leaves both unset.

The package root exports `cloudflareIdentity`: the system, its display name, and how it connects, `connect: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] }`, the shape of jive-abstract-connector's connector identity. Nothing is typed in before the sign-in.

## Connecting an account

The sign-in is the OAuth client of Cloudflare's own command line, `cf`, so **Cloudflare's page names "cf", not Jive**. Its id, scopes and calls are read from [@cloudflare/workers-auth](https://www.npmjs.com/package/@cloudflare/workers-auth) 0.19.2, the package `cf` signs in with, and each is linked in [`src/oauth-app.ts`](src/oauth-app.ts). It is a public client: no secret, and nobody registers anything. It is not wrangler's client, whose scope catalog has no DNS-record scope.

A connection asks for `zone.read zone.write dns.read dns.write`, plus `offline_access` for a refresh token. Those are the scopes Cloudflare's API description names for the zone and DNS calls this connector makes. A token Cloudflare grants with other scopes, more or fewer, is revoked instead of kept. An answer that names no scopes granted the ones asked for ([RFC 6749 §5.1](https://www.rfc-editor.org/rfc/rfc6749#section-5.1)).

**The sign-in is a device grant that Jive's server runs through this component**, with jive-abstract-connector's shared device sign-in, the same functions jive-connector-git-host-github has. Nothing runs on the person's machine, and nobody pastes a token or a code:

1. The server calls `deviceSignIn.start({ owner, organization })`. The component asks Cloudflare for a code at `/oauth2/device/auth`, seals the device code in its own `deviceSignIns` table, and answers `{ status: "started", requestId, userCode, verificationUrl, verificationUrlComplete, expiresAt, pollAfterMs }`. `verificationUrlComplete` is Cloudflare's page with the code already in it, so approving is one click on any device. A page that isn't on `https://dash.cloudflare.com`, Cloudflare's sign-in server, is refused before anything is stored. `deviceSignIn.present({ owner, organization, requestId })` answers the same instructions again while the sign-in waits.
2. The person approves on Cloudflare's page.
3. The server calls `deviceSignIn.poll({ owner, requestId, organization, uses: [{ organization, reach: ["*"] }] })` every `pollAfterMs`, `organization` being the one that started it. It answers `pending` until the person approves, then `connected` with the account and its `connectionId`, `denied` or `expired`. The connection is that one organization's, reaching all of the account, made through `connection.connect`. Any other `uses` (a second organization, a named reach) is refused before Cloudflare is asked for a token. On approval the component exchanges the sealed device code itself, so the token first exists sealed inside the component and no answer holds it.

**Refreshing.** Cloudflare's access token expires. The component renews it with the refresh token during its last minute, before the token is used for a call, and stores the renewed one first. A refresh token Cloudflare doesn't replace is kept. A refresh Cloudflare refuses ends that call before Cloudflare's API is asked anything, and the organization connects again.

**The grant check.** Before the component opens the token for any call, it checks that the caller's organization owns the connection, that the zone is in the connection's reach, and that the caller holds the grant for that resource and permission: `read` or `write` on the zone, or on the records. Only then does it call Cloudflare. A refused call never reaches Cloudflare. That check is jive-abstract-connector's, which every connector goes through.

## What a connection can do

The sign-in must see exactly one account (`GET /accounts`). A zone spec has only `name`, so zero accounts or several are refused instead of guessing, and the token Cloudflare just issued is revoked. Connecting answers `connecting failed:` and one of this connector's declared reasons in [`REFUSALS`](src/component/cloudflare/failure.ts). Cloudflare's own error text is not part of that reason, so a token never is either. Zone create sends that account's id. A successful empty list means Cloudflare named nothing. `success: false` or an HTTP error is a failure, not "no such zone".

| | What it does | Permission |
| --- | --- | --- |
| `zones.create` | `POST /zones` with `type: "full"`, or returns the zone when that name is already on the account | `write` |
| `zones.get`, `zones.update` | Reads it. Update sends no PATCH | `read` for get, `write` for update |
| `zones.list` | Every zone on the account | `read` on every zone |
| `zones.remove` | `DELETE /zones/{zone_id}` | `write` |
| `records.create` | Creates the record in the zone | `write` on the zone |
| `records.get`, `records.list` | Reads them. The list follows cursor pages | `read` |
| `records.update` | `PATCH` of `value` or `ttlSeconds` | `write` |
| `records.remove` | `DELETE` the record | `write` |

A zone id is the zone name, and the provider ignores its case. A record id is `<zone>/<Cloudflare record id>`, and the provider does not ignore its case, so `Example.com/<id>` and `example.com/<id>` are two ids. Cloudflare's own ids are not fields of either resource. A grant may pin one: the connector reads the resource and answers `missing` (or `refused` on create, which has no missing answer) when that id is not the pin, and it does not then write.

Listing zones is the provider's "everything" list, so the component allows it only when the connection's reach is `*`. A connection reached to named zones can still get, create, and change those zones. Record lists are inside one zone, so a named reach covers them. The component drops listed ids outside the reach.

`@` as a record name is the zone apex. Any other name that does not already end with the zone gets the zone appended, so Cloudflare receives the FQDN. A name that is not ASCII is refused: Cloudflare requires Punycode, and this connector does not rewrite it. Omitted `ttlSeconds` is sent as `1`, which Cloudflare documents as automatic, and read back as `null`. A number is sent when it is `1` or a whole number from 30 to 86400.

The provider has one `value` string and no priority. This connector writes:

| Type | `value` |
| --- | --- |
| A, AAAA, CNAME, NS, TXT, PTR, OPENPGPKEY | the `content` itself |
| MX | `priority content`, for example `10 mail.example.com` |
| SRV | `priority weight port target` |
| CAA | `flags tag value`, and the value may contain spaces |

CERT, DNSKEY, DS, HTTPS, LOC, NAPTR, SMIMEA, SSHFP, SVCB, TLSA, and URI are refused. Their bodies don't round-trip through one string. Changing a record's type is not sent: Cloudflare documents that the API no longer does that.

## Ending a connection

Disconnect revokes the sign-in's refresh token at `https://dash.cloudflare.com/oauth2/revoke`, as `cf auth logout` does, and then forgets the connection and every grant on it. It revokes only this sign-in, never the person's own `cf` sign-ins. When Cloudflare doesn't answer the revoke with success, the connection stays sealed, to be ended again.

## Open questions

- Nobody has signed in to a real Cloudflare account with this connector. Every call was tested against a fake built from Cloudflare's published sign-in code and RFCs 6749, 7009 and 8628. Whether Cloudflare's sign-in server answers calls from Convex's servers is checked the first time someone connects.
- Whether revoking the refresh token also ends the access token it renewed. The `cf` CLI revokes only the refresh token, and Cloudflare's documentation doesn't say.
- Which accounts the consent page lets the person pick. The connection refuses a sign-in that sees more than one.
- How long Cloudflare's access and refresh tokens last. The component reads `expires_in` from each answer.

## Work on it

- `bun run codegen` regenerates `src/component/_generated` against a local Convex backend. Commit the result.
- `bun run jive:cicd:build` builds the package and checks it implements the contract; `bun run jive:cicd:audit` pushes `example/convex` to a local backend and runs the tests, which use a fake Cloudflare and no account.
- A push to `main` publishes the version in `package.json`. A manual run of the pipeline on any other branch (`gh workflow run pipeline.yml --ref <branch>`) runs the same build and audit and publishes nothing, because that branch has no entry in `jive.cicd.deploy.branches` and `previews` is false.

