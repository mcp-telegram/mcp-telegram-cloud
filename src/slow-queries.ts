import type { Database, Statement } from "bun:sqlite";
import { logger } from "./logger.js";

/** Every database call is synchronous, so a query this long stops the server for everyone. */
const SLOW_QUERY_MS = 200;

type QueryKind = "read" | "write";
type Report = (kind: QueryKind, label: string, durationMs: number) => void;

function logSlowQuery(kind: QueryKind, label: string, durationMs: number): void {
  logger.warn(`Database ${kind} took ${durationMs}ms: ${label}`, {
    component: "db",
    event: kind === "read" ? "db.slow_read" : "db.slow_write",
    context: label,
    durationMs,
  });
}

/** What a statement does and to which table: never its values, so the label is safe to log. */
export function describeQuery(sql: string): { kind: QueryKind; label: string } | null {
  const text = sql.replace(/^(?:\s+|--[^\n]*\n)+/, "");
  const target = /^(INSERT|REPLACE|UPDATE|DELETE)(?:\s+OR\s+\w+)?(?:\s+(?:INTO|FROM))?\s+(\w+)/i.exec(text);
  if (target) return { kind: "write", label: `${target[1]?.toUpperCase()} ${target[2]}` };
  const verb = /^\w+/.exec(text)?.[0]?.toUpperCase();
  if (!verb || verb === "EXPLAIN") return null;
  if (verb !== "SELECT") return { kind: "write", label: verb };
  // Literals and comments go first: the word after a FROM inside one is not a table.
  const code = text.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\//g, " ");
  const table = /\bFROM\s+(\w+)/i.exec(code)?.[1];
  return { kind: "read", label: table ? `SELECT ${table}` : "SELECT" };
}

/**
 * Report queries that hold the event loop for `thresholdMs` or longer: writes with their disk
 * syncs, and reads of pages that are no longer in memory. Preparing a statement is timed on its
 * own: SQLite may have to read the schema for it.
 * A transaction is timed as a whole, because its sync happens in COMMIT, and is named after
 * its last write.
 */
export function watchSlowQueries(
  db: Database,
  report: Report = logSlowQuery,
  thresholdMs: number = SLOW_QUERY_MS,
): void {
  let lastWrite = "";

  const measured = <T>(kind: QueryKind, label: string, run: () => T): T => {
    const startedAt = performance.now();
    try {
      return run();
    } finally {
      const durationMs = Math.round(performance.now() - startedAt);
      if (durationMs >= thresholdMs) report(kind, label, durationMs);
    }
  };

  const timed = <T>({ kind, label }: { kind: QueryKind; label: string }, run: () => T): T => {
    // Inside a transaction only the name is kept: the transaction reports the time.
    if (db.inTransaction) {
      if (kind === "write") lastWrite = label;
      return run();
    }
    return measured(kind, label, run);
  };

  const watched = new WeakSet<object>();
  const watchStatement = <S extends Statement>(sql: string, compile: () => S): S => {
    const query = describeQuery(sql);
    const statement = query && !db.inTransaction ? measured(query.kind, `prepare ${query.label}`, compile) : compile();
    // `query()` returns the same cached statement every time.
    if (!query || watched.has(statement)) return statement;
    watched.add(statement);
    for (const method of ["run", "get", "all", "values"] as const) {
      const original = statement[method].bind(statement) as (...args: unknown[]) => unknown;
      Object.defineProperty(statement, method, {
        configurable: true,
        value: (...args: unknown[]) => timed(query, () => original(...args)),
      });
    }
    return statement;
  };

  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string, ...rest: []) => watchStatement(sql, () => prepare(sql, ...rest))) as Database["prepare"];
  const query = db.query.bind(db);
  db.query = ((sql: string) => watchStatement(sql, () => query(sql))) as Database["query"];
  const run = db.run.bind(db);
  const watchedRun = ((sql: string, ...rest: []) => {
    const described = describeQuery(sql);
    return described ? timed(described, () => run(sql, ...rest)) : run(sql, ...rest);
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
          if (durationMs >= thresholdMs) {
            report(lastWrite ? "write" : "read", `transaction ${lastWrite || "without writes"}`, durationMs);
          }
        }
      };
    return Object.assign(watch(plain), {
      deferred: watch(plain.deferred),
      immediate: watch(plain.immediate),
      exclusive: watch(plain.exclusive),
    });
  }) as Database["transaction"];
}
