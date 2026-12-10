/**
 * Process health telemetry: memory, event-loop lag and a periodic heap breakdown.
 *
 * Added after five unhealthy restarts (30.11-09.12.2026) where the only evidence was host-wide
 * memory and the gaps in our own logs: the Swarm healthcheck failed because the event loop was
 * stuck, and the process grew from ~600 MB to ~1.4 GB over five days with nothing showing what
 * grew. These signals make the next episode provable instead of inferred:
 * - `process.memory.*` gauges: this process, not the whole node;
 * - `process.event_loop.lag_max` gauge + a `process.event_loop.stall` warning per stall;
 * - an hourly `process.heap.types` log with the largest object types, to name a leak.
 */
import { heapStats } from "bun:jsc";
import { logger } from "../logger.js";
import { registerGauge } from "./metrics.js";

const LAG_SAMPLE_MS = 500;
const LAG_WINDOW_MS = 60_000;
/** One late tick this long is a stall worth its own log line (healthcheck timeout is 5 s). */
const STALL_WARN_MS = 2_000;
/** `heapStats()` walks the whole heap: ~0.8 s on a 780 MB heap, so at most hourly. */
const HEAP_TYPES_INTERVAL_MS = 60 * 60_000;
/** Skip the heap walk while the process is already struggling, so it never adds to a stall. */
const HEAP_TYPES_SKIP_LAG_MS = 1_000;
const HEAP_TYPES_TOP = 10;
/** Stays under the logger's 256-char attribute cap. */
const HEAP_TYPES_MAX_CHARS = 200;

/** Max event-loop lag over a sliding window. Pure: the caller supplies timestamps. */
export function createLagWindow(windowMs: number = LAG_WINDOW_MS) {
  const samples: Array<{ at: number; lagMs: number }> = [];
  const prune = (now: number) => {
    while (samples.length > 0 && (samples[0]?.at ?? now) <= now - windowMs) samples.shift();
  };
  return {
    record(now: number, lagMs: number): void {
      samples.push({ at: now, lagMs: Math.max(0, lagMs) });
      prune(now);
    },
    max(now: number): number {
      prune(now);
      let max = 0;
      for (const s of samples) if (s.lagMs > max) max = s.lagMs;
      return max;
    },
  };
}

/** `type=count` pairs of the largest object types, trimmed to `maxChars`. */
export function formatTopTypes(
  counts: Record<string, number>,
  top: number = HEAP_TYPES_TOP,
  maxChars: number = HEAP_TYPES_MAX_CHARS,
): string {
  let out = "";
  for (const [type, n] of Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, top)) {
    const part = `${out ? "," : ""}${type}=${n}`;
    if (out.length + part.length > maxChars) break;
    out += part;
  }
  return out;
}

/** When the lag sampler is next due; a tick overdue by now is a stall it has not recorded yet. */
let sampleDueAt = 0;
let lagTimer: ReturnType<typeof setInterval> | null = null;
let heapTimer: ReturnType<typeof setInterval> | null = null;
const lagWindow = createLagWindow();

/**
 * Whether the heap walk must wait. Both checks matter: after a stall both timers are late, and
 * the heap timer may run before the sampler has recorded the lag, so the window alone would still
 * look calm while the sampler's overdue tick already shows the stall.
 */
export function shouldSkipHeapWalk(recentMaxLagMs: number, now: number, sampleDue: number): boolean {
  return recentMaxLagMs >= HEAP_TYPES_SKIP_LAG_MS || now - sampleDue >= HEAP_TYPES_SKIP_LAG_MS;
}

function logHeapTypes(): void {
  const now = performance.now();
  if (shouldSkipHeapWalk(lagWindow.max(now), now, sampleDueAt)) return;
  const startedAt = performance.now();
  const stats = heapStats();
  logger.info("Heap object types", {
    component: "process",
    event: "process.heap.types",
    count: stats.objectCount,
    size: stats.heapSize,
    durationMs: Math.round(performance.now() - startedAt),
    context: formatTopTypes(stats.objectTypeCounts),
  });
}

/** Register the gauges and start the samplers. Timers are unref'd and never keep the process alive. */
export function startProcessHealth(): void {
  if (lagTimer) return;
  registerGauge("process.memory.rss", "Resident set size of this process", () => process.memoryUsage.rss(), {}, "By");
  registerGauge("process.memory.heap_used", "JS heap in use", () => process.memoryUsage().heapUsed, {}, "By");
  registerGauge(
    "process.event_loop.lag_max",
    "Largest event-loop delay over the last minute",
    () => Math.round(lagWindow.max(performance.now())),
    {},
    "ms",
  );

  sampleDueAt = performance.now() + LAG_SAMPLE_MS;
  lagTimer = setInterval(() => {
    const now = performance.now();
    const lagMs = now - sampleDueAt;
    sampleDueAt = now + LAG_SAMPLE_MS;
    lagWindow.record(now, lagMs);
    if (lagMs >= STALL_WARN_MS) {
      logger.warn(`Event loop stalled for ${Math.round(lagMs)}ms`, {
        component: "process",
        event: "process.event_loop.stall",
        durationMs: Math.round(lagMs),
        size: process.memoryUsage.rss(),
      });
    }
  }, LAG_SAMPLE_MS);
  lagTimer.unref?.();

  heapTimer = setInterval(logHeapTypes, HEAP_TYPES_INTERVAL_MS);
  heapTimer.unref?.();
}

export function stopProcessHealth(): void {
  if (lagTimer) clearInterval(lagTimer);
  if (heapTimer) clearInterval(heapTimer);
  lagTimer = null;
  heapTimer = null;
}
