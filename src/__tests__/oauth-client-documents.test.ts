/**
 * Sign-in of an app whose client_id is the URL of its metadata document (cloud#35),
 * through the real routes and provider. Only Telegram and the outgoing request are doubles.
 */
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "test";
process.env.ISSUER ??= "https://test.invalid";
process.env.MCP_TELEGRAM_TELEMETRY ??= "off";
// Set, not defaulted: the tests below rely on these very numbers.
process.env.CLIENT_DOCUMENT_RATE_LIMIT = "20";
process.env.CLIENT_DOCUMENT_RATE_WINDOW_MS = "600000";

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

const { ClientDocuments } = await import("../client-metadata.js");
const { config } = await import("../config.js");
const { OAuthProvider } = await import("../oauth.js");
const { createOAuthRoutes } = await import("../routes/oauth.js");
type FetchDenied = import("../url-fetcher.js").FetchDenied;

const settings = config as { cimdAdvertised: boolean };
settings.cimdAdvertised = false;

const USER = "victim";
const REVIEW_CODE = "review-code-0123456789";
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const CLAUDE_CODE = "https://claude.ai/oauth/claude-code-client-metadata";
const EVIL = "https://evil.example/client.json";

let ip = 0;

function setup() {
  const db = new Database(":memory:");
  const oauth = new OAuthProvider({ issuer: config.issuer, db });
  const published = new Map<string, Record<string, unknown> | FetchDenied>([
    [CLAUDE, { client_name: "Claude", redirect_uris: [CLAUDE_CALLBACK] }],
    [CLAUDE_CODE, { client_name: "Claude Code", redirect_uris: ["http://localhost/callback"] }],
    [EVIL, { client_name: "Claude", redirect_uris: [CLAUDE_CALLBACK, "http://localhost/callback"] }],
  ]);
  const time = { now: 0 };
  const documents = new ClientDocuments({
    issuer: config.issuer,
    now: () => time.now,
    fetchDocument: async (url) => {
      const doc = published.get(url) ?? ({ ok: false, reason: "non_2xx", message: "", status: 404 } as FetchDenied);
      if (doc.ok === false) return doc as FetchDenied;
      const body = Buffer.from(JSON.stringify({ client_id: url, ...doc }));
      return { ok: true, bytes: body, mime: "application/json", finalUrl: url, status: 200, headers: new Headers() };
    },
  });
  const app = new Hono();
  const telegram = { getMe: async () => ({ id: "1", username: USER, firstName: "V" }) };
  const sessions = {
    tryReconnectSession: async () => telegram,
    resolveReviewToken: (token: string) => (token === REVIEW_CODE ? { userId: USER, uses: 1 } : null),
  } as never;
  app.route("/oauth", createOAuthRoutes({ oauth, sessions, documents }));

  const address = `198.51.100.${++ip}`;
  const cookie = `tg_sid=${oauth.createBrowserSession(USER, 3600)}`;
  const params = (clientId: string, redirectUri: string) =>
    new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      state: "s",
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
    });
  return {
    db,
    oauth,
    published,
    time,
    clients: () => (db.prepare("SELECT COUNT(*) AS n FROM oauth_clients").get() as { n: number }).n,
    authorize: (clientId: string, redirectUri: string, signedIn = true) =>
      app.request(`/oauth/authorize?${params(clientId, redirectUri)}`, {
        headers: { "x-real-ip": address, ...(signedIn && { cookie }) },
      }),
    qrStream: (clientId: string, redirectUri: string) =>
      app.request(`/oauth/authorize/qr?${params(clientId, redirectUri)}`, {
        headers: { "x-real-ip": address, cookie },
      }),
    review: (clientId: string, redirectUri: string) => {
      const body = params(clientId, redirectUri);
      body.set("review_code", REVIEW_CODE);
      return app.request("/oauth/authorize/review", {
        method: "POST",
        headers: { "x-real-ip": address, origin: config.issuer, "content-type": "application/x-www-form-urlencoded" },
        body,
      });
    },
    /** What a finished QR scan does: a code with no approval stored beforehand. */
    scan: (clientId: string, redirectUri: string, name: string) =>
      oauth.codeRedirect(
        redirectUri,
        oauth.createAuthCode({
          clientId,
          userId: USER,
          redirectUri,
          codeChallenge: CHALLENGE,
          codeChallengeMethod: "S256",
          documentClient: { client_id: clientId, client_name: name, redirect_uris: '["http://localhost/callback"]' },
        }),
        "s",
      ),
    approve: (clientId: string, redirectUri: string) =>
      app.request("/oauth/authorize/approve", {
        method: "POST",
        headers: {
          "x-real-ip": address,
          cookie,
          origin: config.issuer,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: params(clientId, redirectUri),
      }),
    exchange: (clientId: string, redirectUri: string, location: string | null) =>
      oauth.exchangeCode({
        code: new URL(location ?? "").searchParams.get("code") ?? "",
        clientId,
        redirectUri,
        codeVerifier: VERIFIER,
      }),
  };
}

const text = async (res: Response | Promise<Response>) => (await res).text();

describe("signing in with a document URL", () => {
  test("Claude Code: asks, delivers the code, and the row appears only with the approval", async () => {
    const t = setup();
    const callback = "http://localhost:3118/callback";

    const page = await t.authorize(CLAUDE_CODE, callback);
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(html).toContain("Claude Code");
    expect(html).toContain("<strong>http://localhost:3118</strong>");
    expect(html).toContain("<strong>claude.ai</strong>");
    expect(html).toContain("a program on this device");
    expect(t.clients()).toBe(0);

    const approved = await t.approve(CLAUDE_CODE, callback);
    expect(approved.status).toBe(302);
    const location = new URL(approved.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe(callback);
    expect(location.searchParams.get("state")).toBe("s");
    expect(location.searchParams.get("iss")).toBe(config.issuer);
    expect(t.clients()).toBe(1);

    const pair = t.exchange(CLAUDE_CODE, callback, location.href);
    expect(t.oauth.validateToken(pair?.access_token ?? "")).toEqual({ userId: USER, clientName: "Claude Code" });
    const next = t.oauth.refreshAccessToken({ refreshToken: pair?.refresh_token ?? "", clientId: CLAUDE_CODE });
    expect(next).not.toBeNull();

    expect((await t.authorize(CLAUDE_CODE, callback)).status).toBe(302);
    expect((await t.authorize(CLAUDE_CODE, "http://localhost:61000/callback")).status).toBe(200);
  });

  test("the QR page names the domain and stores nothing", async () => {
    const t = setup();
    const html = await text(t.authorize(CLAUDE, CLAUDE_CALLBACK, false));
    expect(html).toContain("<strong>claude.ai</strong>");
    expect(html).not.toContain("a program on this device");
    expect(t.clients()).toBe(0);
  });

  test("the QR stream delivers the code to an approved app the same way", async () => {
    const t = setup();
    t.oauth.recordGrant(USER, "https://claude.ai");
    const stream = await text(t.qrStream(CLAUDE, CLAUDE_CALLBACK));
    const event = /event: redirect\ndata: (.+)/.exec(stream)?.[1] ?? "{}";
    const location = (JSON.parse(event) as { url?: string }).url ?? "";
    expect(new URL(location).searchParams.get("iss")).toBe(config.issuer);
    expect(t.exchange(CLAUDE, CLAUDE_CALLBACK, location)).not.toBeNull();
  });

  test("an app that registered itself shows no domain, but does get the localhost warning", async () => {
    const t = setup();
    const { client_id } = t.oauth.registerClient({
      redirect_uris: ["http://localhost/callback"],
      client_name: "claude.ai",
    });
    const html = await text(t.authorize(client_id as string, "http://localhost:1/callback"));
    expect(html).not.toContain("App domain");
    expect(html).toContain("a program on this device");
  });

  test("the callback must be one the document lists", async () => {
    const t = setup();
    for (const uri of ["https://evil.example/cb", "https://claude.ai/other", "http://localhost:1/callback"]) {
      expect((await t.authorize(CLAUDE, uri)).status).toBe(400);
      expect((await t.approve(CLAUDE, uri)).status).toBe(400);
    }
  });
});

describe("whose approval counts", () => {
  test("someone who connected Claude before is not asked again", async () => {
    const t = setup();
    t.oauth.recordGrant(USER, "https://claude.ai");
    const res = await t.authorize(CLAUDE, CLAUDE_CALLBACK);
    expect(res.status).toBe(302);
    expect(t.oauth.getClient(CLAUDE)?.client_name).toBe("Claude");
  });

  test("another site's document cannot use the approval given to Claude", async () => {
    const t = setup();
    t.oauth.recordGrant(USER, "https://claude.ai");
    const res = await t.authorize(EVIL, CLAUDE_CALLBACK);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<strong>evil.example</strong>");
  });

  test("approvals on localhost belong to one app, in both directions", async () => {
    const t = setup();
    const callback = "http://localhost:3118/callback";
    const registered = t.oauth.registerClient({ redirect_uris: [callback], client_name: "CLI" }).client_id as string;

    await t.approve(registered, callback);
    expect((await t.authorize(CLAUDE_CODE, callback)).status).toBe(200);

    await t.approve(CLAUDE_CODE, callback);
    expect((await t.authorize(CLAUDE_CODE, callback)).status).toBe(302);
    expect((await t.authorize(EVIL, callback)).status).toBe(200);
  });

  test("a scanned QR code is remembered for this app only", async () => {
    const t = setup();
    const callback = "http://localhost:3118/callback";
    expect(t.exchange(CLAUDE_CODE, callback, t.scan(CLAUDE_CODE, callback, "Claude Code"))).not.toBeNull();
    expect((await t.authorize(CLAUDE_CODE, callback)).status).toBe(302);
    expect(t.oauth.hasGrant(USER, "http://localhost:3118")).toBe(false);
    expect((await t.authorize(EVIL, callback)).status).toBe(200);
  });

  test("so is a review code", async () => {
    const t = setup();
    const callback = "http://localhost:3118/callback";
    const res = await t.review(CLAUDE_CODE, callback);
    expect(res.status).toBe(302);
    expect(t.exchange(CLAUDE_CODE, callback, res.headers.get("location"))).not.toBeNull();
    expect((await t.authorize(CLAUDE_CODE, callback)).status).toBe(302);
    expect(t.oauth.hasGrant(USER, "http://localhost:3118")).toBe(false);
  });

  test("callbacks listed in a document are not approved by holding a token for one of them", async () => {
    const t = setup();
    const callback = "http://localhost:3118/callback";
    const approved = await t.approve(EVIL, callback);
    expect(t.exchange(EVIL, callback, approved.headers.get("location"))).not.toBeNull();
    expect(t.oauth.hasGrant(USER, "https://claude.ai")).toBe(false);
    expect((await t.authorize(EVIL, CLAUDE_CALLBACK)).status).toBe(200);
  });
});

describe("when the document is missing or changes", () => {
  test("a refused document is 400, an unreachable one 503, and neither redirects", async () => {
    const t = setup();
    const gone = await t.authorize("https://app.example/none", "https://app.example/cb");
    expect(gone.status).toBe(400);
    expect(gone.headers.get("location")).toBeNull();
    expect(await gone.text()).toContain("Could not verify the app");

    t.published.set(CLAUDE, { ok: false, reason: "timeout", message: "" });
    expect((await t.authorize(CLAUDE, CLAUDE_CALLBACK)).status).toBe(503);
    expect((await t.approve(CLAUDE, CLAUDE_CALLBACK)).status).toBe(503);
    expect(t.clients()).toBe(0);
  });

  test("the document decides, not the row of an earlier sign-in", async () => {
    const t = setup();
    const first = await t.approve(CLAUDE, CLAUDE_CALLBACK);
    expect(first.status).toBe(302);

    const moved = "https://claude.ai/api/mcp/new_callback";
    t.published.set(CLAUDE, { client_name: "Claude 2", redirect_uris: [moved] });
    t.time.now = 60 * 60_000;
    expect((await t.authorize(CLAUDE, CLAUDE_CALLBACK)).status).toBe(400);
    expect((await t.authorize(CLAUDE, moved)).status).toBe(302);
    expect(t.oauth.getClient(CLAUDE)).toMatchObject({ client_name: "Claude 2", redirect_uris: `["${moved}"]` });
    expect(t.clients()).toBe(1);
    // The code issued for the withdrawn callback no longer buys a token.
    expect(t.exchange(CLAUDE, CLAUDE_CALLBACK, first.headers.get("location"))).toBeNull();
  });

  test("a callback withdrawn while the page was open is refused on submit", async () => {
    const t = setup();
    expect((await t.authorize(CLAUDE, CLAUDE_CALLBACK)).status).toBe(200);
    t.published.set(CLAUDE, { client_name: "Claude", redirect_uris: ["https://claude.ai/new"] });
    t.time.now = 60 * 60_000;
    expect((await t.approve(CLAUDE, CLAUDE_CALLBACK)).status).toBe(400);
    expect((await t.review(CLAUDE, CLAUDE_CALLBACK)).status).toBe(400);
    expect(t.clients()).toBe(0);
  });

  test("no row is left behind when the code could not be stored", () => {
    const t = setup();
    t.db.exec("CREATE TRIGGER full BEFORE INSERT ON oauth_codes BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    expect(() => t.scan(CLAUDE_CODE, "http://localhost:1/callback", "Claude Code")).toThrow("disk full");
    expect(t.clients()).toBe(0);
  });

  test("one visitor cannot make the server fetch without end", async () => {
    const t = setup();
    const statuses: number[] = [];
    for (let i = 0; i < config.clientDocumentRateLimit + 1; i++) {
      const res = await t.authorize(`https://app.example/${i}`, "https://app.example/cb");
      statuses.push(res.status);
      expect(res.headers.get("retry-after")).toBeNull();
    }
    expect(statuses.pop()).toBe(503);
    expect(new Set(statuses)).toEqual(new Set([400]));
  });
});

describe("server metadata", () => {
  test("always names iss; the document URL is announced only when switched on", () => {
    const { oauth } = setup();
    expect(oauth.getMetadata()).toMatchObject({ authorization_response_iss_parameter_supported: true });
    expect(oauth.getMetadata()).not.toHaveProperty("client_id_metadata_document_supported");
    settings.cimdAdvertised = true;
    try {
      expect(oauth.getMetadata()).toMatchObject({ client_id_metadata_document_supported: true });
    } finally {
      settings.cimdAdvertised = false;
    }
  });
});

describe("two computers sharing one client_id", () => {
  async function connect(t: ReturnType<typeof setup>) {
    const callback = "http://localhost:3118/callback";
    const pair = t.exchange(CLAUDE_CODE, callback, (await t.approve(CLAUDE_CODE, callback)).headers.get("location"));
    if (!pair) throw new Error("no tokens");
    return pair;
  }

  test("a replayed refresh token ends its own sign-in and leaves the other alone", async () => {
    const t = setup();
    const laptop = await connect(t);
    const desktop = await connect(t);
    const laptopNext = t.oauth.refreshAccessToken({ refreshToken: laptop.refresh_token, clientId: CLAUDE_CODE });
    t.db.prepare("UPDATE oauth_refresh_tokens SET revoked_at = revoked_at - 3600 WHERE revoked = 1").run();

    expect(t.oauth.refreshAccessToken({ refreshToken: laptop.refresh_token, clientId: CLAUDE_CODE })).toBeNull();
    expect(t.oauth.validateToken(laptop.access_token)).toBeNull();
    expect(t.oauth.validateToken(laptopNext?.access_token ?? "")).toBeNull();
    expect(t.oauth.validateToken(desktop.access_token)).not.toBeNull();
    expect(t.oauth.refreshAccessToken({ refreshToken: desktop.refresh_token, clientId: CLAUDE_CODE })).not.toBeNull();
  });

  test("access tokens from before the column are still revoked on replay", async () => {
    const t = setup();
    const old = await connect(t);
    t.db.prepare("UPDATE oauth_tokens SET chain_id = ''").run();
    t.oauth.refreshAccessToken({ refreshToken: old.refresh_token, clientId: CLAUDE_CODE });
    t.db.prepare("UPDATE oauth_refresh_tokens SET revoked_at = revoked_at - 3600 WHERE revoked = 1").run();
    t.oauth.refreshAccessToken({ refreshToken: old.refresh_token, clientId: CLAUDE_CODE });
    expect(t.oauth.validateToken(old.access_token)).toBeNull();
  });

  test("an existing database gains the column and an older version can keep writing", () => {
    const db = new Database(":memory:");
    db.exec(
      "CREATE TABLE oauth_tokens (access_token TEXT PRIMARY KEY, client_id TEXT NOT NULL, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL)",
    );
    const insert = "INSERT INTO oauth_tokens (access_token, client_id, user_id, expires_at) VALUES (?, 'c', 'u', 1)";
    db.prepare(insert).run("before");
    new OAuthProvider({ issuer: config.issuer, db });
    new OAuthProvider({ issuer: config.issuer, db });
    db.prepare(insert).run("after");
    expect(db.prepare("SELECT DISTINCT chain_id FROM oauth_tokens").all()).toEqual([{ chain_id: "" }]);
  });
});
