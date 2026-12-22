/**
 * A tool call belongs to the account that was active when it arrived. Calls go through the
 * real MCP handler, tools and SessionManager; only the Telegram client is a stub.
 */
process.env.ISSUER ??= "https://tool-account-pinning-test.invalid";
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "stub";

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TelegramService } from "@overpod/mcp-telegram/service";

const { handleMcpRequest } = await import("../mcp-handler.js");
const { SESSION_REVOKED_MSG } = await import("../tool-registry.js");
const { SessionManager } = await import("../session-manager.js");
const { config } = await import("../config.js");

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };

let users = 0;

async function setup() {
  const user = `pinning-${++users}`;
  /** What each account's client was asked to do, by session string. */
  const done: string[] = [];
  const audit: string[] = [];
  const unhealthy: string[] = [];
  /** Runs once inside the next connection check, after its client was chosen. */
  let duringCheck: ((client: StubTelegram) => Promise<void> | void) | undefined;

  class StubTelegram {
    connected = false;
    session = "";
    lastError = "";
    async connect() {
      this.connected = true;
      return true;
    }
    isConnected() {
      return this.connected;
    }
    async ensureConnected() {
      const hook = duringCheck;
      duringCheck = undefined;
      await hook?.(this);
      return this.connected;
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
    markUnhealthy() {
      unhealthy.push(this.session);
    }
    async deleteMessages(_chatId: string, ids: number[]) {
      done.push(this.session);
      return { deleted: ids, notFound: [] };
    }
  }

  const sessions = new SessionManager(":memory:", () => new StubTelegram() as unknown as TelegramService);
  sessions.saveSessionString(user, "primary");
  const second = sessions.addAccount(user, "second_user", "secondary", "work");

  let mcpSession = "";
  let id = 0;
  const rpc = async (method: string, params: unknown) => {
    const response = await handleMcpRequest(
      sessions,
      { logToolCall() {}, getTodayCount: () => 0 } as never,
      { preflight: () => null, recordResult: (...a: unknown[]) => audit.push(String(a[3])) } as never,
      {} as never,
      user,
      "test",
      new Request("https://tool-account-pinning-test.invalid/mcp", {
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
  await rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  });
  const call = (name: string, args: unknown) => rpc("tools/call", { name, arguments: args });
  return {
    user,
    sessions,
    second,
    done,
    audit,
    unhealthy,
    remove: () => call("telegram-delete-message", { chatId: "@someone", messageIds: [11] }),
    switchTo: (identifier: string) => call("telegram-accounts-switch", { identifier }),
    onCheck: (fn: (client: StubTelegram) => Promise<void> | void) => {
      duringCheck = fn;
    },
  };
}

const textOf = (r: Result) => r.content[0]?.text ?? "";

describe("a tool call stays with the account it was made for", () => {
  it("runs on the active account when nothing changes", async () => {
    const t = await setup();
    assert.notEqual((await t.remove()).isError, true);
    assert.notEqual((await t.switchTo("work")).isError, true);
    assert.notEqual((await t.remove()).isError, true);
    assert.deepEqual(t.done, ["primary", "secondary"]);
    assert.deepEqual(t.audit, ["ok", "ok"]);
  });

  it("does not run on another account after a switch during the connection check", async () => {
    const t = await setup();
    t.onCheck(async () => {
      await t.switchTo("work");
    });
    const res = await t.remove();
    assert.deepEqual(t.done, []);
    assert.equal(res.isError, true);
    assert.match(textOf(res), /account changed .* not started/);
    assert.deepEqual(t.audit, ["error"]);
    // Asked again, it runs on the account active now.
    await t.remove();
    assert.deepEqual(t.done, ["secondary"]);
  });

  it("names the switch, not a lost session, when the new account is not connected yet", async () => {
    const t = await setup();
    t.onCheck((client) => {
      t.sessions.setActiveAccount(t.user, t.second);
      client.connected = false;
    });
    const res = await t.remove();
    assert.equal(res.isError, true);
    assert.match(textOf(res), /account changed/);
    assert.deepEqual(t.done, []);
    assert.deepEqual(t.audit, ["error"]);
  });

  it("does not run on a session imported meanwhile under the same account number", async () => {
    const t = await setup();
    t.onCheck(async (client) => {
      await t.sessions.importSession(t.user, "imported");
      await t.sessions.ensureActiveSession(t.user);
      client.connected = true;
    });
    const res = await t.remove();
    assert.deepEqual(t.done, []);
    assert.match(textOf(res), /account changed/);
  });

  it("takes the client of its own account even if a switch lands right after the check", async () => {
    // Another container shares the database during a rolling update.
    const t = await setup();
    await t.switchTo("work");
    await t.switchTo("primary");
    t.onCheck(() => {
      const getSession = t.sessions.getSession.bind(t.sessions);
      t.sessions.getSession = (...args) => {
        t.sessions.setActiveAccount(t.user, t.second);
        return getSession(...args);
      };
    });
    await t.remove();
    assert.deepEqual(t.done, ["primary"]);
  });

  it("a connection that hangs is blamed on its own account, not on the one switched to", async () => {
    const t = await setup();
    const budget = config.telegramConnectTimeoutMs;
    t.onCheck(async () => {
      await t.switchTo("work");
      await new Promise(() => {});
    });
    config.telegramConnectTimeoutMs = 40;
    try {
      assert.match(textOf(await t.remove()), /timed out|did not/i);
    } finally {
      config.telegramConnectTimeoutMs = budget;
    }
    assert.deepEqual(t.done, []);
    assert.deepEqual([...new Set(t.unhealthy)], ["primary"]);
    assert.deepEqual(t.audit, ["error"]);
  });

  it("checks and blames its own client when the switch lands before the client is chosen", async () => {
    for (const [from, to, own] of [
      ["primary", "work", "primary"],
      ["work", "primary", "secondary"],
    ] as const) {
      const t = await setup();
      await t.switchTo("work");
      await t.switchTo("primary");
      await t.switchTo(from);
      const ensure = t.sessions.ensureActiveSession.bind(t.sessions);
      t.sessions.ensureActiveSession = async (user, expected) => {
        t.sessions.ensureActiveSession = ensure;
        const client = await ensure(user, expected);
        t.sessions.setActiveAccount(user, to === "work" ? t.second : 0);
        return client;
      };
      const checked: string[] = [];
      t.onCheck((client) => {
        checked.push(client.session);
        return new Promise(() => {});
      });
      const budget = config.telegramConnectTimeoutMs;
      config.telegramConnectTimeoutMs = 40;
      try {
        await t.remove();
      } finally {
        config.telegramConnectTimeoutMs = budget;
      }
      assert.deepEqual(checked, [own]);
      assert.deepEqual([...new Set(t.unhealthy)], [own]);
      assert.deepEqual(t.done, []);
    }
  });

  /** Switches right after the call took its snapshot, as another container could. */
  const switchAfterSnapshot = (t: Awaited<ReturnType<typeof setup>>, change: () => void) => {
    const attachment = t.sessions.getAccountAttachmentId.bind(t.sessions);
    t.sessions.getAccountAttachmentId = (...args) => {
      t.sessions.getAccountAttachmentId = attachment;
      const result = attachment(...args);
      change();
      return result;
    };
  };

  it("checks its own account even if the switch lands before the check begins", async () => {
    const t = await setup();
    await t.switchTo("work");
    await t.switchTo("primary");
    // Not in the pool: the check has to connect the call's account, not the active one.
    // biome-ignore lint/suspicious/noExplicitAny: evict one client without touching its row.
    (t.sessions as any).sessions.delete(t.user);
    switchAfterSnapshot(t, () => t.sessions.setActiveAccount(t.user, t.second));
    const checked: string[] = [];
    t.onCheck((client) => {
      checked.push(client.session);
    });
    assert.match(textOf(await t.remove()), /account changed/);
    assert.deepEqual(checked, ["primary"]);
    assert.deepEqual(t.done, []);
  });

  it("an account removed meanwhile does not undo the user's new choice", async () => {
    const t = await setup();
    const third = t.sessions.addAccount(t.user, "third_user", "third", "home");
    t.sessions.setActiveAccount(t.user, t.second);
    switchAfterSnapshot(t, () => {
      t.sessions.setActiveAccount(t.user, third);
      t.sessions.removeAccount(t.user, t.second);
    });
    assert.match(textOf(await t.remove()), /account changed/);
    assert.equal(t.sessions.getActiveAccountId(t.user), third);
    assert.deepEqual(t.done, []);
  });

  it("nor does one removed while the call waits for that account's lock", async () => {
    const t = await setup();
    const third = t.sessions.addAccount(t.user, "third_user", "third", "home");
    t.sessions.setActiveAccount(t.user, t.second);
    let release = () => {};
    // biome-ignore lint/suspicious/noExplicitAny: hold the lock another request would hold.
    const held = (t.sessions as any).withLock(`${t.user}#${t.second}`, () => new Promise<void>((r) => (release = r)));
    const pending = t.remove();
    await new Promise((r) => setTimeout(r, 20));
    t.sessions.setActiveAccount(t.user, third);
    t.sessions.removeAccount(t.user, t.second);
    release();
    await held;
    assert.match(textOf(await pending), /account changed/);
    assert.equal(t.sessions.getActiveAccountId(t.user), third);
    assert.equal(t.sessions.getSession(t.user)?.getSessionString(), "third", "the account active now is connected");
    assert.deepEqual(t.done, []);
  });

  it("falls back to the primary when the active account's record is gone", async () => {
    const t = await setup();
    t.sessions.setActiveAccount(t.user, t.second);
    // biome-ignore lint/suspicious/noExplicitAny: a removal that did not touch active_account.
    (t.sessions as any).db.exec("DELETE FROM telegram_accounts");
    assert.match(textOf(await t.remove()), /account changed/);
    assert.equal(t.sessions.getActiveAccountId(t.user), 0);
    await t.remove();
    assert.deepEqual(t.done, ["primary"]);
  });

  /** Telegram rejects the session, and its row is removed at the given read of the account. */
  const revokedAtRead = async (read: number) => {
    const t = await setup();
    // biome-ignore lint/suspicious/noExplicitAny: the row removal alone, without the teardown around it.
    const db = (t.sessions as any).db;
    t.onCheck((client) => {
      client.connected = false;
      client.lastError = "AUTH_KEY_UNREGISTERED";
      let reads = 0;
      const original = t.sessions.getAccountAttachmentId.bind(t.sessions);
      t.sessions.getAccountAttachmentId = (...args) => {
        if (++reads === read) db.exec("DELETE FROM user_sessions");
        return original(...args);
      };
    });
    const res = await t.remove();
    assert.deepEqual(t.done, []);
    assert.deepEqual(t.audit, ["error"]);
    return textOf(res);
  };

  it("still says the session was revoked, whenever its record disappears", async () => {
    for (const read of [1, 2]) assert.equal(await revokedAtRead(read), SESSION_REVOKED_MSG, `read ${read}`);
  });
});
