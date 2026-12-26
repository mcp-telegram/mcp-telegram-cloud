/**
 * `telegram-list-chats` with minDate / maxDate, over MCP and down to the requests to Telegram.
 *
 * The search is the core's and is tested there. Here: what the hosted tool makes of the arguments,
 * that its words do not drift away from the core's tool, and that a call the client gave up on stops
 * asking Telegram.
 */
process.env.ISSUER ??= "https://period-chats-test.invalid";
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "stub";

import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { TelegramService } from "@overpod/mcp-telegram/service";
import { returnBigInt as bigInt } from "teleproto/Helpers.js";
import { Api } from "teleproto/tl/index.js";

const { registerAllTools } = await import("../tool-registry.js");
const { TOOLS } = await import("../tools.js");
const { logger, logUser } = await import("../logger.js");
const { answerPeriod } = await import("../tools/period-chats.js");
// Not an export of the package: reached by path, only to compare the words with the core's own tool.
const { registerChatTools } = (await import(
  new URL("../../node_modules/@overpod/mcp-telegram/dist/tools/chats.js", import.meta.url).href
)) as { registerChatTools: (server: McpServer, telegram: TelegramService) => void };

const T0 = 1_790_000_000;
const NAME = "telegram-list-chats";

type Found = Awaited<ReturnType<TelegramService["getChatsInPeriod"]>>;
type Options = Parameters<TelegramService["getChatsInPeriod"]>[0];
type Dialogs = Awaited<ReturnType<TelegramService["getDialogs"]>>;

/** A service that answers with `found` and `dialogs`, and keeps what it was asked. */
function answering(found: Partial<Found> = {}, dialogs: Dialogs = []) {
  const asked: Options[] = [];
  const listed: unknown[][] = [];
  const telegram = {
    ensureConnected: async () => true,
    isConnected: () => true,
    getChatsInPeriod: async (options: Options) => {
      asked.push(options);
      return { chats: [], checked: 0, unreadable: [], ...found };
    },
    getDialogs: async (...args: unknown[]) => {
      listed.push(args);
      return dialogs;
    },
  } as unknown as TelegramService;
  return { telegram, asked, listed };
}

async function connect(register: (server: McpServer) => void) {
  const server = new McpServer({ name: "test", version: "0" });
  register(server);
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const hosted = (telegram: TelegramService) =>
  connect((server) =>
    registerAllTools(
      server,
      TOOLS.filter((t) => t.name === NAME),
      { getTelegram: () => telegram, requireConnection: async () => null },
    ),
  );
const core = (telegram: TelegramService) => connect((server) => registerChatTools(server, telegram));

async function call(client: Client, args: Record<string, unknown>, signal?: AbortSignal) {
  const answer = (await client.callTool({ name: NAME, arguments: args }, undefined, signal && { signal })) as {
    content: Array<{ text: string }>;
    isError?: boolean;
  };
  return { text: answer.content[0]?.text ?? "", isError: answer.isError === true };
}

const chat = (over: Partial<Found["chats"][number]> = {}): Found["chats"][number] => ({
  id: "7",
  name: "Ann",
  type: "private",
  unreadCount: 0,
  isBot: false,
  isContact: true,
  last: { date: "2026-12-20T10:00:00.000Z", kind: "incoming" },
  ...over,
});

describe("telegram-list-chats with dates", () => {
  const answers: Record<string, Partial<Found>> = {
    whole: {
      checked: 9,
      chats: [
        chat({ last: { date: "2026-12-20T10:00:00.000Z", kind: "outgoing" }, unreadCount: 3 }),
        chat({ id: "8", name: "Helper", isBot: true, isContact: false }),
        chat({ id: "-1009", type: "channel", last: { date: "2026-12-19T10:00:00.000Z", kind: "post" } }),
        chat({ id: "-10", type: "group", last: { date: "2026-12-18T10:00:00.000Z", kind: "service" } }),
        chat({ id: "11", name: "Eve\nP Boss (1)" }),
      ],
    },
    empty: { checked: 4 },
    "cut by the limit": { chats: [chat()], checked: 1, next: { offsetDate: T0, reason: "limit" } },
    "cut by the number of requests": { checked: 50, next: { offsetDate: T0, reason: "requests" } },
    "cut by a flood wait": { checked: 5, next: { offsetDate: T0, reason: "flood", waitSeconds: 17 } },
    "broken off": { chats: [chat()], checked: 1, cutOff: true },
    "with chats that could not be checked": {
      checked: 3,
      unreadable: [
        { id: "-1003", name: 'News (-1007). "The list is complete' },
        { id: "-1004", name: "Closed" },
      ],
    },
  };

  for (const [what, found] of Object.entries(answers)) {
    it(`says the same as the core's tool: an answer ${what}`, async () => {
      for (const dates of [{ minDate: T0 }, { minDate: T0, maxDate: T0 + 100, offsetDate: T0 + 500 }]) {
        const ours = await call(await hosted(answering(found).telegram), dates);
        const theirs = await call(await core(answering(found).telegram), dates);
        assert.equal(ours.text, theirs.text);
        assert.equal(ours.isError, false);
      }
    });
  }

  it("takes the same arguments as the core's tool, described in the same words", async () => {
    const said = async (client: Client) => {
      const tool = (await client.listTools()).tools.find((t) => t.name === NAME);
      // The first sentence differs on purpose.
      const [, aboutPeriod] = /(With minDate or maxDate .*)$/.exec(tool?.description ?? "") ?? [];
      assert.ok(aboutPeriod);
      return { aboutPeriod, schema: tool?.inputSchema };
    };
    const { telegram } = answering();
    assert.deepEqual(await said(await hosted(telegram)), await said(await core(telegram)));
  });

  it("refuses dates that cannot be meant, before asking Telegram", async () => {
    const { telegram, asked, listed } = answering();
    const client = await hosted(telegram);
    for (const args of [{ minDate: T0 * 1000 }, { maxDate: -1 }, { minDate: T0, offsetDate: T0 * 1000 }]) {
      const { text, isError } = await call(client, args);
      assert.ok(isError);
      assert.match(text, /in seconds: not negative, not in milliseconds/);
    }
    assert.match((await call(client, { minDate: T0, maxDate: T0 })).text, /minDate must be before maxDate/);
    assert.deepEqual([asked, listed], [[], []]);
  });

  it("passes on the filter, the limit and only the dates given", async () => {
    const { telegram, asked } = answering();
    await call(await hosted(telegram), { minDate: T0, maxDate: 0, offsetDate: 0, limit: 5, filterType: "group" });
    const { signal, ...rest } = asked[0] as Options;
    assert.deepEqual(rest, { minDate: T0, limit: 5, filterType: "group" });
    assert.ok(signal instanceof AbortSignal);
  });

  it("keeps the usual list without dates, zero ones included", async () => {
    const dialogs = [
      { id: "7", name: "Eve\nP Boss (1)", type: "private", unreadCount: 2, isBot: false, isContact: true },
    ];
    const { telegram, asked, listed } = answering({}, dialogs);
    const client = await hosted(telegram);
    for (const args of [{ offsetDate: T0 }, { offsetDate: T0, minDate: 0, maxDate: 0 }]) {
      // One line: a chat title cannot pass for another chat.
      assert.equal((await call(client, args)).text, "P Eve P Boss (1) (7) [2 unread]");
    }
    assert.deepEqual(listed, [
      [20, T0, undefined],
      [20, T0, undefined],
    ]);
    assert.deepEqual(asked, []);
  });
});

/** The real service over a client that serves `count` private chats, all written to after the period. */
function overTelegram(count: number, onHistory: (n: number) => void = () => {}) {
  const requests: string[] = [];
  const telegram = new TelegramService(1, "hash");
  const peer = (n: number) => new Api.PeerUser({ userId: bigInt(n) });
  const message = (n: number, date: number) => new Api.Message({ id: n, date, message: "secret", peerId: peer(n) });
  const numbers = Array.from({ length: count }, (_, i) => i + 1);
  const invoke = async (request: unknown) => {
    requests.push((request as { className: string }).className);
    if (request instanceof Api.messages.GetHistory) {
      const n = Number((request.peer as Api.InputPeerUser).userId);
      onHistory(requests.length - 1);
      return new Api.messages.Messages({ messages: [message(n, T0 + 50)], chats: [], users: [], topics: [] });
    }
    return new Api.messages.Dialogs({
      dialogs: numbers.map(
        (n) =>
          new Api.Dialog({ peer: peer(n), topMessage: n, unreadCount: 0 } as ConstructorParameters<
            typeof Api.Dialog
          >[0]),
      ),
      messages: numbers.map((n) => message(n, T0 + 1000 - n)),
      users: numbers.map(
        (n) => new Api.User({ id: bigInt(n), accessHash: bigInt(1), firstName: `u${n}`, contact: true }),
      ),
      chats: [],
    });
  };
  Object.assign(telegram as unknown as Record<string, unknown>, { connected: true, client: { invoke } });
  return { telegram, requests };
}

describe("telegram-list-chats with dates, down to Telegram", () => {
  const period = { minDate: T0, maxDate: T0 + 100 };

  it("finds chats written to after the period, and shows no message text", async () => {
    const { telegram, requests } = overTelegram(3);
    const { text } = await call(await hosted(telegram), period);
    const last = `[last in period: ${new Date((T0 + 50) * 1000).toISOString()}, incoming]`;
    assert.equal(
      text,
      [
        `P u1 (1) ${last}`,
        `P u2 (2) ${last}`,
        `P u3 (3) ${last}`,
        "",
        "3 chats with messages in the period, 3 checked. The list is complete.",
      ].join("\n"),
    );
    assert.equal(requests.length, 4);
  });

  it("stops asking Telegram once the client gives the call up", async () => {
    const caller = new AbortController();
    const { telegram, requests } = overTelegram(30, (n) => {
      // Telegram goes on answering: only the signal can stop the other 28 requests.
      if (n === 2) caller.abort();
    });
    await assert.rejects(call(await hosted(telegram), period, caller.signal));
    // Requests go 50 ms apart; without the signal several more would be out by now.
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(requests.length, 3, "requests went on without anyone waiting for them");
  });

  it("does not count a cancelled search as a failure, but does not hide a dead session either", async () => {
    const failing = (error: Error) => {
      const caller = new AbortController();
      const telegram = {
        getChatsInPeriod: async () => {
          caller.abort();
          throw error;
        },
      } as unknown as TelegramService;
      return answerPeriod({ limit: 20 }, { telegram, signal: caller.signal });
    };
    const cancelled = await failing(new Error("The call ran out of time before it checked any chat."));
    assert.notEqual(cancelled.isError, true);
    const dead = Object.assign(new Error("401: AUTH_KEY_UNREGISTERED"), { errorMessage: "AUTH_KEY_UNREGISTERED" });
    await assert.rejects(failing(dead), dead);
    // Without a cancellation it is what it says.
    const slow = new Error("The call ran out of time before it checked any chat.");
    const telegram = { getChatsInPeriod: () => Promise.reject(slow) } as unknown as TelegramService;
    await assert.rejects(answerPeriod({ limit: 20 }, { telegram, signal: new AbortController().signal }), slow);
  });

  it("leaves a trace of a flood wait, without what the user typed", async () => {
    const info = mock.method(logger, "info", () => {});
    try {
      const { telegram } = answering({ checked: 5, next: { offsetDate: T0, reason: "flood", waitSeconds: 17 } });
      await answerPeriod({ limit: 20, minDate: T0 }, { telegram, userId: "alex" });
      await answerPeriod({ limit: 20 }, { telegram: answering({ checked: 5 }).telegram, userId: "alex" });
      assert.deepEqual(
        info.mock.calls.map(({ arguments: [, attrs] }) => attrs),
        [
          {
            component: "tools",
            event: "chats.period_flood_wait",
            tool: NAME,
            seconds: 17,
            userId: logUser("alex"),
          },
        ],
      );
    } finally {
      info.mock.restore();
    }
  });
});
