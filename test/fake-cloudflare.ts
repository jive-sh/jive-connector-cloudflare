/**
 * Cloudflare's API v4 and its OAuth server as this connector calls them, on this machine. API answers use the envelope
 * and fields documented for zones, DNS records and accounts. OAuth answers are RFC 6749's, RFC 8628's and RFC 7009's,
 * as @cloudflare/workers-auth 0.19.2 reads them. Nothing here is a real Cloudflare account.
 */

export const CLIENT_ID = "cbca97e7-c331-4cdd-8fd8-e25a451b98bf";
export const DEVICE_CODE = "d".repeat(40);
export const USER_CODE = "ABCD-2345";
/** What the merged connector's sign-in asks for: every resource type's scopes, each once, then the refresh scope. */
export const SIGN_IN_SCOPES = ["zone.read", "zone.write", "dns.read", "dns.write", "account:read", "account_api_tokens:create", "workers-scripts.write", "d1.write", "workers-r2.metadata_read", "workers-r2-bucket-item.read"];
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
  readonly authorization: string | null;
}

interface FakeZone {
  id: string;
  name: string;
  accountId: string;
  nameServers: ReadonlyArray<string>;
}

interface FakeRecord {
  id: string;
  zoneId: string;
  name: string;
  type: string;
  ttl: number;
  content?: string;
  priority?: number;
  data?: { readonly [key: string]: string | number };
}

const envelope = (result: unknown, status = 200, message?: string): Response => Response.json(
  message === undefined
    ? { success: true, errors: [], messages: [], result }
    : { success: false, errors: [{ code: 1000, message }], messages: [] },
  { status },
);

export class FakeCloudflare {
  seen: Array<Seen> = [];
  zones: Array<FakeZone> = [];
  records: Array<FakeRecord> = [];
  accounts: "one" | "none" | "many" = "one";
  /** Access tokens the API accepts, and the refresh tokens that renew them, by issue. */
  tokens = new Set<string>();
  refreshTokens = new Set<string>();
  issued: Array<{ readonly accessToken: string; readonly refreshToken: string | null }> = [];
  revoked: Array<{ readonly token: string; readonly hint: string | null }> = [];
  /** What the token endpoint answers. `null` scope leaves the field out, which RFC 6749 allows. */
  expiresIn = 3600;
  grantedScope: string | null = SIGN_IN_SCOPES.join(" ");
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
  everyCall: (() => Response) | undefined;
  /** What the token endpoint answers a renewal with, when it isn't a token or `invalid_grant`. */
  renewalAnswer: (() => Response) | undefined;
  /** When set, GET /zones answers this failure instead of a list. */
  zoneListFailure: string | null = null;
  private next = 1;
  private readonly server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => this.answer(request) });

  get address(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  stop(): void {
    this.server.stop(true);
  }

  requests(method: string): ReadonlyArray<string> {
    return this.seen.filter((one) => one.method === method).map((one) => one.path);
  }

  addZone(zone: Partial<FakeZone> & { readonly name: string }): FakeZone {
    const added: FakeZone = { id: zone.id ?? this.hex(), accountId: zone.accountId ?? ACCOUNT_ID, nameServers: zone.nameServers ?? NAMESERVERS, name: zone.name };
    this.zones.push(added);
    return added;
  }

  addRecord(record: Partial<FakeRecord> & { readonly zoneId: string; readonly name: string; readonly type: string }): FakeRecord {
    const added: FakeRecord = { id: record.id ?? this.hex(), ttl: record.ttl ?? 1, zoneId: record.zoneId, name: record.name, type: record.type, content: record.content, priority: record.priority, data: record.data };
    this.records.push(added);
    return added;
  }

  private hex(): string {
    const id = this.next.toString(16).padStart(32, "0");
    this.next += 1;
    return id;
  }

  private async answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const body = await request.text();
    this.seen.push({ method: request.method, path: url.pathname, query: url.search, body, authorization: request.headers.get("authorization") });
    if (request.method === "POST" && url.pathname.startsWith("/oauth2/")) return this.oauth(url.pathname, new URLSearchParams(body));
    const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    if (this.everyCall !== undefined) return this.everyCall();
    if (!this.tokens.has(bearer)) return envelope(null, 401, "Invalid access token");
    const parts = url.pathname.split("/").filter((part) => part !== "");
    if (parts[0] === "accounts" && request.method === "GET") return this.accountList();
    if (parts[0] === "zones" && parts.length === 1 && request.method === "GET") return this.zoneList(url);
    if (parts[0] === "zones" && parts.length === 1 && request.method === "POST") return this.createZone(body);
    if (parts[0] === "zones" && parts.length === 2 && request.method === "DELETE") return this.deleteZone(parts[1] ?? "");
    if (parts[0] === "zones" && parts[2] === "dns_records" && parts.length === 3 && request.method === "GET") return this.recordList(parts[1] ?? "");
    if (parts[0] === "zones" && parts[2] === "dns_records" && parts.length === 3 && request.method === "POST") return this.createRecord(parts[1] ?? "", body);
    if (parts[0] === "zones" && parts[2] === "dns_records" && parts.length === 4 && request.method === "GET") return this.oneRecord(parts[1] ?? "", parts[3] ?? "");
    if (parts[0] === "zones" && parts[2] === "dns_records" && parts.length === 4 && request.method === "PATCH") return this.patchRecord(parts[1] ?? "", parts[3] ?? "", body);
    if (parts[0] === "zones" && parts[2] === "dns_records" && parts.length === 4 && request.method === "DELETE") return this.deleteRecord(parts[1] ?? "", parts[3] ?? "");
    return envelope(null, 404, "not found");
  }

  /** The access tokens of every sign-in issued so far, and their refresh tokens: what no answer or log may hold. */
  secrets(): ReadonlyArray<string> {
    return [...this.issued.flatMap((one) => [one.accessToken, one.refreshToken ?? []].flat()), DEVICE_CODE];
  }

  private issue(): Response {
    const number = this.issued.length + 1;
    const accessToken = `cf-access-${number}`;
    const refreshToken = this.givesRefreshToken ? `cf-refresh-${number}` : null;
    this.tokens.add(accessToken);
    if (refreshToken !== null) this.refreshTokens.add(refreshToken);
    this.issued.push({ accessToken, refreshToken });
    return Response.json({
      access_token: accessToken, token_type: "bearer", expires_in: this.expiresIn,
      ...(refreshToken === null ? {} : { refresh_token: refreshToken }),
      ...(this.grantedScope === null ? {} : { scope: this.grantedScope }),
    });
  }

  private oauth(path: string, form: URLSearchParams): Response {
    const refuse = (error: string) => Response.json({ error }, { status: 400 });
    if (form.get("client_id") !== CLIENT_ID || form.has("client_secret")) return refuse("invalid_client");
    if (path === "/oauth2/device/auth") {
      if (form.get("scope") !== this.expectedDeviceScope) return refuse("invalid_scope");
      this.deviceCodeIssued = true;
      const page = `${this.deviceVerificationHost}/oauth2/device`;
      return Response.json({ device_code: DEVICE_CODE, user_code: USER_CODE, verification_uri: page, verification_uri_complete: `${page}?user_code=${USER_CODE}`, expires_in: 600, interval: 5 });
    }
    if (path === "/oauth2/revoke") {
      if (this.revokeFails) return new Response("unavailable", { status: 503 });
      const token = form.get("token") ?? "";
      this.revoked.push({ token, hint: form.get("token_type_hint") });
      // Revoking a refresh token ends the access tokens it renewed, as RFC 7009 §2.1 allows.
      const issued = this.issued.find((one) => one.refreshToken === token || one.accessToken === token);
      if (issued !== undefined) { this.tokens.delete(issued.accessToken); if (issued.refreshToken !== null) this.refreshTokens.delete(issued.refreshToken); }
      return new Response(null, { status: 200 });
    }
    if (path !== "/oauth2/token") return refuse("invalid_request");
    const grant = form.get("grant_type");
    if (grant === DEVICE_GRANT) {
      if (form.get("device_code") !== DEVICE_CODE) return refuse("invalid_grant");
      if (this.approvesEveryDeviceCode) return this.issue();
      if (!this.deviceCodeIssued) return refuse("invalid_grant");
      if (this.deviceResult !== "approved") return refuse(this.deviceResult);
      this.deviceCodeIssued = false;
      return this.issue();
    }
    if (grant === "refresh_token") {
      if (this.renewalAnswer !== undefined) return this.renewalAnswer();
      const used = form.get("refresh_token") ?? "";
      if (!this.refreshTokens.has(used)) return refuse("invalid_grant");
      const renewed = this.issue();
      if (!this.rotatesRefreshToken) return renewed;
      this.refreshTokens.delete(used);
      const old = this.issued.find((one) => one.refreshToken === used);
      if (old !== undefined) this.tokens.delete(old.accessToken);
      return renewed;
    }
    return refuse("unsupported_grant_type");
  }

  private accountList(): Response {
    const result = this.accounts === "none"
      ? []
      : this.accounts === "many"
        ? [{ id: ACCOUNT_ID, name: ACCOUNT_NAME }, { id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", name: "Other" }]
        : [{ id: ACCOUNT_ID, name: ACCOUNT_NAME }];
    return Response.json({ success: true, errors: [], messages: [], result, result_info: { page: 1, per_page: 50, total_pages: 1, total_count: result.length } });
  }

  private zoneJson(zone: FakeZone): { readonly [key: string]: unknown } {
    return { id: zone.id, name: zone.name, name_servers: zone.nameServers, status: "pending", account: { id: zone.accountId, name: ACCOUNT_NAME } };
  }

  private zoneList(url: URL): Response {
    if (this.zoneListFailure !== null) return envelope(null, 403, this.zoneListFailure);
    const name = url.searchParams.get("name");
    const account = url.searchParams.get("account.id");
    const result = this.zones.filter((zone) => (account === null || zone.accountId === account) && (name === null || zone.name.toLowerCase() === name.toLowerCase())).map((zone) => this.zoneJson(zone));
    return Response.json({ success: true, errors: [], messages: [], result, result_info: { page: 1, per_page: 50, total_pages: 1, total_count: result.length } });
  }

  private createZone(body: string): Response {
    const parsed: { readonly name?: string; readonly account?: { readonly id?: string }; readonly type?: string } = JSON.parse(body);
    if (parsed.account?.id !== ACCOUNT_ID) return envelope(null, 403, "account mismatch");
    if (parsed.name === undefined || this.zones.some((zone) => zone.name.toLowerCase() === parsed.name?.toLowerCase())) return envelope(null, 400, "zone already exists");
    const zone = this.addZone({ name: parsed.name });
    return envelope(this.zoneJson(zone));
  }

  private deleteZone(id: string): Response {
    const index = this.zones.findIndex((zone) => zone.id === id);
    const zone = this.zones[index];
    if (zone === undefined) return envelope(null, 404, "zone not found");
    this.zones.splice(index, 1);
    return envelope({ id: zone.id });
  }

  private recordJson(record: FakeRecord): { readonly [key: string]: unknown } {
    return { id: record.id, name: record.name, type: record.type, ttl: record.ttl, content: record.content, priority: record.priority, data: record.data };
  }

  private recordList(zoneId: string): Response {
    if (!this.zones.some((zone) => zone.id === zoneId)) return envelope(null, 404, "zone not found");
    const result = this.records.filter((record) => record.zoneId === zoneId).map((record) => this.recordJson(record));
    return Response.json({ success: true, errors: [], messages: [], result, result_info: { cursor: "" } });
  }

  private createRecord(zoneId: string, body: string): Response {
    if (!this.zones.some((zone) => zone.id === zoneId)) return envelope(null, 404, "zone not found");
    const parsed: { readonly name?: string; readonly type?: string; readonly ttl?: number; readonly content?: string; readonly priority?: number; readonly data?: { readonly [key: string]: string | number } } = JSON.parse(body);
    if (parsed.name === undefined || parsed.type === undefined) return envelope(null, 400, "record needs a name and a type");
    const record = this.addRecord({ zoneId, name: parsed.name, type: parsed.type, ttl: parsed.ttl ?? 1, content: parsed.content, priority: parsed.priority, data: parsed.data });
    return envelope(this.recordJson(record));
  }

  private oneRecord(zoneId: string, id: string): Response {
    const record = this.records.find((one) => one.zoneId === zoneId && one.id === id);
    return record === undefined ? envelope(null, 404, "record not found") : envelope(this.recordJson(record));
  }

  private patchRecord(zoneId: string, id: string, body: string): Response {
    const record = this.records.find((one) => one.zoneId === zoneId && one.id === id);
    if (record === undefined) return envelope(null, 404, "record not found");
    const parsed: { readonly ttl?: number; readonly content?: string; readonly priority?: number; readonly data?: { readonly [key: string]: string | number }; readonly name?: string } = JSON.parse(body);
    if (parsed.ttl !== undefined) record.ttl = parsed.ttl;
    if (parsed.content !== undefined) record.content = parsed.content;
    if (parsed.priority !== undefined) record.priority = parsed.priority;
    if (parsed.data !== undefined) record.data = parsed.data;
    if (parsed.name !== undefined) record.name = parsed.name;
    return envelope(this.recordJson(record));
  }

  private deleteRecord(zoneId: string, id: string): Response {
    const index = this.records.findIndex((record) => record.zoneId === zoneId && record.id === id);
    const record = this.records[index];
    if (record === undefined) return envelope(null, 404, "record not found");
    this.records.splice(index, 1);
    return envelope({ id: record.id });
  }
}
