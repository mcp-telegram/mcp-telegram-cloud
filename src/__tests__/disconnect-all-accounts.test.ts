/**
 * Disconnecting ends the Telegram sessions of ALL the owner's accounts, and ending the primary
 * session in Telegram cuts off the secondary accounts too, even while one of them is in use.
 * Real MCP handler, OAuth route, dead-session cleanup and SessionManager; only Telegram is a stub.
 */
process.env.ISSUER ??= "https://disconnect-all-test.invalid";
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "stub";

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import type { TelegramService } from "@overpod/mcp-telegram/service";

const { handleMcpRequest, createDeadSessionHandler } = await import("../mcp-handler.js");
const { SESSION_REVOKED_MSG } = await import("../tool-registry.js");
const { SessionManager } = await import("../session-manager.js");
const { OAuthProvider } = await import("../oauth.js");
const { config } = await import("../config.js");
const { createOAuthRoutes } = await import("../routes/oauth.js");
const { telegramForAccount } = await import("../media-access.js");
const { hashToken } = await import("../crypto.js");

const dir = mkdtempSync(join(tmpdir(), "disconnect-all-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const REVOKED = "Session revoked. Run telegram-login to re-authenticate.";
const NETWORK = "Network error: TIMEOUT. Run telegram-status to retry connection.";
type Mode = "ok" | "revoked" | "network" | "hung";
type Result = { content: { type: "text"; text: string }[]; isError?: boolean };

const realNow = Date.now;
afterEach(() => {
  Date.now = realNow;
});
const later = (ms: number) => {
  const at = Date.now() + ms;
  Date.now = () => at;
};
const MINUTE = 60_000;
/** Encrypted, and there is no key in this process. */
const UNREADABLE = "v1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const settle = () => new Promise((r) => setTimeout(r, 30));

let users = 0;

function setup() {
  const user = `disconnect-${++users}`;
  const modes: Record<string, Mode> = {};
  const connects: string[] = [];
  const asked: string[] = [];
  const loggedOut: string[] = [];
  const disconnected: string[] = [];
  const done: string[] = [];
  /** Clients holding a connection, by session: Telegram allows one per key. */
  const live = new Map<string, Set<object>>();
  const overlaps: string[] = [];
  const gates: Record<string, Promise<unknown> | undefined> = {};
  let duringGetMe: (() => unknown) | undefined;
  let duringLogOut: (() => unknown) | undefined;

  class StubTelegram {
    connected = false;
    session = "";
    lastError = "";
    private mode() {
      return modes[this.session] ?? "ok";
    }
    async connect() {
      connects.push(this.session);
      const holders = live.get(this.session) ?? new Set();
      live.set(this.session, holders.add(this));
      if (holders.size > 1) overlaps.push(this.session);
      await gates[`connect ${this.session}`];
      if (this.mode() === "hung") await new Promise(() => {});
      this.connected = this.mode() === "ok" && this.session !== "";
      this.lastError = this.mode() === "ok" ? "" : this.mode() === "revoked" ? REVOKED : NETWORK;
      return this.connected;
    }
    isConnected() {
      return this.connected;
    }
    async ensureConnected() {
      return this.connected || this.connect();
    }
    async disconnect() {
      this.connected = false;
      await gates[`disconnect ${this.session}`];
      live.get(this.session)?.delete(this);
      disconnected.push(this.session);
    }
    async logOut() {
      const hook = duringLogOut;
      duringLogOut = undefined;
      await hook?.();
      loggedOut.push(this.session);
      this.connected = false;
      live.get(this.session)?.delete(this);
      return true;
    }
    setSessionString(s: string) {
      this.session = s;
    }
    getSessionString() {
      return this.session;
    }
    markUnhealthy() {}
    async getMe() {
      asked.push(this.session);
      const hook = duringGetMe;
      duringGetMe = undefined;
      await hook?.();
      if (this.mode() === "revoked") {
        throw Object.assign(new Error("401: SESSION_REVOKED"), { errorMessage: "SESSION_REVOKED" });
      }
      if (this.mode() === "network") throw new Error("Not connected");
      return { id: 7, username: "me", firstName: "Me" };
    }
    async deleteMessages(_chatId: string, ids: number[]) {
      done.push(this.session);
      return { deleted: ids, notFound: [] };
    }
  }

  const path = join(dir, `${user}.db`);
  /** One more container on the same database, as during a rolling update. */
  const container = () => new SessionManager(path, () => new StubTelegram() as unknown as TelegramService);
  const sessions = container();
  const db = sessions.getDb();
  const oauth = new OAuthProvider({ issuer: "https://disconnect-all-test.invalid", db });
  sessions.setOnSessionDead(createDeadSessionHandler(sessions, oauth));
  sessions.saveSessionString(user, "primary");
  db.prepare("INSERT INTO oauth_tokens (access_token, client_id, user_id, expires_at) VALUES (?, ?, ?, ?)").run(
    hashToken(`tok-${user}`),
    "client",
    user,
    Math.floor(realNow() / 1000) + 3600,
  );
  const work = sessions.addAccount(user, "work_user", "work", "work");
  const home = sessions.addAccount(user, "home_user", "home", "home");
  sessions.setActiveAccount(user, work);

  let mcpSession = "";
  let id = 0;
  const rpc = async (method: string, params: unknown) => {
    const response = await handleMcpRequest(
      sessions,
      { logToolCall() {}, getTodayCount: () => 0 } as never,
      { preflight: () => null, recordResult() {} } as never,
      {} as never,
      user,
      "test",
      new Request("https://disconnect-all-test.invalid/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(mcpSession && { "mcp-session-id": mcpSession }),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      }),
    );
    mcpSession ||= response.headers.get("mcp-session-id") ?? "";
    const body = await response.text();
    const data = body.split("\n").find((line) => line.startsWith("data:"));
    assert.ok(data, body);
    return JSON.parse(data.slice(5)).result as Result;
  };
  const count = (table: string, column: string) =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).get(user) as { n: number }).n;
  return {
    user,
    sessions,
    oauth,
    container,
    token: `tok-${user}`,
    client: (session: string) => {
      const client = new StubTelegram();
      client.session = session;
      client.connected = true;
      return client as unknown as TelegramService;
    },
    overlaps,
    hold: (step: string) => {
      const gate = Promise.withResolvers<void>();
      gates[step] = gate.promise;
      return () => {
        delete gates[step];
        gate.resolve();
      };
    },
    addToken: (token: string) =>
      db
        .prepare("INSERT INTO oauth_tokens (access_token, client_id, user_id, expires_at) VALUES (?, ?, ?, ?)")
        .run(hashToken(token), "client", user, Math.floor(realNow() / 1000) + 3600),
    onLogOut: (fn: () => unknown) => {
      duringLogOut = fn;
    },
    call: (name: string, args: unknown = {}) => rpc("tools/call", { name, arguments: args }),
    modes,
    connects,
    asked,
    loggedOut,
    disconnected,
    done,
    work,
    home,
    start: () =>
      rpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      }),
    remove: () => rpc("tools/call", { name: "telegram-delete-message", arguments: { chatId: "@x", messageIds: [1] } }),
    onGetMe: (fn: () => unknown) => {
      duringGetMe = fn;
    },
    left: () => ({
      primary: count("user_sessions", "user_id"),
      accounts: count("telegram_accounts", "owner_user_id"),
      tokens: count("oauth_tokens", "user_id"),
    }),
  };
}

const GONE = { primary: 0, accounts: 0, tokens: 0 };
const KEPT = { primary: 1, accounts: 2, tokens: 1 };

describe("disconnecting ends every session in Telegram", () => {
  it("whether or not an account has a client here", async () => {
    const t = setup();
    await t.sessions.ensureAccountSession(t.user, t.work); // `home` and the primary have none
    await t.sessions.destroyUserSession(t.user);
    await settle();
    assert.deepEqual(t.loggedOut.sort(), ["home", "primary", "work"]);
    assert.deepEqual(t.connects.sort(), ["home", "primary", "work"], "no second connection on a key in use");
    assert.equal(t.left().accounts, 0);
  });

  it("once for a pooled primary", async () => {
    const t = setup();
    await t.sessions.getOrCreateSession(t.user);
    assert.deepEqual(await t.sessions.destroyUserSession(t.user), { loggedOut: true });
    await settle();
    assert.deepEqual(t.loggedOut.sort(), ["home", "primary", "work"]);
  });

  it("does not wait for the additional accounts", async () => {
    const t = setup();
    t.modes.home = "hung";
    const started = realNow();
    await t.sessions.destroyUserSession(t.user);
    assert.ok(realNow() - started < 1000);
    assert.equal(t.left().accounts, 0);
  });

  it("leaves alone a session that is stored for somebody else", async () => {
    const t = setup();
    t.sessions.addAccount("somebody-else", "work_user", "work", null);
    await t.sessions.ensureAccountSession(t.user, t.work);
    await t.sessions.destroyUserSession(t.user);
    await settle();
    assert.deepEqual(t.loggedOut.sort(), ["home", "primary"]);
    assert.ok(t.disconnected.includes("work"), "its client here is let go");
  });

  it("does not connect with a session Telegram has refused", async () => {
    const t = setup();
    t.modes.work = "revoked";
    await assert.rejects(t.sessions.ensureAccountSession(t.user, t.work));
    t.connects.length = 0;
    await t.sessions.destroyUserSession(t.user);
    await settle();
    assert.deepEqual(t.connects, ["home"]);
  });

  it("also when the client asks through OAuth, together with every token", async () => {
    const t = setup();
    t.addToken("tok-of-another-client");
    const app = createOAuthRoutes({ oauth: t.oauth, sessions: t.sessions });
    const res = await app.request("/revoke", { method: "POST", body: new URLSearchParams({ token: t.token }) });
    assert.equal(res.status, 200);
    await settle();
    assert.deepEqual(t.loggedOut.sort(), ["home", "primary", "work"]);
    assert.deepEqual(t.left(), GONE);
  });

  it("but not a key the demo account is stored with, even if a check has connected it", async () => {
    const t = setup();
    t.sessions.saveSessionString("demo", "primary");
    t.sessions.createReviewToken("demo", "review", 3600);
    await t.sessions.ensureAccountSession(t.user, t.work); // connects the primary for the check
    const res = await t.sessions.destroyUserSession(t.user);
    await settle();
    assert.equal(res.loggedOut, false);
    assert.deepEqual(t.loggedOut.sort(), ["home", "work"]);
    assert.ok(t.disconnected.includes("primary"));
  });

  it("does not open a second connection on a key somebody else is stored with", async () => {
    const t = setup();
    t.sessions.saveSessionString("somebody-else", "home");
    await t.sessions.destroyUserSession(t.user);
    await settle();
    assert.deepEqual(t.connects.sort(), ["primary", "work"]);
  });

  it("leaves alone what signs in while Telegram is slow to answer", async () => {
    const t = setup();
    const other = t.container();
    await t.sessions.getOrCreateSession(t.user);
    const signedOut = Promise.withResolvers<void>();
    t.onLogOut(() => signedOut.promise);
    const destroying = t.sessions.destroyUserSession(t.user);
    await settle();
    assert.ok(await other.completeLogin(t.user, "1", "primary-new", t.client("primary-new")));
    other.addAccount(t.user, "work_user", "work-new", "work");
    signedOut.resolve();
    await destroying;
    await settle();
    assert.deepEqual(t.loggedOut.sort(), ["home", "primary", "work"]);
    assert.equal(t.left().primary, 1);
    assert.equal(t.left().accounts, 1);
  });

  it("ends the stored session, not only that of a client from before a login elsewhere", async () => {
    for (const how of ["disconnect", "dead primary"]) {
      const t = setup();
      await t.sessions.ensureAccountSession(t.user, t.work);
      t.container().addAccount(t.user, "work_user", "work-new", "work");
      if (how === "disconnect") await t.sessions.destroyUserSession(t.user);
      else {
        t.modes.primary = "revoked";
        t.sessions.reportDeadSession(t.user, t.sessions.getSession(t.user, 0) as TelegramService);
      }
      await settle();
      assert.ok(t.loggedOut.includes("work-new"), how);
      assert.equal(t.loggedOut.filter((s) => s === "work-new").length, 1, how);
    }
  });

  it("leaves alone a login that lands while the request waits for its turn", async () => {
    const t = setup();
    const release = t.hold("connect primary");
    const connecting = t.sessions.getOrCreateSession(t.user); // has the owner's lock
    await settle();
    const destroying = t.sessions.destroyUserSession(t.user, () => assert.fail("tokens were revoked"));
    const other = t.container();
    assert.ok(await other.completeLogin(t.user, "1", "primary-new", t.client("primary-new")));
    release();
    assert.deepEqual((await Promise.all([connecting, destroying]))[1], { loggedOut: false, skipped: true });
    await settle();
    assert.deepEqual(t.left(), KEPT);
    assert.ok(!t.loggedOut.includes("primary-new"));
  });

  it("waits for a connection on the same key to be over", async () => {
    const t = setup();
    const connected = t.hold("connect work");
    const closed = t.hold("disconnect work");
    const connecting = t.sessions.ensureAccountSession(t.user, t.work).catch(() => {});
    await settle();
    await t.sessions.destroyUserSession(t.user);
    connected();
    await settle();
    assert.deepEqual(t.overlaps, [], "the cleanup does not connect while the late client closes");
    closed();
    await connecting;
    await settle();
    assert.deepEqual(t.overlaps, []);
    assert.ok(t.loggedOut.includes("work"));
  });

  it("an import of a session that is being ended connects only after that", async () => {
    const t = setup();
    const connected = t.hold("connect primary");
    const destroying = t.sessions.destroyUserSession(t.user);
    await settle();
    await t.sessions.importSession("demo", "primary");
    const demo = t.sessions.getOrCreateSession("demo");
    await settle();
    assert.equal(t.connects.filter((s) => s === "primary").length, 1);
    connected();
    await Promise.all([destroying, demo]);
    assert.deepEqual(t.overlaps, []);
    assert.ok(!t.loggedOut.includes("primary"));
    assert.ok((await demo).isConnected());
  });

  it("does not reconnect an idle client on a key somebody else is stored with", async () => {
    const t = setup();
    const client = (await t.sessions.ensureAccountSession(t.user, t.work)) as unknown as { connected: boolean };
    client.connected = false;
    t.sessions.saveSessionString("somebody-else", "work");
    await t.sessions.destroyUserSession(t.user);
    await settle();
    assert.equal(t.connects.filter((s) => s === "work").length, 1);
    assert.ok(!t.loggedOut.includes("work"));
  });

  it("ends nothing in Telegram while some stored session cannot be read", async () => {
    const t = setup();
    t.sessions.getDb().prepare("INSERT INTO user_sessions (user_id, session_string) VALUES ('x', ?)").run(UNREADABLE);
    await t.sessions.destroyUserSession(t.user);
    await settle();
    assert.deepEqual(t.loggedOut, []);
    assert.equal(t.left().accounts, 0, "but it is forgotten here");
  });

  it("changes nothing when the database refuses", async () => {
    const t = setup();
    await t.sessions.ensureAccountSession(t.user, t.work);
    const before = t.sessions.getSession(t.user, t.work);
    await assert.rejects(
      t.sessions.destroyUserSession(t.user, () => {
        throw new Error("disk is full");
      }),
    );
    await settle();
    assert.deepEqual(t.left(), KEPT);
    assert.equal(t.sessions.getSession(t.user, t.work), before);
    assert.deepEqual(t.loggedOut, []);
  });

  it("does not sign out an account that is only detached", async () => {
    const t = setup();
    await t.sessions.ensureAccountSession(t.user, t.work);
    t.sessions.removeAccount(t.user, t.work);
    await settle();
    assert.deepEqual(t.loggedOut, []);
  });
});

describe("the primary session was ended in Telegram while a secondary account is in use", () => {
  it("is noticed as soon as a new MCP session starts; everything is removed and signed out", async () => {
    const t = setup();
    t.modes.primary = "revoked";
    await t.start();
    const res = await t.remove();
    assert.equal(res.isError, true);
    await settle();
    assert.deepEqual(t.done, []);
    assert.deepEqual(t.left(), GONE);
    assert.deepEqual(t.loggedOut.sort(), ["home", "work"]);
  });

  it("is noticed on a client that still looks connected, within ten minutes", async () => {
    const t = setup();
    await t.start();
    await t.remove();
    t.modes.primary = "revoked";
    later(9 * MINUTE);
    await t.remove();
    assert.equal(t.done.length, 2);
    later(2 * MINUTE);
    assert.equal((await t.remove()).content[0]?.text, SESSION_REVOKED_MSG);
    await settle();
    assert.equal(t.done.length, 2);
    assert.deepEqual(t.left(), GONE);
  });

  it("Telegram is asked once per interval, also for parallel calls, and not for the primary itself", async () => {
    const t = setup();
    await t.start();
    await t.remove();
    assert.equal(t.connects.filter((s) => s === "primary").length, 1);
    assert.deepEqual(t.asked, [], "a fresh connection has been verified by core");
    later(11 * MINUTE);
    await Promise.all([t.remove(), t.remove(), t.remove()]);
    await t.remove();
    assert.deepEqual(t.asked, ["primary"]);
    t.sessions.setActiveAccount(t.user, 0);
    later(11 * MINUTE);
    await t.remove();
    assert.deepEqual(t.asked, ["primary"]);
  });

  it("no answer does not block the call and is asked again in a minute", async () => {
    for (const connected of [false, true]) {
      const t = setup();
      if (!connected) t.modes.primary = "network";
      await t.start();
      if (connected) later(11 * MINUTE);
      t.modes.primary = "network";
      assert.notEqual((await t.remove()).isError, true);
      t.modes.primary = "revoked";
      await t.remove();
      assert.deepEqual(t.done, ["work", "work"]);
      assert.deepEqual(t.left(), KEPT);
      later(MINUTE + 1);
      assert.equal((await t.remove()).content[0]?.text, SESSION_REVOKED_MSG);
    }
  });

  it("a new sign-in while Telegram was asked keeps the accounts", async () => {
    const t = setup();
    await t.start();
    later(11 * MINUTE);
    t.modes.primary = "revoked";
    t.onGetMe(() => t.sessions.saveSessionString(t.user, "primary-new"));
    assert.notEqual((await t.remove()).isError, true);
    await settle();
    assert.deepEqual(t.done, ["work"]);
    assert.deepEqual(t.left(), KEPT);
  });

  it("the demo account behind a review link is left alone", async () => {
    const t = setup();
    t.sessions.createReviewToken(t.user, "review", 3600);
    t.modes.primary = "revoked";
    await t.start();
    assert.notEqual((await t.remove()).isError, true);
    await settle();
    assert.deepEqual(t.left(), KEPT);
    assert.deepEqual(t.loggedOut, []);
  });

  it("the stored session is asked about, not a client from before an import elsewhere", async () => {
    for (const [before, stored, isRefused] of [
      ["ok", "revoked", true],
      ["revoked", "ok", false],
    ] as const) {
      const t = setup();
      await t.start();
      await t.container().importSession(t.user, "primary-new");
      t.modes.primary = before;
      t.modes["primary-new"] = stored;
      const res = await t.remove(); // at once: the interval belongs to the previous session
      assert.equal(res.content[0]?.text === SESSION_REVOKED_MSG, isRefused, `${before} ${stored}`);
      await settle();
      assert.deepEqual(t.left(), isRefused ? GONE : KEPT);
    }
  });

  it("a call after an import does not settle for the check of the previous session", async () => {
    const t = setup();
    await t.start();
    later(11 * MINUTE);
    const answered = Promise.withResolvers<void>();
    t.onGetMe(() => answered.promise);
    const first = t.remove();
    await settle();
    await t.container().importSession(t.user, "primary-new");
    t.modes["primary-new"] = "revoked";
    const second = t.remove();
    await settle();
    answered.resolve();
    await first;
    assert.equal((await second).content[0]?.text, SESSION_REVOKED_MSG);
    await settle();
    assert.deepEqual(t.done, []);
  });

  it("a late answer about the previous session does not disturb the check of the new one", async () => {
    const t = setup();
    await t.start();
    later(11 * MINUTE);
    const about = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    t.onGetMe(() => about[0]?.promise);
    const calls = [t.remove()];
    await settle();
    await t.container().importSession(t.user, "primary-new");
    const connected = t.hold("connect primary-new");
    calls.push(t.remove());
    await settle();
    about[0]?.resolve();
    await calls[0];
    calls.push(t.remove());
    await settle();
    t.modes["primary-new"] = "revoked";
    connected();
    for (const call of calls.slice(1)) assert.equal((await call).content[0]?.text, SESSION_REVOKED_MSG);
    assert.equal(t.connects.filter((s) => s === "primary-new").length, 1);
    assert.deepEqual(t.done, []);
  });

  it("the check leaves alone a key that somebody else is connected on", async () => {
    const t = setup();
    t.sessions.saveSessionString("demo", "primary");
    await t.sessions.getOrCreateSession("demo");
    await t.start();
    assert.notEqual((await t.remove()).isError, true);
    assert.equal(t.connects.filter((s) => s === "primary").length, 1);
  });

  it("an account removed or signed out while the primary one is asked about is not used", async () => {
    for (const change of ["removed", "removed elsewhere", "signed out"]) {
      const t = setup();
      await t.start();
      later(11 * MINUTE);
      const answered = Promise.withResolvers<void>();
      t.onGetMe(() => answered.promise);
      const status = t.call("telegram-status");
      const file = telegramForAccount(t.sessions, t.user, t.work, () => !change.startsWith("removed"), 1000).then(
        () => "a client",
        (e: Error) => e.message,
      );
      await settle();
      if (change === "removed") t.sessions.removeAccount(t.user, t.work);
      else if (change === "removed elsewhere") {
        t.container().removeAccount(t.user, t.work);
        (t.sessions.getSession(t.user, t.work) as unknown as { connected: boolean }).connected = false;
      } else {
        t.modes.work = "revoked";
        const other = t.container();
        await other.ensureAccountSession(t.user, t.work).catch(() => {});
      }
      const before = t.connects.filter((s) => s === "work").length;
      answered.resolve();
      assert.doesNotMatch((await status).content[0]?.text ?? "", /^Connected as/, change);
      assert.notEqual(await file, "a client", change);
      assert.equal(t.connects.filter((s) => s === "work").length, before, change);
    }
  });

  it("when both are signed out, the advice is to reconnect, not to add one account", async () => {
    const t = setup();
    await t.start();
    t.modes.primary = "revoked";
    t.modes.home = "revoked";
    later(11 * MINUTE);
    const res = await t.call("telegram-accounts-switch", { identifier: "home" });
    assert.equal(res.isError, true);
    assert.equal(res.content[0]?.text, SESSION_REVOKED_MSG);
  });

  it("files and telegram-status do not get around the check", async () => {
    for (const use of ["file", "status"]) {
      const t = setup();
      await t.start();
      t.modes.primary = "revoked";
      later(11 * MINUTE);
      if (use === "status") assert.equal((await t.call("telegram-status")).content[0]?.text, SESSION_REVOKED_MSG);
      else
        await assert.rejects(
          telegramForAccount(t.sessions, t.user, t.work, () => true, 1000),
          /primary account.*Connect again/,
        );
      await settle();
      assert.deepEqual(t.left(), GONE);
    }
  });

  it("secondary accounts without any primary are refused and removed", async () => {
    const t = setup();
    await t.start();
    t.sessions.getDb().prepare("DELETE FROM user_sessions WHERE user_id = ?").run(t.user);
    assert.equal((await t.remove()).content[0]?.text, SESSION_REVOKED_MSG);
    await settle();
    assert.deepEqual(t.done, []);
    assert.deepEqual(t.left(), GONE);
  });

  it("a hanging check does not wait longer than the connection may take", async () => {
    const t = setup();
    await t.start();
    later(11 * MINUTE);
    t.onGetMe(() => new Promise(() => {}));
    const budget = config.telegramConnectTimeoutMs;
    config.telegramConnectTimeoutMs = 60;
    try {
      assert.notEqual((await t.remove()).isError, true);
    } finally {
      config.telegramConnectTimeoutMs = budget;
    }
    assert.deepEqual(t.done, ["work"]);
  });
});
