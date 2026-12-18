/**
 * Admin user-lifecycle API (v2.42.0): GET /api/users, GET /api/integrity,
 * DELETE /api/users/:id.
 *
 * Covers the contract the dead-user audit relies on:
 *   - /users enriches every user_sessions row with usage activity + token state
 *   - /integrity flags plaintext leftovers, expired-token garbage and orphan rows
 *   - DELETE mirrors the OAuth-revoke path: logOut + purge + revokeAllUserTokens
 *   - all three are ADMIN_TOKEN-gated
 *
 * Env-before-import pattern (see session-manager-encryption.test.ts): config and
 * crypto resolve env at module load, so set everything before the first import.
 */
process.env.ISSUER ??= "https://test.example.com";
process.env.TELEGRAM_API_ID ??= "12345";
process.env.TELEGRAM_API_HASH ??= "test-hash";
process.env.ADMIN_TOKEN = "admin-users-api-test-token";
process.env.SESSION_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
// Short connect deadline: every Telegram double here answers at once, except the hung teardown.
process.env.TELEGRAM_CONNECT_TIMEOUT_MS = "300";

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, it } from "node:test";
import type { TelegramService } from "@overpod/mcp-telegram/service";
import type { SessionManager as SessionManagerType } from "../session-manager.js";

const { SessionManager } = (await import("../session-manager.js")) as {
  SessionManager: typeof SessionManagerType;
};
const { OAuthProvider } = await import("../oauth.js");
const { UsageTracker } = await import("../usage.js");
const { createAdminRoutes } = await import("../routes/admin.js");
const { listUsers, checkIntegrity } = await import("../admin-inspect.js");
const { decryptSecret, hashToken } = await import("../crypto.js");
const { accountBinding } = await import("../media-access.js");
const { config } = await import("../config.js");

class StubTelegramService {
  private connected = false;
  private sessionString: string | undefined;
  loggedOut = false;
  async connect(): Promise<boolean> {
    this.connected = true;
    return true;
  }
  isConnected(): boolean {
    return this.connected;
  }
  async ensureConnected(): Promise<boolean> {
    this.connected = true;
    return true;
  }
  async disconnect(): Promise<void> {
    this.connected = false;
  }
  async logOut(): Promise<boolean> {
    this.loggedOut = true;
    return true;
  }
  setSessionString(s: string): void {
    this.sessionString = s;
  }
  getSessionString(): string | undefined {
    return this.sessionString;
  }
}

const ADMIN_HEADER = { Authorization: `Bearer ${process.env.ADMIN_TOKEN}` };

function makeFixture(path = ":memory:") {
  const sessions = new SessionManager(path, () => new StubTelegramService() as unknown as TelegramService);
  const db = sessions.getDb();
  const oauth = new OAuthProvider({ issuer: "https://test.example.com", db });
  const usage = new UsageTracker(db);
  const app = createAdminRoutes({ oauth, sessions, usage });
  return { sessions, db, oauth, usage, app };
}

const FUTURE_SEC = Math.floor(Date.now() / 1000) + 3600;
const PAST_SEC = Math.floor(Date.now() / 1000) - 3600;

describe("listUsers", () => {
  it("enriches users with usage, token and account state", () => {
    const { sessions, db, usage } = makeFixture();
    sessions.saveSessionString("alex", "session-a");
    sessions.saveSessionString("ghost", "session-g");
    sessions.addAccount("alex", "lizzy-tg-id", "session-l", "Lizzy");
    usage.logToolCall("alex", "telegram-list-chats", "Claude");
    usage.logToolCall("alex", "telegram-get-unread", "Claude");
    db.prepare("INSERT INTO oauth_tokens (access_token, client_id, user_id, expires_at) VALUES (?, ?, ?, ?)").run(
      hashToken("at-1"),
      "client-1",
      "alex",
      FUTURE_SEC,
    );
    db.prepare(
      "INSERT INTO oauth_refresh_tokens (refresh_token, client_id, user_id, expires_at) VALUES (?, ?, ?, ?)",
    ).run(hashToken("rt-1"), "client-1", "alex", 0); // eternal scheme

    const users = listUsers(db);
    assert.equal(users.length, 2);

    const alex = users.find((u) => u.userId === "alex");
    assert.ok(alex);
    assert.equal(alex.sessionEncrypted, true);
    assert.equal(alex.secondaryAccounts, 1);
    assert.equal(alex.activeAccessTokens, 1);
    assert.equal(alex.activeRefreshTokens, 1);
    assert.equal(alex.totalCalls, 2);
    assert.deepEqual(alex.clients, ["Claude"]);
    assert.equal(alex.inactiveDays, 0);

    const ghost = users.find((u) => u.userId === "ghost");
    assert.ok(ghost);
    assert.equal(ghost.totalCalls, 0);
    assert.equal(ghost.lastSeen, null);
    assert.equal(ghost.inactiveDays, null, "never-active user has no inactiveDays — judge by createdAt");
  });

  it("does not count expired or revoked tokens as active", () => {
    const { sessions, db } = makeFixture();
    sessions.saveSessionString("alex", "session-a");
    db.prepare("INSERT INTO oauth_tokens (access_token, client_id, user_id, expires_at) VALUES (?, ?, ?, ?)").run(
      hashToken("at-expired"),
      "client-1",
      "alex",
      PAST_SEC,
    );
    db.prepare(
      "INSERT INTO oauth_refresh_tokens (refresh_token, client_id, user_id, expires_at, revoked) VALUES (?, ?, ?, ?, 1)",
    ).run(hashToken("rt-revoked"), "client-1", "alex", 0);

    const [alex] = listUsers(db);
    assert.equal(alex.activeAccessTokens, 0);
    assert.equal(alex.activeRefreshTokens, 0);
  });
});

describe("checkIntegrity", () => {
  it("reports a clean db as clean", () => {
    const { sessions, db, usage } = makeFixture();
    sessions.saveSessionString("alex", "session-a");
    usage.logToolCall("alex", "telegram-status", "Claude");

    const report = checkIntegrity(db);
    assert.deepEqual(report.plaintextSessions, []);
    assert.deepEqual(report.plaintextSecondarySessions, []);
    assert.equal(report.plaintextAccessTokens, 0);
    assert.equal(report.plaintextRefreshTokens, 0);
    assert.deepEqual(report.orphanSecondaryAccounts, []);
    assert.deepEqual(report.usageUsersWithoutSession, []);
    assert.equal(report.tableCounts.user_sessions, 1);
    assert.equal(report.tableCounts.usage_log, 1);
  });

  it("flags plaintext leftovers, expired garbage and orphan rows", () => {
    const { sessions, db, usage } = makeFixture();
    sessions.saveSessionString("alex", "session-a");
    // Legacy plaintext rows written behind the encryption helpers' back.
    db.prepare("INSERT INTO user_sessions (user_id, session_string) VALUES ('legacy', 'PLAINTEXT==')").run();
    db.prepare(
      "INSERT INTO telegram_accounts (owner_user_id, telegram_user_id, session_string) VALUES ('gone-owner', 'tg-9', 'PLAINTEXT2==')",
    ).run();
    db.prepare("INSERT INTO oauth_tokens (access_token, client_id, user_id, expires_at) VALUES (?, ?, ?, ?)").run(
      "raw-plaintext-token",
      "client-1",
      "tokens-only-user",
      PAST_SEC,
    );
    db.prepare("INSERT INTO active_account (owner_user_id, account_id) VALUES ('gone-owner', 1)").run();
    usage.logToolCall("disconnected-user", "telegram-status", "ChatGPT");

    const report = checkIntegrity(db);
    assert.deepEqual(report.plaintextSessions, ["legacy"]);
    assert.equal(report.plaintextSecondarySessions.length, 1);
    assert.equal(report.plaintextAccessTokens, 1);
    assert.equal(report.expiredAccessTokens, 1);
    assert.deepEqual(
      report.orphanSecondaryAccounts.map((o) => o.ownerUserId),
      ["gone-owner"],
    );
    assert.deepEqual(report.orphanActiveAccountRows, ["gone-owner"]);
    assert.deepEqual(report.usageUsersWithoutSession, ["disconnected-user"]);
    // Expired token user must NOT appear in tokenUsersWithoutSession (only live tokens matter).
    assert.deepEqual(report.tokenUsersWithoutSession, []);
  });
});

describe("admin routes auth + wiring", () => {
  it("rejects /users, /integrity and DELETE without admin token", async () => {
    const { app } = makeFixture();
    for (const [path, method] of [
      ["/users", "GET"],
      ["/integrity", "GET"],
      ["/users/alex", "DELETE"],
    ] as const) {
      const res = await app.request(path, { method });
      assert.equal(res.status, 401, `${method} ${path} must be admin-gated`);
    }
  });

  it("reads a live WAL database off-thread and refreshes subsequent requests", async () => {
    const dir = mkdtempSync(`${tmpdir()}/admin-users-`);
    const { app, sessions, db, usage } = makeFixture(`${dir}/cloud.db`);
    try {
      sessions.saveSessionString("alex", "session-a");
      const read = async () => {
        const res = await app.request("/users", { headers: ADMIN_HEADER });
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { total: 1, users: listUsers(db) });
      };
      await Promise.all([read(), read()]);
      usage.logToolCall("alex", "telegram-status", "Claude");
      await read();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("GET /users returns enriched list", async () => {
    const { app, sessions, usage } = makeFixture();
    sessions.saveSessionString("alex", "session-a");
    usage.logToolCall("alex", "telegram-status", "Claude");

    const res = await app.request("/users", { headers: ADMIN_HEADER });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { total: number; users: { userId: string; totalCalls: number }[] };
    assert.equal(body.total, 1);
    assert.equal(body.users[0].userId, "alex");
    assert.equal(body.users[0].totalCalls, 1);
  });

  it("DELETE /users/:id destroys session and revokes tokens; 404 for unknown", async () => {
    const { app, sessions, db } = makeFixture();
    sessions.saveSessionString("dead-user", "session-d");
    db.prepare("INSERT INTO oauth_tokens (access_token, client_id, user_id, expires_at) VALUES (?, ?, ?, ?)").run(
      hashToken("at-dead"),
      "client-1",
      "dead-user",
      FUTURE_SEC,
    );
    db.prepare(
      "INSERT INTO oauth_refresh_tokens (refresh_token, client_id, user_id, expires_at) VALUES (?, ?, ?, ?)",
    ).run(hashToken("rt-dead"), "client-1", "dead-user", 0);

    const res = await app.request("/users/dead-user", { method: "DELETE", headers: ADMIN_HEADER });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; loggedOut: boolean; revokedTokens: number };
    assert.equal(body.ok, true);
    assert.equal(
      body.loggedOut,
      true,
      "non-pooled (dead) user must be warmed up so Telegram logOut actually revokes the auth key",
    );
    assert.equal(body.revokedTokens, 2);

    assert.equal(db.prepare("SELECT 1 FROM user_sessions WHERE user_id = 'dead-user'").get(), null);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM oauth_tokens").get() as { n: number }).n, 0, "no tokens left");
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS n FROM oauth_refresh_tokens").get() as { n: number }).n,
      0,
      "no refresh tokens left",
    );

    const second = await app.request("/users/dead-user", { method: "DELETE", headers: ADMIN_HEADER });
    assert.equal(second.status, 404, "second delete finds nothing");
  });
});

/**
 * Security audit 2026-11-02: an ordinary OAuth token was enough to call import-session,
 * so any token holder (a directory reviewer on the shared demo account included) could
 * replace the stored session behind it. A malformed body answered 500.
 */
describe("POST /import-session", () => {
  const post = (app: ReturnType<typeof makeFixture>["app"], headers: Record<string, string>, body: string) =>
    app.request("/import-session", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body,
    });
  const stored = (db: ReturnType<typeof makeFixture>["db"], userId: string) =>
    db.prepare("SELECT session_string, telegram_id FROM user_sessions WHERE user_id = ?").get(userId) as
      | { session_string: string; telegram_id: string | null }
      | undefined;
  /** A GramJS StringSession: "1" + base64(dc id, address length + address, port, 256-byte key). */
  const gramjs = (keyByte: number, address = "149.154.167.50") => {
    const addr = Buffer.from(address);
    const head = Buffer.alloc(3);
    head.writeUInt8(2, 0);
    head.writeInt16BE(addr.length, 1);
    const port = Buffer.alloc(2);
    port.writeUInt16BE(443, 0);
    return `1${Buffer.concat([head, addr, port, Buffer.alloc(256, keyByte)]).toString("base64")}`;
  };
  const DEMO = gramjs(1);
  const NEW = gramjs(2);

  it("refuses an OAuth token: only the admin token may replace a stored session", async () => {
    const { sessions, db, oauth, app } = makeFixture();
    sessions.saveSessionString("demo", "demo-session", "777");
    const before = stored(db, "demo")?.session_string;
    db.prepare("INSERT INTO oauth_tokens (access_token, client_id, user_id, expires_at) VALUES (?, ?, ?, ?)").run(
      hashToken("reviewer-token"),
      "client-1",
      "demo",
      FUTURE_SEC,
    );
    assert.equal(oauth.validateToken("reviewer-token")?.userId, "demo", "the token itself is valid");

    const res = await post(
      app,
      { Authorization: "Bearer reviewer-token" },
      JSON.stringify({ sessionString: "attacker-session" }),
    );

    assert.equal(res.status, 401);
    assert.equal(stored(db, "demo")?.session_string, before, "the stored session is untouched");
  });

  it("admin import works and marks the owner unknown until the next QR login", async () => {
    const { sessions, db, app } = makeFixture();
    sessions.saveSessionString("demo", "demo-session", "777");

    const res = await post(app, ADMIN_HEADER, JSON.stringify({ userId: "demo", sessionString: NEW }));

    assert.equal(res.status, 200);
    assert.equal(stored(db, "demo")?.telegram_id, null);
  });

  /** SessionManager whose Telegram doubles are recorded, plus the admin app over it. */
  function recorded(make: (c: StubTelegramService, n: number) => void = () => {}) {
    const clients: StubTelegramService[] = [];
    const sessions = new SessionManager(":memory:", () => {
      const c = new StubTelegramService();
      clients.push(c);
      make(c, clients.length);
      return c as unknown as TelegramService;
    });
    const app = createAdminRoutes({
      oauth: new OAuthProvider({ issuer: "https://test.example.com", db: sessions.getDb() }),
      sessions,
      usage: new UsageTracker(sessions.getDb()),
    });
    return { clients, sessions, app };
  }

  // 13.12.2026: the pooled client of the previous session kept serving until a restart.
  it("applies at once: the next request runs on the imported session", async () => {
    const { sessions, app } = recorded();
    sessions.saveSessionString("demo", "demo-session", "777");
    const before = (await sessions.getOrCreateSession("demo")) as unknown as StubTelegramService;

    const res = await post(app, ADMIN_HEADER, JSON.stringify({ userId: "demo", sessionString: NEW }));
    assert.equal(res.status, 200);
    assert.equal(sessions.getSession("demo"), undefined, "the previous client left the pool");

    const after = (await sessions.getOrCreateSession("demo")) as unknown as StubTelegramService;
    assert.notEqual(after, before);
    assert.equal(after.getSessionString(), NEW);
    assert.equal(before.isConnected(), false, "the previous client is disconnected");
    assert.equal(before.loggedOut, false, "an import does not log the previous key out");
  });

  it("the import itself opens no Telegram connection", async () => {
    const { clients, sessions, app } = recorded();
    sessions.saveSessionString("demo", "demo-session", "777");
    await sessions.getOrCreateSession("demo");
    await post(app, ADMIN_HEADER, JSON.stringify({ userId: "demo", sessionString: NEW }));
    assert.equal(clients.length, 1, "no client built for the import");
  });

  it("importing a different session voids media links bound to the previous one", async () => {
    const { sessions, app } = makeFixture();
    // Owner already unknown (an earlier import): only the attachment ID can tell them apart.
    await post(app, ADMIN_HEADER, JSON.stringify({ userId: "demo", sessionString: gramjs(3) }));
    const attachment = sessions.getAccountAttachmentId("demo", 0) ?? undefined;
    const binding = accountBinding(sessions, "demo", 0, attachment);
    assert.equal(binding.canRead(), true);

    await post(app, ADMIN_HEADER, JSON.stringify({ userId: "demo", sessionString: gramjs(4) }));
    assert.equal(binding.canRead(), false, "a link of the previous session must not reach the new one");

    // Re-importing the same string is not a new attachment.
    const same = accountBinding(sessions, "demo", 0, sessions.getAccountAttachmentId("demo", 0) ?? undefined);
    await post(app, ADMIN_HEADER, JSON.stringify({ userId: "demo", sessionString: gramjs(4) }));
    assert.equal(same.canRead(), true);
  });

  it("refuses a secondary-account pool key", async () => {
    const { sessions, db, app } = makeFixture();
    sessions.saveSessionString("alice", "alice-session", "1");
    const res = await post(app, ADMIN_HEADER, JSON.stringify({ userId: "alice#1", sessionString: "other" }));
    assert.equal(res.status, 400);
    assert.ok(!stored(db, "alice#1"), "nothing stored under the secondary key");
    await assert.rejects(sessions.importSession("alice#1", "other"));
  });

  it("re-importing the string the live client uses keeps that client, never a second one", async () => {
    const { clients, sessions, app } = recorded();
    sessions.saveSessionString("demo", DEMO, "777");
    const live = await sessions.getOrCreateSession("demo");
    await post(app, ADMIN_HEADER, JSON.stringify({ userId: "demo", sessionString: DEMO }));
    assert.equal(sessions.getSession("demo"), live);
    assert.equal(clients.length, 1);
  });

  it("the next client on a key waits for the replaced client on it to finish closing", async () => {
    const events: string[] = [];
    let release = () => {};
    const { sessions } = recorded((c, n) => {
      const connect = c.connect.bind(c);
      c.connect = async () => {
        events.push(`connect:${c.getSessionString()}`);
        return connect();
      };
      c.disconnect = async () => {
        // The first client on A is slow to close.
        if (n === 1) await new Promise<void>((r) => (release = r));
        events.push(`closed:${c.getSessionString()}`);
      };
    });
    sessions.saveSessionString("demo", "session-A", "777");
    await sessions.getOrCreateSession("demo");
    await sessions.importSession("demo", "session-B");
    await sessions.getOrCreateSession("demo");
    await sessions.importSession("demo", "session-A");
    const next = sessions.getOrCreateSession("demo");
    await new Promise((r) => setTimeout(r, 20));
    release();
    await next;
    // Never two live clients on one key: A reconnects only after the first A closed.
    assert.deepEqual(
      events.filter((e) => e.endsWith("session-A")),
      ["connect:session-A", "closed:session-A", "connect:session-A"],
    );
  });

  it("with no connect deadline configured (0) the next client still waits for the closing one", async () => {
    const saved = config.telegramConnectTimeoutMs;
    config.telegramConnectTimeoutMs = 0;
    try {
      const events: string[] = [];
      let release = () => {};
      const { sessions } = recorded((c, n) => {
        const connect = c.connect.bind(c);
        c.connect = async () => {
          events.push(`connect:${c.getSessionString()}`);
          return connect();
        };
        c.disconnect = async () => {
          if (n === 1) await new Promise<void>((r) => (release = r));
          events.push(`closed:${c.getSessionString()}`);
        };
      });
      sessions.saveSessionString("demo", "session-A", "777");
      await sessions.getOrCreateSession("demo");
      await sessions.importSession("demo", "session-B");
      await sessions.getOrCreateSession("demo");
      await sessions.importSession("demo", "session-A");
      await new Promise((r) => setTimeout(r, 5));
      const next = sessions.getOrCreateSession("demo");
      await new Promise((r) => setTimeout(r, 20));
      release();
      await next;
      assert.deepEqual(
        events.filter((e) => e.endsWith("session-A")),
        ["connect:session-A", "closed:session-A", "connect:session-A"],
      );
    } finally {
      config.telegramConnectTimeoutMs = saved;
    }
  });

  it("a teardown that hangs past the deadline does not block the user for good", async () => {
    const { sessions } = recorded((c, n) => {
      if (n === 1) c.disconnect = () => new Promise<void>(() => {});
    });
    sessions.saveSessionString("demo", "session-A", "777");
    await sessions.getOrCreateSession("demo");
    await sessions.importSession("demo", "session-B");
    await sessions.importSession("demo", "session-A");
    const t0 = Date.now();
    const client = (await sessions.getOrCreateSession("demo")) as unknown as StubTelegramService;
    assert.equal(client.getSessionString(), "session-A");
    assert.ok(Date.now() - t0 >= 250, "it waited for the closing client up to the deadline");
  });

  it("an idle disconnect already under way is awaited when an import replaces that client", async () => {
    const events: string[] = [];
    let release = () => {};
    const { sessions } = recorded((c, n) => {
      const connect = c.connect.bind(c);
      c.connect = async () => {
        events.push(`connect:${c.getSessionString()}`);
        return connect();
      };
      if (n === 1) {
        // The first teardown is slow; a second disconnect() call returns at once.
        let first = true;
        c.disconnect = async () => {
          if (!first) return;
          first = false;
          await new Promise<void>((r) => (release = r));
          events.push(`closed:${c.getSessionString()}`);
        };
      }
    });
    sessions.saveSessionString("demo", "session-A", "777");
    await sessions.getOrCreateSession("demo");
    sessions.disconnectUser("demo");
    await new Promise((r) => setTimeout(r, 5));
    // A second idle disconnect (another MCP session closing) returns at once.
    sessions.disconnectUser("demo");
    await new Promise((r) => setTimeout(r, 5));
    await sessions.importSession("demo", "session-B");
    await sessions.getOrCreateSession("demo");
    await sessions.importSession("demo", "session-A");
    const next = sessions.getOrCreateSession("demo");
    await new Promise((r) => setTimeout(r, 20));
    release();
    await next;
    assert.deepEqual(
      events.filter((e) => e.endsWith("session-A")),
      ["connect:session-A", "closed:session-A", "connect:session-A"],
    );
  });

  it("waits for a closing client on the same key even when the session string differs", async () => {
    // GramJS StringSession: "1" + base64(dc id, address length + address, port, 256-byte key).
    const key = Buffer.alloc(256, 7);
    const stringFor = (address: string) => {
      const addr = Buffer.from(address);
      const head = Buffer.alloc(3);
      head.writeUInt8(2, 0);
      head.writeInt16BE(addr.length, 1);
      const port = Buffer.alloc(2);
      port.writeUInt16BE(443, 0);
      return `1${Buffer.concat([head, addr, port, key]).toString("base64")}`;
    };
    const first = stringFor("149.154.167.50");
    const sameKey = stringFor("149.154.167.51");
    const events: string[] = [];
    let release = () => {};
    const { sessions } = recorded((c, n) => {
      const connect = c.connect.bind(c);
      c.connect = async () => {
        events.push(`connect:${n}`);
        return connect();
      };
      if (n === 1)
        c.disconnect = async () => {
          await new Promise<void>((r) => (release = r));
          events.push("closed:1");
        };
    });
    sessions.saveSessionString("demo", first, "777");
    await sessions.getOrCreateSession("demo");
    await sessions.importSession("demo", sameKey);
    const next = sessions.getOrCreateSession("demo");
    await new Promise((r) => setTimeout(r, 20));
    release();
    await next;
    assert.deepEqual(events, ["connect:1", "closed:1", "connect:2"], "one key, one live client at a time");
  });

  it("a reconnect abandoned at its deadline is disconnected again before the key is reused", async () => {
    const events: string[] = [];
    let finishLate = () => {};
    const { clients, sessions } = recorded((c, n) => {
      const connect = c.connect.bind(c);
      c.connect = async () => {
        events.push(`connect:${n}`);
        return connect();
      };
      const disconnect = c.disconnect.bind(c);
      c.disconnect = async () => {
        events.push(`closed:${n}`);
        return disconnect();
      };
      (c as unknown as { markUnhealthy: (r: string) => void }).markUnhealthy = () => {};
      if (n === 1) {
        // Its reconnect hangs past the deadline and only connects later.
        c.ensureConnected = () =>
          new Promise<boolean>((r) => {
            finishLate = () => {
              events.push("late-connected:1");
              void connect().then(() => r(true));
            };
          });
      }
    });
    sessions.saveSessionString("demo", "session-A", "777");
    await sessions.getOrCreateSession("demo");
    const first = clients[0] as StubTelegramService;
    await first.disconnect(); // idle socket: the next call reconnects
    await sessions.getOrCreateSession("demo"); // reconnect abandoned at the deadline
    await sessions.importSession("demo", "session-B");
    await sessions.getOrCreateSession("demo");
    await sessions.importSession("demo", "session-A");
    events.length = 0;
    const next = sessions.getOrCreateSession("demo");
    await new Promise((r) => setTimeout(r, 30));
    finishLate();
    await next;
    assert.deepEqual(
      events.filter((e) => e.endsWith(":1") || e === "connect:3"),
      ["late-connected:1", "closed:1", "connect:3"],
      "the late client on A is closed before another client connects on A",
    );
  });

  it("an earlier abandoned reconnect that lands late is closed too, even if a later one never ends", async () => {
    const events: string[] = [];
    let finishFirst = () => {};
    const { clients, sessions } = recorded((c, n) => {
      const connect = c.connect.bind(c);
      c.connect = async () => {
        events.push(`connect:${n}`);
        return connect();
      };
      const disconnect = c.disconnect.bind(c);
      c.disconnect = async () => {
        events.push(`closed:${n}`);
        return disconnect();
      };
      (c as unknown as { markUnhealthy: (r: string) => void }).markUnhealthy = () => {};
      if (n === 1) {
        let calls = 0;
        // Both reconnects hang past the deadline; only the first one ever connects.
        c.ensureConnected = () =>
          new Promise<boolean>((r) => {
            if (++calls === 1)
              finishFirst = () => {
                events.push("late-connected:1");
                void connect().then(() => r(true));
              };
          });
      }
    });
    sessions.saveSessionString("demo", "session-A", "777");
    await sessions.getOrCreateSession("demo");
    await (clients[0] as StubTelegramService).disconnect(); // idle socket: the next call reconnects
    await sessions.getOrCreateSession("demo"); // first reconnect abandoned at the deadline
    await sessions.getOrCreateSession("demo"); // second one too
    await sessions.importSession("demo", "session-B");
    events.length = 0;
    finishFirst();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(
      events.filter((e) => e.endsWith(":1")),
      ["late-connected:1", "closed:1"],
      "the late client is disconnected as soon as it lands",
    );
  });

  it("a hung teardown delays the next connect on its key once, not every time", async () => {
    const { sessions } = recorded((c, n) => {
      if (n === 1) c.disconnect = () => new Promise<void>(() => {});
    });
    sessions.saveSessionString("demo", "session-A", "777");
    await sessions.getOrCreateSession("demo");
    await sessions.importSession("demo", "session-B");
    await sessions.importSession("demo", "session-A");
    await sessions.getOrCreateSession("demo"); // waits up to the deadline
    // The client drops out of the pool (as after a failed reconnect) and is built again on
    // the same key, with no new replacement in between.
    (sessions as unknown as { sessions: Map<string, unknown> }).sessions.delete("demo");
    const t0 = Date.now();
    await sessions.getOrCreateSession("demo");
    assert.ok(Date.now() - t0 < 150, "the hung teardown no longer holds this key back");
  });

  it("a QR adoption after a queued import does not log the imported key out", async () => {
    const { clients, sessions } = recorded();
    sessions.saveSessionString("demo", "demo-session", "777");
    await sessions.getOrCreateSession("demo");
    // QR route: string stored without the lock; the import and a request run before the
    // adoption, so the pool holds a client on the imported (stored) key.
    sessions.saveSessionString("demo", "qr-session", "777");
    const imported = sessions.importSession("demo", "imported-session");
    const request = sessions.getOrCreateSession("demo");
    const qrClient = new StubTelegramService();
    qrClient.setSessionString("qr-session");
    await sessions.adoptSession("demo", qrClient as unknown as TelegramService);
    await imported;
    await request;
    await new Promise((r) => setTimeout(r, 20));

    const importedClient = clients.find((c) => c.getSessionString() === "imported-session");
    assert.ok(importedClient, "the request built a client on the imported key");
    assert.equal(importedClient.loggedOut, false, "the stored key must stay valid");
  });

  // Audit 13.12.2026: the import takes the live client out of the pool at once, so a
  // truncated string left the user with no working session.
  it("refuses a string that is not a full session, before touching anything", async () => {
    const { sessions, app } = recorded();
    sessions.saveSessionString("demo", DEMO, "777");
    const live = await sessions.getOrCreateSession("demo");
    // Damaged GramJS data of Telethon length (352 characters) parses with a made-up address.
    const telethonShaped = `1${Buffer.from(NEW.slice(1), "base64").subarray(0, 263).toString("base64")}`;
    assert.equal(telethonShaped.length, 353);
    for (const bad of ["new-session", NEW.slice(0, 200), NEW.slice(0, 40), telethonShaped]) {
      const res = await post(app, ADMIN_HEADER, JSON.stringify({ userId: "demo", sessionString: bad }));
      assert.equal(res.status, 400, bad.slice(0, 12));
    }
    assert.equal(sessions.getSession("demo"), live, "the live client stays");
    assert.equal(stored(sessions.getDb(), "demo")?.telegram_id, "777", "the stored session is untouched");
  });

  // Audit 13.12.2026: an import queued behind the user's lock ran after a QR login stored
  // meanwhile and overwrote it, leaving the pool on the QR key and the database on the import.
  it("an import that waited for the lock does not overwrite a login stored meanwhile", async () => {
    let finish = () => {};
    const { sessions, app } = recorded((c, n) => {
      if (n === 2) {
        const connect = c.connect.bind(c);
        c.connect = () =>
          new Promise((r) => {
            finish = () => void connect().then(r);
          });
      }
    });
    sessions.saveSessionString("demo", DEMO, "777");
    await sessions.getOrCreateSession("demo");
    (sessions as unknown as { sessions: Map<string, unknown> }).sessions.delete("demo");
    const slow = sessions.getOrCreateSession("demo"); // holds the lock while it connects
    await new Promise((r) => setTimeout(r, 5));
    const importing = post(app, ADMIN_HEADER, JSON.stringify({ userId: "demo", sessionString: NEW }));
    await new Promise((r) => setTimeout(r, 5));
    const qr = gramjs(5);
    sessions.saveSessionString("demo", qr, "777"); // QR login: stored without the lock
    finish();
    await slow;
    const res = await importing;
    assert.equal(res.status, 409);
    const row = stored(sessions.getDb(), "demo");
    assert.equal(row && decryptSecret(row.session_string), qr, "the later login stays stored");
  });

  it("answers 400, not 500, to a malformed body", async () => {
    const { app } = makeFixture();
    assert.equal((await post(app, ADMIN_HEADER, "{not json")).status, 400);
    assert.equal((await post(app, ADMIN_HEADER, JSON.stringify({ userId: "demo" }))).status, 400);
  });
});
