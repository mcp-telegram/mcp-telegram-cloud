// `src/config.ts` validates env at import time; tools.ts pulls it in transitively.
process.env.ISSUER ??= "https://teleproto-core-outputs-test.invalid";
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "stub";

import assert from "node:assert/strict";
import { describe, it } from "node:test";

const { TOOLS } = await import("../tools.js");
const { classifyMediaError } = await import("../media-errors.js");

function tool(name: string) {
  const t = TOOLS.find((x) => x.name === name);
  assert.ok(t, `${name} missing`);
  return t;
}
const text = (r: { content: Array<{ type: string; text?: string }> }) => r.content[0]?.text ?? "";
const run = (name: string, args: object, telegram: object) =>
  // biome-ignore lint/suspicious/noExplicitAny: test double for the tool context
  (tool(name).handler as any)(args, { telegram });

const poll = (resultsHidden: boolean) => ({
  question: "Pick one",
  isClosed: false,
  isQuiz: false,
  isMulti: false,
  totalVoters: 3,
  ...(resultsHidden && { resultsHidden: true, resultsHiddenReason: "until_closed" }),
  options: [
    { index: 0, id: "30", text: "A", votes: 0, percent: 0, chosen: true },
    { index: 1, id: "31", text: "B", votes: 0, percent: 0, chosen: false },
  ],
});

describe("outputs that follow the teleproto-based core", () => {
  it("poll results the server withholds are not printed as zeros", async () => {
    const hidden = text(
      await run("telegram-get-poll-results", { chatId: "1", messageId: 2 }, { getPollResults: async () => poll(true) }),
    );
    assert.equal(
      hidden,
      'Pick one — 3 voters (per-option results hidden until the poll closes)\n  [0] (id 30) ✓ "A"\n  [1] (id 31) "B"',
    );
    const beforeVote = text(
      await run(
        "telegram-get-poll-results",
        { chatId: "1", messageId: 2 },
        {
          getPollResults: async () => ({
            ...poll(true),
            resultsHiddenReason: "until_voted",
            options: poll(true).options.map((o) => ({ ...o, chosen: false })),
          }),
        },
      ),
    );
    assert.match(beforeVote, /— 3 voters \(per-option results hidden until you vote\)\n/);
    assert.doesNotMatch(beforeVote, /[✓★]/);
    const real = text(
      await run(
        "telegram-get-poll-results",
        { chatId: "1", messageId: 2 },
        { getPollResults: async () => poll(false) },
      ),
    );
    assert.equal(real, 'Pick one — 3 voters\n  [0] (id 30) ✓ "A" — 0 (0%)\n  [1] (id 31) "B" — 0 (0%)');
    const closed = text(
      await run(
        "telegram-get-poll-results",
        { chatId: "1", messageId: 2 },
        { getPollResults: async () => ({ ...poll(true), isClosed: true, resultsHiddenReason: undefined }) },
      ),
    );
    assert.match(closed, /\[closed\] — 3 voters \(per-option results unavailable\)/);
  });

  it("paid reaction privacy names the channel reactions are shown as", async () => {
    const r = await run(
      "telegram-get-paid-reaction-privacy",
      {},
      {
        getPaidReactionPrivacy: async () => ({ private: false, sendAs: "555" }),
      },
    );
    assert.equal(text(r), "Default paid reaction privacy: show name (as peer 555)");
    const plain = await run(
      "telegram-get-paid-reaction-privacy",
      {},
      { getPaidReactionPrivacy: async () => ({ private: false }) },
    );
    assert.equal(text(plain), "Default paid reaction privacy: show name");
  });

  it("a raw Telegram flood error keeps RATE_LIMITED and its delay", () => {
    const e = Object.assign(
      new Error("A wait of 99 seconds is required (caused by messages.GetMessages) (FLOOD_WAIT_99)"),
      {
        errorMessage: "FLOOD_WAIT_99",
        seconds: 99,
      },
    );
    assert.deepEqual(classifyMediaError(e), { code: "RATE_LIMITED", message: e.message, retryAfterMs: 99_000 });
    const other = Object.assign(new Error("x"), { errorMessage: "CHAT_ADMIN_REQUIRED", seconds: 5 });
    assert.equal(classifyMediaError(other).code, "TELEGRAM_ERROR");
  });
});
