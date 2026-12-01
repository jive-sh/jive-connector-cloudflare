import { describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
import type { ConnectFailed, ConnectHost, ConnectPage } from "jive-abstract-connector";
import connect from "../src/connect/index";
import { TOKEN_PAGE } from "../src/component/cloudflare/signIn";

/** The extension, as far as this code uses it: it opens Cloudflare's token page. */
const host = (options: { readonly kind?: "extension" | "app"; readonly canReadPages?: boolean } = {}) => {
  const opened: Array<string> = [];
  const page: ConnectPage = {
    redirectTo: () => Effect.fail({ _tag: "ConnectFailed", reason: "never came back" } satisfies ConnectFailed),
    fill: () => Effect.sync(() => undefined),
    read: () => Effect.succeed(""),
  };
  const value: ConnectHost = {
    kind: options.kind ?? "extension",
    canReadPages: options.canReadPages ?? true,
    open: (url) => Effect.sync(() => { opened.push(url); return page; }),
    random: () => Effect.succeed("unused"),
  };
  return { value, opened };
};

const run = async (value: ConnectHost) => {
  const result = await Effect.runPromise(Effect.result(connect.run(value)));
  return Result.isSuccess(result) ? { credential: result.success } : { failure: result.failure.reason };
};

describe("the Cloudflare token page", () => {
  test("opens Cloudflare's own create-token page and does not invent a selector for the secret", async () => {
    const { value, opened } = host();
    const answer = await run(value);
    expect(opened).toEqual([TOKEN_PAGE]);
    expect(answer.failure).toContain("documents no element");
    expect(answer.credential).toBeUndefined();
  });

  test("stops when the host can't read the page", async () => {
    for (const value of [host({ kind: "app" }).value, host({ canReadPages: false }).value]) {
      const answer = await run(value);
      expect(answer.failure).toContain("Jive extension");
    }
  });
});
