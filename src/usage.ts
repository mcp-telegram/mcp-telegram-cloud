import type { Database, Statement } from "bun:sqlite";
import { relaxedWrite } from "./db-durability.js";

const utcDay = (): string => new Date().toISOString().slice(0, 10);

/** Lightweight usage tracking — logs every MCP tool call for analytics & future rate limiting */
export class UsageTracker {
  private db: Database;
  private insertStmt: Statement;
  /** UTC day that `todayCounts` belongs to, `YYYY-MM-DD` as in `created_at`. */
  private countedDay = utcDay();
  /**
   * Calls per user today. Kept in memory because every tool call needs it, and after a user's pause
   * their index pages have to come from the disk: two stops of 5 and 12 s were traced to that read
   * (23-24.12.2026).
   */
  private readonly todayCounts = new Map<string, number>();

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
    this.loadTodayCounts();
  }

  /**
   * One read before the server takes requests. `+user_id` keeps SQLite on the `created_at` index:
   * grouping by the plain column makes it walk the whole user index, two million rows.
   * Calls that the previous container logs after this point, during a rollout, are not counted.
   */
  private loadTodayCounts(): void {
    const rows = this.db
      .prepare("SELECT user_id AS userId, COUNT(*) AS count FROM usage_log WHERE created_at >= ? GROUP BY +user_id")
      .all(this.countedDay) as { userId: string; count: number }[];
    for (const { userId, count } of rows) this.todayCounts.set(userId, count);
  }

  private countsForToday(): Map<string, number> {
    const day = utcDay();
    if (day !== this.countedDay) {
      this.countedDay = day;
      this.todayCounts.clear();
    }
    return this.todayCounts;
  }

  /**
   * Index `usage_log(user_id, created_at, client)` to cover the admin activity scan too.
   *
   * It covers the per-user GROUP BY / DISTINCT queries. The daily count used it on every tool
   * call before it moved to memory (see `todayCounts`).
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
    // The day is taken before the insert: a write that waits for the disk past midnight keeps its date.
    const counts = this.countsForToday();
    // Every tool call: no fsync on the event loop (see relaxedWrite).
    relaxedWrite(this.db, () => this.insertStmt.run(userId, toolName, client));
    counts.set(userId, (counts.get(userId) ?? 0) + 1);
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

  /** Get call count for a user today, UTC (for rate limiting). Never touches the database. */
  getTodayCount(userId: string): number {
    return this.countsForToday().get(userId) ?? 0;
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
