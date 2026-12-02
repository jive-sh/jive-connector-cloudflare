import { describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
import type { ConnectFailed, ConnectHost, ConnectPage } from "jive-abstract-connector";
import connect from "../src/connect/index";

const STATE = "s".repeat(43);
const VERIFIER = "v".repeat(43);
/** SHA-256 of VERIFIER, base64url, as RFC 7636 §4.2 makes the S256 challenge. */
const CHALLENGE = "7w_YNF9DSfIdPf_pRjSq646_kPr-2-o9NAl16JGghdM";

/** The extension, as far as this code uses it: it opens Cloudflare's page and reads where Cloudflare sends it back. */
const host = (options: { readonly kind?: "extension" | "app"; readonly backTo?: (opened: URL) => string } = {}) => {
  const opened: Array<string> = [];
  const randoms = [STATE, VERIFIER];
  const page = (address: string): ConnectPage => ({
    redirectTo: (match) => {
      const back = new URL(options.backTo?.(new URL(address)) ?? "http://localhost:8877/oauth/callback?code=one-time-code&state=" + STATE);
      return match(back) ? Effect.succeed(back) : Effect.fail({ _tag: "ConnectFailed", reason: "never came back" } satisfies ConnectFailed);
    },
    fill: () => Effect.sync(() => undefined),
    read: () => Effect.succeed(""),
  });
  const value: ConnectHost = {
    kind: options.kind ?? "extension",
    canReadPages: true,
    open: (url) => Effect.sync(() => { opened.push(url); return page(url); }),
    random: () => Effect.sync(() => randoms.shift() ?? "spent"),
  };
  return { value, opened };
};

const run = async (value: ConnectHost) => {
  const result = await Effect.runPromise(Effect.result(connect.run(value)));
  return Result.isSuccess(result) ? { credential: result.success } : { failure: result.failure.reason };
};

describe("signing in as the cf CLI", () => {
  test("opens Cloudflare's authorize page as the cf client, with PKCE, and brings back the code and never a token", async () => {
    const { value, opened } = host();
    const answer = await run(value);
    expect(opened).toHaveLength(1);
    const page = new URL(opened[0] ?? "");
    expect(`${page.origin}${page.pathname}`).toBe("https://dash.cloudflare.com/oauth2/auth");
    expect(Object.fromEntries(page.searchParams)).toEqual({
      response_type: "code",
      client_id: "cbca97e7-c331-4cdd-8fd8-e25a451b98bf",
      redirect_uri: "http://localhost:8877/oauth/callback",
      scope: "zone.read zone.write dns.read dns.write offline_access",
      state: STATE,
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
    });
    expect(answer.credential).toEqual({
      blob: JSON.stringify({ code: "one-time-code", codeVerifier: VERIFIER, redirectUri: "http://localhost:8877/oauth/callback" }),
      expiresAt: null,
      refreshable: false,
    });
  });

  test("uses no answer for another sign-in, and says when the person declined", async () => {
    expect((await run(host({ backTo: () => "http://localhost:8877/oauth/callback?code=stolen&state=other" }).value)).failure).toContain("isn't for this sign-in");
    expect((await run(host({ backTo: () => `http://localhost:8877/oauth/callback?error=access_denied&state=${STATE}` }).value)).failure).toBe("the sign-in was declined on Cloudflare's page");
    expect((await run(host({ backTo: () => `http://localhost:8877/oauth/callback?state=${STATE}` }).value)).failure).toBe("Cloudflare sent no code back");
  });

  test("leaves hosts that can't read the redirect to the device sign-in", async () => {
    const { value, opened } = host({ kind: "app" });
    expect((await run(value)).failure).toContain("device sign-in");
    expect(opened).toEqual([]);
  });
});
