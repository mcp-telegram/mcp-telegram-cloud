import { Database } from "bun:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { listUsers } from "./admin-inspect.js";

// One snapshot for all of the queries, even if a session changes during the scan.
const db = new Database(workerData, { readonly: true });
let users: ReturnType<typeof listUsers>;
try {
  db.exec("PRAGMA busy_timeout = 3000");
  users = db.transaction(() => listUsers(db))();
} finally {
  // close(true) finalizes the prepared statements and closes now. Plain close() leaves the
  // connection open until GC finalizes them, and that late close briefly locks the database
  // file: a write on the main connection (no busy_timeout) then fails with SQLITE_BUSY
  // (about 1 in 20 runs of the admin test on Bun 1.5). Closing before posting also keeps the
  // caller from writing while this connection is still open.
  db.close(true);
}
parentPort?.postMessage(users);
