/**
 * QR logins of the primary and of secondary accounts against a small model of Telegram:
 * whose session a string is, and which sessions are still authorized.
 */
process.env.ISSUER ??= "https://test.example.com";
process.env.TELEGRAM_API_ID ??= "12345";
process.env.TELEGRAM_API_HASH ??= "test-hash";

import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { TelegramService } from "@overpod/mcp-telegram/service";

const { AmbiguousAccountError, ImportConflictError, SessionManager } = await import("../session-manager.js");
const { handleAddAccountQr, handleOAuthQrLogin, handleQrLogin } = await import("../qr-login.js");
const { config } = await import("../config.js");

const CONNECT_MS = config.telegramConnectTimeoutMs;
afterEach(() => {
  config.telegramConnectTimeoutMs = CONNECT_MS;
});

interface Account {
  id: number;
  username?: string;
}

const ME = { id: 1, username: "own" };

/** `telegram`: of another world, for two containers that share it and the database. */
function world(dbPath = ":memory:", telegram?: { accounts: Map<string, Account>; revoked: Set<string> }) {
  const accounts = telegram?.accounts ?? new Map<string, Account>();
  const revoked = telegram?.revoked ?? new Set<string>();
  const silent = new Set<string>();
  /** Sessions that Telegram answers with an RPC error: on connect, or on the first call after it. */
  const failing = new Map<string, { on: "connect" | "getMe"; code: string }>();
  /** Calls that wait for the test: "connect a", "getMe a", "logOut a"; "answer a" is getMe on its way back. */
  const held = new Map<string, Promise<void>>();
  let connects = 0;
  class Client {
    private live = false;
    private session = "";
    lastError = "";
    async connect() {
      connects++;
      await held.get(`connect ${this.session}`);
      this.lastError = silent.has(this.session)
        ? "Network error: timeout"
        : failing.get(this.session)?.on === "connect"
          ? `Connection error: ${failing.get(this.session)?.code}`
          : revoked.has(this.session)
            ? "Session revoked. Run telegram-login to re-authenticate."
            : "";
      this.live = this.lastError === "";
      return this.live;
    }
    isConnected() {
      if (revoked.has(this.session)) this.live = false;
      return this.live;
    }
    async ensureConnected() {
      return this.isConnected() || this.connect();
    }
    async disconnect() {
      this.live = false;
    }
    async logOut() {
      await held.get(`logOut ${this.session}`);
      if (!this.live) return false;
      revoked.add(this.session);
      this.live = false;
      return true;
    }
    async getMe() {
      await held.get(`getMe ${this.session}`);
      if (!this.live) throw new Error("Not connected");
      const failure = failing.get(this.session);
      if (failure) throw Object.assign(new Error(failure.code), { errorMessage: failure.code });
      const me = accounts.get(this.session);
      await held.get(`answer ${this.session}`);
      return me;
    }
    markUnhealthy() {
      this.live = false;
    }
    setSessionString(s: string) {
      this.session = s;
    }
    getSessionString() {
      return this.session;
    }
  }
  const clients: Client[] = [];
  const sm = new SessionManager(dbPath, () => {
    const client = new Client();
    clients.push(client);
    return client as unknown as TelegramService;
  });
  if (!sm.getPrimaryTelegramId("own")) {
    accounts.set("p", ME);
    sm.saveSessionString("own", "p", "1");
  }
  const scan = async (session: string, account: Account) => {
    accounts.set(session, account);
    const client = sm.createTempTelegram();
    client.setSessionString(session);
    await client.connect();
    return client;
  };
  return {
    sm,
    accounts,
    revoked,
    silent,
    failing,
    held,
    /** Sessions with a live connection. */
    live: () => clients.filter((c) => c.isConnected()).map((c) => c.getSessionString()),
    /** Make a call wait; returns what lets it go on. */
    hold: (call: string) => {
      let release = () => {};
      held.set(call, new Promise((resolve) => (release = resolve)));
      return () => {
        held.delete(call);
        release();
      };
    },
    connects: () => connects,
    scan,
    /** What handleAddAccountQr does after a scan. */
    add: async (session: string, account: Account, label: string | null = null) =>
      sm.attachAccount(
        "own",
        account,
        session,
        await scan(session, account),
        label,
        sm.getAccountAttachmentId("own", 0),
      ),
    /** What the primary QR flows do after a scan. */
    login: async (session: string, account: Account, userId = "own") =>
      sm.completeLogin(userId, String(account.id), session, await scan(session, account)),
    /** Who the tools act as now. */
    actsAs: async () => (await (await sm.ensureActiveSession("own")).getMe()) as unknown as Account,
    stored: (accountId: number) =>
      sm
        .getDb()
        .prepare("SELECT session_string, telegram_id FROM telegram_accounts WHERE account_id = ?")
        .get(accountId) as { session_string: string; telegram_id: string | null } | null,
    secondaries: () => sm.listAccounts("own").filter((a) => !a.isPrimary),
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const BOB = { id: 100, username: "bob" };
const NEW_BOB = { id: 200, username: "bob" };

describe("attachAccount", () => {
  it("does not hand the row of a username's former holder to the present one", async () => {
    const w = world();
    const first = await w.add("a", BOB, "Work");
    assert.equal((await w.actsAs()).id, 100);
    const second = await w.add("b", NEW_BOB);
    await settle();

    assert.notEqual(second, first);
    assert.equal((await w.actsAs()).id, 200, "messages go out from the account that was just added");
    assert.deepEqual(
      w.secondaries().map((a) => [a.accountId, a.telegramUserId, a.label, a.isActive]),
      [
        [first, "100", "Work", false],
        [second, "bob", null, true],
      ],
    );
    w.sm.setActiveAccount("own", first as number);
    assert.equal((await w.actsAs()).id, 100, "the former holder still works");
    assert.deepEqual([...w.revoked], []);
  });

  it("puts the new session of the same account to work and ends the old one", async () => {
    const w = world();
    const id = await w.add("a", BOB, "Work");
    const old = await w.sm.ensureActiveSession("own");
    assert.equal(await w.add("a2", BOB), id);
    await settle();

    const now = await w.sm.ensureActiveSession("own");
    assert.notEqual(now, old);
    assert.equal(now.getSessionString(), "a2");
    assert.equal(w.stored(id as number)?.session_string, "a2");
    assert.equal(w.secondaries()[0].label, "Work", "a label is not lost by signing in again without one");
    assert.deepEqual([...w.revoked], ["a"]);
  });

  it("ends the old session also when nothing was connected (after a restart)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "accounts-"));
    try {
      const before = world(join(dir, "s.db"));
      await before.add("a", BOB);
      const w = world(join(dir, "s.db"), before);
      await w.add("a2", BOB);
      await settle();
      assert.deepEqual([...w.revoked], ["a"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the session when the very same one is attached again", async () => {
    const w = world();
    await w.add("a", BOB);
    await w.add("a", BOB);
    await settle();
    assert.deepEqual([...w.revoked], []);
    assert.equal((await w.actsAs()).id, 100);
  });

  it("knows an account that has changed its name", async () => {
    const w = world();
    const id = await w.add("a", BOB);
    assert.equal(await w.add("a2", { id: 100, username: "bobby" }), id);
    assert.deepEqual(
      w.secondaries().map((a) => a.telegramUserId),
      ["bobby"],
    );
  });

  it("two accounts can swap their names", async () => {
    const w = world();
    const a = await w.add("a", { id: 11, username: "one" });
    const b = await w.add("b", { id: 22, username: "two" });
    assert.equal(await w.add("a2", { id: 11, username: "two" }), a);
    assert.equal(await w.add("b2", { id: 22, username: "one" }), b);
    assert.deepEqual(
      w.secondaries().map((x) => [x.accountId, x.telegramUserId]),
      [
        [a, "two"],
        [b, "one"],
      ],
    );
  });

  it("does not depend on the case of a username", async () => {
    const w = world();
    const first = await w.add("a", { id: 11, username: "Bob" });
    const second = await w.add("b", { id: 22, username: "bob" });
    assert.notEqual(first, second);
    assert.deepEqual(
      w.secondaries().map((a) => a.telegramUserId),
      ["11", "bob"],
    );
  });

  describe("rows from before the Telegram id was stored", () => {
    const legacy = async (w: ReturnType<typeof world>, name: string, session: string, account: Account) => {
      w.accounts.set(session, account);
      return w.sm.addAccount("own", name, session, "Old");
    };

    it("the same account keeps its row", async () => {
      const w = world();
      const id = await legacy(w, "bob", "a", BOB);
      assert.equal(await w.add("a2", BOB), id);
      await settle();
      assert.equal(w.stored(id)?.telegram_id, "100");
      assert.deepEqual([...w.revoked], ["a"]);
    });

    it("another account under the name is told apart, and shown under its present name", async () => {
      const w = world();
      const id = await legacy(w, "bob", "a", { id: 100, username: "bob_old" });
      const second = await w.add("b", NEW_BOB);
      assert.deepEqual(
        w.secondaries().map((a) => [a.accountId, a.telegramUserId]),
        [
          [id, "bob_old"],
          [second, "bob"],
        ],
      );
      assert.equal(w.stored(id)?.telegram_id, "100");
      await settle();
      assert.deepEqual([...w.revoked], []);
    });

    it("two rows of one account become one", async () => {
      const w = world();
      await legacy(w, "bob", "a", BOB);
      await legacy(w, "bobby", "a2", BOB);
      const id = await w.add("a3", { id: 100, username: "bobby" });
      await settle();
      assert.deepEqual(
        w.secondaries().map((a) => [a.accountId, a.telegramUserId]),
        [[id, "bobby"]],
      );
      assert.deepEqual([...w.revoked].sort(), ["a", "a2"]);
      assert.equal(w.sm.getActiveCount(), 1, "no client of the dropped row is left in the pool");
      assert.equal((await w.actsAs()).id, 100);
    });

    it("nothing changes while Telegram does not say whose the row is", async () => {
      const w = world();
      const id = await legacy(w, "bob", "a", BOB);
      w.silent.add("a");
      assert.equal(await w.add("b", NEW_BOB), "unclear");
      assert.equal(w.stored(id)?.session_string, "a");
      assert.equal(w.secondaries().length, 1);
      assert.equal(w.sm.getActiveAccountId("own"), 0);
    });

    it("the same goes for a silent row under another name: it may be this very account", async () => {
      const w = world();
      await legacy(w, "bob", "a", BOB);
      w.silent.add("a");
      assert.equal(await w.add("a2", { id: 100, username: "bobby" }), "unclear");
      w.silent.delete("a");
      await w.add("a3", { id: 100, username: "bobby" });
      assert.equal(w.secondaries().length, 1);
    });

    it("so does an account that does not answer who it is in time", async () => {
      config.telegramConnectTimeoutMs = 30;
      const w = world();
      await legacy(w, "bob", "a", BOB);
      w.hold("getMe a");
      assert.equal(await w.add("b", NEW_BOB), "unclear");
    });

    it("a session that Telegram answers with an error does not block the name for ever", async () => {
      for (const on of ["connect", "getMe"] as const) {
        const w = world();
        const id = await legacy(w, "bob", "a", BOB);
        w.failing.set("a", { on, code: "AUTH_KEY_DUPLICATED" });
        const second = await w.add("b", NEW_BOB);
        assert.deepEqual(
          w.secondaries().map((a) => [a.accountId, a.telegramUserId]),
          [
            [id, `account-${id}`],
            [second, "bob"],
          ],
          on,
        );
        assert.equal(w.stored(id)?.session_string, "a", "it may work again");
      }
    });

    it("a flood wait is no such answer: it passes", async () => {
      for (const on of ["connect", "getMe"] as const) {
        const w = world();
        await legacy(w, "bob", "a", BOB);
        w.failing.set("a", { on, code: "FLOOD_WAIT_3" });
        assert.equal(await w.add("b", NEW_BOB), "unclear", on);
      }
    });

    describe("an account that has two rows, as its first one could not be asked", () => {
      const twoRows = async () => {
        const w = world();
        const old = await legacy(w, "bob", "a", BOB);
        w.failing.set("a", { on: "connect", code: "AUTH_KEY_DUPLICATED" });
        const id = (await w.add("a2", BOB, "Current")) as number;
        w.failing.clear();
        return { w, old, id };
      };

      it("keeps both, with their sessions, when another account signs in", async () => {
        const { w, old, id } = await twoRows();
        w.revoked.add("a2");
        await w.add("c", { id: 300, username: "carol" });
        await settle();
        assert.deepEqual([...w.revoked], ["a2"], "nothing is ended: which session works is not known for sure");
        assert.equal((await w.sm.ensureAccountSession("own", old)).isConnected(), true);
        assert.equal(w.stored(id)?.session_string, "a2");
      });

      it("gets one row when it signs in itself, under the label used last", async () => {
        const { w, old } = await twoRows();
        w.sm.getDb().prepare("UPDATE telegram_accounts SET last_used_at = '2020-01-01' WHERE account_id = ?").run(old);
        await w.add("a3", BOB);
        await settle();
        assert.deepEqual(
          w.secondaries().map((a) => [a.telegramUserId, a.label]),
          [["bob", "Current"]],
        );
        assert.deepEqual([...w.revoked].sort(), ["a", "a2"]);
        assert.equal((await w.actsAs()).id, 100);
      });
    });

    it("two accounts that have swapped their names can both sign in again", async () => {
      const w = world();
      const first = await legacy(w, "bob", "a", { id: 100, username: "bobby" });
      const second = await legacy(w, "bobby", "b", { id: 200, username: "bob" });
      assert.equal(await w.add("a2", { id: 100, username: "bobby" }), first);
      assert.equal(await w.add("b2", { id: 200, username: "bob" }), second);
      assert.deepEqual(
        w.secondaries().map((a) => a.telegramUserId),
        ["bobby", "bob"],
      );
    });

    it("a refused session under another name stays: its owner may want to see it", async () => {
      const w = world();
      const id = await legacy(w, "carol", "c", { id: 300, username: "carol" });
      w.revoked.add("c");
      await w.add("b", NEW_BOB);
      assert.equal(w.stored(id)?.session_string, "c");
    });

    it("a label survives when two rows become one", async () => {
      const w = world();
      w.accounts.set("a", BOB);
      w.accounts.set("a2", BOB);
      w.sm.addAccount("own", "bob", "a", null);
      w.sm.addAccount("own", "bobby", "a2", "Work");
      await w.add("a3", BOB);
      assert.deepEqual(
        w.secondaries().map((a) => a.label),
        ["Work"],
      );
    });

    it("a second login waits until the first one has sorted the rows out", async () => {
      const w = world();
      await legacy(w, "bob", "a", BOB);
      const release = w.hold("connect a");
      let asked = 0;
      // biome-ignore lint/suspicious/noExplicitAny: the private step that asks a stored session whose it is.
      const sm = w.sm as any;
      const ask = sm.connectSecondary.bind(sm);
      sm.connectSecondary = (...args: unknown[]) => {
        asked++;
        return ask(...args);
      };
      const first = w.add("a2", BOB);
      const second = w.add("c", { id: 300, username: "carol" });
      await settle();
      assert.equal(asked, 1, "what the second one saw of the row would be outdated by its turn");
      release();
      await Promise.all([first, second]);
      assert.deepEqual(
        w.secondaries().map((a) => a.telegramUserId),
        ["bob", "carol"],
      );
    });

    it("a refused session leaves the name, and its label and row are not inherited", async () => {
      const w = world();
      const id = await legacy(w, "bob", "a", BOB);
      w.revoked.add("a");
      const second = await w.add("b", NEW_BOB);
      assert.notEqual(second, id);
      assert.deepEqual(
        w.secondaries().map((a) => [a.accountId, a.label]),
        [[second, null]],
      );
    });
  });

  describe("an id left by a version that only replaces the session (rollback, rolling update)", () => {
    /** @bob (100), then the older version gave the row to the new @bob (200): the id stayed. */
    const afterRollback = async () => {
      const w = world();
      const id = (await w.add("a", BOB, "First")) as number;
      w.accounts.set("b", NEW_BOB);
      w.sm.addAccount("own", "bob", "b", "Second");
      return { w, id };
    };

    it("does not count when the present account signs in", async () => {
      const { w, id } = await afterRollback();
      assert.equal(await w.add("b2", NEW_BOB), id);
      await settle();
      assert.equal(w.secondaries().length, 1);
      assert.equal(w.stored(id)?.telegram_id, "200");
      assert.equal((await w.actsAs()).id, 200);
    });

    it("is not in the way of the account it belongs to", async () => {
      const w = world();
      w.accounts.set("c", { id: 300 });
      w.accounts.set("d", { id: 400 });
      w.sm.addAccount("own", "carol", "c", null);
      const wrong = w.sm.addAccount("own", "dave", "d", null);
      w.sm
        .getDb()
        .prepare("UPDATE telegram_accounts SET telegram_id = '300', telegram_id_session = 'x' WHERE account_id = ?")
        .run(wrong);
      await w.add("a", BOB);
      assert.deepEqual(
        w.secondaries().map((a) => w.stored(a.accountId)?.telegram_id),
        ["300", "400", "100"],
      );
    });

    it("does not give the row to the former account", async () => {
      const { w, id } = await afterRollback();
      const back = await w.add("a2", BOB);
      await settle();
      assert.notEqual(back, id);
      assert.equal(w.stored(id)?.session_string, "b", "the session of the other account is kept");
      assert.deepEqual(
        w.secondaries().map((a) => [a.telegramUserId, a.label]),
        [
          ["200", "Second"],
          ["bob", null],
        ],
      );
      assert.ok(!w.revoked.has("b"));
    });
  });

  it("logins of one owner at the same moment do not get in each other's way", async () => {
    const w = world();
    const [a, b, c] = await Promise.all([w.add("a", BOB), w.add("b", NEW_BOB), w.add("a2", BOB)]);
    await settle();
    assert.equal(a, c);
    assert.notEqual(a, b);
    assert.equal(w.secondaries().length, 2);
    assert.equal(w.stored(a as number)?.session_string, "a2");
    assert.deepEqual([...w.revoked], ["a"]);
  });

  it("a connect on the old session that is under way does not come back after the login", async () => {
    const w = world();
    const id = (await w.add("a", BOB)) as number;
    const { sessions } = w.sm as unknown as { sessions: Map<string, unknown> };
    sessions.delete(`own#${id}`);
    const release = w.hold("connect a");
    const slow = w.sm.ensureActiveSession("own");
    await w.add("a2", BOB);
    release();
    assert.equal((await slow).getSessionString(), "a2", "the call that waited gets the new client");
    await settle();
    assert.equal(w.sm.getSession("own")?.getSessionString(), "a2");
  });

  it("stores nothing when the owner disconnects meanwhile, also if somebody signs in again", async () => {
    for (const signsInAgain of [false, true]) {
      const w = world();
      w.accounts.set("a", BOB);
      w.sm.addAccount("own", "bob", "a", null);
      const release = w.hold("getMe a");
      const adding = w.add("c", { id: 300, username: "carol" });
      await settle();
      await w.sm.destroyUserSession("own");
      if (signsInAgain) await w.login("c2", { id: 300, username: "carol" });
      release();
      assert.equal(await adding, "unclear");
      assert.equal(w.secondaries().length, 0);
      assert.equal(w.sm.getActiveAccountId("own"), 0);
    }
  });

  it("a login that waited for its turn does not go to a new owner of the key", async () => {
    for (const change of ["signs in", "is imported"]) {
      const w = world();
      w.accounts.set("a", BOB);
      w.sm.addAccount("own", "bob", "a", null);
      const release = w.hold("getMe a");
      const first = w.add("c", { id: 300, username: "carol" });
      const second = w.add("d", { id: 400, username: "dave" });
      await settle();
      if (change === "signs in") {
        await w.sm.destroyUserSession("own");
        await w.login("n", { id: 77, username: "own" });
      } else {
        w.accounts.set("n", { id: 77 });
        await w.sm.importSession("own", "n");
      }
      release();
      assert.deepEqual(await Promise.all([first, second]), ["unclear", "unclear"], change);
      assert.ok(!w.secondaries().some((a) => ["carol", "dave"].includes(a.telegramUserId)), change);
    }
  });

  it("an account removed while its owner adds it again is there once, with the new session", async () => {
    const w = world();
    w.accounts.set("a", BOB);
    const old = w.sm.addAccount("own", "bob", "a", null);
    const release = w.hold("getMe a");
    const adding = w.add("a2", BOB);
    await settle();
    w.sm.removeAccount("own", old);
    release();
    const id = await adding;
    assert.deepEqual(
      w.secondaries().map((a) => [a.accountId, a.isActive]),
      [[id, true]],
    );
    assert.equal((await w.sm.ensureActiveSession("own")).getSessionString(), "a2");
  });

  it("refuses the primary account, by id and not by name", async () => {
    const w = world();
    assert.equal(await w.add("p2", { id: 1, username: "renamed" }), "already_primary");
    const other = await w.add("x", { id: 555, username: "own" });
    assert.equal(typeof other, "number");
    assert.throws(() => w.sm.resolveAccount("own", "@own"), AmbiguousAccountError);
    assert.equal(w.sm.resolveAccount("own", String(other))?.accountId, other);
    assert.equal(w.sm.resolveAccount("own", "primary")?.accountId, 0);
  });

  it("an account shown by its number can be chosen by it", async () => {
    const w = world();
    const first = await w.add("a", BOB);
    await w.add("b", NEW_BOB);
    assert.equal(w.sm.resolveAccount("own", "@100")?.accountId, first);
    assert.equal(w.sm.resolveAccount("own", "100")?.accountId, first);
    assert.equal(w.sm.resolveAccount("own", "2abc"), null, "not account 2");
  });

  it("owners do not share accounts", async () => {
    const w = world();
    await w.add("a", BOB);
    w.sm.saveSessionString("other", "q", "2");
    const other = await w.sm.attachAccount(
      "other",
      BOB,
      "o",
      await w.scan("o", BOB),
      null,
      w.sm.getAccountAttachmentId("other", 0),
    );
    await settle();
    assert.equal(w.secondaries().length, 1);
    assert.equal(w.sm.listAccounts("other")[1].accountId, other);
    assert.deepEqual([...w.revoked], []);
  });
});

describe("completeLogin", () => {
  const stored = (w: ReturnType<typeof world>) =>
    w.sm.getDb().prepare("SELECT session_string FROM user_sessions WHERE user_id = 'own'").get() as {
      session_string: string;
    };

  it("ends the session it replaces, connected or not", async () => {
    for (const isConnected of [true, false]) {
      const w = world();
      w.accounts.set("a", ME);
      w.sm.saveSessionString("own", "a", "1");
      if (isConnected) await w.sm.getOrCreateSession("own");
      assert.equal(await w.login("a2", ME), true);
      await settle();
      assert.deepEqual([...w.revoked], ["a"], `connected: ${isConnected}`);
      assert.equal((await w.sm.getOrCreateSession("own")).getSessionString(), "a2");
    }
  });

  it("leaves a session alone when its owner is not known", async () => {
    // Even if it is the same account: an imported session may be in use elsewhere, and a second
    // connection on its key would break it.
    const w = world();
    w.accounts.set("imported", ME);
    w.sm.saveSessionString("own", "imported", null);
    await w.login("a", ME);
    await settle();
    assert.deepEqual([...w.revoked], []);
    assert.equal(w.connects(), 1, "only the login itself");
    assert.equal(stored(w).session_string, "a");

    await w.sm.importSession("own", "imported");
    await w.sm.getOrCreateSession("own");
    await w.login("b", ME);
    await settle();
    assert.deepEqual([...w.revoked], []);
    assert.deepEqual(w.live(), ["b"]);
  });

  it("does not end a session that turns out to be another account's", async () => {
    const w = world();
    w.accounts.set("p", { id: 999 });
    await w.login("a", ME);
    await settle();
    assert.deepEqual([...w.revoked], []);
    assert.deepEqual(w.live(), ["a"]);
  });

  it("does not take a row that belongs to another account by now", async () => {
    const w = world();
    w.accounts.set("a", ME);
    w.sm.saveSessionString("own", "a", "1");
    assert.equal(await w.login("b", { id: 2, username: "own" }), false);
    assert.equal(stored(w).session_string, "a");
    assert.notEqual((await w.sm.getOrCreateSession("own")).getSessionString(), "b");
  });

  it("an import at the same moment leaves one session, stored and in use", async () => {
    for (const importFirst of [true, false]) {
      const w = world();
      w.accounts.set("imp", { id: 7 });
      const client = await w.scan("qr", ME);
      const login = () => w.sm.completeLogin("own", "1", "qr", client);
      const load = () => w.sm.importSession("own", "imp");
      const loading = importFirst ? load() : undefined;
      const signedIn = login();
      if (loading) await loading;
      // An import that came later than a login it did not know of gives way.
      else await assert.rejects(load(), ImportConflictError);
      assert.equal(await signedIn, true);
      assert.equal(stored(w).session_string, "qr");
      assert.equal(w.sm.getSession("own"), client);
      assert.equal(
        (await w.sm.getOrCreateSession("own")).getSessionString(),
        stored(w).session_string,
        `import first: ${importFirst}`,
      );
    }
  });

  it("a session that an import has brought back is not ended", async () => {
    const w = world();
    const release = w.hold("getMe p");
    await w.login("a", ME);
    await settle();
    await w.sm.importSession("own", "p");
    release();
    await settle();
    assert.deepEqual([...w.revoked], []);
    assert.equal((await w.sm.getOrCreateSession("own")).getSessionString(), "p");
  });

  it("a session that is being ended cannot be imported, also not later or under another key", async () => {
    config.telegramConnectTimeoutMs = 30;
    const w = world();
    const release = w.hold("logOut p");
    await w.login("a", ME);
    await settle();
    await assert.rejects(w.sm.importSession("own", "p"), ImportConflictError);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The sign-out was given up on here, but Telegram may still carry it out.
    await assert.rejects(w.sm.importSession("own", "p"), ImportConflictError);
    await assert.rejects(w.sm.importSession("alias", "p"), ImportConflictError);
    release();
    assert.equal(stored(w).session_string, "a");
  });

  it("a session stored for another owner meanwhile is not ended", async () => {
    const w = world();
    const release = w.hold("getMe p");
    await w.login("a", ME);
    await settle();
    await w.sm.importSession("alias", "p");
    release();
    await settle();
    assert.deepEqual([...w.revoked], []);
    assert.equal((await w.sm.getOrCreateSession("alias")).isConnected(), true);
  });

  it("the answer of a session does not name the owner of one imported meanwhile", async () => {
    const w = world();
    w.sm.getDb().exec("UPDATE user_sessions SET telegram_id = NULL");
    w.accounts.set("n", { id: 77 });
    const release = w.hold("answer p");
    const key = w.sm.resolveAccountKey(ME);
    await settle();
    await w.sm.importSession("own", "n");
    release();
    assert.equal(await key, null);
    assert.equal(w.sm.getPrimaryTelegramId("own"), null);
  });
});

describe("two containers on one database (rolling update)", () => {
  it("the one that did not see the login takes the new session over", async () => {
    const dir = mkdtempSync(join(tmpdir(), "accounts-"));
    try {
      const a = world(join(dir, "s.db"));
      const id = (await a.add("a", BOB)) as number;
      const b = world(join(dir, "s.db"), a);
      await b.sm.getOrCreateSession("own");
      await b.sm.ensureActiveSession("own");

      await a.login("p2", ME);
      await a.add("a2", BOB);
      await settle();
      assert.deepEqual([...a.revoked].sort(), ["a", "p"]);
      assert.equal((await b.sm.getOrCreateSession("own")).getSessionString(), "p2");
      assert.equal((await b.sm.ensureAccountSession("own", id)).getSessionString(), "a2");
      a.sm.close();
      b.sm.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("two containers on one database (imports and reconnects)", () => {
  const pair = async (run: (a: ReturnType<typeof world>, b: ReturnType<typeof world>) => Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), "accounts-"));
    const a = world(join(dir, "s.db"));
    const b = world(join(dir, "s.db"), a);
    try {
      await run(a, b);
    } finally {
      a.sm.close();
      b.sm.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("one does not import what the other one is signing out", () =>
    pair(async (a, b) => {
      const release = a.hold("logOut p");
      await a.login("p2", ME);
      await settle();
      await assert.rejects(b.sm.importSession("own", "p"), ImportConflictError);
      release();
    }));

  it("a reconnect that waited while the row went to another account is not used", () =>
    pair(async (a, b) => {
      const id = (await a.add("a", BOB)) as number;
      const client = await b.sm.ensureAccountSession("own", id);
      await client.disconnect();
      const release = b.hold("connect a");
      const call = b.sm.ensureAccountSession("own", id);
      await settle();
      a.accounts.set("b", NEW_BOB);
      a.sm.addAccount("own", "bob", "b", null);
      release();
      assert.equal((await call).getSessionString(), "b");
    }));
});

describe("the database of an earlier version", () => {
  it("gets the missing column when the migration was interrupted between the two", () => {
    const dir = mkdtempSync(join(tmpdir(), "accounts-"));
    try {
      const path = join(dir, "s.db");
      new SessionManager(path).close();
      const db = new Database(path);
      db.exec("DROP INDEX idx_telegram_accounts_telegram_id");
      db.exec("ALTER TABLE telegram_accounts DROP COLUMN telegram_id_session");
      db.close();
      const sm = new SessionManager(path);
      const columns = sm.getDb().prepare("PRAGMA table_info(telegram_accounts)").all() as Array<{ name: string }>;
      assert.ok(columns.some((c) => c.name === "telegram_id_session"));
      sm.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("QR pages", () => {
  const read = async (stream: ReadableStream<Uint8Array>) => {
    const text = await new Response(stream).text();
    return [...text.matchAll(/^event: (\S+)\ndata: (.*)$/gm)].map(([, event, data]) => ({
      event,
      ...JSON.parse(data),
    }));
  };
  /** A page whose visitor scans with `account`; `session` is what the scan creates. */
  const page = (w: ReturnType<typeof world>, kind: "site" | "oauth" | "add", session: string, account: Account) => {
    w.accounts.set(session, account);
    const scan = async () => ({ ok: true, sessionString: session });
    const signal = new AbortController().signal;
    const oauth = {
      createBrowserHandoff: () => "ticket",
      createAuthCode: () => "code",
      codeRedirect: () => "https://client.example/cb",
      getClient: () => undefined,
    } as never;
    if (kind === "add") return handleAddAccountQr(w.sm, "own", null, signal, scan).then(read);
    if (kind === "site") return handleQrLogin(w.sm, "typed", signal, oauth, scan).then(read);
    const params = { clientId: "c", redirectUri: "r", state: "s", codeChallenge: "x", codeChallengeMethod: "S256" };
    return handleOAuthQrLogin(w.sm, oauth, params, undefined, signal, scan).then(read);
  };

  it("add: attaches the account and keeps its session", async () => {
    const w = world();
    const events = await page(w, "add", "a", BOB);
    await settle();
    assert.equal(events.at(-1)?.event, "added");
    assert.equal((await w.actsAs()).id, 100);
    assert.deepEqual([...w.revoked], []);
  });

  it("add: a link opened for one owner does not add to the next one", async () => {
    const w = world();
    const scan = async () => {
      await w.sm.destroyUserSession("own");
      await w.login("n", { id: 77, username: "own" });
      w.accounts.set("a", BOB);
      return { ok: true, sessionString: "a" };
    };
    const events = await read(await handleAddAccountQr(w.sm, "own", null, new AbortController().signal, scan));
    await settle();
    assert.equal(events.at(-1)?.code, "account_check");
    assert.equal(w.secondaries().length, 0);
    assert.ok(w.revoked.has("a"));
  });

  it("add: the primary account is refused, and the session of the scan is ended", async () => {
    const w = world();
    const events = await page(w, "add", "p2", ME);
    await settle();
    assert.equal(events.at(-1)?.code, "already_primary");
    assert.deepEqual([...w.revoked], ["p2"]);
  });

  it("oauth and site: a login takes the place of the one before", async () => {
    for (const [kind, last] of [
      ["oauth", "redirect"],
      ["site", "connected"],
    ] as const) {
      const w = world();
      if (kind === "site") w.silent.add("p"); // otherwise the scan is only a sign-in
      const events = await page(w, kind, "p2", ME);
      w.silent.clear();
      assert.equal(events.at(-1)?.event, last);
      assert.equal((await w.sm.getOrCreateSession("own")).getSessionString(), "p2");
      assert.ok(!w.revoked.has("p2"));
    }
  });

  it("site: a scan of a connected account is only a sign-in", async () => {
    const w = world();
    const events = await page(w, "site", "p2", ME);
    await settle();
    assert.equal(events.at(-1)?.event, "connected");
    assert.deepEqual([...w.revoked], ["p2"]);
    assert.equal((await w.sm.getOrCreateSession("own")).getSessionString(), "p");
  });

  it("a refusal is told at once and the stream ends, even if Telegram is silent about the sign-out", async () => {
    for (const kind of ["site", "oauth", "add"] as const) {
      const w = world();
      w.hold("logOut n");
      if (kind === "add") {
        w.accounts.set("a", BOB);
        w.sm.addAccount("own", "bob", "a", null);
        w.silent.add("a");
      } else {
        w.sm.resolveAccountKey = async () => null;
      }
      const events = await page(w, kind, "n", NEW_BOB);
      assert.equal(events.at(-1)?.code, "account_check", kind);
    }
  });

  it("a connection whose sign-out fails is closed", async () => {
    config.telegramConnectTimeoutMs = 30;
    const w = world();
    w.hold("logOut p2");
    await page(w, "add", "p2", ME);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.deepEqual(w.live(), []);
  });

  it("a row taken by another account just before the login is refused, and the session ended", async () => {
    for (const kind of ["site", "oauth"] as const) {
      const w = world();
      w.silent.add("p");
      w.sm.resolveAccountKey = async () => "own";
      const events = await page(w, kind, "n", NEW_BOB);
      await settle();
      assert.equal(events.at(-1)?.code, "account_check", kind);
      assert.deepEqual([...w.revoked], ["n"], kind);
    }
  });

  it("a scan that fails later on does not leave its session behind", async () => {
    const w = world();
    w.sm.attachAccount = async () => {
      throw new Error("database is locked");
    };
    const events = await page(w, "add", "n", NEW_BOB);
    await settle();
    assert.equal(events.at(-1)?.event, "error_msg");
    assert.deepEqual([...w.revoked], ["n"]);
  });
});
