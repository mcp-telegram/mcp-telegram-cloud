// `src/config.ts` validates env at import time; the logger pulls it in.
process.env.ISSUER ??= "https://db-test.invalid";
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "stub";

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WalState } from "../db-checkpoint.js";

const { canCheckpointOnThread, startCheckpointer } = await import("../db-checkpoint.js");

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function openWal() {
  const dir = mkdtempSync(join(tmpdir(), "checkpoint-"));
  const db = new Database(join(dir, "cloud.db"));
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)");
  cleanups.push(() => {
    db.close(true);
    rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

const wal = (db: Database) => db.prepare("PRAGMA wal_checkpoint(NOOP)").get() as WalState;
const autoCheckpoint = (db: Database) =>
  (db.prepare("PRAGMA wal_autocheckpoint").get() as { wal_autocheckpoint: number }).wal_autocheckpoint;

async function until(what: string, done: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(5);
  }
}

function start(db: Database, minPages: number) {
  const checkpointer = startCheckpointer(db, { minPages, pollMs: 10 });
  cleanups.push(() => checkpointer.stop());
  return checkpointer;
}

describe("canCheckpointOnThread", () => {
  it("needs the SQLite release that fixed the WAL-reset bug", () => {
    expect(["3.46.1", "3.51.0", "3.51.2"].map(canCheckpointOnThread)).toEqual([false, false, false]);
    expect(["3.51.3", "3.54.1", "4.0.0"].map(canCheckpointOnThread)).toEqual([true, true, true]);
  });
});

const probe = new Database(":memory:");
const { version } = probe.prepare("SELECT sqlite_version() AS version").get() as { version: string };
probe.close(true);

// Skipped where Bun uses an old system SQLite (macOS).
describe.skipIf(!canCheckpointOnThread(version))("startCheckpointer", () => {
  it("moves the WAL into the database while the server keeps writing", async () => {
    const db = openWal();
    start(db, 50);
    await until("worker ready", () => autoCheckpoint(db) === 20_000);

    const insert = db.prepare("INSERT INTO t(v) VALUES (?)");
    let written = 0;
    let restarts = 0;
    let previous = 0;
    // No busy_timeout, as in production: a write that meets a lock fails at once.
    await until("the WAL started over twice", () => {
      for (let i = 0; i < 5; i++) insert.run("x".repeat(3000));
      written += 5;
      const { log } = wal(db);
      if (log < previous) restarts++;
      previous = log;
      return restarts >= 2;
    });

    expect(db.prepare("SELECT count(*) AS n FROM t").get()).toEqual({ n: written });
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  });

  it("comes back for the rest after a reader held a checkpoint up", async () => {
    const db = openWal();
    const insert = db.prepare("INSERT INTO t(v) VALUES (?)");
    const write = (rows: number) => {
      for (let i = 0; i < rows; i++) insert.run("x".repeat(3000));
    };
    write(10);
    const reader = new Database(db.filename, { readonly: true });
    cleanups.push(() => reader.close(true));
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM t").get();
    write(10);
    const { log } = wal(db);

    // The rest is shorter than the limit, so counting only what waits would leave it there.
    start(db, log - 1);
    await until("a partial checkpoint", () => wal(db).checkpointed > 0);
    await Bun.sleep(50);
    expect(wal(db).checkpointed).toBeLessThan(log);

    reader.exec("COMMIT");
    await until("the rest", () => wal(db).checkpointed === log);
  });

  it("leaves a short WAL alone", async () => {
    const db = openWal();
    start(db, 1_000);
    await until("worker ready", () => autoCheckpoint(db) === 20_000);
    db.prepare("INSERT INTO t(v) VALUES ('a')").run();
    await Bun.sleep(100);
    const { log, checkpointed } = wal(db);
    expect(log).toBeGreaterThan(0);
    expect(checkpointed).toBe(0);
  });

  it("goes back to SQLite's default when the worker cannot run", async () => {
    const db = openWal();
    // The worker opens existing files only.
    rmSync(db.filename);
    db.exec("PRAGMA wal_autocheckpoint = 5");
    start(db, 50);
    await until("fallback", () => autoCheckpoint(db) === 1_000);
  });

  it("stop() ends the worker without the fallback", async () => {
    const db = openWal();
    const checkpointer = start(db, 50);
    await until("worker ready", () => autoCheckpoint(db) === 20_000);
    await checkpointer.stop();
    await Bun.sleep(30);
    expect(autoCheckpoint(db)).toBe(20_000);
  });
});
