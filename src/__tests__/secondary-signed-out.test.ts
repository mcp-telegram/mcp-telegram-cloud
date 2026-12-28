/**
 * Telegram signs a secondary account out. Its owner used to read "Session not found" and
 * the advice to reconnect on every call, and reconnecting the connector does not help. Calls go through the
 * real MCP handler, tools, dead-session cleanup and SessionManager; only Telegram is a stub.
 */
process.env.ISSUER ??= "https://secondary-signed-out-test.invalid";
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "stub";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import type { TelegramService } from "@overpod/mcp-telegram/service";

const { handleMcpRequest, createDeadSessionHandler } = await import("../mcp-handler.js");
const { SESSION_REVOKED_MSG, loggableToolError } = await import("../tool-registry.js");
const { AccountSignedOutError } = await import("../account-signed-out.js");
const { telegramForAccount } = await import("../media-access.js");
const { logger } = await import("../logger.js");
const { SessionManager } = await import("../session-manager.js");
const { OAuthProvider } = await import("../oauth.js");

/** What the core writes into `lastError`. */
const REVOKED = "Session revoked. Run telegram-login to re-authenticate.";
const NETWORK = "Network error: TIMEOUT. Run telegram-status to retry connection.";
const SIGNED_OUT = /Telegram signed this account out: \[\d+\] @second_user \(work\)\..*telegram-accounts-add/s;

type Mode = "ok" | "revoked" | "network";
type Result = { content: { type: "text"; text: string }[]; isError?: boolean };

let users = 0;

function setup() {
  const user = `signed-out-${++users}`;
  /** What Telegram says to each session; "ok" unless set. */
  const modes: Record<string, Mode> = {};
  const connects: string[] = [];
  const done: string[] = [];
  let duringConnect: (() => unknown) | undefined;
  let duringGetMe: (() => unknown) | undefined;

  class StubTelegram {
    connected = false;
    session = "";
    lastError = "";
    async connect() {
      connects.push(this.session);
      const hook = duringConnect;
      duringConnect = undefined;
      await hook?.();
      const mode = modes[this.session] ?? "ok";
      this.connected = mode === "ok";
      this.lastError = mode === "ok" ? "" : mode === "revoked" ? REVOKED : NETWORK;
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
    }
    setSessionString(s: string) {
      this.session = s;
    }
    getSessionString() {
      return this.session;
    }
    markUnhealthy() {}
    private refuse() {
      if (modes[this.session] === "revoked") {
        throw Object.assign(new Error("401: SESSION_REVOKED"), { errorMessage: "SESSION_REVOKED" });
      }
    }
    async getMe() {
      const hook = duringGetMe;
      duringGetMe = undefined;
      await hook?.();
      this.refuse();
      return { id: 7, username: "me", firstName: "Me" };
    }
    async deleteMessages(_chatId: string, ids: number[]) {
      this.refuse();
      done.push(this.session);
      return { deleted: ids, notFound: [] };
    }
  }

  const sessions = new SessionManager(":memory:", () => new StubTelegram() as unknown as TelegramService);
  const db = sessions.getDb();
  const oauth = new OAuthProvider({ issuer: "https://secondary-signed-out-test.invalid", db });
  sessions.setOnSessionDead(createDeadSessionHandler(sessions, oauth));
  sessions.saveSessionString(user, "primary");
  db.prepare("INSERT INTO oauth_tokens (access_token, client_id, user_id, expires_at) VALUES (?, ?, ?, ?)").run(
    `tok-${user}`,
    "client",
    user,
    Math.floor(Date.now() / 1000) + 3600,
  );
  const second = sessions.addAccount(user, "second_user", "secondary", "work");

  let mcpSession = "";
  let id = 0;
  const rpc = async (method: string, params: unknown) => {
    const response = await handleMcpRequest(
      sessions,
      { logToolCall() {}, getTodayCount: () => 0 } as never,
      { preflight: () => null, recordResult() {} } as never,
      { createLink: () => assert.fail("a link was made") } as never,
      user,
      "test",
      new Request("https://secondary-signed-out-test.invalid/mcp", {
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
    assert.equal(response.status, 200, body);
    const data = body.split("\n").find((line) => line.startsWith("data:"));
    assert.ok(data, body);
    return JSON.parse(data.slice(5)).result as Result;
  };
  const call = (name: string, args: unknown = {}) => rpc("tools/call", { name, arguments: args });
  const text = async (name: string, args: unknown = {}) => (await call(name, args)).content[0]?.text ?? "";
  return {
    user,
    sessions,
    second,
    modes,
    connects,
    done,
    call,
    text,
    newClient: (session: string) => {
      const client = new StubTelegram();
      client.setSessionString(session);
      client.connected = true;
      return client as unknown as TelegramService;
    },
    start: () =>
      rpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      }),
    remove: () => text("telegram-delete-message", { chatId: "@someone", messageIds: [11] }),
    switchTo: (identifier: string) => text("telegram-accounts-switch", { identifier }),
    active: () => sessions.getActiveAccountId(user),
    client: () => sessions.getSession(user, second) as unknown as StubTelegram,
    onConnect: (fn: () => unknown) => {
      duringConnect = fn;
    },
    onGetMe: (fn: () => unknown) => {
      duringGetMe = fn;
    },
    /** The owner's primary session and the connector's own sign-in are as they were. */
    primaryIntact: async () => {
      await new Promise((r) => setTimeout(r, 20)); // the cleanup of a primary runs outside the locks
      assert.ok(db.prepare("SELECT 1 FROM user_sessions WHERE user_id = ?").get(user), "primary session kept");
      assert.ok(db.prepare("SELECT 1 FROM oauth_tokens WHERE user_id = ?").get(user), "connector still signed in");
      assert.ok(db.prepare("SELECT 1 FROM telegram_accounts WHERE account_id = ?").get(second), "account kept");
    },
  };
}

/** What another container writes when Telegram refuses the stored session there. */
function markElsewhere(t: ReturnType<typeof setup>): void {
  const mark = createHash("sha256").update("secondary").digest("hex");
  t.sessions.getDb().prepare("UPDATE telegram_accounts SET signed_out_session = ?").run(mark);
}

describe("a secondary account that Telegram signed out", () => {
  it("is named, with the way back, already on the first connect of a new MCP session", async () => {
    const t = setup();
    t.sessions.setActiveAccount(t.user, t.second);
    t.modes.secondary = "revoked";
    await t.start();
    const logged: string[] = [];
    const { warn } = logger;
    logger.warn = (...a: unknown[]) => void logged.push(JSON.stringify(a));
    const text = await t.remove().finally(() => {
      logger.warn = warn;
    });
    assert.match(logged.join("\n"), /tool\.not_connected/);
    assert.doesNotMatch(logged.join("\n"), /second_user|\(work\)/);
    assert.match(text, SIGNED_OUT);
    assert.doesNotMatch(text, /Session not found|Disconnect/);
    assert.deepEqual(t.done, [], "not done from another account either");
    assert.equal(t.active(), t.second, "no silent switch to the primary");
    await t.primaryIntact();
  });

  it("is asked of Telegram once, not on every call", async () => {
    const t = setup();
    t.sessions.setActiveAccount(t.user, t.second);
    t.modes.secondary = "revoked";
    await t.start();
    for (let i = 0; i < 3; i++) assert.match(await t.remove(), SIGNED_OUT);
    assert.deepEqual(
      t.connects.filter((s) => s === "secondary"),
      ["secondary"],
    );
  });

  it("is noticed when its pooled client cannot reconnect", async () => {
    const t = setup();
    await t.start();
    await t.switchTo("work");
    t.modes.secondary = "revoked";
    t.client().connected = false;
    assert.match(await t.remove(), SIGNED_OUT);
    assert.equal(t.sessions.getSession(t.user, t.second), undefined, "its client left the pool");
    await t.primaryIntact();
  });

  it("is noticed when a call on a live connection is refused", async () => {
    const t = setup();
    await t.start();
    await t.switchTo("work");
    t.modes.secondary = "revoked";
    for (let i = 0; i < 2; i++) {
      const res = await t.call("telegram-delete-message", { chatId: "@someone", messageIds: [11] });
      assert.equal(res.isError, true, "the first refusal and the ones after it");
      assert.match(res.content[0]?.text ?? "", SIGNED_OUT);
    }
    assert.match(await t.text("telegram-accounts-list"), /@second_user — work \(signed out by Telegram/);
    await t.primaryIntact();
  });

  it("is shown by the status and accounts tools", async () => {
    const t = setup();
    await t.start();
    assert.doesNotMatch(await t.text("telegram-accounts-list"), /signed out/);
    await t.switchTo("work");
    t.modes.secondary = "revoked";
    t.client().connected = false;
    assert.match(await t.text("telegram-status"), SIGNED_OUT);
    assert.match(await t.text("telegram-status"), SIGNED_OUT, "and without a client in the pool");
    assert.match(await t.text("telegram-accounts-current"), SIGNED_OUT);
    const list = await t.text("telegram-accounts-list");
    assert.equal(list.match(/signed out by Telegram/g)?.length, 1, "only that account");
  });

  it("a switch to it is an error, and nothing goes out from the previous account", async () => {
    const t = setup();
    await t.start();
    t.modes.secondary = "revoked";
    for (let i = 0; i < 2; i++) {
      const res = await t.call("telegram-accounts-switch", { identifier: "work" });
      assert.equal(res.isError, true);
      assert.match(res.content[0]?.text ?? "", SIGNED_OUT);
    }
    assert.match(await t.remove(), SIGNED_OUT);
    assert.deepEqual(t.done, []);
  });

  it("a switch that waits for Telegram does not undo a later one", async () => {
    const t = setup();
    await t.start();
    const gate = Promise.withResolvers<void>();
    t.onConnect(() => gate.promise);
    const slow = t.switchTo("work");
    while (!t.connects.includes("secondary")) await new Promise((r) => setTimeout(r, 1));
    await t.switchTo("primary");
    gate.resolve();
    await slow;
    await t.remove();
    assert.deepEqual(t.done, ["primary"]);
  });

  it("is refused in another container that still has its client", async () => {
    const t = setup();
    await t.start();
    await t.switchTo("work");
    // The other container marks the row; this one keeps a client that looks connected.
    markElsewhere(t);
    assert.match(await t.text("telegram-status"), SIGNED_OUT);
    assert.match(await t.switchTo("work"), SIGNED_OUT);
    assert.match(await t.remove(), SIGNED_OUT);
    assert.deepEqual(t.done, []);
    assert.equal(t.sessions.getSession(t.user, t.second), undefined, "its client left the pool");
    await t.remove();
    assert.deepEqual(t.connects, ["primary", "secondary"], "never connected again");
  });

  it("is refused when another container marks it during the connect", async () => {
    for (const pooled of [false, true]) {
      for (const mode of ["network", "ok"] as const) {
        const t = setup();
        await t.start();
        if (pooled) {
          await t.switchTo("work");
          t.client().connected = false;
        }
        t.modes.secondary = mode;
        t.onConnect(() => markElsewhere(t));
        const before = t.connects.length;
        assert.match(await t.switchTo("work"), SIGNED_OUT, `${pooled} ${mode}`);
        assert.equal(t.sessions.getSession(t.user, t.second), undefined);
        assert.match(await t.remove(), SIGNED_OUT);
        assert.equal(t.connects.length - before, 1, "not tried again");
        assert.deepEqual(t.done, []);
      }
    }
  });

  it("is refused when another container marks it during the last connection check", async () => {
    for (const mode of ["network", "ok"] as const) {
      const t = setup();
      await t.start();
      await t.switchTo("work");
      t.client().connected = false;
      t.modes.secondary = "network";
      // The first attempt fails on the network, the mark lands during the second one.
      t.onConnect(() =>
        queueMicrotask(() =>
          t.onConnect(() => {
            t.modes.secondary = mode;
            markElsewhere(t);
          }),
        ),
      );
      assert.match(await t.remove(), SIGNED_OUT, mode);
      assert.deepEqual(t.connects, ["primary", "secondary", "secondary", "secondary"]);
      assert.deepEqual(t.done, []);
    }
  });

  it("status does not call it connected when the mark lands while it asks Telegram", async () => {
    const t = setup();
    await t.start();
    await t.switchTo("work");
    t.onGetMe(() => markElsewhere(t));
    assert.match(await t.text("telegram-status"), SIGNED_OUT);
  });

  it("a late refusal of a switch says nothing about the account chosen since", async () => {
    const t = setup();
    await t.start();
    t.modes.secondary = "revoked";
    t.onConnect(() => t.sessions.setActiveAccount(t.user, 0));
    const text = await t.switchTo("work");
    assert.match(text, SIGNED_OUT);
    assert.doesNotMatch(text, /made the active account/);
    assert.match(await t.switchTo("work"), /made the active account/);
  });

  it("is noticed while another account signs in", async () => {
    const t = setup();
    await t.start();
    await t.switchTo("work");
    t.modes.secondary = "revoked"; // the client still looks connected
    const attachment = t.sessions.getAccountAttachmentId(t.user, 0);
    const client = t.newClient("third");
    await t.sessions.attachAccount(t.user, { id: 9, username: "third" }, "third", client, null, attachment);
    assert.match(await t.text("telegram-accounts-list"), /@second_user — work \(signed out by Telegram/);
  });

  it("gets no upload link", async () => {
    const t = setup();
    await t.start();
    await t.switchTo("work");
    markElsewhere(t);
    assert.match(await t.text("telegram-create-upload-link", { fileName: "a.txt", size: 3 }), SIGNED_OUT);
  });

  it("a refusal of a session replaced meanwhile does not send the user to reconnect", async () => {
    const t = setup();
    await t.start();
    await t.switchTo("work");
    t.modes.secondary = "revoked";
    t.onGetMe(() => t.sessions.addAccount(t.user, "second_user", "secondary-new", "work"));
    assert.match(await t.remove(), /was replaced while the call was running/);
    await t.remove();
    assert.deepEqual(t.done, ["secondary-new"]);
  });

  it("leaves the way to the other accounts open", async () => {
    const t = setup();
    t.sessions.setActiveAccount(t.user, t.second);
    t.modes.secondary = "revoked";
    await t.start();
    assert.match(await t.switchTo("primary"), /Switched to/);
    await t.remove();
    assert.deepEqual(t.done, ["primary"]);
  });

  it("works again after a new sign-in", async () => {
    const t = setup();
    t.sessions.setActiveAccount(t.user, t.second);
    t.modes.secondary = "revoked";
    await t.start();
    assert.match(await t.remove(), SIGNED_OUT);
    t.sessions.addAccount(t.user, "second_user", "secondary-new", "work");
    await t.remove();
    assert.deepEqual(t.done, ["secondary-new"]);
    assert.doesNotMatch(await t.text("telegram-accounts-list"), /signed out/);
  });

  it("is not marked for the old session when it signs in during the refused connect", async () => {
    const t = setup();
    await t.start();
    t.sessions.setActiveAccount(t.user, t.second);
    t.modes.secondary = "revoked";
    t.onConnect(() => t.sessions.addAccount(t.user, "second_user", "secondary-new", "work"));
    await t.remove();
    assert.deepEqual(t.done, ["secondary-new"]);
    const row = t.sessions.getDb().prepare("SELECT signed_out_session AS mark FROM telegram_accounts").get();
    assert.deepEqual(row, { mark: null });
  });

  it("tells a media link that retrying is no use, without naming the account", async () => {
    for (const pooled of [false, true]) {
      const t = setup();
      if (pooled) await t.sessions.ensureAccountSession(t.user, t.second);
      t.modes.secondary = "revoked";
      if (pooled) t.client().connected = false;
      await assert.rejects(
        telegramForAccount(t.sessions, t.user, t.second, () => true, 1000),
        (e: Error & { code?: string; retryAfterMs?: number }) => {
          assert.equal(e.code, "ACCOUNT_UNAVAILABLE");
          assert.equal(e.retryAfterMs, undefined);
          assert.match(e.message, /signed out the account.*Sign in to that account again, then ask for a new link/);
          assert.doesNotMatch(e.message, /retry/i);
          assert.doesNotMatch(e.message, /second_user|work/);
          return true;
        },
      );
    }
  });

  it("is logged without its name", () => {
    const e = new AccountSignedOutError({ accountId: 5, telegramUserId: "secretname", label: "secret. Your\nlabel" });
    assert.doesNotMatch(e.message, /\n/);
    const logged = loggableToolError(e.message);
    assert.doesNotMatch(logged, /secret|label/);
    assert.match(logged, /signed this account out: \[5\]/);
  });
});

describe("why a first connect failed", () => {
  it("a network failure is no sign-out, and the next call tries again", async () => {
    const t = setup();
    t.sessions.setActiveAccount(t.user, t.second);
    t.modes.secondary = "network";
    await t.start();
    assert.match(await t.remove(), /^Not connected to Telegram\. Network error: TIMEOUT\. Try again\.$/);
    assert.doesNotMatch(await t.text("telegram-accounts-list"), /signed out/);
    t.modes.secondary = "ok";
    await t.remove();
    assert.deepEqual(t.done, ["secondary"]);
  });

  it("a revoked primary account still asks to reconnect the connector", async () => {
    const t = setup();
    await t.start();
    // biome-ignore lint/suspicious/noExplicitAny: as after a restart, with nothing in the pool.
    (t.sessions as any).sessions.delete(t.user);
    t.modes.primary = "revoked";
    assert.equal(await t.remove(), SESSION_REVOKED_MSG);
  });
});
