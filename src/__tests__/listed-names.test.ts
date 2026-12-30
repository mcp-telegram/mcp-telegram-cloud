/**
 * Lists of the tools have an entry a line, and names in them are chosen by other people: a chat
 * called "Eve\nP Bank (1)" looked like two chats, and a stranger's message could add a contact
 * request of its own. A new list with somebody's names or text in it belongs in this table.
 */
process.env.ISSUER ??= "https://listed-names-test.invalid";
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "stub";

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TelegramService } from "@overpod/mcp-telegram/service";
import type { ToolDeps } from "../tool-registry.js";

const { TOOLS } = await import("../tools.js");
const { exactValue } = await import("../tools/helpers.js");

const BREAKS = ["\n", "\r\n", "\r", "\u0085", "\u2028", "\u2029"];

type Make = {
  /** Has to come out on one line. */
  name: (label: string) => string;
  /** Has to keep its lines, the later ones indented. */
  text: (label: string, indent?: string) => string;
};

/** What the service answers, by tool. */
const LISTS: Array<{ tool: string; args?: Record<string, unknown>; answers: (make: Make) => Record<string, unknown> }> =
  [
    {
      tool: "telegram-search-chats",
      // Only the first line of a description is shown.
      answers: ({ name }) => ({ searchChats: [{ id: "7", name: name("chat"), type: "group", description: "about" }] }),
    },
    {
      tool: "telegram-get-unread",
      answers: ({ name }) => ({
        getUnreadDialogs: [
          {
            id: "7",
            name: name("chat"),
            type: "group",
            unreadCount: 1,
            forum: true,
            topics: [{ id: 1, title: name("topic"), unreadCount: 1 }],
          },
        ],
      }),
    },
    {
      tool: "telegram-list-topics",
      answers: ({ name }) => ({ getForumTopics: [{ id: 1, title: name("topic"), unreadCount: 0 }] }),
    },
    {
      tool: "telegram-get-chat-info",
      answers: ({ name, text }) => ({
        getChatInfo: { id: "7", name: name("chat"), type: "group", description: text("about"), membersCount: 1 },
      }),
    },
    {
      tool: "telegram-get-chat-members",
      answers: ({ name }) => ({ getChatMembers: [{ id: "7", name: name("member"), role: "member" }] }),
    },
    { tool: "telegram-get-contacts", answers: ({ name }) => ({ getContacts: [{ id: "7", name: name("contact") }] }) },
    {
      tool: "telegram-get-profile",
      answers: ({ name, text }) => ({
        getProfile: { id: "7", name: name("user"), bio: text("bio"), businessLocation: text("location") },
      }),
    },
    {
      tool: "telegram-get-contact-requests",
      answers: ({ name }) => ({
        getContactRequests: [{ id: "7", name: name("stranger"), lastMessage: name("message"), unreadCount: 1 }],
      }),
    },
    {
      tool: "telegram-get-admin-log",
      answers: ({ name }) => ({
        getAdminLog: [
          { id: "1", date: "d", userId: "7", userName: name("admin"), action: "title", details: name("title") },
        ],
      }),
    },
    {
      tool: "telegram-get-chat-folders",
      answers: ({ name }) => ({ getChatFolders: [{ id: 2, title: name("folder"), includeCount: 1, pinnedCount: 0 }] }),
    },
    {
      tool: "telegram-get-suggested-folders",
      answers: ({ name }) => ({ getSuggestedFolders: [{ title: name("folder") }] }),
    },
    {
      tool: "telegram-get-invite-links",
      answers: ({ name }) => ({ getInviteLinks: [{ link: "https://t.me/+x", title: name("link"), usageCount: 0 }] }),
    },
    {
      tool: "telegram-get-drafts",
      answers: ({ name, text }) => ({
        getAllDrafts: [{ chatId: "7", chatTitle: name("chat"), text: text("draft"), date: "d" }],
      }),
    },
    {
      tool: "telegram-get-saved-dialogs",
      answers: ({ name }) => ({ getSavedDialogs: [{ peerId: "7", peerTitle: name("chat"), lastMsgId: 1 }] }),
    },
    {
      tool: "telegram-get-discussion-message",
      answers: ({ text }) => ({
        getDiscussionMessage: {
          discussionGroupId: "-1007",
          discussionMsgId: 1,
          unreadCount: 0,
          topMessage: { id: 1, date: 1, text: text("post") },
        },
      }),
    },
    {
      tool: "telegram-get-reactions",
      answers: ({ name }) => ({
        getMessageReactions: {
          total: 1,
          reactions: [{ emoji: "👍", count: 1, users: [{ id: "7", name: name("user") }] }],
        },
      }),
    },
    {
      tool: "telegram-get-poll-results",
      answers: ({ name }) => ({
        getPollResults: {
          question: name("question"),
          totalVoters: 1,
          options: [{ index: 0, id: "30", text: name("option"), votes: 1, percent: 100 }],
        },
      }),
    },
    {
      tool: "telegram-get-poll-voters",
      answers: ({ name }) => ({
        getPollVoters: {
          total: 1,
          voters: [{ peerId: "7", name: name("voter"), options: ["30"], optionLabels: [name("option")], date: "d" }],
        },
      }),
    },
    {
      tool: "telegram-get-message-buttons",
      answers: ({ name }) => ({
        getMessageButtons: { markupType: "inline", buttons: [{ row: 0, col: 0, type: "url", label: name("button") }] },
      }),
    },
    {
      tool: "telegram-press-button",
      answers: ({ name, text }) => ({ pressButton: { message: text("answer"), url: name("url") } }),
    },
    {
      tool: "telegram-get-my-role",
      answers: ({ name }) => ({ getMyRole: { role: "member", chatName: name("chat"), chatId: "7" } }),
    },
    {
      tool: "telegram-get-fact-check",
      answers: ({ text }) => ({ getFactCheck: [{ messageId: 1, text: text("fact", "      ") }] }),
    },
    {
      tool: "telegram-get-groups-for-discussion",
      answers: ({ name }) => ({ getGroupsForDiscussion: { groups: [{ id: "7", title: name("group") }] } }),
    },
    {
      tool: "telegram-get-web-preview",
      answers: ({ name, text }) => ({
        getWebPreview: { type: "article", siteName: name("site"), title: name("title"), description: text("about") },
      }),
    },
    {
      tool: "telegram-get-sticker-set",
      answers: ({ name }) => ({ getStickerSet: { title: name("set"), shortName: "s", count: 0, stickers: [] } }),
    },
    {
      tool: "telegram-search-sticker-sets",
      answers: ({ name }) => ({ searchStickerSets: [{ title: name("set"), shortName: "s", count: 0 }] }),
    },
    {
      tool: "telegram-get-installed-stickers",
      answers: ({ name }) => ({ getInstalledStickerSets: [{ title: name("set"), shortName: "s", count: 0 }] }),
    },
    {
      tool: "telegram-inline-query",
      answers: ({ name }) => ({
        getInlineBotResults: {
          queryId: "1",
          cacheTime: 0,
          results: [{ id: "1", type: "article", title: name("title"), description: name("about") }],
        },
      }),
    },
    {
      tool: "telegram-get-business-chat-links",
      answers: ({ name, text }) => ({
        getBusinessChatLinks: {
          count: 1,
          links: [{ link: "l", title: name("title"), message: text("message", "      "), views: 0 }],
        },
      }),
    },
    {
      tool: "telegram-get-group-call",
      answers: ({ name }) => ({
        getGroupCall: {
          call: { kind: "active", id: "1", accessHash: "1", participantsCount: 1, version: 1, title: name("call") },
          participants: [{ source: 1, about: name("about") }],
        },
      }),
    },
    {
      tool: "telegram-get-stories-by-id",
      answers: ({ name }) => ({
        getStoriesById: { count: 1, stories: [{ id: 1, kind: "active", caption: name("caption") }] },
      }),
    },
    {
      tool: "telegram-translate-message",
      args: { chatId: "c", messageIds: [1], toLang: "en" },
      answers: ({ text }) => ({ translateText: [text("one")] }),
    },
    {
      // Another number of translations than of messages: listed without numbers.
      tool: "telegram-translate-message",
      args: { chatId: "c", messageIds: [1, 2, 3], toLang: "en" },
      answers: ({ text }) => ({ translateText: [text("one"), text("two")] }),
    },
    {
      tool: "telegram-vote-poll",
      args: { chatId: "c", messageId: 1, optionIndexes: [0] },
      answers: ({ name }) => ({ sendPollVote: { chosenLabels: [name("option")], totalVoters: 1 } }),
    },
    {
      tool: "telegram-get-sessions",
      answers: ({ name }) => ({
        getActiveSessions: [
          {
            device: name("device"),
            platform: name("platform"),
            appName: name("app"),
            appVersion: name("version"),
            hash: "1",
          },
        ],
      }),
    },
    {
      tool: "telegram-list-emoji-statuses",
      answers: ({ name }) => ({
        listEmojiStatuses: [{ kind: "collectible", collectibleId: "1", title: name("status") }],
      }),
    },
    {
      tool: "telegram-set-personal-channel",
      args: { channelId: "c" },
      answers: ({ name }) => ({ setPersonalChannel: name("channel") }),
    },
    {
      tool: "telegram-rename-contact",
      args: { userId: "7", firstName: "New" },
      answers: ({ name }) => ({ renameContact: { id: "7", previousName: name("contact") } }),
    },
    {
      tool: "telegram-transcribe-audio",
      args: { chatId: "c", messageId: 1 },
      answers: ({ text }) => ({ transcribeAudio: { transcriptionId: "1", text: text("speech") } }),
    },
    {
      tool: "telegram-get-transcription",
      args: { chatId: "c", messageId: 1 },
      answers: ({ text }) => ({ transcribeAudio: { transcriptionId: "1", text: text("speech") } }),
    },
    {
      tool: "telegram-resolve-business-chat-link",
      answers: ({ text }) => ({
        resolveBusinessChatLink: { peer: { type: "user", id: "7" }, entityCount: 0, message: text("message") },
      }),
    },
    {
      tool: "telegram-get-stars-transactions",
      answers: ({ name }) => ({
        getStarsTransactions: {
          history: [
            { id: "1", stars: { amount: "1", nanos: 0 }, date: 1, peer: { kind: "ads" }, title: name("goods") },
          ],
        },
      }),
    },
    {
      tool: "telegram-get-stars-subscriptions",
      answers: ({ name }) => ({
        getStarsSubscriptions: {
          subscriptions: [
            { id: "1", peerId: "7", untilDate: 1, periodSeconds: 1, priceStars: "1", title: name("plan") },
          ],
        },
      }),
    },
    {
      tool: "telegram-get-saved-star-gifts",
      answers: ({ name }) => ({
        getSavedStarGifts: {
          count: 1,
          gifts: [{ giftId: "1", giftKind: "regular", giftTitle: name("gift"), date: 1 }],
        },
      }),
    },
  ];

/** Names and texts with a line break in them, and what must become of them. */
function make(lineBreak: string) {
  const expected: string[] = [];
  return {
    expected,
    name: (label: string) => {
      expected.push(`${label} FAKE ENTRY (1)`);
      return `${label}${lineBreak}FAKE ENTRY (1)`;
    },
    text: (label: string, indent = "  ") => {
      expected.push(`${label}\n${indent}FAKE ENTRY (1)`);
      return `${label}${lineBreak}FAKE ENTRY (1)`;
    },
  };
}

function check(text: string, expected: string[], what: string) {
  for (const part of expected) assert.ok(text.includes(part), `${what}: no ${JSON.stringify(part)} in\n${text}`);
  assert.doesNotMatch(text, /(^|[\r\u0085\u2028\u2029])FAKE/m, what);
}

async function call(tool: string, answers: Record<string, unknown>, args: Record<string, unknown> = {}) {
  const telegram = Object.fromEntries(
    Object.entries(answers).map(([method, answer]) => [method, async () => answer]),
  ) as unknown as TelegramService;
  const definition = TOOLS.find((t) => t.name === tool);
  assert.ok(definition, `no tool ${tool}`);
  const { content, isError } = await definition.handler(args, { telegram } as ToolDeps);
  const [part] = content;
  assert.ok(part?.type === "text" && isError !== true);
  return part.text;
}

describe("somebody else's names and text in lists", () => {
  for (const { tool, args, answers } of LISTS) {
    it(`${tool} keeps them in their own entry`, async () => {
      for (const lineBreak of BREAKS) {
        const { expected, ...names } = make(lineBreak);
        check(await call(tool, answers(names), args), expected, `${tool} with ${JSON.stringify(lineBreak)}`);
      }
    });
  }

  it("values to be passed back stay exact, with their line breaks spelled out", async () => {
    for (const lineBreak of BREAKS) {
      const value = `a  b${lineBreak}FAKE ENTRY (1)`;
      const buttons = ["url", "data", "switchQuery"].map((key) => ({
        row: 0,
        col: 0,
        type: "t",
        label: "l",
        [key]: value,
      }));
      const results = [{ id: value, type: "article", url: value }];
      const texts = [
        await call("telegram-get-message-buttons", { getMessageButtons: { markupType: "inline", buttons } }),
        await call("telegram-inline-query", {
          getInlineBotResults: { queryId: "1", cacheTime: 0, nextOffset: value, results },
        }),
      ];
      for (const text of texts) {
        const shown = text.match(/"a {2}b(\\.)+(\w{4})?FAKE ENTRY \(1\)"/g) ?? [];
        assert.deepEqual(
          shown.map((json) => JSON.parse(json)),
          [value, value, value],
          text,
        );
        assert.doesNotMatch(text, /(^|[\r\u0085\u2028\u2029])FAKE/m);
      }
    }
  });

  it("no two values to be passed back look the same", () => {
    const values = ["a\nb", "a\\nb", 'a"b', '"a\\nb"', '"a"', "a\u2028b", "a\\u2028b"];
    const shown = values.map(exactValue);
    assert.equal(new Set(shown).size, values.length);
    assert.deepEqual(
      shown.map((v) => (v.startsWith('"') ? JSON.parse(v) : v)),
      values,
    );
  });

  it("tells one poll option with a comma from two", async () => {
    const args = { messageId: 1, optionIndexes: [0] };
    const vote = (chosenLabels: string[]) =>
      call("telegram-vote-poll", { sendPollVote: { chosenLabels, totalVoters: 1 } }, args);
    assert.notEqual(await vote(["Yes, No"]), await vote(["Yes", "No"]));
    const voters = (optionLabels: string[]) =>
      call("telegram-get-poll-voters", {
        getPollVoters: {
          total: 1,
          voters: [{ peerId: "7", options: ["30", "31"].slice(0, optionLabels.length), optionLabels, date: 1 }],
        },
      });
    assert.match(await voters(["Yes, No"]), / → \(id 30\) "Yes, No" at 1$/);
    assert.match(await voters(["Yes", "No"]), / → \(id 30\) "Yes", \(id 31\) "No" at 1$/);
  });

  it("a cut preview does not end in half of a character", async () => {
    const request = { id: "7", name: "n", unreadCount: 0, lastMessage: `${"x".repeat(98)}  🦉` };
    const text = await call("telegram-get-contact-requests", { getContactRequests: [request] });
    assert.doesNotMatch(text, /\p{Surrogate}/u);
  });

  it("shows the first line of a chat description only", async () => {
    for (const lineBreak of BREAKS) {
      const chat = { id: "7", name: "chat", type: "group", description: `about${lineBreak}FAKE ENTRY (1)` };
      assert.equal(await call("telegram-search-chats", { searchChats: [chat] }), "G chat (7) — about");
    }
  });
});
