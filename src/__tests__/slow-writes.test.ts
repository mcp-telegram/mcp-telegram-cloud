// `src/config.ts` validates env at import time; the logger pulls it in.
process.env.ISSUER ??= "https://db-test.invalid";
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "stub";

import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";

const { watchSlowWrites, writeLabel } = await import("../slow-writes.js");

function open(thresholdMs = 0) {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)");
  const labels: string[] = [];
  watchSlowWrites(db, (label) => labels.push(label), thresholdMs);
  return { db, labels };
}

describe("writeLabel", () => {
  it("names the statement and the table, never a value", () => {
    expect(writeLabel("INSERT OR IGNORE INTO oauth_grants (user_id) VALUES ('secret')")).toBe("INSERT oauth_grants");
    expect(writeLabel("  UPDATE user_sessions SET x = 'secret'")).toBe("UPDATE user_sessions");
    expect(writeLabel("DELETE FROM usage_log WHERE created_at < datetime('now', '-90 days')")).toBe("DELETE usage_log");
    expect(writeLabel("REPLACE INTO t VALUES (1)")).toBe("REPLACE t");
    expect(writeLabel("-- note\nVACUUM")).toBe("VACUUM");
    expect(writeLabel("PRAGMA synchronous = FULL")).toBe("PRAGMA");
  });

  it("skips reads", () => {
    expect(writeLabel("SELECT 1")).toBeNull();
    expect(writeLabel("\n  select * from t")).toBeNull();
    expect(writeLabel("")).toBeNull();
  });
});

describe("watchSlowWrites", () => {
  it("reports every way to write once", () => {
    const { db, labels } = open();
    db.prepare("INSERT INTO t(v) VALUES (?)").run("a");
    db.query("INSERT INTO t(v) VALUES (?)").run("b");
    db.query("INSERT INTO t(v) VALUES (?)").run("c");
    db.run("UPDATE t SET v = ? WHERE id = 1", ["d"]);
    db.exec("DELETE FROM t WHERE id = 2");
    expect(db.prepare("UPDATE t SET v = 'e' WHERE id = 3 RETURNING v").get()).toEqual({ v: "e" });
    expect(labels).toEqual(["INSERT t", "INSERT t", "INSERT t", "UPDATE t", "DELETE t", "UPDATE t"]);
    expect(db.prepare("SELECT v FROM t ORDER BY id").values()).toEqual([["d"], ["e"]]);
    expect(labels).toHaveLength(6);
  });

  it("reports a transaction once, by its last write", () => {
    const { db, labels } = open();
    const insert = db.transaction((v: string) => {
      db.prepare("INSERT INTO t(v) VALUES (?)").run(v);
      db.transaction(() => db.prepare("UPDATE t SET v = v || '!'").run())();
      return v;
    });
    expect(insert("a")).toBe("a");
    expect(insert.immediate("b")).toBe("b");
    expect(insert.deferred("c")).toBe("c");
    expect(insert.exclusive("d")).toBe("d");
    expect(labels).toEqual(Array(4).fill("transaction UPDATE t"));
  });

  it("keeps errors and the rollback", () => {
    const { db, labels } = open();
    const fail = db.transaction(() => {
      db.prepare("INSERT INTO t(v) VALUES ('lost')").run();
      throw new Error("boom");
    });
    expect(() => fail()).toThrow("boom");
    expect(db.inTransaction).toBe(false);
    expect(db.prepare("SELECT count(*) AS n FROM t").get()).toEqual({ n: 0 });
    expect(() => db.prepare("INSERT INTO t(id, v) VALUES (1, 'x'), (1, 'y')").run()).toThrow();
    expect(labels).toEqual(["transaction INSERT t", "INSERT t"]);
  });

  it("stays quiet below the threshold and reports above it", () => {
    const quiet = open(10_000);
    quiet.db.prepare("INSERT INTO t(v) VALUES ('a')").run();
    expect(quiet.labels).toEqual([]);

    const slow = open(20);
    slow.db
      .prepare(
        "INSERT INTO t(v) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000000) SELECT max(i) FROM n",
      )
      .run();
    expect(slow.labels).toEqual(["INSERT t"]);
  });
});
