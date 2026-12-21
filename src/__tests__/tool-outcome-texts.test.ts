process.env.ISSUER ??= "https://tool-outcome-texts.invalid";
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "stub";

import { describe, expect, it } from "bun:test";

// Outcomes Telegram reports as RPC errors (join request pending, already a member, a chat
// without Topics, a bot that did not answer a button press) are plain results now.
const { CHATS_TOOLS } = await import("../tools/chats.js");
const { READ_TOOLS } = await import("../tools/read.js");
const { MESSAGING_TOOLS } = await import("../tools/messaging.js");

function tool(list: typeof CHATS_TOOLS, name: string) {
  const found = list.find((t) => t.name === name);
  if (!found) throw new Error(`${name} not registered`);
  return found;
}

function text(result: { content: unknown[] }): string {
  return (result.content[0] as { text: string }).text;
}

const deps = (telegram: Record<string, unknown>) => ({ telegram }) as never;

describe("tool texts for outcomes that are not failures", () => {
  it("join-chat reports a pending request and an existing membership", async () => {
    const join = tool(CHATS_TOOLS, "telegram-join-chat");
    const requested = await join.handler(
      { target: "@club" } as never,
      deps({ joinChat: async () => ({ status: "requested" }) }),
    );
    expect(requested.isError).toBeFalsy();
    expect(text(requested)).toStartWith("Join request sent for @club.");
    const already = await join.handler(
      { target: "@club" } as never,
      deps({ joinChat: async () => ({ status: "already_member" }) }),
    );
    expect(text(already)).toBe("Already a member of @club.");
    const joined = await join.handler(
      { target: "@club" } as never,
      deps({ joinChat: async () => ({ status: "joined", id: "7", title: "Club", type: "channel" }) }),
    );
    expect(text(joined)).toBe("Joined channel: Club (ID: 7)");
  });

  it("list-topics explains an empty result", async () => {
    const list = tool(READ_TOOLS, "telegram-list-topics");
    const out = await list.handler({ chatId: "-5", limit: 100 } as never, deps({ getForumTopics: async () => [] }));
    expect(out.isError).toBeFalsy();
    expect(text(out)).toContain("does not have Topics enabled");
  });

  it("press-button reports a bot that did not answer in time", async () => {
    const press = tool(MESSAGING_TOOLS, "telegram-press-button");
    const out = await press.handler(
      { chatId: "1", messageId: 2, data: "eA==" } as never,
      deps({ pressButton: async () => ({ timedOut: true, cacheTime: 0 }) }),
    );
    expect(out.isError).toBeFalsy();
    expect(text(out)).toContain("BOT_RESPONSE_TIMEOUT");
  });
});
