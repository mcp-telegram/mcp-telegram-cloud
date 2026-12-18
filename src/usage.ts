import type { Database, Statement } from "bun:sqlite";
import { relaxedWrite } from "./db-durability.js";

/** Lightweight usage tracking — logs every MCP tool call for analytics & future rate limiting */
export class UsageTracker {
  private db: Database;
  private insertStmt: Statement;

  constructor(db: Database) {
    this.db = db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS usage_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        client TEXT NOT NULL DEFAULT '',
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_usage_created ON usage_log(created_at);
    `);
    // Add client column if missing (migration from older schema)
    try {
      this.db.exec("ALTER TABLE usage_log ADD COLUMN client TEXT NOT NULL DEFAULT ''");
    } catch {
      // Column already exists — expected
    }
    // An empty table indexes instantly; a populated one waits for the deferred call in
    // server.tsx, past the old container's drain (see ensureUserTimeIndex).
    if (this.db.prepare("SELECT 1 FROM usage_log LIMIT 1").all().length === 0) this.ensureUserTimeIndex();
    this.insertStmt = this.db.prepare("INSERT INTO usage_log (user_id, tool_name, client) VALUES (?, ?, ?)");
  }

  /**
   * Index `usage_log(user_id, created_at, client)` to cover the admin activity scan too.
   *
   * `getTodayCount` runs on every tool call. With only `(user_id)` SQLite walked the user's
   * whole history to filter by date (113k rows for the busiest user, tens of milliseconds
   * with a warm cache), synchronously on the event loop. The composite index answers it
   * from the index alone and also covers the per-user GROUP BY / DISTINCT queries.
   *
   * Building it over a populated table takes about a second per million rows and holds the
   * write lock meanwhile, so the server calls this after the old container's drain: during
   * a `start-first` update the old task shares the file and has no busy timeout.
   *
   * The drop is best effort: SQLite refuses DROP INDEX (SQLITE_LOCKED) while another
   * statement on this connection is still active, which a long-running process cannot rule
   * out. The leftover index only costs write time, and the next start retries.
   */
  ensureUserTimeIndex(): { created: boolean; legacyDropped: boolean } {
    const hasIndex = (name: string) =>
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").all(name).length > 0;
    const created = !hasIndex("idx_usage_user_created_client");
    if (created)
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_usage_user_created_client ON usage_log(user_id, created_at, client)",
      );
    let legacyDropped = false;
    for (const name of ["idx_usage_user", "idx_usage_user_created"]) {
      if (!hasIndex(name)) continue;
      try {
        this.db.exec(`DROP INDEX IF EXISTS ${name}`);
        legacyDropped = true;
      } catch {
        // SQLITE_LOCKED: an unfinished statement on this connection; retried on next start
      }
    }
    return { created, legacyDropped };
  }

  /** Log a single tool call (synchronous, fast) */
  logToolCall(userId: string, toolName: string, client = ""): void {
    // Every tool call: no fsync on the event loop (see relaxedWrite).
    relaxedWrite(this.db, () => this.insertStmt.run(userId, toolName, client));
  }

  /** Delete rows older than `days`. Returns number of rows removed. No-op if days <= 0. */
  purgeOldLogs(days: number): number {
    if (days <= 0) return 0;
    const result = this.db.prepare(`DELETE FROM usage_log WHERE created_at < datetime('now', '-${days} days')`).run();
    return result.changes;
  }

  /** Get total calls per user (optionally filtered by days) */
  getUserStats(days?: number): { userId: string; totalCalls: number }[] {
    const where = days ? `WHERE created_at >= datetime('now', '-${days} days')` : "";
    return this.db
      .prepare(
        `SELECT user_id AS userId, COUNT(*) AS totalCalls
         FROM usage_log ${where}
         GROUP BY user_id ORDER BY totalCalls DESC`,
      )
      .all() as { userId: string; totalCalls: number }[];
  }

  /** Get per-tool breakdown for a specific user */
  getToolBreakdown(userId: string, days?: number): { toolName: string; count: number }[] {
    const dateFilter = days ? `AND created_at >= datetime('now', '-${days} days')` : "";
    return this.db
      .prepare(
        `SELECT tool_name AS toolName, COUNT(*) AS count
         FROM usage_log WHERE user_id = ? ${dateFilter}
         GROUP BY tool_name ORDER BY count DESC`,
      )
      .all(userId) as { toolName: string; count: number }[];
  }

  /** Get daily totals (for charts / monitoring) */
  getDailyStats(days = 30): { date: string; count: number }[] {
    return this.db
      .prepare(
        `SELECT date(created_at) AS date, COUNT(*) AS count
         FROM usage_log
         WHERE created_at >= datetime('now', '-${days} days')
         GROUP BY date(created_at) ORDER BY date DESC`,
      )
      .all() as { date: string; count: number }[];
  }

  /** Get call count for a user today (for rate limiting) */
  getTodayCount(userId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM usage_log
         WHERE user_id = ? AND created_at >= date('now')`,
      )
      .get(userId) as { count: number };
    return row.count;
  }

  /** Get breakdown by client (Claude, ChatGPT, etc.) */
  getClientStats(days?: number): { client: string; totalCalls: number; uniqueUsers: number }[] {
    const where = days ? `WHERE created_at >= datetime('now', '-${days} days')` : "";
    return this.db
      .prepare(
        `SELECT CASE WHEN client = '' THEN 'unknown' ELSE client END AS client,
                COUNT(*) AS totalCalls,
                COUNT(DISTINCT user_id) AS uniqueUsers
         FROM usage_log ${where}
         GROUP BY client ORDER BY totalCalls DESC`,
      )
      .all() as { client: string; totalCalls: number; uniqueUsers: number }[];
  }

  /** Get daily active users count */
  getDailyActiveUsers(days = 30): { date: string; activeUsers: number }[] {
    return this.db
      .prepare(
        `SELECT date(created_at) AS date, COUNT(DISTINCT user_id) AS activeUsers
         FROM usage_log
         WHERE created_at >= datetime('now', '-${days} days')
         GROUP BY date(created_at) ORDER BY date DESC`,
      )
      .all() as { date: string; activeUsers: number }[];
  }

  /** Get peak usage hours (UTC) */
  getHourlyStats(days = 7): { hour: number; count: number }[] {
    return this.db
      .prepare(
        `SELECT CAST(strftime('%H', created_at) AS INTEGER) AS hour, COUNT(*) AS count
         FROM usage_log
         WHERE created_at >= datetime('now', '-${days} days')
         GROUP BY hour ORDER BY hour`,
      )
      .all() as { hour: number; count: number }[];
  }
}
