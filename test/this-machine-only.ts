import { Option } from "effect";

/**
 * Every test's `fetch` reaches this machine alone, so a test that forgets its fake fails instead of asking Cloudflare.
 * Opt-in live OAuth contract tests may temporarily permit unauthenticated `POST https://dash.cloudflare.com/oauth2/device/auth`
 * through `withLiveCloudflareDeviceAuth`, keeping every other origin, path and method blocked.
 */
const sending = globalThis.fetch;
const LIVE_DEVICE_AUTH_ORIGIN = "https://dash.cloudflare.com";
const LIVE_DEVICE_AUTH_PATH = "/oauth2/device/auth";
let liveDeviceAuthDepth = 0;

export const withLiveCloudflareDeviceAuth = async <A>(run: () => Promise<A>): Promise<A> => {
  liveDeviceAuthDepth += 1;
  try {
    return await run();
  } finally {
    liveDeviceAuthDepth -= 1;
  }
};

const methodOf = (input: Parameters<typeof fetch>[0], init: ReadonlyArray<Parameters<typeof fetch>[1]>): string => {
  const maybeMethod = Option.flatMap(Option.fromUndefinedOr(init[0]), (options) => Option.fromUndefinedOr(options.method));
  const raw = Option.getOrElse(maybeMethod, () => (input instanceof Request ? input.method : "GET"));
  return raw.toUpperCase();
};

globalThis.fetch = Object.assign(async (...[input, ...init]: Parameters<typeof fetch>) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const allowedLiveDeviceAuth =
    liveDeviceAuthDepth > 0 && url.origin === LIVE_DEVICE_AUTH_ORIGIN && url.pathname === LIVE_DEVICE_AUTH_PATH && methodOf(input, init) === "POST";
  if (url.hostname !== "127.0.0.1" && !allowedLiveDeviceAuth) throw new Error(`a test asked ${url.origin}, which isn't this machine`);
  return await sending(input, ...init);
}, sending);
