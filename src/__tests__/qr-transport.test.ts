// `src/config.ts` validates env at import time.
process.env.ISSUER ??= "https://qr-transport-test.invalid";
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "stub";

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

const { buildQrTelegramClient, runQrLogin } = await import("../qr-login-core.js");

const KEYS = [
  "TELEGRAM_USE_WSS",
  "TELEGRAM_PROXY_IP",
  "TELEGRAM_PROXY_PORT",
  "TELEGRAM_PROXY_SECRET",
  "TELEGRAM_PROXY_SOCKS_TYPE",
] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
// Each case starts from a clean transport environment, whatever the shell running the tests has.
beforeEach(() => {
  for (const k of KEYS) delete process.env[k];
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

/** teleproto keeps the resolved route on the client: `webSocket` for WSS, `proxied` for a proxy. */
function route(): { webSocket?: unknown; proxied?: unknown } {
  const client = buildQrTelegramClient();
  const r = (client as unknown as { _transport?: { webSocket?: unknown; proxied?: unknown } })._transport ?? {};
  void client.destroy();
  return r;
}
const usesWebSocket = () => Boolean(route().webSocket);

describe("QR login transport (teleproto)", () => {
  it("uses TCP by default (port 443 in teleproto)", () => {
    delete process.env.TELEGRAM_USE_WSS;
    assert.equal(usesWebSocket(), false);
  });

  it("goes through a SOCKS proxy when one is set, even with TELEGRAM_USE_WSS=true", () => {
    process.env.TELEGRAM_PROXY_IP = "127.0.0.1";
    process.env.TELEGRAM_PROXY_PORT = "1080";
    process.env.TELEGRAM_USE_WSS = "true";
    const r = route();
    assert.equal(Boolean(r.webSocket), false);
    assert.equal(Boolean(r.proxied), true);
  });

  it("switches to WebSocket only when TELEGRAM_USE_WSS=true", () => {
    process.env.TELEGRAM_USE_WSS = "true";
    assert.equal(usesWebSocket(), true);
  });

  it("an invalid MTProxy secret fails the attempt instead of throwing out of runQrLogin", async () => {
    process.env.TELEGRAM_PROXY_IP = "127.0.0.1";
    process.env.TELEGRAM_PROXY_PORT = "5";
    process.env.TELEGRAM_PROXY_SECRET = "abcdef";
    const outcome = await runQrLogin({ onQr: () => {}, requestPassword: async () => "" }, new AbortController().signal);
    assert.equal(outcome.ok, false);
    assert.match(outcome.message ?? "", /secret/i);
  });
});
