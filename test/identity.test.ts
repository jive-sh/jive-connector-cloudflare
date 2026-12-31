import { expect, test } from "bun:test";
import { cloudflareIdentity } from "../src/client/index";

test("guides the person through token provisioning during the cf CLI's device sign-in", () => {
  expect(cloudflareIdentity).toEqual({
    system: "cloudflare",
    name: "Cloudflare",
    signIn: {
      _tag: "Offered",
      declaration: {
        instructions: "Before approving on Cloudflare, open Sensitive scopes and turn on Account API Token Provisioning.",
        inputs: [],
        steps: [{ kind: "device-code" }, { kind: "done" }],
      },
    },
    reach: "account",
    passkeySites: [],
  });
});
