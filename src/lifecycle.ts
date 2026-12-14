/** Graceful-shutdown coordination.
 *
 * On SIGTERM the server enters a `draining` state:
 *   1. /health flips to 503 → Traefik health-check fails → load balancer
 *      stops routing new connections to this task.
 *   2. We hold for DRAIN_HEALTH_DELAY_MS so Traefik definitely noticed the
 *      flip (Traefik's default health-check interval is 30s — we use 10s
 *      here matching the Compose `healthcheck.interval: 10s` cadence).
 *   3. We poll in-flight MCP requests every 500ms and exit early once the
 *      count hits zero, OR after DRAIN_TIMEOUT_MS regardless.
 *
 * We wait for in-flight REQUESTS, not for open sessions. A Streamable HTTP
 * session outlives the request that created it and closes only when the client
 * disconnects or the idle reaper evicts it, so a connected-but-quiet client
 * keeps one open indefinitely. Waiting for sessions to reach zero therefore
 * burned the full timeout on every deploy — measured in production: four
 * consecutive restarts all ended in `drain timeout active=11` / `active=5` —
 * and then killed whatever was in flight anyway. Waiting for work to finish
 * both ends quickly and actually protects a tool call mid-execution; a client
 * whose session is cut simply reconnects and gets a new one.
 *   4. Caller (`server.tsx`) then proceeds with the existing
 *      `httpServer.stop()` + telemetry flush sequence.
 *
 * Why a separate module: the flag is read by both /health (in
 * `src/routes/static.tsx`) and the SIGTERM handler (in `src/server.tsx`);
 * keeping it as a module-level singleton with named accessors makes the
 * read-side trivially testable without touching either entry point.
 */

import { heavyCallGate } from "./heavy-call-gate.js";
import { getActiveSessionsByClient, getInFlightMcpRequests } from "./mcp-handler.js";
import { CLIENT_CLASSES } from "./middleware/classify-client.js";
import { DRAIN_OUTCOME, incr } from "./telemetry/metrics.js";
import { getToolCallsInFlight } from "./tool-registry.js";

let draining = false;

export function isDraining(): boolean {
  return draining;
}

/** Test-only reset — exposed so unit tests can run drain twice in one process. */
export function _resetDrainingFlagForTest(): void {
  draining = false;
  heavyCallGate._reopenForTest();
}

export function getActiveMcpSessionsTotal(): number {
  let total = 0;
  for (const cls of CLIENT_CLASSES) {
    total += getActiveSessionsByClient(cls);
  }
  return total;
}

export interface DrainOptions {
  /** Wait this long after flipping /health to 503, so Traefik has time to
   *  notice the failed health-check and route new traffic elsewhere. */
  healthDelayMs: number;
  /** Hard cap on total drain time. After this, we stop waiting for active
   *  sessions and let the caller proceed with shutdown — clients still
   *  connected at that point will see a connection reset, same as today. */
  timeoutMs: number;
  /** Poll interval for active-session count during the wait phase. */
  pollMs: number;
  /** Optional logger hook (so tests can observe progress without spinning
   *  up the real logger / SigNoz writer). */
  onProgress?: (
    event: "start" | "health-delay-done" | "drained" | "timeout",
    inFlight: number,
    activeSessions: number,
  ) => void;
  /** In-flight work reader — what the drain actually waits for. Tests inject a
   *  mock to drive deterministic transitions. */
  inFlightRequests?: () => number;
  /** Open-session reader, reported in progress events for context only. Never
   *  gates the drain: see the module comment. */
  activeSessions?: () => number;
  /** Sleep primitive. Defaulted to setTimeout-Promise; tests inject fake clock. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Run the drain sequence. Resolves when either:
 *   - the active-session count reached zero (clean drain), or
 *   - `timeoutMs` elapsed (forced drain — clients still active will see a reset).
 *
 * Idempotent: calling twice is a no-op the second time (the flag never
 * flips back to `false` in production; tests reset via `_resetDrainingFlagForTest`).
 */
export async function startDrain(opts: DrainOptions): Promise<{ outcome: "drained" | "timeout"; remaining: number }> {
  const sleep = opts.sleep ?? defaultSleep;
  // HTTP requests AND executing tool calls: an SSE answer leaves the HTTP count before the tool
  // settles, and `stopHttpServer` force-closes whatever is left once this reports zero.
  const readInFlight = opts.inFlightRequests ?? (() => getInFlightMcpRequests() + getToolCallsInFlight());
  const readSessions = opts.activeSessions ?? getActiveMcpSessionsTotal;
  const onProgress = opts.onProgress;

  if (draining) {
    return { outcome: "drained", remaining: readInFlight() };
  }
  draining = true;
  // Calls queued behind a large listing would hold the drain for up to HEAVY_CALL_WAIT_MS.
  heavyCallGate.close();
  onProgress?.("start", readInFlight(), readSessions());

  await sleep(opts.healthDelayMs);
  onProgress?.("health-delay-done", readInFlight(), readSessions());

  const deadline = Date.now() + opts.timeoutMs;
  while (Date.now() < deadline) {
    const remaining = readInFlight();
    if (remaining === 0) {
      onProgress?.("drained", 0, readSessions());
      incr(DRAIN_OUTCOME, { outcome: "drained" });
      return { outcome: "drained", remaining: 0 };
    }
    await sleep(opts.pollMs);
  }

  const finalRemaining = readInFlight();
  onProgress?.("timeout", finalRemaining, readSessions());
  incr(DRAIN_OUTCOME, { outcome: "timeout" });
  return { outcome: "timeout", remaining: finalRemaining };
}

/** The slice of `Bun.Server` that shutdown needs; a plain interface keeps the helper testable. */
interface StoppableServer {
  stop(closeActiveConnections?: boolean): Promise<void>;
}

/**
 * Stop the HTTP server after the drain, closing the connections that are still open.
 *
 * By this point the drain has waited out in-flight MCP requests and executing tool calls, so what
 * remains are idle long-lived streams (MCP SSE `GET /mcp`). A plain `server.stop()` waits for those to end on
 * their own and on Bun 1.4.5 never resolves while one is open, so the process outlived Swarm's
 * `stop_grace_period` and every restart ended in SIGKILL (exit 137) after ~90 s of downtime
 * (seen on all five unhealthy restarts 30.11-09.12.2026). Clients reconnect to the new task.
 */
export async function stopHttpServer(server: StoppableServer): Promise<void> {
  await server.stop(true);
}
