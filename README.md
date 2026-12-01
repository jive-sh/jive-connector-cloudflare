# jive-connector-domain-host-cloudflare

Connects a Cloudflare account to [Jive](https://jive.sh) and lets an organization's pipelines and workflows use its zones and DNS records without ever holding the token. It is a [Convex component](https://docs.convex.dev/components): the component keeps the token sealed, and every use of it is one function call, checked against a grant before Cloudflare is asked anything.

A job gets no Cloudflare credential. It asks for one operation on one zone or record, the component does it, and a job without a grant for that operation is refused.

It implements the domain-host provider of [jive-abstract-connector-domain-host](https://github.com/jive-sh/jive-abstract-connector-domain-host) 0.1.0. What checks grants and seals the token is [jive-abstract-connector](https://github.com/jive-sh/jive-abstract-connector) 0.5.1.

The calls are Cloudflare API v4, `Authorization: Bearer`, and only over HTTPS (or `127.0.0.1` in tests):

| | Cloudflare | |
| --- | --- | --- |
| Zones | [list](https://developers.cloudflare.com/api/resources/zones/methods/list/), [create](https://developers.cloudflare.com/api/resources/zones/methods/create/), [get by listing the name](https://developers.cloudflare.com/api/resources/zones/methods/list/), [delete](https://developers.cloudflare.com/api/resources/zones/methods/delete/) | A zone has nothing to change, so update reads it again |
| DNS records | [list](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/list/), [create](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/create/), [get](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/get/), [edit](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/edit/), [delete](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/delete/) | |
| The token | [verify](https://developers.cloudflare.com/api/resources/user/subresources/tokens/methods/verify/), [accounts](https://developers.cloudflare.com/api/resources/accounts/methods/list/), [delete](https://developers.cloudflare.com/api/resources/user/subresources/tokens/methods/delete/) | |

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

`CONNECTION_KEY` is `<version>:<base64 of 32 random bytes>`. Without a usable one nothing connects. `CLOUDFLARE_API_URL` overrides `https://api.cloudflare.com/client/v4` for a fake. Tests do that. A real connection leaves it unset.

## What a connection can do

The sign-in is an API token the person creates on [Cloudflare's own page](https://dash.cloudflare.com/profile/api-tokens). The [create-token docs](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/) say the secret is shown once. They name no page element to read it from, so `src/connect` opens that page and stops, rather than guessing a selector. The component exchanges a blob `{ token }` and seals it. The [Edit zone DNS template](https://developers.cloudflare.com/fundamentals/api/reference/template/) is DNS Write on a zone. Zone create accepts Zone Edit or Zone DNS Edit. Zone delete's documented scope is Zone Edit. This package does not ask for API Tokens Write.

An API token does not refresh. `expiresAt` is null and `refreshable` is false.

The token must see exactly one account (`GET /accounts`). A zone spec has only `name`, so zero accounts or several are refused instead of guessing. Connecting answers `connecting failed:` and one of this connector's declared reasons: the brought text isn't a token, Cloudflare refused the token, the token is not active, the token can see no account, or the token can see more than one account. Cloudflare's own error text is not part of that reason, so a token never is either. Zone create sends that account's id. A successful empty list means Cloudflare named nothing. `success: false` or an HTTP error is a failure, not "no such zone".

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

Disconnect calls `DELETE /user/tokens/{token_id}` with the id from [token verify](https://developers.cloudflare.com/api/resources/user/subresources/tokens/methods/verify/). A DNS-scoped token usually gets 403, because delete needs API Tokens Write, and there is no documented way for the bearer token to revoke itself. `end` then fails and names the token page. jive-abstract-connector 0.5.1 keeps the seal when `end` fails, so the connection stays until a token that can delete itself is disconnected, or the person revokes it on Cloudflare's page and the local connection is removed by a later successful end. The token text is not in that failure.
