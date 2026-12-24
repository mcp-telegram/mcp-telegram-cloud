import { Database } from "bun:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import type { CheckpointerOptions, CheckpointMessage, WalState } from "./db-checkpoint.js";

const { path, minPages, pollMs } = workerData as CheckpointerOptions & { path: string };
const db = new Database(path, { readwrite: true, create: false });

const send = (message: CheckpointMessage) => parentPort?.postMessage(message);

setInterval(() => {
  try {
    // NOOP only reads the counters.
    const wal = db.prepare("PRAGMA wal_checkpoint(NOOP)").get() as WalState;
    // By the total, not by what is left: writes during a checkpoint, or a reader, leave a rest
    // behind, and the WAL starts over only when that is moved too. Until then it keeps growing
    // towards the limit at which the server's connection checkpoints itself.
    if (wal.log < minPages || wal.checkpointed === wal.log) return;
    const startedAt = performance.now();
    // PASSIVE never makes the server's connection wait or fail.
    const done = db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() as WalState;
    // Another process is at it, for example the old container during a rolling update.
    if (done.busy) return;
    send({ kind: "done", ...done, durationMs: Math.round(performance.now() - startedAt) });
  } catch (e) {
    send({ kind: "failed", error: (e as Error).message });
  }
}, pollMs);

send({ kind: "ready" });
