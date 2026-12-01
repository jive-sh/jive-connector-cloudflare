import { Effect } from "effect";
import type { Connect, ConnectFailed, ConnectHost } from "jive-abstract-connector";
import { TOKEN_PAGE } from "../component/cloudflare/signIn";

const failed = (reason: string): ConnectFailed => ({ _tag: "ConnectFailed", reason });

/**
 * Opens Cloudflare's own API-token page. The person creates a scoped token there.
 * The create-token docs show that secret once and name no element to read it from, so this stops rather than guessing a selector.
 * https://developers.cloudflare.com/fundamentals/api/get-started/create-token/
 *
 * The component exchanges `{ token }` and seals it. Nothing here stores the token.
 */
function* signIn(host: ConnectHost): Effect.fn.Return<string, ConnectFailed> {
  if (host.kind !== "extension" || !host.canReadPages) {
    return yield* Effect.fail(failed("Cloudflare is connected from the Jive extension, which can read the token Cloudflare shows"));
  }
  yield* host.open(TOKEN_PAGE);
  return yield* Effect.fail(failed("Cloudflare shows the new token once on its create-token page, and that page documents no element to read the token from"));
}

export const connect: Connect = {
  hosts: ["extension"],
  run: (host) => Effect.map(Effect.gen(() => signIn(host)), (blob) => ({ blob, expiresAt: null, refreshable: false })),
};

export default connect;
