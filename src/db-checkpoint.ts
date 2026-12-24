import type { Database } from "bun:sqlite";
import { Worker } from "node:worker_threads";
import { logger } from "./logger.js";

/** Result row of `PRAGMA wal_checkpoint`: pages in the WAL and pages already in the database. */
export interface WalState {
  busy: number;
  log: number;
  checkpointed: number;
}

export type CheckpointMessage =
  { kind: "ready" } | ({ kind: "done"; durationMs: number } & WalState) | { kind: "failed"; error: string };

export interface CheckpointerOptions {
  /** Move the WAL into the database once it holds this many pages. */
  minPages: number;
  pollMs: number;
}

/** SQLite's own default: a checkpoint on the connection that writes the 1000th page. */
const SQLITE_DEFAULT_PAGES = 1000;
/** Safety net on the server's connection (80 MB) in case the worker is alive but stuck. */
const FALLBACK_PAGES = 20_000;

/**
 * 32 MB. Rare on purpose: the first write after a finished checkpoint starts the WAL over and
 * syncs its header, and that write runs on the event loop. A checkpoint every few seconds would
 * therefore stop the server more often than SQLite's default does.
 */
const DEFAULTS: CheckpointerOptions = { minPages: 8000, pollMs: 15_000 };

/**
 * SQLite before 3.51.3 can corrupt the database when two connections write and checkpoint at the
 * same moment (sqlite.org/wal.html, "the WAL-reset bug"). Bun brings its own newer SQLite, except
 * on macOS, where it uses the system one.
 */
export function canCheckpointOnThread(sqliteVersion: string): boolean {
  return Bun.semver.order(sqliteVersion, "3.51.3") >= 0;
}

/**
 * Run WAL checkpoints on a separate thread. A checkpoint syncs both files, and on the production
 * disk one sync has taken up to 6 s (24.12.2026); on the server's own connection that stops every
 * request. If the worker dies, the connection goes back to SQLite's default.
 */
export function startCheckpointer(
  db: Database,
  options: CheckpointerOptions = DEFAULTS,
): { stop: () => Promise<void> } {
  const { version } = db.prepare("SELECT sqlite_version() AS version").get() as { version: string };
  if (!canCheckpointOnThread(version)) {
    logger.warn(`SQLite ${version} is too old for checkpoints on a thread, they stay on the event loop`, {
      component: "db",
      event: "db.checkpoint.unsupported",
    });
    return { stop: async () => {} };
  }

  let stopped = false;
  const worker = new Worker(new URL("./db-checkpoint-worker.ts", import.meta.url), {
    workerData: { path: db.filename, ...options },
  });
  worker.unref();

  const fallBack = (reason: string) => {
    if (stopped) return;
    stopped = true;
    db.exec(`PRAGMA wal_autocheckpoint = ${SQLITE_DEFAULT_PAGES}`);
    logger.error("Checkpoint worker stopped, checkpoints are back on the event loop", {
      component: "db",
      event: "db.checkpoint.worker_stopped",
      error: reason,
    });
  };

  worker.on("message", (message: CheckpointMessage) => {
    if (stopped) return;
    if (message.kind === "ready") {
      // Only now: until the worker runs, someone has to move the WAL.
      db.exec(`PRAGMA wal_autocheckpoint = ${FALLBACK_PAGES}`);
    } else if (message.kind === "done") {
      logger.info(`WAL checkpoint: ${message.checkpointed} of ${message.log} pages in ${message.durationMs}ms`, {
        component: "db",
        event: "db.checkpoint",
        count: message.checkpointed,
        remaining: message.log - message.checkpointed,
        durationMs: message.durationMs,
      });
    } else {
      logger.warn("WAL checkpoint failed, will retry", {
        component: "db",
        event: "db.checkpoint.failed",
        error: message.error,
      });
    }
  });
  worker.on("error", (e) => fallBack(e instanceof Error ? e.message : String(e)));
  worker.on("exit", (code) => fallBack(`exit code ${code}`));

  return {
    /** Resolves when the thread is gone, which may wait for a disk sync in progress. */
    stop: async () => {
      stopped = true;
      await worker.terminate();
    },
  };
}
