/**
 * Durability policy (12.12.2026): the connection stays on `synchronous = FULL` so
 * revocations and deletions survive a host power loss, and only frequent bookkeeping writes
 * skip the WAL fsync through `relaxedWrite` (that fsync stalled the event loop for seconds).
 */
process.env.ISSUER ??= "https://db-synchronous-test.invalid";
process.env.TELEGRAM_API_ID ??= "12345";
process.env.TELEGRAM_API_HASH ??= "test-hash";
process.env.MCP_TELEGRAM_TELEMETRY ??= "off";

import type { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { TelegramService } from "@overpod/mcp-telegram/service";
import { relaxedWrite } from "../db-durability.js";
import type { SessionManager as SessionManagerType } from "../session-manager.js";
import { UsageTracker } from "../usage.js";

const { SessionManager } = (await import("../session-manager.js")) as {
  SessionManager: typeof SessionManagerType;
};
// Dynamic: crypto.ts reads the config (ISSUER) at load, after the env lines above.
const { decryptSecret } = await import("../crypto.js");

// 0 = OFF, 1 = NORMAL, 2 = FULL, 3 = EXTRA
const level = (db: Database) => (db.prepare("PRAGMA synchronous").get() as { synchronous: number }).synchronous;

function withManager(run: (sm: SessionManagerType, db: Database) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "db-synchronous-"));
  const sm = new SessionManager(join(dir, "cloud.db"), () => ({}) as unknown as TelegramService);
  try {
    run(sm, sm.getDb());
  } finally {
    sm.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Synchronous level seen by each write statement, recorded by wrapping `prepare`. */
function recordWriteLevels(db: Database, table: string): number[] {
  const seen: number[] = [];
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    const stmt = prepare(sql);
    if (!new RegExp(`^\\s*(INSERT INTO|UPDATE) ${table}\\b`).test(sql)) return stmt;
    const run = stmt.run.bind(stmt);
    stmt.run = ((...args: unknown[]) => {
      seen.push(level(db));
      return run(...(args as []));
    }) as typeof stmt.run;
    return stmt;
  }) as typeof db.prepare;
  return seen;
}

describe("database durability policy", () => {
  it("opens the database in WAL mode with synchronous = FULL", () => {
    withManager((_sm, db) => {
      assert.equal((db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode, "wal");
      assert.equal(level(db), 2);
    });
  });

  it("relaxedWrite runs the write under NORMAL and restores FULL, also after a throw", () => {
    withManager((_sm, db) => {
      assert.equal(
        relaxedWrite(db, () => level(db)),
        1,
      );
      assert.equal(level(db), 2);
      assert.throws(() =>
        relaxedWrite(db, () => {
          throw new Error("boom");
        }),
      );
      assert.equal(level(db), 2);
    });
  });

  it("relaxedWrite inside a transaction leaves the level to the enclosing commit", () => {
    withManager((sm, db) => {
      sm.saveSessionString("alice", "s");
      const inside = db.transaction(() =>
        relaxedWrite(db, () => {
          db.prepare("UPDATE user_sessions SET updated_at = datetime('now') WHERE user_id = 'alice'").run();
          return level(db);
        }),
      )();
      assert.equal(inside, 2, "no PRAGMA inside the transaction: SQLite would throw");
      assert.equal(level(db), 2);
      assert.ok(db.prepare("SELECT 1 FROM user_sessions WHERE user_id = 'alice'").get());
    });
  });

  /** Pool "alice" with a client built from `stored` whose string is now `pooled`, disconnect. */
  async function disconnectLevels(stored: string, pooled: string): Promise<{ levels: number[]; row: string }> {
    const dir = mkdtempSync(join(tmpdir(), "db-synchronous-"));
    const sm = new SessionManager(join(dir, "cloud.db"), () => ({}) as unknown as TelegramService);
    try {
      const db = sm.getDb();
      let current = stored;
      const client = {
        getSessionString: () => current,
        isConnected: () => true,
        disconnect: async () => {},
        logOut: async () => true,
      };
      await sm.adoptSession("alice", client as unknown as TelegramService);
      sm.saveSessionString("alice", stored);
      current = pooled;
      const levels = recordWriteLevels(db, "user_sessions");
      sm.disconnectUser("alice");
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(level(db), 2);
      const row = db.prepare("SELECT session_string FROM user_sessions WHERE user_id = 'alice'").get() as {
        session_string: string;
      };
      // Decrypt: when SESSION_ENCRYPTION_KEY is set, the row holds ciphertext.
      return { levels, row: decryptSecret(row.session_string) };
    } finally {
      sm.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("the idle disconnect of an unchanged session only touches the time, under NORMAL", async () => {
    const { levels, row } = await disconnectLevels("same-session", "same-session");
    assert.deepEqual(levels, [1]);
    assert.equal(row, "same-session");
  });

  it("the idle disconnect of a changed session string keeps the durable save", async () => {
    // The client this row was loaded into now holds a new string (defensive branch: the core
    // keeps it fixed today, a DC migration written back would look like this).
    const { levels, row } = await disconnectLevels("stored-session", "migrated-session");
    assert.deepEqual(levels, [2]);
    assert.equal(row, "migrated-session");
  });

  it("frequent bookkeeping writes skip the fsync, invalidations keep it", () => {
    withManager((sm, db) => {
      // A login or an import replaces the stored session: it must stay durable.
      const sessionLevels = recordWriteLevels(db, "user_sessions");
      sm.saveSessionString("alice", "s", "42");
      sm.saveSessionString("bob", "s", null);
      assert.deepEqual(sessionLevels, [2, 2]);

      // Before the tracker: its insert statement is prepared in the constructor.
      const usageLevels = recordWriteLevels(db, "usage_log");
      const usage = new UsageTracker(db);
      usage.logToolCall("alice", "telegram-status");
      assert.deepEqual(usageLevels, [1]);
      assert.equal(level(db), 2);

      const reviewLevels = recordWriteLevels(db, "review_tokens");
      const token = sm.createReviewToken("alice", "note", 3600);
      assert.ok(sm.resolveReviewToken(token));
      assert.deepEqual(reviewLevels, [2, 1], "issuing stays FULL, the use counter is relaxed");
    });
  });
});
