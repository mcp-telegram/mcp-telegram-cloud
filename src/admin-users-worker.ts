import { Database } from "bun:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { listUsers } from "./admin-inspect.js";

// One snapshot for all of the queries, even if a session changes during the scan.
const db = new Database(workerData, { readonly: true });
try {
  db.exec("PRAGMA busy_timeout = 3000");
  const users = db.transaction(() => listUsers(db))();
  parentPort?.postMessage(users);
} finally {
  db.close();
}
