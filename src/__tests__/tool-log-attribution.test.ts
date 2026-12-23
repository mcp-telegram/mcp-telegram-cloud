/**
 * `tool.duration` / `tool.error` must say WHO made the call (hashed user + MCP client),
 * the same way `tool.call` does.
 *
 * Without it a slow-tool alert cannot tell "one heavy user queueing behind their own
 * per-user lock" (routinely 20-35% of all calls >5s) from "everyone is slow", and error
 * spikes cannot be attributed to a client. The user id must stay hashed via logUser —
 * a raw Telegram id in logs is a privacy regression.
 */
process.env.ISSUER ??= "https://tool-log-attribution-test.invalid";
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "stub";

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TelegramService } from "@overpod/mcp-telegram/service";

const { registerAllTools } = await import("../tool-registry.js");
const { READ_ONLY } = await import("../tools/helpers.js");
const { logger, logUser } = await import("../logger.js");
const { mediaToolOnError } = await import("../media-errors.js");

type ToolDefinition = import("../tool-registry.js").ToolDefinition;
type Result = { content: { type: "text"; text: string }[]; isError?: boolean };
type Callback = (args: unknown) => Promise<Result>;
type Captured = { level: string; msg: string; attrs: Record<string, unknown> };

const RAW_USER_ID = "265716044";
let captured: Captured[] = [];
const original = { info: logger.info, warn: logger.warn, error: logger.error };

beforeEach(() => {
  captured = [];
  for (const level of ["info", "warn", "error"] as const) {
    (logger as Record<string, unknown>)[level] = (msg: string, attrs?: Record<string, unknown>) => {
      captured.push({ level, msg, attrs: attrs ?? {} });
    };
  }
});

afterEach(() => {
  Object.assign(logger, original);
});

function register(
  handler: () => Promise<Result>,
  opts: { userId?: string; clientName?: string; requireConnection?: () => Promise<string | null> },
  tool: Partial<ToolDefinition> = {},
): Callback {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  let cb: Callback | undefined;
  const orig = server.registerTool.bind(server);
  // biome-ignore lint/suspicious/noExplicitAny: SDK signature is overloaded; capture+relay only.
  (server as any).registerTool = (name: string, config: unknown, callback: Callback) => {
    cb = callback;
    return orig(name, config as never, callback as never);
  };
  registerAllTools(server, [{ name: "attr-tool", description: "t", annotations: READ_ONLY, handler, ...tool }], {
    getTelegram: () => ({}) as TelegramService,
    requireConnection: async () => null,
    ...opts,
  });
  assert.ok(cb, "tool was not registered");
  return cb;
}

const byEvent = (event: string) => captured.filter((c) => c.attrs.event === event);

describe("tool log attribution", () => {
  it("tool.duration on success carries the hashed userId and client", async () => {
    const call = register(async () => ({ content: [{ type: "text", text: "ok" }] }), {
      userId: RAW_USER_ID,
      clientName: "Claude",
    });
    await call({});
    const [rec] = byEvent("tool.duration");
    assert.ok(rec, "no tool.duration logged");
    assert.equal(rec.attrs.userId, logUser(RAW_USER_ID));
    assert.equal(rec.attrs.client, "Claude");
  });

  it("tool.duration and tool.error on a thrown error carry the hashed userId and client", async () => {
    const call = register(
      async () => {
        throw new Error("A wait of 5 seconds is required");
      },
      { userId: RAW_USER_ID, clientName: "ChatGPT" },
    );
    const res = await call({});
    assert.equal(res.isError, true);
    for (const event of ["tool.duration", "tool.error"]) {
      const [rec] = byEvent(event);
      assert.ok(rec, `no ${event} logged`);
      assert.equal(rec.attrs.userId, logUser(RAW_USER_ID), `${event} userId`);
      assert.equal(rec.attrs.client, "ChatGPT", `${event} client`);
    }
  });

  it("a call refused for lack of a connection is logged with its reason and caller", async () => {
    let ran = false;
    const reason = "Not connected to Telegram. Connection error: Disconnected from dc 2";
    const call = register(
      async () => {
        ran = true;
        return { content: [{ type: "text", text: "ok" }] };
      },
      { userId: RAW_USER_ID, clientName: "ChatGPT", requireConnection: async () => reason },
    );
    assert.equal((await call({})).content[0]?.text, reason);
    assert.equal(ran, false);
    const recs = byEvent("tool.not_connected");
    assert.equal(recs.length, 1);
    assert.equal(recs[0]?.level, "warn");
    assert.deepEqual(recs[0]?.attrs, {
      component: "tools",
      event: "tool.not_connected",
      tool: "attr-tool",
      error: reason,
      userId: logUser(RAW_USER_ID),
      client: "ChatGPT",
    });
  });

  it("a media tool's own error mapper logs the hashed userId and client too (cloud#40)", async () => {
    const call = register(
      async () => {
        throw new Error("400: FILE_REFERENCE_EXPIRED");
      },
      { userId: RAW_USER_ID, clientName: "ChatGPT" },
      { onError: mediaToolOnError("attr-tool") },
    );
    const res = await call({});
    assert.equal(res.isError, true);
    const recs = byEvent("tool.error");
    assert.equal(recs.length, 1);
    // The general handler logs at `error`, so this proves the tool's own mapper ran.
    assert.equal(recs[0]?.level, "warn");
    assert.equal(recs[0]?.attrs.userId, logUser(RAW_USER_ID));
    assert.equal(recs[0]?.attrs.client, "ChatGPT");
  });

  // The model gets the plain-language text, the log keeps the raw GramJS message.
  it("an unresolved peer reaches the client as plain text and the log as raw", async () => {
    const rawMsg =
      'Could not find the input entity for {"channelId":"4304313856","className":"PeerChannel"}.\n         Please read https://docs.telethon.dev/en/stable/concepts/entities.html to find out more details.';
    const call = register(
      async () => {
        throw new Error(rawMsg);
      },
      { userId: RAW_USER_ID, clientName: "Claude" },
    );
    const res = await call({});
    assert.equal(res.isError, true);
    assert.match(res.content[0]?.text ?? "", /^Error: Telegram could not resolve channel 4304313856/);
    const [rec] = byEvent("tool.error");
    // First line only: the entity id stays for debugging, the docs link does not.
    assert.equal(rec?.attrs.error, rawMsg.split("\n")[0]);
  });

  it("a TL parse error logs the unknown constructor id, not the bytes", async () => {
    const { TypeNotFoundError } = await import("teleproto/errors/Common.js");
    const call = register(
      async () => {
        throw new TypeNotFoundError(0x0badf00d, Buffer.from("private message text"));
      },
      { userId: RAW_USER_ID, clientName: "ChatGPT" },
    );
    await call({});
    const rec = byEvent("tool.error").at(-1);
    assert.equal(rec?.attrs.tlConstructorId, "0x0badf00d");
    assert.equal(rec?.attrs.tlRemainingBytes, 20);
    assert.ok(!JSON.stringify(rec).includes("private message text"));
  });

  it("chat titles and the typed chat reference never reach the log (security audit 2026-11-02)", async () => {
    const call = register(
      async () => {
        throw new Error(
          'Multiple chats match "+15551234567". Use the numeric ID instead:\n  -100123 Family chat\n  -100456 Doctor',
        );
      },
      { userId: RAW_USER_ID, clientName: "Claude" },
    );
    await call({});
    const logged = String(byEvent("tool.error").at(-1)?.attrs.error);
    assert.ok(!logged.includes("+15551234567"), "the typed phone number is masked");
    assert.ok(!logged.includes("Family chat") && !logged.includes("Doctor"), "chat titles are dropped");
    assert.match(logged, /^Multiple chats match "…"/);
  });

  it("a chat title with quotes inside is masked whole (review finding)", async () => {
    const call = register(
      async () => {
        throw new Error(
          'Cannot find chat "Project "Ivanov" +15551234567". Use a numeric ID, @username, or run telegram-search-chats to find it.',
        );
      },
      { userId: RAW_USER_ID, clientName: "Claude" },
    );
    await call({});
    const logged = String(byEvent("tool.error").at(-1)?.attrs.error);
    assert.ok(!logged.includes("Ivanov") && !logged.includes("+15551234567"), logged);
    assert.match(logged, /^Cannot find chat "…"\. Use a numeric ID/);
  });

  it("a typed reference with a newline inside is masked before the first line is taken", async () => {
    const call = register(
      async () => {
        throw new Error(
          'Cannot find chat "+15551234567\nwork". Use a numeric ID, @username, or run telegram-search-chats to find it.',
        );
      },
      { userId: RAW_USER_ID, clientName: "Claude" },
    );
    await call({});
    const logged = String(byEvent("tool.error").at(-1)?.attrs.error);
    assert.ok(!logged.includes("+15551234567"), logged);
  });

  it("a marked chat ID is logged as is, a bare number only by length", async () => {
    const tail = ". Use a numeric ID, @username, or run telegram-search-chats to find it.";
    const cases: Array<[string, string]> = [
      ["-1001550323827", '"-1001550323827"'],
      ["-729229207", '"-729229207"'],
      ["9161234567", '"bare number, 10 digits"'],
      ["+79161234567", '"…"'],
      ["@durov", '"…"'],
      ["-100 Family", '"…"'],
      ["12 34", '"…"'],
    ];
    for (const [ref, expected] of cases) {
      const call = register(
        async () => {
          throw new Error(`Cannot find chat "${ref}"${tail}`);
        },
        { userId: RAW_USER_ID, clientName: "ChatGPT" },
      );
      await call({});
      const logged = String(byEvent("tool.error").at(-1)?.attrs.error);
      assert.equal(logged, `Cannot find chat ${expected}${tail}`, ref);
    }
    // Two quoted parts: the greedy match spans both and masks them together.
    const call = register(
      async () => {
        throw new Error('Cannot find chat "-100123". Try "9161234567".');
      },
      { userId: RAW_USER_ID, clientName: "ChatGPT" },
    );
    await call({});
    const logged = String(byEvent("tool.error").at(-1)?.attrs.error);
    assert.equal(logged, 'Cannot find chat "…".');
  });

  it("the match-list marker inside a typed reference keeps nothing before it (review finding)", async () => {
    for (const ref of ['Alice +15551234567 Multiple chats match "x"', 'Alice +15551234567\nMultiple chats match "x"']) {
      const call = register(
        async () => {
          throw new Error(
            `Cannot find chat "${ref}". Use a numeric ID, @username, or run telegram-search-chats to find it.`,
          );
        },
        { userId: RAW_USER_ID, clientName: "Claude" },
      );
      await call({});
      const logged = String(byEvent("tool.error").at(-1)?.attrs.error);
      assert.ok(!logged.includes("Alice") && !logged.includes("15551234567"), logged);
      assert.match(logged, /^Cannot find chat "…"\. Use a numeric ID/);
    }
  });

  it("a chat title with a quote and a period in the match list never reaches the log (review finding)", async () => {
    const call = register(
      async () => {
        throw new Error(
          'Multiple chats match "Team". Use the numeric ID instead:\n  -100123 Team "A". Alice +15551234567 (-123)',
        );
      },
      { userId: RAW_USER_ID, clientName: "Claude" },
    );
    await call({});
    const logged = String(byEvent("tool.error").at(-1)?.attrs.error);
    assert.equal(logged, 'Multiple chats match "…".');
  });

  it("a numeric reference is shown only in core's exact not-found text (review finding)", async () => {
    const texts = [
      'Rate limit: Telegram requires a 30s wait for getMegagroupStats chat "-15551234567". Try again in 1 minute(s).',
      'Cannot find chat "-15551234567". Use a numeric ID instead.',
      'Network error after 3 retries: Cannot find chat "-15551234567". Use a numeric ID, @username, or run telegram-search-chats to find it.. Check your connection.',
    ];
    for (const text of texts) {
      const call = register(
        async () => {
          throw new Error(text);
        },
        { userId: RAW_USER_ID, clientName: "Claude" },
      );
      await call({});
      const logged = String(byEvent("tool.error").at(-1)?.attrs.error);
      assert.ok(!logged.includes("15551234567") && logged.includes('chat "…"'), logged);
    }
  });

  it("a match list wrapped by core's retry error is dropped too (review finding)", async () => {
    const list =
      'Multiple chats match "Network". Use the numeric ID instead:\n  -100123 Network "A". Alice +15551234567 (-123)';
    const cases: Array<[string, string]> = [
      [`Network error after 3 retries: ${list}. Check your connection.`, "Network error after 3 retries: "],
      [`Temporary error after 3 retries: ${list}`, "Temporary error after 3 retries: "],
    ];
    for (const [text, prefix] of cases) {
      const call = register(
        async () => {
          throw new Error(text);
        },
        { userId: RAW_USER_ID, clientName: "Claude" },
      );
      await call({});
      const logged = String(byEvent("tool.error").at(-1)?.attrs.error);
      assert.equal(logged, `${prefix}Multiple chats match "…".`);
    }
  });

  it("never logs the raw Telegram user id when hashing is on", async () => {
    const { config } = await import("../config.js");
    const prev = config.logUserIds;
    (config as { logUserIds: boolean }).logUserIds = false;
    try {
      const call = register(
        async () => {
          throw new Error("boom");
        },
        { userId: RAW_USER_ID, clientName: "Cursor" },
      );
      await call({});
      const leaked = captured.filter((c) => JSON.stringify(c.attrs).includes(RAW_USER_ID));
      assert.deepEqual(leaked, [], "raw user id leaked into log attributes");
      assert.match(String(byEvent("tool.error")[0]?.attrs.userId), /^u:[0-9a-f]{10}$/);
    } finally {
      (config as { logUserIds: boolean }).logUserIds = prev;
    }
  });

  it("omits the fields entirely when the caller is unknown (no empty strings)", async () => {
    const call = register(async () => ({ content: [{ type: "text", text: "ok" }] }), {});
    await call({});
    const [rec] = byEvent("tool.duration");
    assert.ok(rec);
    assert.equal("userId" in rec.attrs, false);
    assert.equal("client" in rec.attrs, false);
  });
});
