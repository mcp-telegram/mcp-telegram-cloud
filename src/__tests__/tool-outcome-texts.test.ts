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

  it("get-replies explains an empty result and still lists replies", async () => {
    const replies = tool(READ_TOOLS, "telegram-get-replies");
    const args = { chatId: "@club", messageId: 1, limit: 20 } as never;
    const none = await replies.handler(args, deps({ getReplies: async () => [] }));
    expect(none.isError).toBeFalsy();
    expect(text(none)).toStartWith("No replies: ");
    const one = { id: 5, text: "hello", sender: "Ann", date: "2026-12-22T00:00:00.000Z" };
    const some = await replies.handler(args, deps({ getReplies: async () => [one] }));
    expect(text(some)).toContain("hello");
    expect(text(some)).not.toContain("No replies");
  });

  it("get-discussion-message reports a post without a thread", async () => {
    const discussion = tool(READ_TOOLS, "telegram-get-discussion-message");
    const out = await discussion.handler(
      { chatId: "@club", messageId: 1 } as never,
      deps({ getDiscussionMessage: async () => null }),
    );
    expect(out.isError).toBeFalsy();
    expect(text(out)).toStartWith("No discussion thread: ");
  });

  it("transcribe-audio and get-transcription report a message without a voice", async () => {
    for (const [list, name] of [
      [MESSAGING_TOOLS, "telegram-transcribe-audio"],
      [READ_TOOLS, "telegram-get-transcription"],
    ] as const) {
      const out = await tool(list, name).handler(
        { chatId: "@club", messageId: 1 } as never,
        deps({ transcribeAudio: async () => null }),
      );
      expect(out.isError).toBeFalsy();
      expect(text(out)).toBe("Nothing to transcribe: this message is not a voice or video note.");
    }
  });

  it("get-message-link prints the link or why there is none", async () => {
    const link = tool(READ_TOOLS, "telegram-get-message-link");
    const run = (result: unknown) =>
      link.handler(
        { chatId: "@club", messageId: 1, thread: false } as never,
        deps({ getMessageLink: async () => result }),
      );
    expect(text(await run({ status: "ok", link: "https://t.me/club/1" }))).toBe("https://t.me/club/1");
    for (const [status, part] of [
      ["no_links", "only in channels and supergroups"],
      ["no_message", "no message with this ID"],
    ]) {
      const out = await run({ status });
      expect(out.isError).toBeFalsy();
      expect(text(out)).toContain(part);
    }
  });

  it("get-chat-info says when the description was not loaded", async () => {
    const info = tool(READ_TOOLS, "telegram-get-chat-info");
    const run = async (extra: object) =>
      text(
        await info.handler(
          { chatId: "@club" } as never,
          deps({ getChatInfo: async () => ({ id: "-1007", name: "Club", type: "channel", ...extra }) }),
        ),
      );
    expect(await run({ detailsRetryAfter: 30 })).toMatch(/^Name: Club\n[\s\S]*Not loaded: .* ask again in 30 s\.$/);
    expect(await run({ detailsRetryAfter: 30, membersCount: 3 })).toContain("may be outdated");
    expect(await run({ description: "About" })).not.toContain("Not loaded");
  });

  it("delete-message says which messages were not in the chat", async () => {
    const remove = tool(MESSAGING_TOOLS, "telegram-delete-message");
    const run = async (deleted: number[], notFound: number[]) =>
      text(
        await remove.handler(
          { chatId: "@club", messageIds: [...deleted, ...notFound] } as never,
          deps({ deleteMessages: async () => ({ deleted, notFound }) }),
        ),
      );
    expect(await run([1, 2], [])).toBe("Deleted 2 message(s) in @club");
    expect(await run([1], [7])).toContain("Not deleted: no message with ID 7 in this chat");
    expect(await run([], [7])).toStartWith("Nothing deleted in @club: ");
  });
});
