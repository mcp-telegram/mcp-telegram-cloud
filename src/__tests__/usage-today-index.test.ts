/**
 * usage_log(user_id, created_at): the per-call daily count must be answered from the
 * composite index, not by walking the user's whole history through the old (user_id) one.
 */

import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { UsageTracker } from "../usage.js";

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

/**
 * Plan of the SQL that `getTodayCount` actually prepares (captured from `db.prepare`), so a
 * change to the real query cannot hide behind a copy kept in the test.
 */
const todayPlan = (db: Database, usage: UsageTracker, userId: string) => {
  const realPrepare = db.prepare.bind(db);
  const seen: string[] = [];
  db.prepare = ((sql: string, ...rest: unknown[]) => {
    seen.push(sql);
    return (realPrepare as (...a: unknown[]) => ReturnType<Database["prepare"]>)(sql, ...rest);
  }) as Database["prepare"];
  try {
    usage.getTodayCount(userId);
  } finally {
    db.prepare = realPrepare;
  }
  assert.equal(seen.length, 1, "getTodayCount prepares exactly one statement");
  return planOf(db, seen[0] as string, userId);
};

/** Range search on both columns from the index alone: the whole point of the change. */
const DAY_RANGE =
  /SEARCH usage_log USING COVERING INDEX idx_usage_user_created_client \(user_id=\? AND created_at>\?\)/;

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
    const usage = new UsageTracker(db);
    assert.deepEqual(indexes(db), ["idx_usage_created", "idx_usage_user_created_client"]);
    assert.match(todayPlan(db, usage, "u1"), DAY_RANGE);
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
    assert.match(todayPlan(db, usage, "u1"), DAY_RANGE);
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
    // With both present the planner already takes the composite one.
    assert.match(todayPlan(db, usage, "u1"), DAY_RANGE);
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
