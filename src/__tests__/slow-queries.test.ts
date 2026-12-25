// `src/config.ts` validates env at import time; the logger pulls it in.
process.env.ISSUER ??= "https://db-test.invalid";
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "stub";

import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";

const { describeQuery, watchSlowQueries } = await import("../slow-queries.js");

const writeLabel = (sql: string) => {
  const query = describeQuery(sql);
  return query?.kind === "write" ? query.label : null;
};

function open(thresholdMs = 0) {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)");
  const labels: string[] = [];
  const reads: string[] = [];
  const prepares: string[] = [];
  const report = (kind: "read" | "write", label: string) => {
    if (label.startsWith("prepare ")) prepares.push(`${kind}: ${label}`);
    else (kind === "write" ? labels : reads).push(label);
  };
  watchSlowQueries(db, report, thresholdMs);
  return { db, labels, reads, prepares };
}

describe("describeQuery", () => {
  it("names the statement and the table, never a value", () => {
    expect(writeLabel("INSERT OR IGNORE INTO oauth_grants (user_id) VALUES ('secret')")).toBe("INSERT oauth_grants");
    expect(writeLabel("  UPDATE user_sessions SET x = 'secret'")).toBe("UPDATE user_sessions");
    expect(writeLabel("DELETE FROM usage_log WHERE created_at < datetime('now', '-90 days')")).toBe("DELETE usage_log");
    expect(writeLabel("REPLACE INTO t VALUES (1)")).toBe("REPLACE t");
    expect(writeLabel("-- note\nVACUUM")).toBe("VACUUM");
    expect(writeLabel("PRAGMA synchronous = FULL")).toBe("PRAGMA");
  });

  it("names the table of a read, never a value", () => {
    const read = (label: string) => ({ kind: "read" as const, label });
    expect(describeQuery("SELECT 1")).toEqual(read("SELECT"));
    expect(describeQuery("\n  select * from t WHERE v = 'secret'")).toEqual(read("SELECT t"));
    expect(describeQuery("SELECT date(created_at),\n COUNT(*)\n FROM usage_log WHERE user_id = 'secret'")).toEqual(
      read("SELECT usage_log"),
    );
    expect(describeQuery("SELECT 'it''s from secret' AS note FROM usage_log")).toEqual(read("SELECT usage_log"));
    expect(describeQuery("SELECT /* from secret */ 1 -- from secret\n FROM usage_log")).toEqual(
      read("SELECT usage_log"),
    );
    expect(describeQuery("SELECT 'from secret'")).toEqual(read("SELECT"));
    expect(describeQuery("EXPLAIN QUERY PLAN SELECT 1")).toBeNull();
    expect(describeQuery("")).toBeNull();
  });
});

describe("watchSlowQueries", () => {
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

  it("reports every way to read once, apart from writes", () => {
    const { db, labels, reads } = open();
    db.prepare("INSERT INTO t(v) VALUES ('a')").run();
    labels.length = 0;
    expect(db.prepare("SELECT v FROM t WHERE id = ?").get(1)).toEqual({ v: "a" });
    expect(db.query("SELECT v FROM t").all()).toEqual([{ v: "a" }]);
    expect(db.prepare("SELECT v FROM t").values()).toEqual([["a"]]);
    expect(reads).toEqual(["SELECT t", "SELECT t", "SELECT t"]);
    expect(labels).toEqual([]);
  });

  it("times preparing a statement apart from running it", () => {
    const { db, labels, reads, prepares } = open();
    db.prepare("SELECT v FROM t");
    db.query("INSERT INTO t(v) VALUES ('a')");
    expect(prepares).toEqual(["read: prepare SELECT t", "write: prepare INSERT t"]);
    expect(() => db.prepare("SELECT nothing FROM t")).toThrow();
    expect(prepares).toHaveLength(3);
    expect([...labels, ...reads]).toEqual([]);
  });

  it("a transaction that only reads is a slow read, and preparing a write does not name it", () => {
    const { db, labels, reads, prepares } = open();
    db.transaction(() => {
      db.prepare("INSERT INTO t(v) VALUES ('never run')");
      db.prepare("SELECT v FROM t").all();
    })();
    expect(reads).toEqual(["transaction without writes"]);
    // Already inside the transaction's own time.
    expect(prepares).toEqual([]);
    expect(labels).toEqual([]);
  });

  it("a read inside a transaction neither reports nor renames it", () => {
    const { db, labels, reads } = open();
    db.transaction(() => {
      db.prepare("INSERT INTO t(v) VALUES ('a')").run();
      db.prepare("SELECT v FROM t").all();
    })();
    expect(labels).toEqual(["transaction INSERT t"]);
    expect(reads).toEqual([]);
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
