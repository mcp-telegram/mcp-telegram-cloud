/** Error texts that quote what the user typed must not reach the logs with it. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "test";
process.env.ISSUER ??= "http://localhost:3000";

const { loggableToolError } = await import("../tool-registry.js");

describe("loggableToolError", () => {
  it("masks typed names, usernames, phones and links", () => {
    for (const msg of [
      'No user has "secretname" as username',
      'Cannot find any entity corresponding to "+10000000000 secretname"',
      "Cannot cast secretname to any kind of InputPeer",
      "Cannot resolve peer for secretname",
      "Message 5 not found in secretname",
      "No active group call in chat secret\nname",
      "secretname is not a user",
      "secretname is not in your contacts",
      "'@secretname' is not a bot (inline queries require a bot account)",
      "Not a channel: secretname",
      'No user has "https://t.me/+secretname" as username',
      "allowUsers entries are not valid users: secretname, other",
      '"secret \\" is 5 bytes; Telegram.heic" is not a JPEG, PNG or WebP image, so it cannot go as a photo. Nothing was sent. Send it as a file.',
      '"secretname.png" is 11000000 bytes; Telegram takes photos of up to 10485760 bytes. Nothing was sent. Send it as a file.',
      "Rate limit: Telegram requires a 100s wait for getMegagroupStats secretname. Try again in 2 minute(s).",
      'Network error after 3 retries: No user has "secretname" as username. Check your connection.',
    ]) {
      assert.doesNotMatch(loggableToolError(msg), /secret|\+1000/, msg);
    }
  });

  it("does not show the bytes of a poll option, which may spell a text", () => {
    const msg = "The poll has no option with ID 416e737765722041: read its results again to see the current options";
    assert.equal(loggableToolError(msg), msg.replace("416e737765722041", "…"));
  });

  it("drops the names of similar chats, also with a quote and a period in them", () => {
    const refusal = (names: string) =>
      `There is no chat "ann". Nothing was done: only a part of a name matches, and that may be somebody else. Ask the user which chat is meant, then repeat with its ID:\n${names}`;
    for (const names of [
      "  Joanna secret (10)",
      '  Joanna". Secret (10)\n  Hanna". (11)',
      '  Joanna network"."secret (10)',
    ]) {
      for (const prefix of ["", "Error: "]) {
        assert.equal(loggableToolError(prefix + refusal(names)), 'There is no chat "…".');
      }
    }
  });

  it("keeps marked chat IDs and hides the digits of a bare number", () => {
    assert.equal(loggableToolError("Cannot resolve peer for -1001234"), "Cannot resolve peer for -1001234");
    assert.equal(loggableToolError("79990001122 is not a user"), "bare number, 11 digits is not a user");
  });

  it("leaves texts without typed input as they are", () => {
    for (const msg of ["CHAT_WRITE_FORBIDDEN", "Message 5 has no reply markup", "A wait of 82 seconds is required"]) {
      assert.equal(loggableToolError(msg), msg);
    }
  });
});
