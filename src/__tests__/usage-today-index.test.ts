/**
 * The daily count is needed on every tool call, so it must come from memory: a read from a slow
 * disk stops the server. The usage_log indexes serve the start-up count and the admin reports.
 */

// `src/config.ts` validates env at import time; the logger pulls it in.
process.env.ISSUER ??= "https://db-test.invalid";
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "stub";

import { Database } from "bun:sqlite";
import { setSystemTime } from "bun:test";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { UsageTracker } from "../usage.js";

const { watchSlowQueries } = await import("../slow-queries.js");

const indexes = (db: Database) =>
  (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'usage_log'").all() as {
      name: string;
    }[]
  )
    .map((r) => r.name)
    .filter((n) => !n.startsWith("sqlite_"))
    .sort();

/** Finalized right away: an EXPLAIN statement left alive makes a later DROP INDEX fail with SQLITE_LOCKED. */
const planOf = (db: Database, sql: string, ...args: string[]) => {
  const st = db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
  try {
    return (st.all(...args) as { detail: string }[]).map((r) => r.detail).join(" | ");
  } finally {
    st.finalize();
  }
};

/** SQL that goes through `db` while `work` runs. */
const sqlDuring = (db: Database, work: () => void): string[] => {
  const originals = { prepare: db.prepare, query: db.query, run: db.run, exec: db.exec };
  const seen: string[] = [];
  const spies = Object.fromEntries(
    Object.entries(originals).map(([name, original]) => [
      name,
      (...args: unknown[]) => {
        seen.push(args[0] as string);
        return (original as (...a: unknown[]) => unknown).apply(db, args);
      },
    ]),
  );
  Object.assign(db, spies);
  try {
    work();
  } finally {
    Object.assign(db, originals);
  }
  return seen;
};

/** A database as v2.68.10 left it: populated, with the old (user_id) index and no composite. */
function legacyDb(): Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE usage_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      client TEXT NOT NULL DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_usage_user ON usage_log(user_id);
    CREATE INDEX idx_usage_created ON usage_log(created_at);
  `);
  const ins = db.prepare("INSERT INTO usage_log (user_id, tool_name, created_at) VALUES (?, 't', ?)");
  for (let i = 0; i < 50; i++) ins.run("u1", "2026-01-01 10:00:00");
  ins.run("u1", "2026-01-02 10:00:00");
  db.prepare("INSERT INTO usage_log (user_id, tool_name) VALUES (?, 't')").run("u1");
  db.prepare("INSERT INTO usage_log (user_id, tool_name) VALUES (?, 't')").run("u2");
  return db;
}

describe("usage_log (user_id, created_at) index", () => {
  it("fresh database gets the composite index at construction, without the old one", () => {
    const db = new Database(":memory:");
    new UsageTracker(db);
    assert.deepEqual(indexes(db), ["idx_usage_created", "idx_usage_user_created_client"]);
  });

  it("populated database is left alone at construction (build deferred past the old task's drain)", () => {
    const db = legacyDb();
    new UsageTracker(db);
    assert.deepEqual(indexes(db), ["idx_usage_created", "idx_usage_user"]);
  });

  it("ensureUserTimeIndex migrates a populated database and the daily count stays correct", () => {
    const db = legacyDb();
    const usage = new UsageTracker(db);
    assert.equal(usage.getTodayCount("u1"), 1);

    assert.deepEqual(usage.ensureUserTimeIndex(), { created: true, legacyDropped: true });
    assert.deepEqual(indexes(db), ["idx_usage_created", "idx_usage_user_created_client"]);
    assert.equal(usage.getTodayCount("u1"), 1);
    assert.equal(usage.getTodayCount("u2"), 1);
    assert.equal(usage.getTodayCount("nobody"), 0);
    usage.logToolCall("u1", "t2", "Claude");
    assert.equal(usage.getTodayCount("u1"), 2);

    // Idempotent: a second start finds nothing to do.
    assert.deepEqual(usage.ensureUserTimeIndex(), { created: false, legacyDropped: false });
  });

  it("a refused drop (SQLITE_LOCKED) keeps the composite index serving; a later call drops", () => {
    const db = legacyDb();
    const usage = new UsageTracker(db);
    // SQLite refuses DROP INDEX while another statement on the connection is still active
    // (an unfinalized EXPLAIN reliably does it). Injected here so the guard is tested alone.
    const realExec = db.exec.bind(db);
    let refuse = true;
    db.exec = ((sql: string) => {
      if (refuse && sql.startsWith("DROP INDEX"))
        throw Object.assign(new Error("database table is locked"), { code: "SQLITE_LOCKED" });
      return realExec(sql);
    }) as typeof db.exec;

    assert.deepEqual(usage.ensureUserTimeIndex(), { created: true, legacyDropped: false });
    assert.deepEqual(indexes(db), ["idx_usage_created", "idx_usage_user", "idx_usage_user_created_client"]);
    assert.equal(usage.getTodayCount("u1"), 1);

    refuse = false;
    assert.deepEqual(usage.ensureUserTimeIndex(), { created: false, legacyDropped: true });
    assert.deepEqual(indexes(db), ["idx_usage_created", "idx_usage_user_created_client"]);
  });

  it("the per-user queries that relied on (user_id) use the composite index", () => {
    const db = legacyDb();
    const usage = new UsageTracker(db);
    usage.ensureUserTimeIndex();
    assert.match(
      planOf(db, "SELECT user_id, COUNT(*) FROM usage_log GROUP BY user_id"),
      /idx_usage_user_created_client/,
    );
    assert.match(planOf(db, "SELECT DISTINCT user_id FROM usage_log"), /idx_usage_user_created_client/);
    assert.match(
      planOf(db, "SELECT tool_name, COUNT(*) FROM usage_log WHERE user_id = ? GROUP BY tool_name", "u1"),
      /idx_usage_user_created_client \(user_id=\?\)/,
    );
    assert.deepEqual(usage.getToolBreakdown("u1"), [{ toolName: "t", count: 52 }]);
  });
});

it("replaces the two-column index and covers the users report", () => {
  const db = legacyDb();
  db.exec("CREATE INDEX idx_usage_user_created ON usage_log(user_id, created_at)");
  new UsageTracker(db).ensureUserTimeIndex();
  assert.deepEqual(indexes(db), ["idx_usage_created", "idx_usage_user_created_client"]);
  assert.match(
    planOf(
      db,
      "SELECT user_id, COUNT(*), MIN(created_at), MAX(created_at), GROUP_CONCAT(DISTINCT NULLIF(client, '')) FROM usage_log GROUP BY user_id",
    ),
    /COVERING INDEX idx_usage_user_created_client/,
  );
  db.close();
});

describe("daily count", () => {
  afterEach(() => {
    setSystemTime();
  });

  it("starts from today's rows and then never reads the database", () => {
    const db = legacyDb();
    // Every read on the connection, statements prepared in advance included.
    const reads: string[] = [];
    watchSlowQueries(db, (kind, label) => kind === "read" && reads.push(label), 0);
    const usage = new UsageTracker(db);
    assert.ok(reads.includes("SELECT usage_log"), "the start-up count was not seen");
    reads.length = 0;

    assert.equal(usage.getTodayCount("u1"), 1);
    assert.equal(usage.getTodayCount("u2"), 1);
    assert.equal(usage.getTodayCount("nobody"), 0);
    usage.logToolCall("u1", "t2", "Claude");
    usage.logToolCall("nobody", "t2", "Claude");
    assert.equal(usage.getTodayCount("u1"), 2);
    assert.equal(usage.getTodayCount("nobody"), 1);
    assert.deepEqual(reads, []);
    // The rows are still written: the next start counts the same.
    assert.equal(new UsageTracker(db).getTodayCount("u1"), 2);
  });

  it("counts at start through the date index, not the whole user index", () => {
    const db = legacyDb();
    new UsageTracker(db).ensureUserTimeIndex();
    const sql = sqlDuring(db, () => new UsageTracker(db)).find((text) => text.includes("GROUP BY"));
    assert.ok(sql, "the start-up count was not captured");
    assert.match(planOf(db, sql, "2026-01-02"), /SEARCH usage_log USING INDEX idx_usage_created \(created_at>\?\)/);
  });

  it("starts over at midnight UTC", () => {
    setSystemTime(new Date("2026-12-25T23:59:58Z"));
    const usage = new UsageTracker(new Database(":memory:"));
    usage.logToolCall("u1", "t");
    usage.logToolCall("u1", "t");
    usage.logToolCall("u2", "t");
    assert.equal(usage.getTodayCount("u1"), 2);

    setSystemTime(new Date("2026-12-26T00:00:00Z"));
    assert.equal(usage.getTodayCount("u1"), 0);
    usage.logToolCall("u2", "t");
    assert.equal(usage.getTodayCount("u2"), 1);
  });

  it("counts a call for the day it was written on, even if the write ends after midnight", () => {
    setSystemTime(new Date("2026-12-25T23:59:59Z"));
    const db = new Database(":memory:");
    const usage = new UsageTracker(db);
    const exec = db.exec;
    // relaxedWrite restores the level right after the insert: let midnight pass there.
    db.exec = ((sql: string) => {
      if (sql.includes("= FULL")) setSystemTime(new Date("2026-12-26T00:00:01Z"));
      return exec.call(db, sql);
    }) as typeof db.exec;
    usage.logToolCall("u1", "t");
    assert.equal(usage.getTodayCount("u1"), 0);
  });
});
