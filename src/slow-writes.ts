import type { Database, Statement } from "bun:sqlite";
import { logger } from "./logger.js";

/** Every database call is synchronous, so a write this long stops the server for everyone. */
const SLOW_WRITE_MS = 200;

type Report = (label: string, durationMs: number) => void;

function logSlowWrite(label: string, durationMs: number): void {
  logger.warn(`Database write took ${durationMs}ms: ${label}`, {
    component: "db",
    event: "db.slow_write",
    context: label,
    durationMs,
  });
}

/** What a statement does and to which table: never its values, so the label is safe to log. */
export function writeLabel(sql: string): string | null {
  const text = sql.replace(/^(?:\s+|--[^\n]*\n)+/, "");
  const target = /^(INSERT|REPLACE|UPDATE|DELETE)(?:\s+OR\s+\w+)?(?:\s+(?:INTO|FROM))?\s+(\w+)/i.exec(text);
  if (target) return `${target[1]?.toUpperCase()} ${target[2]}`;
  const verb = /^\w+/.exec(text)?.[0]?.toUpperCase();
  return !verb || verb === "SELECT" || verb === "EXPLAIN" ? null : verb;
}

/**
 * Report writes that hold the event loop for `thresholdMs` or longer, disk syncs included.
 * A transaction is timed as a whole, because its sync happens in COMMIT, and is named after
 * its last write.
 */
export function watchSlowWrites(
  db: Database,
  report: Report = logSlowWrite,
  thresholdMs: number = SLOW_WRITE_MS,
): void {
  let lastWrite = "";

  const timed = <T>(label: string, run: () => T): T => {
    // Inside a transaction only the name is kept: the transaction reports the time.
    if (db.inTransaction) {
      lastWrite = label;
      return run();
    }
    const startedAt = performance.now();
    try {
      return run();
    } finally {
      const durationMs = Math.round(performance.now() - startedAt);
      if (durationMs >= thresholdMs) report(label, durationMs);
    }
  };

  const watched = new WeakSet<object>();
  const watchStatement = <S extends Statement>(statement: S, sql: string): S => {
    const label = writeLabel(sql);
    // `query()` returns the same cached statement every time.
    if (!label || watched.has(statement)) return statement;
    watched.add(statement);
    for (const method of ["run", "get", "all", "values"] as const) {
      const original = statement[method].bind(statement) as (...args: unknown[]) => unknown;
      Object.defineProperty(statement, method, {
        configurable: true,
        value: (...args: unknown[]) => timed(label, () => original(...args)),
      });
    }
    return statement;
  };

  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string, ...rest: []) => watchStatement(prepare(sql, ...rest), sql)) as Database["prepare"];
  const query = db.query.bind(db);
  db.query = ((sql: string) => watchStatement(query(sql), sql)) as Database["query"];
  const run = db.run.bind(db);
  const watchedRun = ((sql: string, ...rest: []) => {
    const label = writeLabel(sql);
    return label ? timed(label, () => run(sql, ...rest)) : run(sql, ...rest);
  }) as Database["run"];
  db.run = watchedRun;
  db.exec = watchedRun;

  const transaction = db.transaction.bind(db);
  db.transaction = ((body: (...args: unknown[]) => unknown) => {
    const plain = transaction(body);
    const watch =
      (start: (...args: unknown[]) => unknown) =>
      (...args: unknown[]) => {
        // Nested: a savepoint, nothing reaches the disk yet.
        if (db.inTransaction) return start(...args);
        lastWrite = "";
        const startedAt = performance.now();
        try {
          return start(...args);
        } finally {
          const durationMs = Math.round(performance.now() - startedAt);
          if (durationMs >= thresholdMs) report(`transaction ${lastWrite || "without writes"}`, durationMs);
        }
      };
    return Object.assign(watch(plain), {
      deferred: watch(plain.deferred),
      immediate: watch(plain.immediate),
      exclusive: watch(plain.exclusive),
    });
  }) as Database["transaction"];
}
