/**
 * SSE `status` events of the QR login: the English `message` stays exactly as
 * before (older pages and clients read it), and a stable `code` is ADDED so the
 * page island can show the visitor's language. Additive only - nothing removed.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

// qr-login.ts pulls config.ts, which requires these at import time
process.env.ISSUER ??= "https://test.example.com";
process.env.TELEGRAM_API_ID ??= "12345";
process.env.TELEGRAM_API_HASH ??= "test-hash";

const { sseQrHooks } = await import("../qr-login.js");

function capture() {
  const events: { event: string; data: unknown }[] = [];
  const hooks = sseQrHooks((event, data) => events.push({ event, data }), "login-1");
  return { events, hooks };
}

describe("sseQrHooks status events", () => {
  it("adds the code next to the unchanged English message", () => {
    const { events, hooks } = capture();
    hooks.onStatus?.("Scan the QR code in Telegram app", "scan");
    assert.deepEqual(events, [
      { event: "status", data: { message: "Scan the QR code in Telegram app", code: "scan" } },
    ]);
  });

  it("keeps the old event shape when no code is given", () => {
    const { events, hooks } = capture();
    hooks.onStatus?.("Something new");
    assert.deepEqual(events, [{ event: "status", data: { message: "Something new" } }]);
  });

  it("marks a rejected cloud password with its own code", () => {
    const { events, hooks } = capture();
    hooks.onPasswordRejected?.();
    assert.deepEqual(events, [
      {
        event: "status",
        data: { message: "Incorrect cloud password — please try again", code: "password_rejected" },
      },
    ]);
  });
});
