/**
 * Hono answers HEAD by running the GET handler. On the QR routes that would start a sign-in nobody
 * can finish (up to 5 minutes, one of the shared slots) and burn a single-use link.
 */
process.env.ISSUER ??= "https://test.example.com";
process.env.TELEGRAM_API_ID ??= "12345";
process.env.TELEGRAM_API_HASH ??= "test-hash";
process.env.MCP_TELEGRAM_TELEMETRY ??= "off";

import assert from "node:assert/strict";
import { it } from "node:test";
import { Hono } from "hono";

const { createAccountsRoutes } = await import("../routes/accounts.js");
const { createLoginRoutes } = await import("../routes/login.js");
const { createOAuthRoutes } = await import("../routes/oauth.js");

/** Records every call the routes make: a refused HEAD must not reach any of them. */
function recorder(touched: string[], name: string) {
  const call = (key: string) => () => {
    touched.push(`${name}.${key}`);
    return undefined;
  };
  return new Proxy({}, { get: (_target, key) => call(String(key)) }) as never;
}

it("HEAD on the QR routes is refused before anything starts", async () => {
  const touched: string[] = [];
  const oauth = recorder(touched, "oauth");
  const sessions = recorder(touched, "sessions");
  const app = new Hono();
  app.route("/login", createLoginRoutes({ sessions, oauth }));
  app.route("/oauth", createOAuthRoutes({ oauth, sessions }));
  app.route("/accounts", createAccountsRoutes({ sessions }));
  touched.length = 0;
  for (const path of ["/login/qr?userId=u", "/oauth/authorize/qr?client_id=c", "/accounts/add/token/qr"]) {
    const res = await app.request(path, { method: "HEAD", headers: { "X-Real-IP": "198.51.100.77" } });
    assert.equal(res.status, 405, path);
    assert.equal(res.headers.get("allow"), "GET", path);
  }
  assert.equal(touched.length, 0, touched.join());
  // The same requests as GET do reach the handlers.
  await app.request("/oauth/authorize/qr?client_id=c", { headers: { "X-Real-IP": "198.51.100.77" } });
  await app.request("/accounts/add/token/qr", { headers: { "X-Real-IP": "198.51.100.77" } });
  assert.ok(touched.includes("oauth.getClient"), touched.join());
  assert.ok(touched.includes("sessions.consumeAddAccountToken"), touched.join());
});
