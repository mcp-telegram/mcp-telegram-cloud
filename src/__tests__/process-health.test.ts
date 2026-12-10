// `src/config.ts` validates env at import time; tool-registry pulls it in transitively.
process.env.ISSUER ??= "https://process-health-test.invalid";
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "stub";

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TelegramService } from "@overpod/mcp-telegram/service";
import { z } from "zod";

const { createLagWindow, formatTopTypes, shouldSkipHeapWalk } = await import("../telemetry/process-health.js");
const { getToolCallsInFlight, numericLimitArg, registerAllTools } = await import("../tool-registry.js");
const { _resetDrainingFlagForTest, startDrain } = await import("../lifecycle.js");
const { READ_ONLY, textResult } = await import("../tools/helpers.js");

describe("process-health.createLagWindow", () => {
  it("reports the largest lag inside the window and forgets older samples", () => {
    const w = createLagWindow(60_000);
    w.record(1_000, 30);
    w.record(2_000, 4_500);
    w.record(3_000, 10);
    assert.equal(w.max(3_000), 4_500);
    // 60 s after the stall it has left the window; the later 10 ms sample is still in it.
    assert.equal(w.max(62_001), 10);
    assert.equal(w.max(63_001), 0);
  });

  it("clamps negative drift (a timer that fired early) to zero", () => {
    const w = createLagWindow(60_000);
    w.record(1_000, -3);
    assert.equal(w.max(1_000), 0);
  });
});

describe("process-health.formatTopTypes", () => {
  it("lists the largest types first", () => {
    assert.equal(formatTopTypes({ Object: 3, string: 10, Array: 5 }, 2), "string=10,Array=5");
  });

  it("never exceeds the character cap", () => {
    const counts: Record<string, number> = {};
    for (let i = 0; i < 50; i++) counts[`VeryLongTypeName${i}`] = 1_000_000 - i;
    const out = formatTopTypes(counts, 50, 200);
    assert.ok(out.length <= 200, `length ${out.length}`);
    assert.ok(out.startsWith("VeryLongTypeName0=1000000"));
  });
});

describe("tool-registry.numericLimitArg", () => {
  it("returns finite numeric limits only", () => {
    assert.equal(numericLimitArg({ limit: 5000 }), 5000);
    assert.equal(numericLimitArg({ limit: "5000" }), undefined);
    assert.equal(numericLimitArg({ limit: Number.POSITIVE_INFINITY }), undefined);
    assert.equal(numericLimitArg({ chatId: "me" }), undefined);
    assert.equal(numericLimitArg(undefined), undefined);
  });

  it("is handed the raw call arguments by the registry", async () => {
    const server = new McpServer({ name: "test", version: "0.0.0" });
    let callback: ((args: unknown) => Promise<unknown>) | undefined;
    const original = server.registerTool.bind(server);
    // biome-ignore lint/suspicious/noExplicitAny: SDK signature is overloaded; we capture+relay only.
    (server as any).registerTool = (name: string, config: unknown, cb: (args: unknown) => Promise<unknown>) => {
      callback = cb;
      return original(name, config as never, cb as never);
    };
    const seen: Array<{ tool: string; args: unknown }> = [];
    registerAllTools(
      server,
      [
        {
          name: "paged-read",
          description: "read tool with a limit",
          annotations: READ_ONLY,
          inputSchema: { limit: z.number().default(10) },
          skipRequireConnection: true,
          handler: async () => textResult("ok"),
        },
      ],
      {
        getTelegram: () => ({}) as TelegramService,
        requireConnection: async () => null,
        onToolCall: (tool, args) => seen.push({ tool, args }),
      },
    );
    await callback?.({ limit: 5000 });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.tool, "paged-read");
    assert.equal(numericLimitArg(seen[0]?.args), 5000);
  });
});

describe("process-health.shouldSkipHeapWalk", () => {
  it("skips when the window already holds a stall", () => {
    assert.equal(shouldSkipHeapWalk(1_500, 10_000, 10_000), true);
  });

  it("skips when the sampler tick is overdue but not yet recorded", () => {
    // Window still calm (0), but the sampler was due 2.4 s ago: a stall in progress.
    assert.equal(shouldSkipHeapWalk(0, 12_400, 10_000), true);
  });

  it("walks the heap when the loop is healthy", () => {
    assert.equal(shouldSkipHeapWalk(20, 10_100, 10_000), false);
  });
});

describe("tool-registry.getToolCallsInFlight + drain", () => {
  it("counts a running tool until it settles, and the drain waits for it", async () => {
    const server = new McpServer({ name: "test", version: "0.0.0" });
    let callback: ((args: unknown) => Promise<unknown>) | undefined;
    const original = server.registerTool.bind(server);
    // biome-ignore lint/suspicious/noExplicitAny: SDK signature is overloaded; we capture+relay only.
    (server as any).registerTool = (name: string, config: unknown, cb: (args: unknown) => Promise<unknown>) => {
      callback = cb;
      return original(name, config as never, cb as never);
    };
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    registerAllTools(
      server,
      [
        {
          name: "slow-tool",
          description: "tool that runs until released",
          annotations: READ_ONLY,
          skipRequireConnection: true,
          handler: async () => {
            await gate;
            return textResult("done");
          },
        },
      ],
      { getTelegram: () => ({}) as TelegramService, requireConnection: async () => null },
    );

    const before = getToolCallsInFlight();
    const running = callback?.({});
    assert.equal(getToolCallsInFlight(), before + 1);

    // HTTP in-flight is 0 in this test; the default drain must still see the running tool.
    const whileRunning = await startDrain({ healthDelayMs: 0, timeoutMs: 60, pollMs: 5 });
    assert.equal(whileRunning.outcome, "timeout");
    _resetDrainingFlagForTest();

    release();
    await running;
    assert.equal(getToolCallsInFlight(), before);
    const afterSettle = await startDrain({ healthDelayMs: 0, timeoutMs: 60, pollMs: 5 });
    assert.equal(afterSettle.outcome, "drained");
    _resetDrainingFlagForTest();
  });
});
