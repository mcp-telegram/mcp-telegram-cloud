import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

// lifecycle → mcp-handler → config pulls in required env vars at module load.
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "test";
process.env.ISSUER ??= "https://example.com";

const { _resetDrainingFlagForTest, isDraining, startDrain } = await import("../lifecycle.js");
const { _resetMetricsForTest, snapshot } = await import("../telemetry/metrics.js");
const { heavyCallGate, HeavyCallBusyError } = await import("../heavy-call-gate.js");

/** Fake clock — accumulates virtual ms instead of really sleeping, so the
 *  60s default timeout doesn't slow the test suite. */
function fakeSleeper() {
  let virtualMs = 0;
  return {
    sleep: (ms: number) => {
      virtualMs += ms;
      return Promise.resolve();
    },
    now: () => virtualMs,
  };
}

describe("lifecycle.startDrain", () => {
  afterEach(() => {
    _resetDrainingFlagForTest();
    _resetMetricsForTest();
  });

  it("draining refuses calls queued behind a large listing", async () => {
    // A queued call would otherwise hold the drain for up to HEAVY_CALL_WAIT_MS.
    const opts = { waitMs: 60_000, holdMaxMs: 0 };
    const owner = "lifecycle-heavy-owner";
    const slot = await heavyCallGate.acquire(owner, opts);
    const waiting = heavyCallGate.acquire(owner, opts);
    const clock = fakeSleeper();
    await startDrain({ healthDelayMs: 0, timeoutMs: 0, pollMs: 1, inFlightRequests: () => 0, sleep: clock.sleep });
    await assert.rejects(waiting, (e: unknown) => e instanceof HeavyCallBusyError && e.reason === "draining");
    slot.releaseIfIdle();
  });

  it("isDraining flips to true once startDrain begins", async () => {
    assert.equal(isDraining(), false);
    const clock = fakeSleeper();
    const events: string[] = [];
    const drainPromise = startDrain({
      healthDelayMs: 100,
      timeoutMs: 1000,
      pollMs: 50,
      inFlightRequests: () => 0,
      sleep: clock.sleep,
      onProgress: (e) => events.push(e),
    });
    // Microtask tick — the flag is set synchronously before the first await.
    await Promise.resolve();
    assert.equal(isDraining(), true);
    await drainPromise;
    assert.deepEqual(events, ["start", "health-delay-done", "drained"]);
  });

  it("exits early with outcome=drained once in-flight requests hit zero", async () => {
    const clock = fakeSleeper();
    let active = 3;
    const reader = () => active;
    // After the health-delay, simulate one request finishing per poll until zero.
    let polls = 0;
    const result = await startDrain({
      healthDelayMs: 50,
      timeoutMs: 100_000,
      pollMs: 10,
      inFlightRequests: () => {
        const v = reader();
        polls += 1;
        // Caller reads on entry to wait-loop, then again after each sleep.
        // Drop one client every two reads to mirror real-world close cadence.
        if (polls % 2 === 0 && active > 0) active -= 1;
        return v;
      },
      sleep: clock.sleep,
    });
    assert.equal(result.outcome, "drained");
    assert.equal(result.remaining, 0);
  });

  it("exits with outcome=timeout when in-flight requests never drop to zero", async () => {
    const clock = fakeSleeper();
    const result = await startDrain({
      healthDelayMs: 100,
      timeoutMs: 500,
      pollMs: 50,
      inFlightRequests: () => 2,
      sleep: clock.sleep,
    });
    assert.equal(result.outcome, "timeout");
    assert.equal(result.remaining, 2);
  });

  it("is idempotent — second call no-ops with current state", async () => {
    const clock = fakeSleeper();
    await startDrain({
      healthDelayMs: 10,
      timeoutMs: 100,
      pollMs: 10,
      inFlightRequests: () => 0,
      sleep: clock.sleep,
    });
    assert.equal(isDraining(), true);

    // Second call must not reset the flag, hang, or re-emit progress events.
    const events: string[] = [];
    const second = await startDrain({
      healthDelayMs: 999_999,
      timeoutMs: 999_999,
      pollMs: 999_999,
      inFlightRequests: () => 7,
      sleep: clock.sleep,
      onProgress: (e) => events.push(e),
    });
    assert.equal(second.outcome, "drained");
    assert.equal(second.remaining, 7);
    assert.deepEqual(events, [], "second startDrain must not emit progress");
  });

  it("open sessions do not hold the drain — only in-flight work does", async () => {
    // The bug this pins: the drain used to wait for open MCP sessions, which a
    // connected-but-idle client keeps alive indefinitely. Every deploy then
    // burned the whole timeout and killed the in-flight work anyway. Production
    // showed it as four consecutive `drain timeout active=11 / active=5`.
    const clock = fakeSleeper();
    const events: string[] = [];
    const result = await startDrain({
      healthDelayMs: 10,
      timeoutMs: 100_000,
      pollMs: 10,
      inFlightRequests: () => 0,
      activeSessions: () => 11,
      sleep: clock.sleep,
      onProgress: (e, inFlight, sessions) => events.push(`${e}:${inFlight}/${sessions}`),
    });
    assert.equal(result.outcome, "drained");
    assert.equal(result.remaining, 0);
    // Session count is still reported, so the operator sees who got cut.
    assert.deepEqual(events, ["start:0/11", "health-delay-done:0/11", "drained:0/11"]);
  });

  it("records DRAIN_OUTCOME=drained on clean drain", async () => {
    const clock = fakeSleeper();
    await startDrain({
      healthDelayMs: 10,
      timeoutMs: 100,
      pollMs: 10,
      inFlightRequests: () => 0,
      sleep: clock.sleep,
    });
    const def = snapshot().counters.find((c) => c.name === "mcp.drain.outcome");
    assert.ok(def, "counter should be present after drain");
    assert.equal(def.points.length, 1);
    assert.equal(def.points[0]?.labels.outcome, "drained");
    assert.equal(def.points[0]?.value, 1);
  });

  it("records DRAIN_OUTCOME=timeout when in-flight requests never reach zero", async () => {
    const clock = fakeSleeper();
    await startDrain({
      healthDelayMs: 10,
      timeoutMs: 50,
      pollMs: 10,
      inFlightRequests: () => 1,
      sleep: clock.sleep,
    });
    const def = snapshot().counters.find((c) => c.name === "mcp.drain.outcome");
    assert.ok(def);
    assert.equal(def.points[0]?.labels.outcome, "timeout");
    assert.equal(def.points[0]?.value, 1);
  });
});

describe("lifecycle.stopHttpServer", () => {
  // Regression for the 90 s SIGKILL on every unhealthy restart: a real Bun server with an
  // open SSE-style stream, exactly what an idle MCP `GET /mcp` leaves behind at shutdown.
  it("resolves while a long-lived stream is still open", async () => {
    const { stopHttpServer } = await import("../lifecycle.js");
    const server = Bun.serve({
      port: 0,
      idleTimeout: 255,
      fetch() {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(": keep-alive\n\n"));
          },
        });
        return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
      },
    });
    const res = await fetch(`http://localhost:${server.port}/`);
    const reader = res.body?.getReader();
    assert.ok(reader);
    await reader.read();

    const outcome = await Promise.race([
      stopHttpServer(server).then(() => "stopped"),
      Bun.sleep(2000).then(() => "hung"),
    ]);
    assert.equal(outcome, "stopped");
  });
});
