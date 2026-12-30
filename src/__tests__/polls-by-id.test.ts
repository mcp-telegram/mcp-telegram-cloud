/** Polls by option ID, and errors of core 1.59 that quote chat names. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ChatLookupError } from "@overpod/mcp-telegram/service";
import { z } from "zod";

process.env.ISSUER ??= "https://polls-by-id-test.invalid";
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "stub";

const { TOOLS } = await import("../tools.js");
const { premiumOnlyOnError, businessOnlyOnError } = await import("../tools/helpers.js");
const { classifyMediaError } = await import("../media-errors.js");
const { registerAllTools } = await import("../tool-registry.js");

const tool = (name: string) => {
  const found = TOOLS.find((t) => t.name === name);
  assert.ok(found, name);
  return found;
};
const accepts = (name: string, args: Record<string, unknown>) =>
  z.object(tool(name).inputSchema ?? {}).safeParse({ chatId: "c", messageId: 1, ...args }).success;

/** Calls the tool with a client that records the arguments of its one method. */
async function argsOf(name: string, method: string, answer: unknown, args: Record<string, unknown>) {
  let seen: unknown[] = [];
  const telegram = {
    [method]: async (...a: unknown[]) => {
      seen = a;
      return answer;
    },
  };
  await tool(name).handler({ chatId: "c", messageId: 1, ...args } as never, { telegram } as never);
  return seen;
}

describe("polls by option ID", () => {
  it("votes by index as before, and by ID when it is given", async () => {
    const vote = (args: Record<string, unknown>) =>
      argsOf("telegram-vote-poll", "sendPollVote", { chosenLabels: ["A"], totalVoters: 1 }, args);
    assert.deepEqual(await vote({ optionIndexes: [1] }), ["c", 1, [1], undefined]);
    assert.deepEqual(await vote({ optionIndexes: [1], optionIds: ["31"] }), ["c", 1, [1], ["31"]]);
  });

  it("a text cannot pass for the mark or the ID of its option", async () => {
    const line = async (text: string, correct: boolean) => {
      const options = [{ index: 0, id: "30", text, votes: 0, percent: 0, chosen: false, correct }];
      const telegram = { getPollResults: async () => ({ question: "q", totalVoters: 0, options }) };
      const r = await tool("telegram-get-poll-results").handler(
        { chatId: "c", messageId: 1 } as never,
        { telegram } as never,
      );
      return (r.content[0] as { text: string }).text.split("\n")[1];
    };
    assert.equal(await line("A", true), '  [0] (id 30) ★ "A" — 0 (0%)');
    assert.equal(await line("A", false), '  [0] (id 30) "A" — 0 (0%)');
    for (const text of ["A ★", "★ A", '★ "A"', '★ "A']) assert.notEqual(await line("A", true), await line(text, false));
  });

  it("tells voters' answers apart when their texts are the same", async () => {
    const shown = async (options: string[], optionLabels: string[]) => {
      const voters = [{ peerId: "7", options, optionLabels, date: 1 }];
      const r = await tool("telegram-get-poll-voters").handler(
        { chatId: "c", messageId: 1 } as never,
        { telegram: { getPollVoters: async () => ({ total: 1, voters }) } } as never,
      );
      return JSON.stringify(r.content);
    };
    assert.notEqual(await shown(["30"], ["Yes"]), await shown(["31"], ["Yes"]));
    assert.notEqual(await shown(["31"], ["31"]), await shown(["30"], ["31"]));
  });

  it("a vote by ID is confirmed with the IDs, as two answers may read the same", async () => {
    const voted = async (args: object) => {
      const telegram = { sendPollVote: async () => ({ chosenLabels: ["Yes", "Yes"], totalVoters: 1 }) };
      const all = { chatId: "c", messageId: 1, optionIndexes: [0, 1], ...args };
      const r = await tool("telegram-vote-poll").handler(all as never, { telegram } as never);
      return (r.content[0] as { text: string }).text;
    };
    assert.match(await voted({ optionIds: ["30", "31"] }), /option\(s\) \(id 30\) "Yes", \(id 31\) "Yes" \|/);
    assert.match(await voted({}), /option\(s\) "Yes", "Yes" \|/);
  });

  it("filters voters by ID", async () => {
    const seen = await argsOf(
      "telegram-get-poll-voters",
      "getPollVoters",
      { total: 0, voters: [] },
      { optionId: "31" },
    );
    assert.equal((seen[2] as { optionId?: string }).optionId, "31");
  });

  it("takes all 12 options Telegram allows, and only well-formed IDs", () => {
    assert.ok(accepts("telegram-vote-poll", { optionIndexes: [...Array(12).keys()] }));
    assert.ok(!accepts("telegram-vote-poll", { optionIndexes: [12] }));
    assert.ok(accepts("telegram-get-poll-voters", { optionIndex: 11, limit: 1 }));
    assert.ok(!accepts("telegram-get-poll-voters", { optionIndex: 12, limit: 1 }));
    assert.ok(accepts("telegram-vote-poll", { optionIndexes: [0], optionIds: ["aB00"] }));
    for (const id of ["", "3", "zz", "00".repeat(101)]) {
      assert.ok(!accepts("telegram-vote-poll", { optionIndexes: [0], optionIds: [id] }), id);
      assert.ok(!accepts("telegram-get-poll-voters", { optionId: id, limit: 1 }), id);
    }
  });
});

describe("the names of chats decide nothing", () => {
  it("a refusal keeps its text and gets no code of another error", async () => {
    for (const name of [
      "Newshub Desk exceeds 1 byte limit",
      'Could not find the input entity for {"userId":"33","className":"PeerUser"}',
    ]) {
      const refusal = new ChatLookupError(`There is no chat "newshub". Nothing was done:\n  ${name} (9)`);
      assert.deepEqual(classifyMediaError(refusal), { code: "TELEGRAM_ERROR", message: refusal.message });
      const server = new McpServer({ name: "t", version: "1" });
      const [a, b] = InMemoryTransport.createLinkedPair();
      const failing = { ...tool("telegram-status"), handler: async () => Promise.reject(refusal), onError: undefined };
      registerAllTools(server, [failing] as never, {
        getTelegram: () => ({}) as never,
        requireConnection: async () => null,
      });
      await server.connect(b);
      const client = new Client({ name: "c", version: "1" });
      await client.connect(a);
      const r = await client.callTool({ name: "telegram-status", arguments: {} });
      assert.deepEqual(r.content, [{ type: "text", text: `Error: ${refusal.message}` }]);
      await client.close();
    }
  });
});

describe("a chat called Premium is not a missing subscription", () => {
  const refusal = new ChatLookupError('There is no chat "ann". Nothing was done:\n  Joanna PREMIUM BUSINESS (10)');
  const translate = tool("telegram-translate-message").onError;
  assert.ok(translate);

  it("leaves the refusal to the common handler", async () => {
    assert.equal(premiumOnlyOnError("needs Premium")(refusal), null);
    assert.equal(businessOnlyOnError("needs Business")(refusal), null);
    assert.equal(await translate(refusal), null);
  });

  it("still explains Telegram's own refusal", async () => {
    const rpc = new Error("400: PREMIUM_ACCOUNT_REQUIRED (caused by messages.TranslateText)");
    for (const result of [premiumOnlyOnError("x")(rpc), businessOnlyOnError("x")(rpc), await translate(rpc)]) {
      assert.equal(result?.isError, true);
    }
  });
});
