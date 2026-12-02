import { expect, test } from "bun:test";
import { cloudflareIdentity } from "../src/client/index";

test("declares the cf CLI's device sign-in, with nothing for the person to type, then done", () => {
  expect(cloudflareIdentity).toEqual({
    system: "cloudflare",
    name: "Cloudflare",
    connect: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] },
  });
});
