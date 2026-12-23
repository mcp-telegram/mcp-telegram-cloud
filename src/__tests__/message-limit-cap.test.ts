import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { TelegramService } from "@overpod/mcp-telegram/service";
import { z } from "zod";
import type { ToolDeps } from "../tool-registry.js";

process.env.ISSUER ??= "https://message-limit-cap-test.invalid";
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "test";
// The default is checked below, whatever the developer has in the environment.
delete process.env.MESSAGES_PER_CALL_MAX;

const { config } = await import("../config.js");
const { READ_TOOLS } = await import("../tools/read.js");

const T0 = Date.UTC(2026, 11, 22) / 1000;

/** Newest first, one message per second, `available` in total. */
function fakeTelegram(available: number) {
  const limits: number[] = [];
  const list = (limit: number) => {
    limits.push(limit);
    return Array.from({ length: Math.min(limit, available) }, (_, i) => ({
      id: available - i,
      date: new Date((T0 - i) * 1000).toISOString(),
      sender: "Alice",
      text: "m",
    }));
  };
  const telegram = {
    getMessages: async (_chat: string, limit: number) => list(limit),
    searchMessages: async (_chat: string, _query: string, limit: number) => list(limit),
    getTopicMessages: async (_chat: string, _topic: number, limit: number) => list(limit),
    getReplies: async (_chat: string, _message: number, limit: number) => list(limit),
    searchGlobal: async (_query: string, limit: number) =>
      list(limit).map((m) => ({ ...m, chat: { id: "-1001", name: "News", type: "channel" } })),
  } as unknown as TelegramService;
  return { telegram, limits };
}

async function call(tool: string, args: Record<string, unknown>, telegram: TelegramService): Promise<string> {
  const definition = READ_TOOLS.find(({ name }) => name === tool);
  assert.ok(definition);
  const result = await definition.handler({ chatId: "me", query: "q", topicId: 1, messageId: 1, ...args }, {
    telegram,
  } as ToolDeps);
  const [block] = result.content;
  assert.ok(block?.type === "text");
  return block.text;
}

describe("messages per call are capped", () => {
  const original = config.messagesPerCallMax;
  afterEach(() => {
    config.messagesPerCallMax = original;
  });

  it("defaults to 500", () => assert.equal(original, 500));

  for (const tool of [
    "telegram-read-messages",
    "telegram-search-messages",
    "telegram-search-global",
    "telegram-read-topic-messages",
    "telegram-get-replies",
  ]) {
    it(`${tool}: loads at most 500 and says how to continue`, async () => {
      const { telegram, limits } = fakeTelegram(5000);
      const text = await call(tool, { limit: 1000 }, telegram);
      assert.deepEqual(limits, [500]);
      assert.equal(text.match(/^\[#\d+\]/gm)?.length, 500);
      const next =
        {
          "telegram-search-messages": `maxDate ${T0 - 499 + 1} (the last ones may repeat, skip them by ID)`,
          "telegram-search-global": `maxDate ${T0 - 499 + 1} (the last ones may repeat, skip those with the same chat, ID and text)`,
        }[tool] ?? "offsetId 4501";
      assert.ok(
        text.endsWith(
          `\n\n[Only the newest 500 of the 1000 requested messages are shown: that is the maximum per call. For older ones, repeat the call with ${next}.]`,
        ),
        text.slice(-250),
      );
    });

    it(`${tool}: adds nothing at the cap or when the chat is shorter`, async () => {
      const atCap = fakeTelegram(5000);
      assert.doesNotMatch(await call(tool, { limit: 500 }, atCap.telegram), /maximum per call/);
      assert.deepEqual(atCap.limits, [500]);
      assert.doesNotMatch(await call(tool, { limit: 1000 }, fakeTelegram(499).telegram), /maximum per call/);
      assert.match(
        await call(tool, { limit: 1000 }, fakeTelegram(0).telegram),
        /^(No messages( found| in topic)?|No replies.*)$/,
      );
    });

    it(`${tool}: 0 removes the cap`, async () => {
      config.messagesPerCallMax = 0;
      const { telegram, limits } = fakeTelegram(700);
      assert.doesNotMatch(await call(tool, { limit: 700 }, telegram), /maximum per call/);
      assert.deepEqual(limits, [700]);
    });
  }

  it("telegram-get-replies takes an optional offsetId and passes it on", async () => {
    const definition = READ_TOOLS.find(({ name }) => name === "telegram-get-replies");
    const schema = z.strictObject(definition?.inputSchema as z.ZodRawShape);
    assert.ok(schema.safeParse({ chatId: "me", messageId: 1 }).success);
    assert.ok(schema.safeParse({ chatId: "me", messageId: 1, offsetId: 7 }).success);
    const seen: unknown[] = [];
    const telegram = {
      getReplies: async (...args: unknown[]) => {
        seen.push(args);
        return [];
      },
    } as unknown as TelegramService;
    const end = await call("telegram-get-replies", { limit: 5, offsetId: 7 }, telegram);
    assert.equal(end, "No replies older than this offsetId.");
    assert.deepEqual(seen, [["me", 1, 5, 7]]);
  });

  it("following the notes of topics, replies and global search lists everything", async () => {
    // Two messages a second; numbers repeat between the chats of a global search.
    const all = Array.from({ length: 1200 }, (_, i) => ({
      id: 1200 - i,
      date: new Date((T0 - Math.floor(i / 2)) * 1000).toISOString(),
      sender: "A",
      text: "m",
      chat: { id: `-100${i % 2}`, name: `Chat ${i % 2}`, type: "channel" },
    }));
    const global = all.map((m, i) => ({ ...m, id: 600 - Math.floor(i / 2) }));
    const minDate = T0 - 550;
    const below = (limit: number, offsetId = Number.POSITIVE_INFINITY) =>
      all.filter((m) => m.id < offsetId).slice(0, limit);
    const telegram = {
      getTopicMessages: async (_c: string, _t: number, limit: number, offsetId?: number) => below(limit, offsetId),
      getReplies: async (_c: string, _m: number, limit: number, offsetId?: number) => below(limit, offsetId),
      searchGlobal: async (_q: string, limit: number, min = 0, max = Number.POSITIVE_INFINITY) =>
        global.filter((m) => Date.parse(m.date) / 1000 < max && Date.parse(m.date) / 1000 >= min).slice(0, limit),
    } as unknown as TelegramService;
    for (const [tool, expected] of [
      ["telegram-read-topic-messages", 1200],
      ["telegram-get-replies", 1200],
      ["telegram-search-global", 1102],
    ] as const) {
      const lines = new Set<string>();
      let next: Record<string, number> = {};
      let calls = 0;
      for (;;) {
        assert.ok(++calls <= 4, `${tool}: the notes must lead to the end`);
        const text = await call(tool, { limit: 1000, minDate, ...next }, telegram);
        for (const line of text.split("\n\n")) if (/^\[#\d+\]/.test(line)) lines.add(line);
        const cursor = text.match(/repeat the call with (offsetId|maxDate) (\d+)/);
        if (!cursor) break;
        next = { [cursor[1]]: Number(cursor[2]) };
      }
      assert.equal(lines.size, expected, tool);
    }
  });

  it("following the search note reaches every second and never repeats a page forever", async () => {
    // Three matches in one second, then one per second: a page of two cannot hold that second.
    const dates = [T0, T0, T0, T0 - 1, T0 - 2, T0 - 3];
    const all = dates.map((date, i) => ({
      id: 100 - i,
      date: new Date(date * 1000).toISOString(),
      sender: "A",
      text: "m",
    }));
    const telegram = {
      // Same rule as Telegram: strictly before maxDate.
      searchMessages: async (
        _c: string,
        _q: string,
        limit: number,
        _min?: number,
        maxDate = Number.POSITIVE_INFINITY,
      ) => all.filter((m) => Date.parse(m.date) / 1000 < maxDate).slice(0, limit),
    } as unknown as TelegramService;
    for (const cap of [1, 2]) {
      config.messagesPerCallMax = cap;
      const seen = new Set<string>();
      let maxDate: number | undefined;
      let calls = 0;
      do {
        const text = await call("telegram-search-messages", { limit: 10, maxDate }, telegram);
        for (const [id] of text.matchAll(/^\[#\d+\]/gm)) seen.add(id);
        const next = text.match(/maxDate (\d+)/)?.[1];
        maxDate = next === undefined ? undefined : Number(next);
      } while (maxDate !== undefined && ++calls < 20);
      assert.ok(calls < 20, `cap ${cap}: the note must lead to the end`);
      for (const id of ["[#97]", "[#96]", "[#95]"]) assert.ok(seen.has(id), `cap ${cap}: ${id} is lost`);
    }
  });

  it("a deleted message at the edge of a page does not break the search note", async () => {
    const at = (second: number) => new Date(second * 1000).toISOString();
    const gone = (id: number) => ({ id, date: at(0), sender: "unknown", text: "", media: { type: "deleted message" } });
    const found = (id: number, second: number) => ({ id, date: at(second), sender: "A", text: "m" });
    config.messagesPerCallMax = 3;
    for (const [page, next] of [
      [[found(9, T0), found(8, T0 - 1), gone(7)], `maxDate ${T0} (`],
      [[gone(9), found(8, T0), found(7, T0 - 1)], `maxDate ${T0} (`],
      [[gone(9), found(8, T0), gone(7)], `maxDate ${T0 + 1} (`],
      [[gone(9), gone(8), gone(7)], "an earlier maxDate."],
    ] as const) {
      const telegram = { searchMessages: async () => page } as unknown as TelegramService;
      const text = await call("telegram-search-messages", { limit: 10 }, telegram);
      assert.ok(text.includes(`repeat the call with ${next}`), text.slice(-200));
    }
  });

  it("following the search note loses nothing around deleted messages", async () => {
    // Random seconds, a third of the messages deleted; Telegram filters by their dates but does not send them.
    let seed = 5;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return (seed >> 8) % n;
    };
    for (let round = 0; round < 300; round++) {
      const cap = 2 + random(4);
      config.messagesPerCallMax = cap;
      let second = T0;
      const all: Array<{ id: number; second: number; gone: boolean }> = [];
      while (all.length < 20) {
        // A second fits a page, else it cannot be listed at all.
        const size = 1 + random(cap);
        for (let i = 0; i < size; i++) all.push({ id: 100 - all.length, second, gone: random(3) === 0 });
        second--;
      }
      const telegram = {
        searchMessages: async (_c: string, _q: string, limit: number, _min?: number, maxDate = Infinity) =>
          all
            .filter((m) => m.second < maxDate)
            .slice(0, limit)
            .map((m) => ({
              id: m.id,
              date: new Date((m.gone ? 0 : m.second) * 1000).toISOString(),
              sender: "A",
              text: "m",
            })),
      } as unknown as TelegramService;
      const seen = new Set<number>();
      let maxDate: number | undefined;
      for (let calls = 0; ; calls++) {
        assert.ok(calls < 80, `round ${round}: the notes must lead to the end`);
        const text = await call("telegram-search-messages", { limit: 50, maxDate }, telegram);
        for (const [, id] of text.matchAll(/^\[#(\d+)\]/gm)) seen.add(Number(id));
        // A page of deleted messages alone gives no number, only the direction.
        const next =
          text.match(/maxDate (\d+)/)?.[1] ??
          (text.includes("an earlier maxDate") ? (maxDate ?? T0 + 1) - 1 : undefined);
        if (next === undefined) break;
        assert.ok(maxDate === undefined || Number(next) < maxDate, `round ${round}: the bound must go down`);
        maxDate = Number(next);
      }
      const lost = all.filter((m) => !m.gone && !seen.has(m.id)).map((m) => m.id);
      assert.deepEqual(lost, [], `round ${round}, cap ${cap}: ${JSON.stringify(all)}`);
    }
  });

  it("ignores a negative or fractional setting", () => {
    for (const value of ["-1", "2.5", "abc"]) {
      const run = Bun.spawnSync({
        cmd: [process.execPath, "-e", 'console.log((await import("./src/config.ts")).config.messagesPerCallMax)'],
        cwd: `${import.meta.dir}/../..`,
        env: { ...process.env, MESSAGES_PER_CALL_MAX: value },
      });
      assert.equal(run.stdout.toString().trim(), "500", value);
    }
  });
});
