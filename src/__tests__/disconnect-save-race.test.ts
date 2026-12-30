/**
 * Idle disconnect vs a new login (13.12.2026).
 *
 * A QR login saves the new session string without the per-user lock and adopts the new
 * client afterwards. A disconnect queued in between still saw the old client and wrote its
 * string back over the new login; the adoption then revoked that old key, so after the next
 * restart the stored session was dead and the user (the review demo account too) was signed
 * out. An admin import was overwritten the same way. The disconnect now writes only while
 * the row still holds the string its pooled client was built from.
 */
process.env.ISSUER ??= "https://disconnect-save-race-test.invalid";
process.env.TELEGRAM_API_ID ??= "12345";
process.env.TELEGRAM_API_HASH ??= "test-hash";
process.env.MCP_TELEGRAM_TELEMETRY ??= "off";

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { TelegramService } from "@overpod/mcp-telegram/service";
import type { SessionManager as SessionManagerType } from "../session-manager.js";

const { SessionManager } = (await import("../session-manager.js")) as {
  SessionManager: typeof SessionManagerType;
};
// Dynamic: crypto.ts reads the config (ISSUER) at load, after the env lines above.
const { decryptSecret } = await import("../crypto.js");

/** Telegram client double whose session string the test can change (defensive save branch). */
class FakeClient {
  logouts = 0;
  constructor(public session: string) {}
  getSessionString(): string {
    return this.session;
  }
  isConnected(): boolean {
    return true;
  }
  async ensureConnected(): Promise<boolean> {
    return true;
  }
  async disconnect(): Promise<void> {}
  async connect(): Promise<boolean> {
    return true;
  }
  async getMe() {
    return { id: 42 };
  }
  async logOut(): Promise<boolean> {
    this.logouts++;
    return true;
  }
}

const settle = () => new Promise((r) => setTimeout(r, 20));
const asService = (c: FakeClient) => c as unknown as TelegramService;

/** "alice" signed in with `initial`: row stored, client pooled. */
async function signedIn(initial: string, dbPath = ":memory:") {
  const sm = new SessionManager(dbPath, () => ({}) as unknown as TelegramService);
  const client = new FakeClient(initial);
  await sm.completeLogin("alice", "42", initial, asService(client));
  const stored = () => {
    const row = sm.getDb().prepare("SELECT session_string FROM user_sessions WHERE user_id = 'alice'").get() as
      | { session_string: string }
      | undefined;
    return row ? decryptSecret(row.session_string) : undefined;
  };
  return { sm, client, stored };
}

describe("idle disconnect does not undo a newer login", () => {
  it("a disconnect after another container stored a login keeps that login", async () => {
    const { sm, client: old, stored } = await signedIn("session-A");
    // Rolling update: the other container shares the database, but not the lock.
    sm.saveSessionString("alice", "session-B", "42");
    sm.disconnectUser("alice");
    const fresh = new FakeClient("session-B");
    await sm.completeLogin("alice", "42", "session-B", asService(fresh));
    await settle();

    assert.equal(stored(), "session-B", "the stale pooled string must not replace the new login");
    assert.equal(sm.getSession("alice"), asService(fresh));
    assert.equal(old.logouts, 1, "the old key is still revoked");

    // The new client's own idle disconnect stores nothing new and keeps the row.
    sm.disconnectUser("alice");
    await settle();
    assert.equal(stored(), "session-B");
    sm.close();
  });

  it("an imported session is not overwritten by the pooled client", async () => {
    const { sm, stored } = await signedIn("session-A");
    sm.saveSessionString("alice", "imported-session", null);
    sm.disconnectUser("alice");
    await settle();
    assert.equal(stored(), "imported-session");
    sm.close();
  });

  it("a removed row is not brought back by the disconnect", async () => {
    const { sm, stored } = await signedIn("session-A");
    sm.getDb().prepare("DELETE FROM user_sessions WHERE user_id = 'alice'").run();
    sm.disconnectUser("alice");
    await settle();
    assert.equal(stored(), undefined);
    sm.close();
  });

  it("a changed client string is saved, and the dead-session fence follows it", async () => {
    const { sm, client, stored } = await signedIn("session-A");
    client.session = "session-A-dc4";
    sm.disconnectUser("alice");
    await settle();
    assert.equal(stored(), "session-A-dc4");

    // Telegram later rejects this client: the cleanup must recognise the stored row as the
    // rejected one, not skip it as "credentials changed since".
    let destroyed: boolean | undefined;
    sm.setOnSessionDead(async (userId, fp) => {
      destroyed = await sm.destroyDeadSession(userId, fp, () => {});
    });
    sm.reportDeadSession("alice", asService(client));
    await settle();
    assert.equal(destroyed, true);
    assert.equal(stored(), undefined);
    sm.close();
  });
  it("a login stored by another container between the read and the write survives", async () => {
    const { Database } = await import("bun:sqlite");
    const dir = mkdtempSync(join(tmpdir(), "disconnect-race-"));
    try {
      const path = join(dir, "cloud.db");
      const { sm, client, stored } = await signedIn("session-A", path);
      const other = new Database(path);
      // A changed client string, so this disconnect would write; the other container's QR save lands
      // right after our read.
      client.session = "session-A-dc4";
      const db = sm.getDb();
      const prepare = db.prepare.bind(db);
      db.prepare = ((sql: string) => {
        const stmt = prepare(sql);
        if (!sql.startsWith("SELECT session_string FROM user_sessions")) return stmt;
        const get = stmt.get.bind(stmt);
        stmt.get = ((...args: unknown[]) => {
          const row = get(...(args as []));
          other.prepare("UPDATE user_sessions SET session_string = ? WHERE user_id = 'alice'").run("session-B");
          return row;
        }) as typeof stmt.get;
        return stmt;
      }) as typeof db.prepare;
      sm.disconnectUser("alice");
      await settle();
      assert.equal(stored(), "session-B");
      other.close();
      sm.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a row this process cannot decrypt is left alone", async () => {
    const { sm, client } = await signedIn("session-A");
    // Another container with a different key stored its login; here it is unreadable.
    const foreign = "v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBBBB";
    sm.getDb().prepare("UPDATE user_sessions SET session_string = ? WHERE user_id = 'alice'").run(foreign);
    client.session = "session-A-dc4";
    sm.disconnectUser("alice");
    await settle();
    const row = sm.getDb().prepare("SELECT session_string FROM user_sessions WHERE user_id = 'alice'").get() as {
      session_string: string;
    };
    assert.equal(row.session_string, foreign);
    sm.close();
  });

  it("a client of unknown origin never replaces a stored session", async () => {
    // Pooled with no string (no fingerprint), then it got an unauthorised key of its own.
    const client = new FakeClient("");
    const sm = new SessionManager(":memory:", () => asService(client));
    await sm.getOrCreateSession("alice");
    sm.saveSessionString("alice", "session-B", "42");
    client.session = "unauthorised-key";
    sm.disconnectUser("alice");
    await settle();
    const row = sm.getDb().prepare("SELECT session_string FROM user_sessions WHERE user_id = 'alice'").get() as {
      session_string: string;
    };
    assert.equal(decryptSecret(row.session_string), "session-B");
    sm.close();
  });
});

describe("a login does not revoke its own key", () => {
  it("a second client already built from the new string is disconnected, not logged out", async () => {
    const { sm } = await signedIn("session-A");
    // QR saved B; a request in between rebuilt the pool entry from the row.
    sm.saveSessionString("alice", "session-B", "42");
    const duplicate = new FakeClient("session-B");
    await sm.completeLogin("alice", "42", "session-B", asService(duplicate));
    const fresh = new FakeClient("session-B");
    await sm.completeLogin("alice", "42", "session-B", asService(fresh));
    await settle();
    assert.equal(duplicate.logouts, 0, "logOut would revoke the login just made");
    assert.equal(sm.getSession("alice"), asService(fresh));
    sm.close();
  });
});
