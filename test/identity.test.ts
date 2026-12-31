import { expect, test } from "bun:test";
import { cloudflareIdentity } from "../src/client/index";

test("guides the person through token provisioning during the cf CLI's device sign-in", () => {
  expect(cloudflareIdentity).toEqual({
    system: "cloudflare",
    name: "Cloudflare",
    signIn: {
      _tag: "Offered",
      canonicalType: "account",
      label: "Account (device sign-in)",
      description: "Sign in with your Cloudflare account via device authorization.",
      declaration: {
        instructions: "Before approving on Cloudflare, open Sensitive scopes and turn on Account API Token Provisioning.",
        signInHost: "dash.cloudflare.com",
        inputs: [],
        steps: [{ kind: "device-code" }, { kind: "done" }],
      },
    },
    reach: "account",
    passkeySites: [],
  });
});
