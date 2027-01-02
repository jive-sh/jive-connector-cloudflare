import { getClientIdFromEnv, validateScopeKeys } from "@cloudflare/workers-auth/cf";
import { Array as Arr, Option, Schema, Struct } from "effect";
import { bodyOf, empty, headerOf } from "./json";

/**
 * Cloudflare's API v4 and its OAuth server as this connector calls them, on this machine. API answers use the envelope
 * and fields documented for zones, DNS records and accounts. OAuth answers are RFC 6749's, RFC 8628's and RFC 7009's,
 * as @cloudflare/workers-auth publishes them, and `/oauth2/device/auth` enforces the published `cf` client ID and scope
 * catalog so an unlisted scope fails here the way it fails at Cloudflare. Nothing here is a real Cloudflare account.
 */

const publishedCfClientId = (): string => {
  const maybeSaved = Option.fromUndefinedOr(process.env["CLOUDFLARE_CLIENT_ID"]);
  delete process.env["CLOUDFLARE_CLIENT_ID"];
  try {
    return getClientIdFromEnv();
  } finally {
    for (const value of Option.toArray(maybeSaved)) process.env["CLOUDFLARE_CLIENT_ID"] = value;
  }
};

export const CLIENT_ID = publishedCfClientId();
export const DEVICE_CODE = "d".repeat(40);
export const USER_CODE = "ABCD-2345";
/** What the merged connector's sign-in asks for: every resource type's scopes, each once, then the refresh scope. */
export const SIGN_IN_SCOPES = [
  "zone.read",
  "zone.write",
  "dns.read",
  "dns.write",
  "account:read",
  "account_api_tokens:create",
  "workers-scripts.write",
  "d1.write",
  "workers-r2.metadata_read",
  "workers-r2-bucket-item.read",
  "workers-r2-bucket-item.write",
  "pages:write",
];
export const ASKED_SCOPE = [...SIGN_IN_SCOPES, "offline_access"].join(" ");
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
export const ACCOUNT_ID = "023e105f4ecef8ad9ca31a8372d0c353";
export const ACCOUNT_NAME = "Demo Account";
export const NAMESERVERS = ["bob.ns.cloudflare.com", "lola.ns.cloudflare.com"];

export interface Seen {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly body: string;
  readonly maybeAuthorization: Option.Option<string>;
}

interface FakeZone {
  readonly id: string;
  readonly name: string;
  readonly accountId: string;
  readonly nameServers: ReadonlyArray<string>;
}

/** The fields a record's type keeps its value in: `content`, `priority` or `data`. */
type RecordValue = Readonly<Record<string, unknown>>;
interface FakeRecord {
  readonly id: string;
  readonly zoneId: string;
  readonly name: string;
  readonly type: string;
  readonly ttl: number;
  readonly value: RecordValue;
}

interface Issued {
  readonly accessToken: string;
  readonly maybeRefreshToken: Option.Option<string>;
}

const PAGE = { page: 1, per_page: 50, total_pages: 1 };
const ok = (result: unknown): Response => Response.json({ success: true, errors: [], messages: [], result });
const listed = (result: ReadonlyArray<unknown>, info: Readonly<Record<string, unknown>> = { ...PAGE, total_count: result.length }): Response =>
  Response.json({ success: true, errors: [], messages: [], result, result_info: info });
const refused = (status: number, message: string): Response => Response.json({ success: false, errors: [{ code: 1000, message }], messages: [] }, { status });

const NewZone = Schema.Struct({ name: Schema.String, type: Schema.String, account: Schema.Struct({ id: Schema.String }) });
const NewRecord = Schema.StructWithRest(Schema.Struct({ name: Schema.String, type: Schema.String, ttl: Schema.Number }), [
  Schema.Record(Schema.String, Schema.Unknown),
]);

export class FakeCloudflare {
  seen: Array<Seen> = [];
  zones: ReadonlyArray<FakeZone> = [];
  records: ReadonlyArray<FakeRecord> = [];
  accounts: "one" | "none" | "many" = "one";
  /** Access tokens the API accepts, and the refresh tokens that renew them, by issue. */
  tokens = new Set<string>();
  refreshTokens = new Set<string>();
  issued: Array<Issued> = [];
  revoked: Array<{ readonly token: string; readonly hint: string }> = [];
  expiresIn = 3600;
  /** The scope the token endpoint names. None leaves the field out, which RFC 6749 allows. */
  maybeGrantedScope: Option.Option<string> = Option.some(SIGN_IN_SCOPES.join(" "));
  expectedDeviceScope = ASKED_SCOPE;
  givesRefreshToken = true;
  rotatesRefreshToken = true;
  revokeFails = false;
  deviceResult: "authorization_pending" | "slow_down" | "access_denied" | "expired_token" | "approved" = "authorization_pending";
  /** Where the device answer sends the person: Cloudflare's sign-in server, as the cf CLI requires. Set another to see it refused. */
  deviceVerificationHost = "https://dash.cloudflare.com";
  /** Approves DEVICE_CODE without a start, as if the person had already clicked: how tests connect quickly. */
  approvesEveryDeviceCode = false;
  private deviceCodeIssued = false;
  /** What every call made with the sign-in's token is answered with, however good the token. */
  maybeEveryCall: Option.Option<() => Response> = Option.none();
  /** What the token endpoint answers a renewal with, when it isn't a token or `invalid_grant`. */
  maybeRenewalAnswer: Option.Option<() => Response> = Option.none();
  /** The reason GET /zones fails with, instead of answering a list. */
  maybeZoneListFailure: Option.Option<string> = Option.none();
  maybeBeforeRecordCreate: Option.Option<() => void> = Option.none();
  loseNextRecordCreateResponse = false;
  private next = 1;
  private readonly server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => this.answer(request) });

  get address(): string {
    return this.server.url.origin;
  }

  stop(): Promise<void> {
    return this.server.stop(true);
  }

  requests(method: string): ReadonlyArray<string> {
    return this.seen.filter((one) => one.method === method).map((one) => one.path);
  }

  /** The bodies of the requests made with this method to this path. */
  bodies(method: string, path: string): ReadonlyArray<string> {
    return this.seen.filter((one) => one.method === method && one.path === path).map((one) => one.body);
  }

  addZone({ name }: { readonly name: string }): FakeZone {
    const added = { id: this.hex(), accountId: ACCOUNT_ID, nameServers: NAMESERVERS, name };
    this.zones = [...this.zones, added];
    return added;
  }

  addRecord(record: Omit<FakeRecord, "id">): FakeRecord {
    const added = { ...record, id: this.hex() };
    this.records = [...this.records, added];
    return added;
  }

  private hex(): string {
    const id = this.next.toString(16).padStart(32, "0");
    this.next += 1;
    return id;
  }

  private async answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { method } = request;
    const body = await request.text();
    const maybeAuthorization = headerOf(request, "authorization");
    this.seen.push({ method, path: url.pathname, query: url.search, body, maybeAuthorization });
    if (method === "POST" && url.pathname.startsWith("/oauth2/")) return this.oauth(url.pathname, new URLSearchParams(body));
    if (Option.isSome(this.maybeEveryCall)) return this.maybeEveryCall.value();
    if (!Option.exists(maybeAuthorization, (value) => this.tokens.has(value.replace(/^Bearer /, "")))) return refused(401, "Invalid access token");
    const [collection = "", zoneId = "", records = "", recordId = "", ...rest] = url.pathname.split("/").filter((part) => part !== "");
    if (rest.length > 0) return refused(404, "not found");
    if (collection === "accounts" && method === "GET") return this.accountList();
    if (collection !== "zones") return refused(404, "not found");
    if (zoneId === "") return method === "GET" ? this.zoneList(url) : method === "POST" ? this.createZone(body) : refused(404, "not found");
    if (records === "") return method === "GET" ? this.oneZone(zoneId) : method === "DELETE" ? this.deleteZone(zoneId) : refused(404, "not found");
    if (records !== "dns_records") return refused(404, "not found");
    if (recordId === "") {
      if (method === "GET") return this.recordList(zoneId, url);
      return method === "POST" ? this.createRecord(zoneId, body) : refused(404, "not found");
    }
    if (method === "PATCH") return this.patchRecord(zoneId, recordId, body);
    return method === "GET" ? this.oneRecord(zoneId, recordId) : method === "DELETE" ? this.deleteRecord(zoneId, recordId) : refused(404, "not found");
  }

  /** The access tokens of every sign-in issued so far, and their refresh tokens: what no answer or log may hold. */
  secrets(): ReadonlyArray<string> {
    return [...this.issued.flatMap((one) => [one.accessToken, ...Option.toArray(one.maybeRefreshToken)]), DEVICE_CODE];
  }

  private issue(): Response {
    const number = this.issued.length + 1;
    const accessToken = `cf-access-${number}`;
    const maybeRefreshToken = Option.liftPredicate(`cf-refresh-${number}`, () => this.givesRefreshToken);
    this.tokens.add(accessToken);
    for (const refreshToken of Option.toArray(maybeRefreshToken)) this.refreshTokens.add(refreshToken);
    this.issued.push({ accessToken, maybeRefreshToken });
    return Response.json({
      access_token: accessToken,
      token_type: "bearer",
      expires_in: this.expiresIn,
      ...Option.match(maybeRefreshToken, { onNone: () => ({}), onSome: (refreshToken) => ({ refresh_token: refreshToken }) }),
      ...Option.match(this.maybeGrantedScope, { onNone: () => ({}), onSome: (scope) => ({ scope }) }),
    });
  }

  private oauth(path: string, parameters: URLSearchParams): Response {
    const form: Readonly<Record<string, string>> = Object.fromEntries(parameters);
    const refuse = (error: string) => Response.json({ error }, { status: 400 });
    // Each request names only what its endpoint takes, so a name a form lacks reads as an empty text.
    const {
      client_id = "",
      scope = "",
      token = "",
      token_type_hint: hint = "",
      grant_type: grant = "",
      device_code: deviceCode = "",
      refresh_token: used = "",
    } = form;
    if (client_id !== CLIENT_ID || parameters.has("client_secret")) return refuse("invalid_client");
    if (path === "/oauth2/device/auth") {
      const requested = scope.split(" ").filter((name) => name !== "");
      const catalogScopes = requested.filter((name) => name !== "offline_access");
      // Always enforce Cloudflare's published `cf` scope catalog before any per-test expectation.
      if (requested.length === 0 || catalogScopes.length === 0 || !validateScopeKeys(catalogScopes)) return refuse("invalid_scope");
      if (scope !== this.expectedDeviceScope) return refuse("invalid_scope");
      this.deviceCodeIssued = true;
      const page = `${this.deviceVerificationHost}/oauth2/device`;
      return Response.json({
        device_code: DEVICE_CODE,
        user_code: USER_CODE,
        verification_uri: page,
        verification_uri_complete: `${page}?user_code=${USER_CODE}`,
        expires_in: 600,
        interval: 5,
      });
    }
    if (path === "/oauth2/revoke") {
      if (this.revokeFails) return new Response("unavailable", { status: 503 });
      this.revoked.push({ token, hint });
      // Revoking a refresh token ends the access tokens it renewed, as RFC 7009 §2.1 allows.
      for (const issued of this.issued.filter((one) => Option.contains(one.maybeRefreshToken, token) || one.accessToken === token)) {
        this.tokens.delete(issued.accessToken);
        for (const refreshToken of Option.toArray(issued.maybeRefreshToken)) this.refreshTokens.delete(refreshToken);
      }
      return empty(200);
    }
    if (path !== "/oauth2/token") return refuse("invalid_request");
    if (grant === DEVICE_GRANT) {
      if (deviceCode !== DEVICE_CODE) return refuse("invalid_grant");
      if (this.approvesEveryDeviceCode) return this.issue();
      if (!this.deviceCodeIssued) return refuse("invalid_grant");
      if (this.deviceResult !== "approved") return refuse(this.deviceResult);
      this.deviceCodeIssued = false;
      return this.issue();
    }
    if (grant === "refresh_token") {
      if (Option.isSome(this.maybeRenewalAnswer)) return this.maybeRenewalAnswer.value();
      if (!this.refreshTokens.has(used)) return refuse("invalid_grant");
      const renewed = this.issue();
      if (!this.rotatesRefreshToken) return renewed;
      this.refreshTokens.delete(used);
      for (const old of this.issued.filter((one) => Option.contains(one.maybeRefreshToken, used))) this.tokens.delete(old.accessToken);
      return renewed;
    }
    return refuse("unsupported_grant_type");
  }

  private accountList(): Response {
    const accounts = [
      { id: ACCOUNT_ID, name: ACCOUNT_NAME },
      { id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", name: "Other" },
    ];
    return listed(accounts.slice(0, { none: 0, one: 1, many: 2 }[this.accounts]));
  }

  private zoneJson(zone: FakeZone): { readonly [key: string]: unknown } {
    return { id: zone.id, name: zone.name, name_servers: zone.nameServers, status: "pending", account: { id: zone.accountId, name: ACCOUNT_NAME } };
  }

  private zoneList(url: URL): Response {
    if (Option.isSome(this.maybeZoneListFailure)) return refused(403, this.maybeZoneListFailure.value);
    const asked = (name: string) => Option.fromNullOr(url.searchParams.get(name));
    const isAsked = (maybeAsked: Option.Option<string>, value: string) => Option.isNone(maybeAsked) || maybeAsked.value.toLowerCase() === value.toLowerCase();
    return listed(
      this.zones.filter((zone) => isAsked(asked("account.id"), zone.accountId) && isAsked(asked("name"), zone.name)).map((zone) => this.zoneJson(zone)),
    );
  }

  private createZone(body: string): Response {
    const { name, account } = bodyOf(NewZone, body);
    if (account.id !== ACCOUNT_ID) return refused(403, "account mismatch");
    if (this.zones.some((zone) => zone.name.toLowerCase() === name.toLowerCase())) return refused(400, "zone already exists");
    return ok(this.zoneJson(this.addZone({ name })));
  }

  private oneZone(id: string): Response {
    return Option.match(
      Arr.findFirst(this.zones, (zone) => zone.id === id),
      { onNone: () => refused(404, "zone not found"), onSome: (zone) => ok(this.zoneJson(zone)) },
    );
  }

  private deleteZone(id: string): Response {
    if (!this.hasZone(id)) return refused(404, "zone not found");
    this.zones = this.zones.filter((zone) => zone.id !== id);
    return ok({ id });
  }

  private hasZone(id: string): boolean {
    return this.zones.some((zone) => zone.id === id);
  }

  private recordJson({ id, name, type, ttl, value }: FakeRecord): { readonly [key: string]: unknown } {
    return { id, name, type, ttl, ...value };
  }

  private recordList(zoneId: string, url: URL): Response {
    if (!this.hasZone(zoneId)) return refused(404, "zone not found");
    const maybeName = Option.fromNullOr(url.searchParams.get("name"));
    const maybeType = Option.fromNullOr(url.searchParams.get("type"));
    const matches = (maybeAsked: Option.Option<string>, value: string) => Option.isNone(maybeAsked) || maybeAsked.value.toLowerCase() === value.toLowerCase();
    return listed(
      this.records
        .filter((record) => record.zoneId === zoneId && matches(maybeName, record.name) && matches(maybeType, record.type))
        .map((record) => this.recordJson(record)),
      { cursor: "" },
    );
  }

  private createRecord(zoneId: string, body: string): Response {
    if (!this.hasZone(zoneId)) return refused(404, "zone not found");
    const { name, type, ttl, ...value } = bodyOf(NewRecord, body);
    const maybeBefore = this.maybeBeforeRecordCreate;
    this.maybeBeforeRecordCreate = Option.none();
    for (const compete of Option.toArray(maybeBefore)) compete();

    // Cloudflare rejects a second CNAME but accepts distinct A records at one name.
    const conflicts = this.records.some((record) => {
      if (record.zoneId !== zoneId || record.name.toLowerCase() !== name.toLowerCase()) return false;
      const current = record.type.toUpperCase();
      const requested = type.toUpperCase();
      if (requested === "CNAME") return current === "CNAME" || current === "A" || current === "AAAA";
      return current === "CNAME" && (requested === "A" || requested === "AAAA");
    });
    if (conflicts) return refused(400, "A conflicting DNS record already exists at this name");

    const added = this.addRecord({ zoneId, name, type, ttl, value });
    if (this.loseNextRecordCreateResponse) {
      this.loseNextRecordCreateResponse = false;
      return empty(504);
    }
    return ok(this.recordJson(added));
  }

  /** Answers with what `then` makes of the record, or that there is none. */
  private withRecord(zoneId: string, id: string, then: (record: FakeRecord) => Response): Response {
    return Option.match(
      Arr.findFirst(this.records, (one) => one.zoneId === zoneId && one.id === id),
      { onNone: () => refused(404, "record not found"), onSome: then },
    );
  }

  private oneRecord(zoneId: string, id: string): Response {
    return this.withRecord(zoneId, id, (record) => ok(this.recordJson(record)));
  }

  private patchRecord(zoneId: string, id: string, body: string): Response {
    return this.withRecord(zoneId, id, (record) => {
      const patch = bodyOf(NewRecord, body);
      const patched = { ...record, name: patch.name, ttl: patch.ttl, value: { ...record.value, ...Struct.omit(patch, ["name", "type", "ttl"]) } };
      this.records = this.records.map((one) => (one === record ? patched : one));
      return ok(this.recordJson(patched));
    });
  }

  private deleteRecord(zoneId: string, id: string): Response {
    return this.withRecord(zoneId, id, (record) => {
      this.records = this.records.filter((one) => one !== record);
      return ok({ id });
    });
  }
}
