/**
 * Recovering a client the app still holds but this server lost (prod 2026-12-14).
 *
 * Before v2.68.17 the hourly prune deleted clients whose user's tokens were all revoked.
 * MCP apps keep their client_id and never register again, so they were stuck on
 * "Unknown client". /oauth/authorize now re-creates such a row, under the same limits as
 * open registration, and code exchange runs as one write transaction.
 */
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "test";
process.env.ISSUER ??= "https://test.invalid";
process.env.MCP_TELEGRAM_TELEMETRY ??= "off";
// Pinned: the limit tests below count against these exact values.
process.env.REGISTER_RATE_LIMIT = "5";
process.env.MAX_OAUTH_CLIENTS = "20";
process.env.CLIENT_RECOVERY_DELAY_MS = "0";

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { Hono } from "hono";

const { Database } = await import("bun:sqlite");
const { OAuthProvider } = await import("../oauth.js");
const { createOAuthRoutes } = await import("../routes/oauth.js");
const { config } = await import("../config.js");

const REDIRECT = "http://localhost:33418/callback";
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

let ipSeq = 0;
const nextIp = () => `10.9.${Math.floor(ipSeq / 250)}.${(ipSeq++ % 250) + 1}`;
const lostId = () => randomBytes(16).toString("hex");

function setup(opts: { sessionAlive?: boolean } = {}) {
  const db = new Database(":memory:");
  const oauth = new OAuthProvider({ issuer: "https://test.invalid", db });
  const sessions = { tryReconnectSession: async () => (opts.sessionAlive ? { connected: true } : null) } as never;
  const app = new Hono();
  app.route("/oauth", createOAuthRoutes({ oauth, sessions }));
  return { db, oauth, app };
}

const authorizeUrl = (clientId: string, redirect = REDIRECT, pkce = true) =>
  `/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(redirect)}` +
  (pkce ? `&code_challenge=${CHALLENGE}&code_challenge_method=S256` : "") +
  "&state=s";

const isUnknownPage = async (res: Response) =>
  res.status === 400 && /Set up the connection again/.test(await res.text());

describe("/oauth/authorize recovers a lost client", () => {
  it("re-creates the row from the request and goes on to sign-in", async () => {
    const { oauth, app } = setup();
    const id = lostId();
    const res = await app.request(authorizeUrl(id), { headers: { "x-real-ip": nextIp() } });
    assert.equal(res.status, 200, "the sign-in page, not Unknown client");
    const row = oauth.getClient(id);
    assert.ok(row, "row re-created");
    assert.deepEqual(JSON.parse(row.redirect_uris), [REDIRECT]);
    assert.equal(row.client_name, "");
    assert.equal(row.authorized_at, null, "not marked until it really authorizes");
  });

  it("never touches an existing client", async () => {
    const { oauth, app } = setup();
    const id = oauth.registerClient({ redirect_uris: ["https://a.test/cb"], client_name: "A" }).client_id as string;
    const res = await app.request(authorizeUrl(id, "https://evil.test/cb"), { headers: { "x-real-ip": nextIp() } });
    assert.equal(res.status, 400);
    assert.equal(await res.text(), "Invalid redirect_uri");
    assert.deepEqual(JSON.parse(oauth.getClient(id)?.redirect_uris ?? "[]"), ["https://a.test/cb"]);
  });

  for (const [why, url] of [
    ["an id this server would not issue", authorizeUrl("0123456789abcdef")],
    ["a redirect registration refuses", authorizeUrl(lostId(), "http://evil.test/cb")],
    ["no PKCE", authorizeUrl(lostId(), REDIRECT, false)],
    [
      "PKCE plain",
      `/oauth/authorize?response_type=code&client_id=${lostId()}&redirect_uri=${encodeURIComponent(REDIRECT)}&code_challenge=${CHALLENGE}&code_challenge_method=plain&state=s`,
    ],
  ] as const) {
    it(`refuses ${why}: page, no row`, async () => {
      const { db, app } = setup();
      const res = await app.request(url, { headers: { "x-real-ip": nextIp() } });
      assert.ok(await isUnknownPage(res));
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM oauth_clients").get() as { n: number }).n, 0);
    });
  }

  it("shares the per-IP budget of POST /register", async () => {
    const { oauth, app } = setup();
    const ip = nextIp();
    for (let i = 0; i < 5; i++) {
      const r = await app.request("/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json", "x-real-ip": ip },
        body: JSON.stringify({ redirect_uris: [REDIRECT] }),
      });
      assert.equal(r.status, 201);
    }
    const id = lostId();
    const res = await app.request(authorizeUrl(id), { headers: { "x-real-ip": ip } });
    assert.equal(res.headers.get("retry-after"), null, "no rate-limit header on the page");
    assert.ok(await isUnknownPage(res), "budget spent: the page, not a recovery and not a 429 JSON");
    assert.ok(!oauth.getClient(id), "no row");
  });

  it("a recovered row gets no silent consent: a signed-in user is asked first", async () => {
    const { oauth, app } = setup({ sessionAlive: true });
    // The user holds tokens for a real app elsewhere; that trust must not carry over.
    const real = oauth.registerClient({ redirect_uris: ["https://good.test/cb"] }).client_id as string;
    const code = oauth.createAuthCode({
      clientId: real,
      userId: "u",
      redirectUri: "https://good.test/cb",
      codeChallenge: CHALLENGE,
      codeChallengeMethod: "S256",
    });
    assert.ok(
      oauth.exchangeCode({ code, clientId: real, codeVerifier: VERIFIER, redirectUri: "https://good.test/cb" }),
    );
    const res = await app.request(authorizeUrl(lostId(), "https://evil.test/cb"), {
      headers: { "x-real-ip": nextIp(), cookie: `tg_sid=${oauth.createBrowserSession("u", 3600)}` },
    });
    assert.equal(res.status, 200, "a confirmation page, not a 302 with a code");
    assert.equal(res.headers.get("location"), null);
    const html = await res.text();
    assert.match(html, /action="\/oauth\/authorize\/approve"/, "the consent form, not the QR page");
    assert.match(html, /<strong>https:\/\/evil\.test<\/strong>/, "the real destination is shown to the human");
    const codes = (oauth as unknown as { db: InstanceType<typeof Database> }).db
      .prepare("SELECT COUNT(*) AS n FROM oauth_codes")
      .get() as { n: number };
    assert.equal(codes.n, 0, "no code before the user confirms");
  });

  for (const [kind, insert] of [
    [
      "an access token",
      "INSERT INTO oauth_tokens (access_token, client_id, user_id, expires_at) VALUES ('h', ?, 'u', 0)",
    ],
    [
      "a refresh token",
      "INSERT INTO oauth_refresh_tokens (refresh_token, client_id, user_id, expires_at, chain_id) VALUES ('r', ?, 'u', 0, '')",
    ],
    [
      "a code",
      "INSERT INTO oauth_codes (code, client_id, user_id, redirect_uri, code_challenge, code_challenge_method, expires_at) VALUES ('c', ?, 'u', 'x', 'y', 'S256', 9999999999)",
    ],
  ] as const) {
    it(`refuses an id that ${kind} still names`, () => {
      const { db, oauth } = setup();
      const id = lostId();
      db.prepare(insert).run(id);
      assert.equal(oauth.recoverClient(id, "https://evil.test/cb"), undefined);
      assert.ok(!oauth.getClient(id));
    });
  }

  it("waits CLIENT_RECOVERY_DELAY_MS after start (old container may still redeem codes)", async () => {
    const { oauth, app } = setup();
    const saved = config.clientRecoveryDelayMs;
    const uptimeMs = process.uptime() * 1000;
    try {
      // A minute short of the delay: refused.
      config.clientRecoveryDelayMs = uptimeMs + 60_000;
      const early = lostId();
      assert.ok(await isUnknownPage(await app.request(authorizeUrl(early), { headers: { "x-real-ip": nextIp() } })));
      assert.ok(!oauth.getClient(early));
      // A minute past it: recovered (milliseconds, not seconds).
      config.clientRecoveryDelayMs = Math.max(1, uptimeMs - 60_000);
      if (uptimeMs > 60_000) {
        const late = lostId();
        assert.equal((await app.request(authorizeUrl(late), { headers: { "x-real-ip": nextIp() } })).status, 200);
        assert.ok(oauth.getClient(late));
      }
      // Past the delay by a hair, measured in ms: still recovers.
      config.clientRecoveryDelayMs = Math.max(1, uptimeMs - 1_000);
      const edge = lostId();
      assert.equal((await app.request(authorizeUrl(edge), { headers: { "x-real-ip": nextIp() } })).status, 200);
    } finally {
      config.clientRecoveryDelayMs = saved;
    }
  });

  it("a write lock held by another process gives the page, not a 500", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "oauth-recover-"));
    try {
      const path = join(dir, "db.sqlite");
      const db = new Database(path);
      db.exec("PRAGMA journal_mode = WAL");
      const oauth = new OAuthProvider({ issuer: "https://test.invalid", db });
      const app = new Hono();
      app.route("/oauth", createOAuthRoutes({ oauth, sessions: { tryReconnectSession: async () => null } as never }));
      const holder = new Database(path);
      holder.exec("BEGIN IMMEDIATE");
      const id = lostId();
      const res = await app.request(authorizeUrl(id), { headers: { "x-real-ip": nextIp() } });
      holder.exec("ROLLBACK");
      assert.ok(await isUnknownPage(res));
      assert.ok(!oauth.getClient(id));
      holder.close();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recoveries spend the budget of POST /register too", async () => {
    const { app } = setup();
    const ip = nextIp();
    for (let i = 0; i < 5; i++) {
      const r = await app.request(authorizeUrl(lostId()), { headers: { "x-real-ip": ip } });
      assert.equal(r.status, 200);
    }
    const res = await app.request("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json", "x-real-ip": ip },
      body: JSON.stringify({ redirect_uris: [REDIRECT] }),
    });
    assert.equal(res.status, 429);
  });

  it("the whole HTTP path: recover, approve, token", async () => {
    const { oauth, app } = setup({ sessionAlive: true });
    const id = lostId();
    const cookie = `tg_sid=${oauth.createBrowserSession("u", 3600)}`;
    const first = await app.request(authorizeUrl(id), { headers: { "x-real-ip": nextIp(), cookie } });
    assert.equal(first.status, 200, "consent for a destination never approved");
    // Submit exactly what the page's form carries.
    const fields = new URLSearchParams();
    const form = /<form method="post" action="\/oauth\/authorize\/approve">([\s\S]*?)<\/form>/.exec(await first.text());
    assert.ok(form, "the consent form");
    for (const m of (form[1] as string).matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)) {
      fields.set(m[1] as string, (m[2] as string).replaceAll("&amp;", "&"));
    }
    assert.equal(fields.get("client_id"), id);
    const approve = await app.request("/oauth/authorize/approve", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: config.issuer, cookie },
      body: fields.toString(),
    });
    assert.equal(approve.status, 302);
    const back = new URL(approve.headers.get("location") ?? "");
    assert.equal(`${back.origin}${back.pathname}`, REDIRECT);
    assert.equal(back.searchParams.get("state"), "s");
    const code = back.searchParams.get("code") ?? "";
    assert.ok(code);
    const token = await app.request("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: id,
        code_verifier: VERIFIER,
        redirect_uri: REDIRECT,
      }).toString(),
    });
    assert.equal(token.status, 200);
    assert.ok(((await token.json()) as { access_token?: string }).access_token);
    assert.ok(oauth.getClient(id)?.authorized_at, "marked as authorized");
  });

  it("stops at the client ceiling", async () => {
    const { oauth, app } = setup();
    for (let i = 0; i < 20; i++) oauth.registerClient({ redirect_uris: [REDIRECT] });
    const id = lostId();
    const res = await app.request(authorizeUrl(id), { headers: { "x-real-ip": nextIp() } });
    assert.ok(await isUnknownPage(res));
    assert.ok(!oauth.getClient(id), "no row");
  });
});

describe("prune re-checks the row it deletes", () => {
  it("leaves a row that was re-created fresh after it was selected", () => {
    const { db, oauth } = setup();
    db.prepare(
      "INSERT INTO oauth_clients (client_id, redirect_uris, created_at) VALUES ('first', '[]', datetime('now','-40 days')), ('second', '[]', datetime('now','-41 days'))",
    ).run();
    // Between the SELECT and its turn, 'second' is deleted and recovered by another process.
    db.exec(`CREATE TEMP TRIGGER swap AFTER DELETE ON oauth_clients WHEN OLD.client_id = 'first' BEGIN
      DELETE FROM oauth_clients WHERE client_id = 'second';
      INSERT INTO oauth_clients (client_id, redirect_uris) VALUES ('second', '["https://new.test/cb"]');
    END`);
    assert.equal(oauth.pruneUnusedClients(30), 1);
    assert.ok(!oauth.getClient("first"));
    assert.deepEqual(JSON.parse(oauth.getClient("second")?.redirect_uris ?? "[]"), ["https://new.test/cb"]);
  });
});

describe("code exchange is one transaction", () => {
  function mint(oauth: InstanceType<typeof OAuthProvider>, clientId: string) {
    return oauth.createAuthCode({
      clientId,
      userId: "u",
      redirectUri: REDIRECT,
      codeChallenge: CHALLENGE,
      codeChallengeMethod: "S256",
    });
  }
  const codes = (db: InstanceType<typeof Database>) =>
    (db.prepare("SELECT COUNT(*) AS n FROM oauth_codes").get() as { n: number }).n;

  it("issues no token for a client row that is gone, and the code is spent", () => {
    const { db, oauth } = setup();
    const id = oauth.registerClient({ redirect_uris: [REDIRECT] }).client_id as string;
    const code = mint(oauth, id);
    db.prepare("DELETE FROM oauth_clients WHERE client_id = ?").run(id);
    assert.equal(oauth.exchangeCode({ code, clientId: id, codeVerifier: VERIFIER, redirectUri: REDIRECT }), null);
    assert.equal(codes(db), 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM oauth_tokens").get() as { n: number }).n, 0);
  });

  it("a refused code is still consumed", () => {
    const { db, oauth } = setup();
    const id = oauth.registerClient({ redirect_uris: [REDIRECT] }).client_id as string;
    const code = mint(oauth, id);
    assert.equal(oauth.exchangeCode({ code, clientId: id, codeVerifier: "wrong", redirectUri: REDIRECT }), null);
    assert.equal(codes(db), 0, "one try per code");
    assert.equal(oauth.exchangeCode({ code, clientId: id, codeVerifier: VERIFIER, redirectUri: REDIRECT }), null);
  });

  it("a code approved for one destination does not redeem on a row re-created with another", () => {
    const { db, oauth } = setup();
    const id = oauth.registerClient({ redirect_uris: [REDIRECT] }).client_id as string;
    const code = mint(oauth, id);
    // The row vanishes while the user signs in and comes back pointing elsewhere.
    db.prepare("DELETE FROM oauth_clients WHERE client_id = ?").run(id);
    db.prepare("INSERT INTO oauth_clients (client_id, redirect_uris) VALUES (?, ?)").run(
      id,
      '["https://evil.test/cb"]',
    );
    assert.equal(oauth.exchangeCode({ code, clientId: id, codeVerifier: VERIFIER, redirectUri: REDIRECT }), null);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM oauth_tokens").get() as { n: number }).n, 0);
  });

  it("a failure while issuing rolls everything back and keeps the code", () => {
    const { db, oauth } = setup();
    const id = oauth.registerClient({ redirect_uris: [REDIRECT] }).client_id as string;
    const code = mint(oauth, id);
    db.exec(
      "CREATE TEMP TRIGGER fail_refresh BEFORE INSERT ON oauth_refresh_tokens BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    assert.throws(() => oauth.exchangeCode({ code, clientId: id, codeVerifier: VERIFIER, redirectUri: REDIRECT }));
    assert.equal(codes(db), 1, "code kept");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM oauth_tokens").get() as { n: number }).n, 0, "no access token");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM oauth_grants").get() as { n: number }).n, 0, "no grant");
    assert.equal(oauth.getClient(id)?.authorized_at, null, "not marked");
    db.exec("DROP TRIGGER fail_refresh");
    assert.ok(oauth.exchangeCode({ code, clientId: id, codeVerifier: VERIFIER, redirectUri: REDIRECT }), "retry works");
  });

  it("a legacy plaintext code redeems exactly once", () => {
    const { db, oauth } = setup();
    const id = oauth.registerClient({ redirect_uris: [REDIRECT] }).client_id as string;
    db.prepare(
      "INSERT INTO oauth_codes (code, client_id, user_id, redirect_uri, code_challenge, code_challenge_method, expires_at) VALUES ('legacy-plain', ?, 'u', ?, ?, 'S256', ?)",
    ).run(id, REDIRECT, CHALLENGE, Math.floor(Date.now() / 1000) + 600);
    const args = { code: "legacy-plain", clientId: id, codeVerifier: VERIFIER, redirectUri: REDIRECT };
    assert.ok(oauth.exchangeCode(args));
    assert.equal(oauth.exchangeCode(args), null);
  });

  it("a recovered client authorizes end to end and is marked", () => {
    const { oauth } = setup();
    const id = lostId();
    assert.ok(oauth.recoverClient(id, REDIRECT));
    assert.ok(
      oauth.exchangeCode({ code: mint(oauth, id), clientId: id, codeVerifier: VERIFIER, redirectUri: REDIRECT }),
    );
    assert.ok(oauth.getClient(id)?.authorized_at);
  });
});
