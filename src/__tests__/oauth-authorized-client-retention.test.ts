/**
 * A client that authorized once must outlive its tokens (prod 2026-12-14).
 *
 * A dead Telegram session revokes every token of its user. The hourly prune then
 * saw the user's app as "registered over 30 days ago, never authorized" and
 * deleted it. The app kept the old client_id, retried /oauth/authorize with it,
 * got a bare "Unknown client" and never registered again: the user could not
 * reconnect even after removing and re-adding the connector.
 */
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "test";
process.env.ISSUER ??= "https://test.invalid";
process.env.MCP_TELEGRAM_TELEMETRY ??= "off";
// Fixed, not inherited: the cleanup() tests below depend on these exact windows.
process.env.UNUSED_CLIENT_TTL_DAYS = "30";
process.env.AUTHORIZED_CLIENT_TTL_DAYS = "365";

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Hono } from "hono";

const { Database } = await import("bun:sqlite");
const { OAuthProvider, REVIEW_KEEP_MAX, REVIEW_REDIRECT_ORIGINS } = await import("../oauth.js");
const { createOAuthRoutes } = await import("../routes/oauth.js");
const { config } = await import("../config.js");

const REDIRECT = "http://localhost:33418/callback";
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

type Db = InstanceType<typeof Database>;

function setup() {
  const db = new Database(":memory:");
  const oauth = new OAuthProvider({ issuer: "https://test.invalid", db });
  return { db, oauth };
}

function register(oauth: InstanceType<typeof OAuthProvider>, redirect = REDIRECT): string {
  return oauth.registerClient({ redirect_uris: [redirect], client_name: "Claude Code" }).client_id as string;
}

/** Full code → token exchange, as a real client does it. */
function authorize(oauth: InstanceType<typeof OAuthProvider>, clientId: string, userId: string, redirect = REDIRECT) {
  const code = oauth.createAuthCode({
    clientId,
    userId,
    redirectUri: redirect,
    codeChallenge: CHALLENGE,
    codeChallengeMethod: "S256",
  });
  const pair = oauth.exchangeCode({ code, clientId, codeVerifier: VERIFIER, redirectUri: redirect });
  assert.ok(pair, "precondition: the exchange succeeds");
}

const age = (db: Db, clientId: string, column: "created_at" | "authorized_at", days: number) =>
  db
    .prepare(`UPDATE oauth_clients SET ${column} = datetime('now', ?) WHERE client_id = ?`)
    .run(`-${days} days`, clientId);

describe("authorized clients survive the loss of their tokens", () => {
  it("the prod case: session death revokes all tokens, the hourly cleanup keeps the client", () => {
    const { db, oauth } = setup();
    const stranded = register(oauth);
    authorize(oauth, stranded, "stranded");
    age(db, stranded, "created_at", 90);

    oauth.revokeAllUserTokens("stranded");
    oauth.cleanup();

    assert.ok(oauth.getClient(stranded), "the app's client_id must still be known");
    assert.equal(oauth.pendingClientCount(), 0, "a real user's app does not eat the registration ceiling");
  });

  it("the cleanup still prunes never-authorized registrations", () => {
    const { db, oauth } = setup();
    const flood = register(oauth);
    age(db, flood, "created_at", config.unusedClientTtlDays + 10);
    oauth.cleanup();
    assert.ok(!oauth.getClient(flood));
  });

  it("an orphaned authorized client goes only past its own window, measured from the last token", () => {
    const { db, oauth } = setup();
    const old = register(oauth);
    const recent = register(oauth);
    authorize(oauth, old, "a");
    authorize(oauth, recent, "b");
    oauth.revokeAllUserTokens("a");
    oauth.revokeAllUserTokens("b");
    for (const id of [old, recent]) age(db, id, "created_at", 800);
    age(db, old, "authorized_at", 400);
    age(db, recent, "authorized_at", 300);

    assert.equal(oauth.pruneUnusedClients(30, undefined, 365), 1);
    assert.ok(!oauth.getClient(old), "last token over a year ago: pruned");
    assert.ok(oauth.getClient(recent), "last token within the year: kept");
  });

  it("0 keeps authorized clients for good, and is the default of a bare call", () => {
    const { db, oauth } = setup();
    const id = register(oauth);
    authorize(oauth, id, "a");
    oauth.revokeAllUserTokens("a");
    age(db, id, "created_at", 3000);
    age(db, id, "authorized_at", 3000);
    assert.equal(oauth.pruneUnusedClients(30, undefined, 0), 0);
    assert.equal(oauth.pruneUnusedClients(30), 0);
    assert.ok(oauth.getClient(id));
  });

  it("the review keep is not spent on authorized clients: all REVIEW_KEEP_MAX pending ones survive", () => {
    const { db, oauth } = setup();
    const CB = "https://chatgpt.com/connector_platform_oauth_redirect";
    const pending: string[] = [];
    for (let i = 0; i < REVIEW_KEEP_MAX; i++) pending.push(register(oauth, CB));
    // Newest of all, so a budget spent on it would push out the oldest pending one.
    const authorized = register(oauth, CB);
    authorize(oauth, authorized, "u", CB);
    oauth.revokeAllUserTokens("u");
    const stray = register(oauth);
    db.prepare("UPDATE oauth_clients SET created_at = datetime('now','-40 days')").run();
    db.prepare("UPDATE oauth_clients SET created_at = datetime('now','-39 days') WHERE client_id = ?").run(authorized);

    assert.equal(oauth.pruneUnusedClients(30, REVIEW_REDIRECT_ORIGINS, 365), 1);
    assert.ok(oauth.getClient(pending[0] as string), "oldest pending review client kept");
    assert.ok(oauth.getClient(authorized), "authorized client kept");
    assert.ok(!oauth.getClient(stray), "stray registration pruned");
  });

  it("cleanup() passes AUTHORIZED_CLIENT_TTL_DAYS on: an orphan past it is pruned", () => {
    const { db, oauth } = setup();
    assert.equal(config.unusedClientTtlDays, 30, "precondition: pinned at the top of this file");
    assert.equal(config.authorizedClientTtlDays, 365, "precondition: pinned at the top of this file");
    const id = register(oauth);
    authorize(oauth, id, "a");
    oauth.revokeAllUserTokens("a");
    age(db, id, "created_at", config.authorizedClientTtlDays + 100);
    age(db, id, "authorized_at", config.authorizedClientTtlDays + 10);
    oauth.cleanup();
    assert.ok(!oauth.getClient(id));
  });

  it("a token written without knowing the column (older container) still marks the client", () => {
    const { db, oauth } = setup();
    const id = register(oauth);
    // What v2.68.16 does in issueTokenPair: a plain INSERT, no authorized_at.
    db.prepare("INSERT INTO oauth_tokens (access_token, client_id, user_id, expires_at) VALUES ('h', ?, 'a', 0)").run(
      id,
    );
    oauth.revokeAllUserTokens("a");
    age(db, id, "created_at", 90);
    oauth.cleanup();
    assert.ok(oauth.getClient(id));
  });

  it("a token refresh moves authorized_at forward", () => {
    const { db, oauth } = setup();
    const id = register(oauth);
    const code = oauth.createAuthCode({
      clientId: id,
      userId: "a",
      redirectUri: REDIRECT,
      codeChallenge: CHALLENGE,
      codeChallengeMethod: "S256",
    });
    const pair = oauth.exchangeCode({ code, clientId: id, codeVerifier: VERIFIER, redirectUri: REDIRECT });
    assert.ok(pair);
    age(db, id, "authorized_at", 200);
    assert.ok(oauth.refreshAccessToken({ refreshToken: pair.refresh_token, clientId: id }));
    const row = db
      .prepare("SELECT authorized_at > datetime('now','-1 day') AS fresh FROM oauth_clients WHERE client_id = ?")
      .get(id) as { fresh: number };
    assert.equal(row.fresh, 1);
  });
});

describe("authorized_at migration", () => {
  function legacyDb() {
    const db = new Database(":memory:");
    // The pre-migration schema: oauth_clients without authorized_at, no trigger.
    db.exec(`
      CREATE TABLE oauth_clients (client_id TEXT PRIMARY KEY, client_secret TEXT, redirect_uris TEXT NOT NULL,
        client_name TEXT NOT NULL DEFAULT '', created_at TEXT DEFAULT (datetime('now')));
      CREATE TABLE oauth_tokens (access_token TEXT PRIMARY KEY, client_id TEXT NOT NULL, user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL);
      CREATE TABLE oauth_refresh_tokens (refresh_token TEXT PRIMARY KEY, client_id TEXT NOT NULL,
        user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE oauth_codes (code TEXT PRIMARY KEY, client_id TEXT NOT NULL, user_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL, code_challenge_method TEXT NOT NULL,
        expires_at INTEGER NOT NULL);
      INSERT INTO oauth_clients (client_id, redirect_uris)
        VALUES ('access', '[]'), ('refresh', '[]'), ('code', '[]'), ('without', '[]');
      INSERT INTO oauth_tokens VALUES ('t', 'access', 'u', 0);
      INSERT INTO oauth_refresh_tokens VALUES ('r', 'refresh', 'u', 0);
      INSERT INTO oauth_codes VALUES ('c', 'code', 'u', 'x', 'y', 'S256', 9999999999);
    `);
    return db;
  }
  const marks = (db: Db) =>
    Object.fromEntries(
      (
        db.prepare("SELECT client_id, authorized_at FROM oauth_clients").all() as Array<{
          client_id: string;
          authorized_at: string | null;
        }>
      ).map((r) => [r.client_id, r.authorized_at]),
    );

  it("marks clients with an access token, a refresh token or a code, and leaves the rest", () => {
    const db = legacyDb();
    new OAuthProvider({ issuer: "https://test.invalid", db });
    const m = marks(db);
    assert.ok(m.access && m.refresh && m.code, "every token holder marked");
    assert.equal(m.without, null, "unused client left unmarked");
  });

  it("every start marks clients that got tokens meanwhile, and keeps existing marks as they are", () => {
    const db = legacyDb();
    new OAuthProvider({ issuer: "https://test.invalid", db });
    db.prepare("UPDATE oauth_clients SET authorized_at = '2026-01-01 00:00:00' WHERE client_id = 'access'").run();
    // Written by a process without the trigger (the table predates it there).
    db.exec("DROP TRIGGER oauth_tokens_mark_client_authorized");
    db.prepare(
      "INSERT INTO oauth_tokens (access_token, client_id, user_id, expires_at) VALUES ('t2', 'without', 'u', 0)",
    ).run();

    new OAuthProvider({ issuer: "https://test.invalid", db });
    const m = marks(db);
    assert.equal(m.access, "2026-01-01 00:00:00", "an existing mark is not rewritten");
    assert.ok(m.without, "a client that got a token since is marked now");
  });

  it("waits out a write lock held by another process instead of failing the start", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "oauth-mig-"));
    try {
      const path = join(dir, "db.sqlite");
      // The other process: the v2.68.16 schema (every table, no authorized_at, no trigger),
      // holding the write lock.
      const holder = new Database(path);
      holder.exec("PRAGMA journal_mode = WAL");
      new OAuthProvider({ issuer: "https://test.invalid", db: holder });
      holder.exec("DROP TRIGGER oauth_tokens_mark_client_authorized");
      holder.exec("ALTER TABLE oauth_clients DROP COLUMN authorized_at");
      holder.exec("BEGIN IMMEDIATE");

      // The new container: signals once its imports are done, then starts the provider.
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          `const { Database } = require("bun:sqlite");
           const { OAuthProvider } = await import(${JSON.stringify(new URL("../oauth.ts", import.meta.url).pathname)});
           const db = new Database(${JSON.stringify(path)});
           console.log("ready");
           new OAuthProvider({ issuer: "https://test.invalid", db });`,
        ],
        { env: { ...process.env }, stdout: "pipe", stderr: "pipe" },
      );
      const reader = child.stdout.getReader();
      let out = "";
      while (!out.includes("ready")) {
        const { value, done } = await reader.read();
        if (done) break;
        out += new TextDecoder().decode(value);
      }
      assert.ok(out.includes("ready"), "child reached the provider");
      // Held past the child's first attempt, then released.
      await Bun.sleep(400);
      assert.equal(child.exitCode, null, "the child is still waiting for the lock");
      holder.exec("COMMIT");

      const code = await child.exited;
      assert.equal(code, 0, await new Response(child.stderr).text());
      const cols = holder.prepare("PRAGMA table_info(oauth_clients)").all() as Array<{ name: string }>;
      assert.ok(
        cols.some((c) => c.name === "authorized_at"),
        "column added after the wait",
      );
      assert.ok(
        holder
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'oauth_tokens_mark_client_authorized'",
          )
          .get(),
        "trigger created after the wait",
      );
      holder.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("/oauth/authorize for an unknown client", () => {
  function app() {
    const { oauth } = setup();
    const sessions = { tryReconnectSession: async () => null } as never;
    const a = new Hono();
    a.route("/oauth", createOAuthRoutes({ oauth, sessions }));
    return { app: a, oauth };
  }
  const url = (clientId: string) =>
    `/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(REDIRECT)}&code_challenge=${CHALLENGE}&code_challenge_method=S256&state=s`;

  it("answers 400 with a page that says to re-add the connector, in the browser's language", async () => {
    const { app: a } = app();
    const res = await a.request(url("0123456789abcdef"), { headers: { "accept-language": "ru-RU,ru;q=0.9" } });
    assert.equal(res.status, 400);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(res.headers.get("location"), null, "an unknown client's redirect_uri is never followed");
    const html = await res.text();
    assert.match(html, /<html lang="ru">/);
    assert.match(html, /Удалите коннектор Telegram/);
  });

  it("defaults to English and marks right-to-left languages", async () => {
    const { app: a } = app();
    assert.match(await (await a.request(url("x"))).text(), /Remove the Telegram connector in your app/);
    assert.match(
      await (await a.request(url("x"), { headers: { "accept-language": "ar" } })).text(),
      /<html lang="ar" dir="rtl">/,
    );
  });

  it("the QR step answers the same way", async () => {
    const { app: a } = app();
    const res = await a.request(url("x").replace("/authorize?", "/authorize/qr?"));
    assert.equal(res.status, 400);
    assert.match(await res.text(), /Set up the connection again/);
  });
});
