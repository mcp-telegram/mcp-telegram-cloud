import type { Database } from "bun:sqlite";

/**
 * Run a frequent bookkeeping write with `synchronous = NORMAL`.
 *
 * The shared connection stays on `synchronous = FULL`: every commit fsyncs the WAL before
 * it returns, so revocations, token rotations and deletions survive a host power loss.
 * That fsync held the event loop for 1.2-2.4 s on the production disk (measured
 * 12.12.2026), so writes that run on every call skip it here. They reach the disk with the
 * next FULL commit or checkpoint; a host power loss can drop the latest of them, a process
 * crash loses nothing. Use it only for writes whose loss is harmless.
 */
export function relaxedWrite<T>(db: Database, write: () => T): T {
  // SQLite refuses to change the level inside a transaction; the enclosing commit decides.
  if (db.inTransaction) return write();
  db.exec("PRAGMA synchronous = NORMAL");
  try {
    return write();
  } finally {
    db.exec("PRAGMA synchronous = FULL");
  }
}
