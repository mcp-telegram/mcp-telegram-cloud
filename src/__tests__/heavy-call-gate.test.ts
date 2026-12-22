/**
 * One large listing per user at a time (restarts of 13.12.2026). The point is not the
 * queue itself but WHEN the slot is freed: only after the previous fetch really settled,
 * never merely because its caller timed out.
 */
process.env.ISSUER ??= "https://heavy-call-gate-test.invalid";
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "stub";

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TelegramService } from "@overpod/mcp-telegram/service";
import { z } from "zod";
import type { SessionManager } from "../session-manager.js";

const { HeavyCallGate, HeavyCallBusyError, isHeavyCall, heavyCallGate, heavyHoldMaxMs, HOLD_FALLBACK_MS } =
  await import("../heavy-call-gate.js");
const { registerAllTools } = await import("../tool-registry.js");
const { READ_ONLY, textResult } = await import("../tools/helpers.js");
const { config } = await import("../config.js");

const ORIGINAL = {
  tool: config.toolTimeoutMs,
  limit: config.heavyCallLimit,
  wait: config.heavyCallWaitMs,
};

beforeEach(() => {
  // Other files in the same `bun test` process may have run a drain, which closes the gate.
  heavyCallGate._reopenForTest();
  config.toolTimeoutMs = 60;
  config.heavyCallLimit = 200;
  config.heavyCallWaitMs = 2_000;
});

afterEach(() => {
  config.toolTimeoutMs = ORIGINAL.tool;
  config.heavyCallLimit = ORIGINAL.limit;
  config.heavyCallWaitMs = ORIGINAL.wait;
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("isHeavyCall", () => {
  it("gates only listing tools above the threshold", () => {
    assert.equal(isHeavyCall("telegram-read-messages", 1000), true);
    assert.equal(isHeavyCall("telegram-read-messages", 201), true);
    assert.equal(isHeavyCall("telegram-read-messages", 200), false);
    assert.equal(isHeavyCall("telegram-read-messages", undefined), false);
    assert.equal(isHeavyCall("telegram-send-message", 5000), false);
  });

  it("0 disables the gate", () => {
    config.heavyCallLimit = 0;
    assert.equal(isHeavyCall("telegram-read-messages", 5000), false);
  });
});

describe("HeavyCallGate", () => {
  const opts = { waitMs: 1_000, holdMaxMs: 0 };

  it("a second call for the same user waits until the first work settles", async () => {
    const gate = new HeavyCallGate();
    const first = await gate.acquire("u1", opts);
    const work = deferred();
    first.holdUntil(work.promise);

    let granted = false;
    const second = gate.acquire("u1", opts).then((s) => {
      granted = true;
      return s;
    });
    await sleep(20);
    assert.equal(granted, false, "second call ran while the first fetch was still in flight");

    work.resolve();
    (await second).releaseIfIdle();
    assert.equal(granted, true);
    assert.deepEqual(gate.stats("u1"), { busy: false, waiting: 0 });
  });

  it("different users do not wait for each other", async () => {
    const gate = new HeavyCallGate();
    (await gate.acquire("u1", opts)).holdUntil(new Promise(() => {}));
    const other = await gate.acquire("u2", opts);
    other.releaseIfIdle();
  });

  it("waiters are served in order", async () => {
    const gate = new HeavyCallGate();
    const first = await gate.acquire("u1", opts);
    const order: number[] = [];
    const a = gate.acquire("u1", opts).then((s) => {
      order.push(1);
      s.releaseIfIdle();
    });
    const b = gate.acquire("u1", opts).then((s) => {
      order.push(2);
      s.releaseIfIdle();
    });
    first.releaseIfIdle();
    await Promise.all([a, b]);
    assert.deepEqual(order, [1, 2]);
  });

  it("a waiter gives up after waitMs and leaves the queue", async () => {
    const gate = new HeavyCallGate();
    (await gate.acquire("u1", opts)).holdUntil(new Promise(() => {}));
    await assert.rejects(gate.acquire("u1", { waitMs: 20, holdMaxMs: 0 }), (e: unknown) => {
      return e instanceof HeavyCallBusyError && e.reason === "wait";
    });
    assert.deepEqual(gate.stats("u1"), { busy: true, waiting: 0 });
  });

  it("a waiter whose caller went away leaves the queue", async () => {
    const gate = new HeavyCallGate();
    (await gate.acquire("u1", opts)).holdUntil(new Promise(() => {}));
    const ac = new AbortController();
    const waiting = gate.acquire("u1", { ...opts, signal: ac.signal });
    ac.abort();
    await assert.rejects(waiting, (e: unknown) => e instanceof HeavyCallBusyError && e.reason === "aborted");
    assert.equal(gate.stats("u1").waiting, 0);
  });

  it("the backstop frees a slot whose work never settles", async () => {
    const gate = new HeavyCallGate();
    (await gate.acquire("u1", { waitMs: 1_000, holdMaxMs: 30 })).holdUntil(new Promise(() => {}));
    const next = await gate.acquire("u1", opts);
    next.releaseIfIdle();
  });

  it("releaseIfIdle does not free a slot the work took over", async () => {
    const gate = new HeavyCallGate();
    const slot = await gate.acquire("u1", opts);
    const work = deferred();
    slot.holdUntil(work.promise);
    slot.releaseIfIdle();
    assert.equal(gate.stats("u1").busy, true);
    work.resolve();
    await sleep(0);
    assert.equal(gate.stats("u1").busy, false);
  });

  it("a rejected work promise frees the slot too", async () => {
    const gate = new HeavyCallGate();
    const slot = await gate.acquire("u1", opts);
    const failing = Promise.reject(new Error("boom"));
    failing.catch(() => {});
    slot.holdUntil(failing);
    await sleep(0);
    assert.equal(gate.stats("u1").busy, false);
  });
});

describe("HeavyCallGate: review round 1", () => {
  const opts = { waitMs: 1_000, holdMaxMs: 0 };
  const isBusy = (reason: string) => (e: unknown) => e instanceof HeavyCallBusyError && e.reason === reason;

  it("after an event-loop stall a waiter past its wait is refused, not run", async () => {
    // 13.12: after a 77 s stall the queued calls of clients that had long given up
    // would otherwise all run one after another.
    const gate = new HeavyCallGate();
    const first = await gate.acquire("u1", opts);
    const late = gate.acquire("u1", { waitMs: 10, holdMaxMs: 0 });
    const blockUntil = performance.now() + 50;
    while (performance.now() < blockUntil) {
      // synchronous stall: the waiter's timer cannot fire
    }
    first.releaseIfIdle();
    await assert.rejects(late, isBusy("wait"));
    assert.deepEqual(gate.stats("u1"), { busy: false, waiting: 0 });
  });

  it("an expired waiter is skipped and the next live one gets the slot", async () => {
    const gate = new HeavyCallGate();
    const first = await gate.acquire("u1", opts);
    const late = gate.acquire("u1", { waitMs: 10, holdMaxMs: 0 });
    const live = gate.acquire("u1", opts);
    const blockUntil = performance.now() + 50;
    while (performance.now() < blockUntil) {
      // synchronous stall
    }
    first.releaseIfIdle();
    await assert.rejects(late, isBusy("wait"));
    (await live).releaseIfIdle();
  });

  it("close() refuses everyone waiting and later waiters, but not a free slot", async () => {
    const gate = new HeavyCallGate();
    (await gate.acquire("u1", opts)).holdUntil(new Promise(() => {}));
    const waiting = gate.acquire("u1", opts);
    gate.close();
    await assert.rejects(waiting, isBusy("draining"));
    await assert.rejects(gate.acquire("u1", opts), isBusy("draining"));
    (await gate.acquire("u2", opts)).releaseIfIdle();
  });

  it("a late release of an expired slot does not free the next holder", async () => {
    const gate = new HeavyCallGate();
    const work = deferred();
    (await gate.acquire("u1", { waitMs: 1_000, holdMaxMs: 20 })).holdUntil(work.promise);
    const second = await gate.acquire("u1", opts); // granted by the backstop
    work.resolve();
    await sleep(0);
    assert.equal(gate.stats("u1").busy, true, "the first call's late end freed the second's slot");
    second.releaseIfIdle();
    assert.equal(gate.stats("u1").busy, false);
  });

  it("the backstop restarts when the work starts", async () => {
    const gate = new HeavyCallGate();
    const slot = await gate.acquire("u1", { waitMs: 1_000, holdMaxMs: 200 });
    await sleep(100); // e.g. a slow connect
    slot.holdUntil(new Promise(() => {}));
    await sleep(120); // 220 ms after take, 120 ms after the work started
    assert.equal(gate.stats("u1").busy, true, "backstop counted the connect time");
    await sleep(160); // 280 ms after the work started
    assert.equal(gate.stats("u1").busy, false);
  });

  it("a disabled tool deadline still gets a finite hold", () => {
    assert.equal(heavyHoldMaxMs(0), HOLD_FALLBACK_MS);
    assert.equal(heavyHoldMaxMs(180_000), 360_000);
    // 14 days doubled would overflow setTimeout, which then fires after ~1 ms.
    assert.equal(heavyHoldMaxMs(1_209_600_000), 2_147_483_647);
  });
});

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };
type Callback = (args: unknown, extra?: { signal?: AbortSignal }) => Promise<Result>;

function harness(
  handler: (args: { limit?: number }) => Promise<Result>,
  userId = "user-1",
  reviewAccount = false,
  activeAccount: { id: number; attachment?: string | (() => string) } = { id: 0 },
  connectDelayMs: (callNo: number) => number = () => 0,
) {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  const callbacks = new Map<string, Callback>();
  const original = server.registerTool.bind(server);
  // biome-ignore lint/suspicious/noExplicitAny: SDK signature is overloaded; capture+relay only.
  (server as any).registerTool = (name: string, cfg: unknown, callback: Callback) => {
    callbacks.set(name, callback);
    return original(name, cfg as never, callback as never);
  };
  let connects = 0;
  registerAllTools(
    server,
    [
      {
        name: "telegram-read-messages",
        description: "test",
        annotations: READ_ONLY,
        inputSchema: { limit: z.number().optional() },
        handler: (args) => handler(args as { limit?: number }),
      },
    ],
    {
      getTelegram: () => ({}) as TelegramService,
      requireConnection: async () => {
        connects++;
        const delay = connectDelayMs(connects);
        if (delay > 0) await sleep(delay);
        return null;
      },
      userId,
      sessions: {
        isReviewAccount: (id: string) => reviewAccount && id === userId,
        getActiveAccountId: () => activeAccount.id,
        getAccountAttachmentId: () =>
          typeof activeAccount.attachment === "function"
            ? activeAccount.attachment()
            : (activeAccount.attachment ?? null),
      } as unknown as SessionManager,
    },
  );
  const cb = callbacks.get("telegram-read-messages");
  assert.ok(cb);
  return {
    call: (limit: number, signal?: AbortSignal) => cb({ limit }, signal ? { signal } : {}),
    connects: () => connects,
  };
}

describe("tool registry: heavy listings", () => {
  it("never runs two large read-messages of one user at once", async () => {
    config.toolTimeoutMs = 2_000;
    let running = 0;
    let peak = 0;
    const { call } = harness(async () => {
      running++;
      peak = Math.max(peak, running);
      await sleep(30);
      running--;
      return textResult("ok");
    }, "user-parallel");
    const results = await Promise.all([call(1000), call(5000), call(1000)]);
    assert.equal(peak, 1);
    assert.ok(results.every((r) => r.isError !== true));
  });

  it("the demo account behind a live review link is never queued", async () => {
    // Directory reviewers share this account; guardrail 4: limits must not cut it.
    config.toolTimeoutMs = 2_000;
    let running = 0;
    let peak = 0;
    const { call } = harness(
      async () => {
        running++;
        peak = Math.max(peak, running);
        await sleep(30);
        running--;
        return textResult("ok");
      },
      "user-review",
      true,
    );
    await Promise.all([call(1000), call(1000)]);
    assert.equal(peak, 2);
  });

  it("small limits are not gated", async () => {
    config.toolTimeoutMs = 2_000;
    let running = 0;
    let peak = 0;
    const { call } = harness(async () => {
      running++;
      peak = Math.max(peak, running);
      await sleep(30);
      running--;
      return textResult("ok");
    }, "user-small");
    await Promise.all([call(100), call(200), call(50)]);
    assert.equal(peak, 3);
  });

  it("a timed-out fetch keeps the slot until it really finishes", async () => {
    // The 13.12 failure mode: the client got a timeout, sent the next burst, and the
    // abandoned fetches kept growing the heap. The next call must wait for the real end.
    // Budget 300 ms → the backstop frees a stuck slot 600 ms after the work started; the
    // checks below finish long before that, so only the real end of the work can free it.
    config.toolTimeoutMs = 300;
    const firstWork = deferred();
    let calls = 0;
    let secondStartedBeforeFirstEnded = false;
    let firstEnded = false;
    const { call } = harness(async () => {
      calls++;
      if (calls === 1) {
        await firstWork.promise;
        firstEnded = true;
        return textResult("late");
      }
      if (!firstEnded) secondStartedBeforeFirstEnded = true;
      return textResult("ok");
    }, "user-timeout");

    const first = await call(1000);
    assert.equal(first.isError, true, "first call should have hit its deadline");
    const second = call(1000);
    await sleep(40);
    assert.equal(calls, 1, "second fetch started while the abandoned one was still running");
    firstWork.resolve();
    // Must follow the real end of the first fetch, not the backstop 600 ms after it started.
    const res = await Promise.race([second, sleep(150).then(() => "late" as const)]);
    assert.notEqual(res, "late", "second call ran only after the backstop, not after the work ended");
    assert.equal((res as Result).isError, undefined);
    assert.equal(secondStartedBeforeFirstEnded, false);
  });

  it("a call that waited too long is refused and never reaches Telegram", async () => {
    config.toolTimeoutMs = 5_000;
    config.heavyCallWaitMs = 30;
    const block = deferred();
    let handlerCalls = 0;
    const h = harness(async () => {
      handlerCalls++;
      await block.promise;
      return textResult("ok");
    }, "user-wait");
    const first = h.call(1000);
    await sleep(5);
    const connectsBefore = h.connects();
    const refused = await h.call(1000);
    assert.equal(refused.isError, true);
    assert.match(refused.content[0]?.text ?? "", /not started/);
    assert.equal(handlerCalls, 1);
    assert.equal(h.connects(), connectsBefore, "a refused call must not even connect");
    block.resolve();
    await first;
  });

  it("a waiting call whose client cancelled is dropped", async () => {
    config.toolTimeoutMs = 5_000;
    const block = deferred();
    let handlerCalls = 0;
    const h = harness(async () => {
      handlerCalls++;
      await block.promise;
      return textResult("ok");
    }, "user-abort");
    const first = h.call(1000);
    await sleep(5);
    const connectsBefore = h.connects();
    const ac = new AbortController();
    const second = h.call(1000, ac.signal);
    await sleep(5);
    assert.equal(heavyCallGate.stats("user-abort").waiting, 1);
    ac.abort();
    // Dropped at once, long before the 2 s wait would have expired.
    assert.equal(heavyCallGate.stats("user-abort").waiting, 0);
    const res = await second;
    assert.equal(res.isError, true);
    block.resolve();
    await first;
    await sleep(10);
    assert.equal(handlerCalls, 1);
    assert.equal(h.connects(), connectsBefore, "the cancelled call connected");
  });

  it("a handler that throws frees the slot", async () => {
    config.toolTimeoutMs = 2_000;
    let calls = 0;
    const { call } = harness(async () => {
      calls++;
      if (calls === 1) throw new Error("boom");
      return textResult("ok");
    }, "user-throw");
    await call(1000);
    const res = await call(1000);
    assert.equal(res.isError, undefined);
  });

  it("a call that waited while the user switched accounts is not run", async () => {
    config.toolTimeoutMs = 5_000;
    const block = deferred();
    const account = { id: 1 };
    let handlerCalls = 0;
    const h = harness(
      async () => {
        handlerCalls++;
        await block.promise;
        return textResult("ok");
      },
      "user-switch",
      false,
      account,
    );
    const first = h.call(1000);
    await sleep(5);
    const second = h.call(1000);
    await sleep(5);
    account.id = 2; // telegram-accounts-switch in another session
    block.resolve();
    const res = await second;
    assert.equal(res.isError, true);
    assert.match(res.content[0]?.text ?? "", /account changed/);
    await first;
    assert.equal(handlerCalls, 1);
    assert.equal(h.connects(), 1, "refused before connecting the other account");
    assert.equal(heavyCallGate.stats("user-switch").busy, false);
  });

  it("a waiting call is refused when the server starts draining", async () => {
    config.toolTimeoutMs = 5_000;
    const block = deferred();
    const h = harness(async () => {
      await block.promise;
      return textResult("ok");
    }, "user-drain");
    const first = h.call(1000);
    await sleep(5);
    const second = h.call(1000);
    await sleep(5);
    heavyCallGate.close();
    const res = await second;
    assert.equal(res.isError, true);
    assert.match(res.content[0]?.text ?? "", /restarting/);
    block.resolve();
    await first;
    heavyCallGate._reopenForTest();
  });

  it("a call whose session was replaced while it waited is not run", async () => {
    // Admin import under the same user: account number stays 0, the session changes.
    config.toolTimeoutMs = 5_000;
    const block = deferred();
    const account = { id: 0, attachment: "a" };
    let handlerCalls = 0;
    const h = harness(
      async () => {
        handlerCalls++;
        await block.promise;
        return textResult("ok");
      },
      "user-import",
      false,
      account,
    );
    const first = h.call(1000);
    await sleep(5);
    const second = h.call(1000);
    await sleep(5);
    account.attachment = "b";
    block.resolve();
    const res = await second;
    assert.equal(res.isError, true);
    assert.match(res.content[0]?.text ?? "", /account changed/);
    await first;
    assert.equal(handlerCalls, 1);
  });

  it("a slot lost while connecting slowly never runs next to its new holder", async () => {
    // Budget 50 ms → backstop 100 ms; the first call connects for 250 ms, so its slot is
    // handed to the second call before the first ever starts its fetch.
    config.toolTimeoutMs = 50;
    let running = 0;
    let peak = 0;
    let handlerCalls = 0;
    const h = harness(
      async () => {
        handlerCalls++;
        running++;
        peak = Math.max(peak, running);
        await sleep(70);
        running--;
        return textResult("ok");
      },
      "user-slow-connect",
      false,
      { id: 0 },
      (n) => (n === 1 ? 250 : 0),
    );
    const first = h.call(1000);
    await sleep(5);
    const second = h.call(1000);
    const [r1] = await Promise.all([first, second]);
    await sleep(100);
    assert.equal(peak, 1);
    assert.equal(handlerCalls, 1, "the first call started its fetch after losing the slot");
    assert.equal(r1.isError, true);
    assert.match(r1.content[0]?.text ?? "", /not started/);
  });

  it("a lone call that lost its slot while connecting says so, not that it waited", async () => {
    config.toolTimeoutMs = 50; // backstop 100 ms, connect 250 ms
    let handlerCalls = 0;
    const h = harness(
      async () => {
        handlerCalls++;
        return textResult("ok");
      },
      "user-lone-slow",
      false,
      { id: 0 },
      () => 250,
    );
    const res = await h.call(1000);
    assert.equal(res.isError, true);
    assert.match(res.content[0]?.text ?? "", /gave up its turn/);
    assert.doesNotMatch(res.content[0]?.text ?? "", /waiting \d+s|Another large listing/);
    assert.equal(handlerCalls, 0);
    assert.equal(heavyCallGate.stats("user-lone-slow").busy, false);
  });

  it("a throw while re-checking the account frees the slot at once", async () => {
    config.toolTimeoutMs = 5_000;
    config.heavyCallWaitMs = 20;
    let reads = 0;
    const account = {
      id: 0,
      attachment: () => {
        reads++;
        if (reads === 2) throw new Error("database is locked");
        return "same";
      },
    };
    const h = harness(async () => textResult("ok"), "user-throw-recheck", false, account);
    await assert.rejects(h.call(1000), /database is locked/);
    assert.equal(heavyCallGate.stats("user-throw-recheck").busy, false, "slot stayed held after the throw");
    const res = await h.call(1000);
    assert.equal(res.isError, undefined);
  });
});
