import {
  BOT_RESPONSE_TIMEOUT_TEXT,
  ChatLookupError,
  deleteMessagesText,
  NOT_A_VOICE_TEXT,
} from "@overpod/mcp-telegram/service";
import { z } from "zod";
import type { ToolDefinition } from "../tool-registry.js";
import {
  CONFIRMED_WRITE_LOCAL,
  CONFIRMED_WRITE_PUBLIC,
  checkMessageLength,
  DESTRUCTIVE_LOCAL,
  DESTRUCTIVE_PUBLIC,
  errorResult,
  exactValue,
  formatMarkAsReadResult,
  MAX_POLL_OPTIONS,
  messageText,
  OUTBOUND_WRITE,
  oneLine,
  pollOptionIdField,
  premiumOnlyOnError,
  READ_OPEN,
  renderMessage,
  replyTargetFields,
  safeOpt,
  sanitize,
  textResult,
} from "./helpers.js";

/** Curated text for a bot callback answer (messages.GetBotCallbackAnswer).
 * Replaces a raw JSON dump of {alert,hasUrl,nativeUi,message,url,cacheTime}.
 * Shows only what the caller acts on; "no response" when the button was silent. */
function renderCallbackAnswer(a: {
  alert?: boolean;
  hasUrl?: boolean;
  nativeUi?: boolean;
  message?: string;
  url?: string;
  cacheTime?: number;
  timedOut?: boolean;
}): string {
  if (a.timedOut) return BOT_RESPONSE_TIMEOUT_TEXT;
  const lines: string[] = [];
  if (a.message) lines.push(`${a.alert ? "alert" : "message"}: ${messageText(a.message)}`);
  if (a.url) lines.push(`url: ${oneLine(a.url)}`);
  if (a.nativeUi) lines.push("opensNativeUi: true");
  if (lines.length === 0) lines.push("Button pressed — no response from the bot.");
  return lines.join("\n");
}

export const MESSAGING_TOOLS: ToolDefinition[] = [
  {
    name: "telegram-mark-as-read",
    description: "Mark a Telegram chat as read. Marks all messages in the specified chat as read/seen",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    handler: async ({ chatId }, { telegram }) => {
      const result = await telegram.markAsRead(chatId);
      return textResult(formatMarkAsReadResult(chatId, result));
    },
  },

  {
    name: "telegram-mute-chat",
    description:
      "Mute or unmute notifications for a Telegram chat. Set muted=true to mute (optionally with duration in seconds), muted=false to unmute",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      muted: z.boolean().describe("true to mute, false to unmute"),
      duration: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Mute duration in seconds (only when muted=true). Omit to mute forever"),
    },
    annotations: CONFIRMED_WRITE_LOCAL,
    handler: async ({ chatId, muted, duration }, { telegram }) => {
      const MUTE_FOREVER = 2147483647;
      let muteUntil: number;
      if (!muted) {
        muteUntil = 0;
      } else if (duration !== undefined && duration > 0) {
        muteUntil = Math.min(Math.floor(Date.now() / 1000) + duration, MUTE_FOREVER);
      } else {
        muteUntil = MUTE_FOREVER;
      }
      await telegram.muteChat(chatId, muteUntil);
      const status = !muted
        ? "unmuted"
        : duration !== undefined && duration > 0
          ? `muted for ${duration}s`
          : "muted forever";
      return textResult(`Chat ${chatId} ${status}`);
    },
  },

  {
    name: "telegram-set-auto-delete",
    description:
      "Set auto-delete timer for messages in a chat. Common values: 86400 (1 day), 604800 (1 week), 2592000 (1 month). Use 0 to disable.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      period: z
        .number()
        .int()
        .nonnegative()
        .describe("Auto-delete period in seconds. 0 = disable. Common: 86400 (1d), 604800 (1w), 2592000 (1mo)"),
    },
    annotations: DESTRUCTIVE_PUBLIC,
    handler: async ({ chatId, period }, { telegram }) => {
      await telegram.setAutoDelete(chatId, period);
      const status = period === 0 ? "disabled" : `set to ${period}s`;
      return textResult(`Auto-delete for ${chatId} ${status}`);
    },
  },

  {
    name: "telegram-send-reaction",
    description:
      "Send emoji reaction(s) to a message. Supports multiple reactions and adding to existing ones. Omit emoji to remove all reactions",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      messageId: z.number().describe("Message ID to react to"),
      emoji: z
        .union([z.string(), z.array(z.string())])
        .optional()
        .describe("Reaction emoji(s): single '👍' or array ['👍','🔥']. Omit to remove all reactions"),
      addToExisting: z
        .boolean()
        .default(false)
        .describe("If true, add reaction(s) to existing ones instead of replacing"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    handler: async ({ chatId, messageId, emoji, addToExisting }, { telegram }) => {
      const updated = await telegram.sendReaction(chatId, messageId, emoji, addToExisting);
      const emojiStr = Array.isArray(emoji) ? emoji.join("") : emoji;
      const action = emoji ? `Reacted ${emojiStr} to` : "Removed reactions from";
      const reactionsInfo = updated
        ? ` | Reactions: ${updated.map((r) => `${r.emoji}×${r.count}${r.me ? "(me)" : ""}`).join(" ")}`
        : "";
      return textResult(sanitize(`${action} message ${messageId} in ${chatId}${reactionsInfo}`));
    },
  },

  {
    // Spends Telegram Stars, i.e. real money the user bought, and the spend
    // cannot be undone. Kept behind the same opt-in flag as the rest of the
    // Stars surface so the hosted deployment does not move balances on a
    // model's initiative; it had zero calls in the 90 days before this was
    // gated. Self-hosters can still enable it.
    requiresEnv: "MCP_TELEGRAM_ENABLE_STARS",
    name: "telegram-send-paid-reaction",
    description:
      "Send a paid reaction (★ Stars) on a channel post. Stars are spent from your balance. Optional private flag controls leaderboard visibility.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username (channel)"),
      messageId: z.number().int().positive().describe("Message ID of the channel post"),
      count: z.number().int().min(1).max(2500).default(1).describe("Number of Stars to send (1-2500)"),
      private: z
        .boolean()
        .optional()
        .describe("true = anonymous on leaderboard, false = show name, omit = use account default"),
    },
    annotations: DESTRUCTIVE_PUBLIC,
    handler: async ({ chatId, messageId, count, private: privateFlag }, { telegram }) => {
      await telegram.sendPaidReaction(chatId, messageId, count, { private: privateFlag });
      const privacy = privateFlag === true ? " (anonymous)" : privateFlag === false ? " (public)" : "";
      return textResult(`Sent ★×${count} paid reaction to message #${messageId} in ${chatId}${privacy}`);
    },
  },

  {
    name: "telegram-react-to-story",
    description: "React to a story with an emoji, or remove the current reaction by passing ''.",
    inputSchema: {
      chatId: z.string().describe("Peer who posted the story"),
      storyId: z.number().int().positive().describe("Story ID to react to"),
      emoji: z.string().max(8).describe("Reaction emoji. Empty string '' removes the reaction."),
      addToRecent: z.boolean().optional().describe("Add emoji to your recently used reactions"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    handler: async ({ chatId, storyId, emoji, addToRecent }, { telegram }) => {
      await telegram.sendStoryReaction(chatId, storyId, emoji, addToRecent);
      return textResult(
        sanitize(emoji === "" ? `Removed reaction from story #${storyId}` : `Reacted ${emoji} to story #${storyId}`),
      );
    },
  },

  {
    name: "telegram-save-draft",
    description:
      "Save or clear a message draft for a chat. Pass empty text to clear the draft. Optional replyTo sets the message being replied to",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      text: z.string().describe("Draft text. Empty string clears the draft"),
      replyTo: z.number().int().positive().optional().describe("Message ID this draft replies to"),
    },
    annotations: CONFIRMED_WRITE_LOCAL,
    handler: async ({ chatId, text, replyTo }, { telegram }) => {
      await telegram.saveDraft(chatId, text, replyTo);
      return textResult(text === "" ? `Draft cleared for ${chatId}` : `Draft saved for ${chatId}`);
    },
  },

  {
    name: "telegram-vote-poll",
    description:
      "Vote in a poll by option index, or by option ID with optionIds (single or multi-choice). Empty optionIndexes retracts the vote.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      messageId: z.number().int().positive().describe("Message ID of the poll"),
      optionIndexes: z
        .array(
          z
            .number()
            .int()
            .min(0)
            .max(MAX_POLL_OPTIONS - 1),
        )
        .min(0)
        .max(MAX_POLL_OPTIONS)
        .describe("Zero-based option indexes. Empty [] retracts vote."),
      optionIds: z
        .array(pollOptionIdField)
        .max(MAX_POLL_OPTIONS)
        .optional()
        .describe(
          "IDs of the same options from telegram-get-poll-results: as many as optionIndexes, in the same order. When given, the vote goes by ID and cannot land on another answer if options were added or removed meanwhile.",
        ),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    handler: async ({ chatId, messageId, optionIndexes, optionIds }, { telegram }) => {
      const result = await telegram.sendPollVote(chatId, messageId, optionIndexes, optionIds);
      if (optionIndexes.length === 0) {
        return textResult(`Retracted vote from poll #${messageId}`);
      }
      const chosen = result.chosenLabels.map((l, i) => {
        const id = optionIds?.[i];
        return `${id === undefined ? "" : `(id ${id}) `}${JSON.stringify(oneLine(l))}`;
      });
      return textResult(
        sanitize(`Voted in poll #${messageId}: option(s) ${chosen.join(", ")} | Total: ${result.totalVoters} voters`),
      );
    },
  },

  {
    name: "telegram-rate-transcription",
    description: "Rate transcription quality (good/poor) to improve Telegram speech-to-text.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      messageId: z.number().int().positive().describe("Message ID of the voice or video note"),
      transcriptionId: z.string().describe("Transcription ID returned by telegram-transcribe-audio"),
      good: z.boolean().describe("true = good quality, false = poor quality"),
    },
    annotations: CONFIRMED_WRITE_LOCAL,
    handler: async ({ chatId, messageId, transcriptionId, good }, { telegram }) => {
      await telegram.rateTranscription(chatId, messageId, transcriptionId, good);
      return textResult(
        `Rated transcription ${transcriptionId} for message #${messageId} as ${good ? "good" : "poor"}`,
      );
    },
  },

  {
    name: "telegram-send-message",
    description: "Send a message to a Telegram chat",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username (e.g. @username or numeric ID)"),
      text: z.string().describe("Message text"),
      replyTo: z.number().optional().describe("Message ID to reply to"),
      parseMode: z.enum(["md", "html"]).optional().describe("Message format: md (Markdown) or html"),
      topicId: z.number().optional().describe("Forum topic ID to send message into (for groups with Topics enabled)"),
      quoteText: z
        .string()
        .optional()
        .describe(
          "Optional excerpt from the replied-to message to show as a quote above your reply. " +
            "Requires `replyTo` to be set. Must be a verbatim substring of the original message text.",
        ),
      effect: z
        .string()
        .regex(/^\d{1,19}$/)
        .optional()
        .describe(
          "Optional message effect ID (numeric string, up to 19 digits). Premium animated effect attached to the message.",
        ),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    preValidate: ({ text, parseMode }) => checkMessageLength(text, parseMode),
    handler: async ({ chatId, text, replyTo, parseMode, topicId, quoteText, effect }, { telegram }) => {
      const extra = quoteText || effect ? { quoteText: safeOpt(quoteText), effect } : undefined;
      const result = await telegram.sendMessage(chatId, sanitize(text), replyTo, parseMode, topicId, extra);
      const dest = topicId ? `topic ${topicId} in ${chatId}` : chatId;
      const idInfo = result?.id ? ` [#${result.id}]` : "";
      return textResult(`Message sent to ${dest}${idInfo}`);
    },
  },

  {
    name: "telegram-edit-message",
    description: "Edit a previously sent message in Telegram",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      messageId: z.number().describe("ID of the message to edit"),
      text: z.string().describe("New message text"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    preValidate: ({ text }) => checkMessageLength(text),
    handler: async ({ chatId, messageId, text }, { telegram }) => {
      await telegram.editMessage(chatId, messageId, sanitize(text));
      return textResult(`Message ${messageId} edited in ${chatId}`);
    },
  },

  {
    name: "telegram-forward-message",
    description: "Forward messages between Telegram chats",
    inputSchema: {
      fromChatId: z.string().describe("Source chat ID or username"),
      toChatId: z.string().describe("Destination chat ID or username"),
      messageIds: z.array(z.number()).describe("Array of message IDs to forward"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    handler: async ({ fromChatId, toChatId, messageIds }, { telegram }) => {
      await telegram.forwardMessage(fromChatId, toChatId, messageIds);
      return textResult(`Forwarded ${messageIds.length} message(s) from ${fromChatId} to ${toChatId}`);
    },
  },

  {
    name: "telegram-send-typing",
    description: "Send a typing/upload indicator to a Telegram chat (or cancel it)",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      action: z
        .enum(["typing", "upload_photo", "upload_document", "cancel"])
        .default("typing")
        .describe("Typing action to broadcast"),
    },
    annotations: OUTBOUND_WRITE,
    handler: async ({ chatId, action }, { telegram }) => {
      await telegram.sendTyping(chatId, action);
      return textResult(`Typing indicator (${action}) sent to ${chatId}`);
    },
  },

  {
    name: "telegram-send-location",
    description:
      "Send a geographic location to a Telegram chat. Static pin by default; set livePeriod to share a live-updating location for N seconds.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      latitude: z.number().min(-90).max(90).describe("Latitude in decimal degrees (-90 to 90)"),
      longitude: z.number().min(-180).max(180).describe("Longitude in decimal degrees (-180 to 180)"),
      accuracyRadius: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("Horizontal accuracy radius in meters (0 = unknown)"),
      livePeriod: z
        .number()
        .int()
        .min(60)
        .max(86400)
        .optional()
        .describe("If set, sends a live location updated for N seconds (60-86400). Omit for static pin."),
      heading: z
        .number()
        .int()
        .min(1)
        .max(360)
        .optional()
        .describe("Direction the user is heading, 1-360 degrees (meaningful only for live locations)"),
      proximityRadius: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Alert radius for proximity notification in meters (live only)"),
      replyTo: z.number().int().positive().optional().describe("Message ID to reply to"),
      topicId: z.number().int().positive().optional().describe("Forum topic ID"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    // Precise location, phone numbers or a birth date: off on the hosted service
    // (OpenAI plugin guidelines on restricted and sensitive data). Self-hosters opt in.
    requiresEnv: "MCP_TELEGRAM_ENABLE_PERSONAL_DATA",
    handler: async (
      { chatId, latitude, longitude, accuracyRadius, livePeriod, heading, proximityRadius, replyTo, topicId },
      { telegram },
    ) => {
      const { id } = await telegram.sendLocation(chatId, latitude, longitude, {
        accuracyRadius,
        livePeriod,
        heading,
        proximityRadius,
        replyTo,
        topicId,
      });
      const label = livePeriod ? `Live location sent to ${chatId} for ${livePeriod}s` : `Location sent to ${chatId}`;
      return textResult(`${label} [#${id}]`);
    },
  },

  {
    name: "telegram-send-venue",
    description: "Send a venue card (point-of-interest with title and address) to a Telegram chat.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      latitude: z.number().min(-90).max(90).describe("Venue latitude"),
      longitude: z.number().min(-180).max(180).describe("Venue longitude"),
      title: z.string().min(1).max(256).describe("Venue name (e.g. 'Red Square')"),
      address: z.string().min(1).max(512).describe("Street address"),
      provider: z
        .string()
        .max(32)
        .optional()
        .describe("Data provider — typically 'foursquare' or 'gplaces'. Defaults to 'foursquare'."),
      venueId: z.string().max(256).optional().describe("Provider-specific venue ID"),
      venueType: z.string().max(256).optional().describe("Provider-specific venue type category"),
      ...replyTargetFields,
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    // Precise location, phone numbers or a birth date: off on the hosted service
    // (OpenAI plugin guidelines on restricted and sensitive data). Self-hosters opt in.
    requiresEnv: "MCP_TELEGRAM_ENABLE_PERSONAL_DATA",
    handler: async (
      { chatId, latitude, longitude, title, address, provider, venueId, venueType, replyTo, topicId },
      { telegram },
    ) => {
      const safeTitle = sanitize(title);
      const { id } = await telegram.sendVenue(chatId, latitude, longitude, safeTitle, sanitize(address), {
        provider: safeOpt(provider),
        venueId: safeOpt(venueId),
        venueType: safeOpt(venueType),
        replyTo,
        topicId,
      });
      return textResult(`Venue "${safeTitle}" sent to ${chatId} [#${id}]`);
    },
  },

  {
    name: "telegram-send-contact",
    description: "Send a contact card (phone number + name) to a Telegram chat.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      phone: z
        .string()
        .regex(/^\+?\d{6,15}$/)
        .describe(
          "Phone number in E.164-like format — 6-15 digits, optional leading +. " +
            "Note: sent as-is; Telegram shows the number to the recipient.",
        ),
      firstName: z.string().min(1).max(64).describe("Contact first name"),
      lastName: z.string().max(64).optional().describe("Contact last name"),
      vcard: z.string().max(2048).optional().describe("Optional vCard v3.0 text content"),
      ...replyTargetFields,
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    // Precise location, phone numbers or a birth date: off on the hosted service
    // (OpenAI plugin guidelines on restricted and sensitive data). Self-hosters opt in.
    requiresEnv: "MCP_TELEGRAM_ENABLE_PERSONAL_DATA",
    handler: async ({ chatId, phone, firstName, lastName, vcard, replyTo, topicId }, { telegram }) => {
      const safeFirstName = sanitize(firstName);
      const { id } = await telegram.sendContact(chatId, phone, safeFirstName, {
        lastName: safeOpt(lastName),
        vcard: safeOpt(vcard),
        replyTo,
        topicId,
      });
      return textResult(`Contact ${safeFirstName} sent to ${chatId} [#${id}]`);
    },
  },

  {
    name: "telegram-send-dice",
    description:
      "Send an animated dice/game emoji to a Telegram chat. Returns the server-rolled value — useful for games, " +
      "coin-flips, random picks. Values: 🎲🎯🎳 = 1-6, 🏀⚽ = 1-5, 🎰 = slot combo 1-64.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      emoji: z
        .enum(["🎲", "🎯", "🎰", "🏀", "⚽", "🎳"])
        .default("🎲")
        .describe(
          "Dice emoji: 🎲 dice (1-6), 🎯 dart (1-6), 🎰 slot machine (1-64), 🏀 basketball (1-5), ⚽ football (1-5), 🎳 bowling (1-6)",
        ),
      ...replyTargetFields,
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    handler: async ({ chatId, emoji, replyTo, topicId }, { telegram }) => {
      const { id, value } = await telegram.sendDice(chatId, emoji, { replyTo, topicId });
      const rolled = value !== undefined ? `: rolled ${value}` : " (value pending)";
      return textResult(`Dice ${emoji} sent to ${chatId}${rolled} [#${id}]`);
    },
  },

  {
    name: "telegram-translate-message",
    description:
      "Translate one or more Telegram messages to a target language (requires Telegram Premium). Consumes account translation quota.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      messageIds: z
        .array(z.number().int().positive())
        .min(1)
        .max(100)
        .describe("Array of message IDs to translate (1-100)"),
      toLang: z
        .string()
        .regex(/^[a-z]{2,3}(-[A-Z]{2})?$/)
        .describe("ISO 639-1 (e.g. 'en', 'ru') or locale (e.g. 'en-US')"),
    },
    annotations: READ_OPEN,
    handler: async ({ chatId, messageIds, toLang }, { telegram }) => {
      const translations = await telegram.translateText(chatId, messageIds, toLang);
      const text =
        translations.length === messageIds.length
          ? translations.map((t, i) => `[#${messageIds[i]}] ${messageText(t)}`).join("\n\n")
          : translations.map((t) => messageText(t)).join("\n\n");
      return textResult(sanitize(text) || "No translations");
    },
    onError: (e) => {
      if (e instanceof ChatLookupError) return null; // Its text names chats: "Joanna Premium".
      const msg = e instanceof Error ? e.message : String(e);
      if (/PREMIUM|PAYMENT_REQUIRED|TRANSLATE_REQ/i.test(msg)) {
        return {
          content: [{ type: "text", text: "Message translation requires Telegram Premium on this account" }],
          isError: true,
        };
      }
      return null;
    },
  },

  {
    name: "telegram-get-unread-mentions",
    description:
      "Get unread @mentions addressed to you in a Telegram chat. Marks all mentions as read on the server when all unread mentions fit within the requested limit.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      limit: z.number().default(20).describe("Maximum number of mentions to return"),
    },
    annotations: CONFIRMED_WRITE_LOCAL,
    handler: async ({ chatId, limit }, { telegram }) => {
      const messages = await telegram.getUnreadMentions(chatId, limit);
      const text = messages.map(renderMessage).join("\n\n");
      return textResult(sanitize(text) || "No unread mentions");
    },
  },

  {
    name: "telegram-get-unread-reactions",
    description:
      "Get messages with unread reactions on your posts in a Telegram chat. Marks all reactions as read on the server when all unread reactions fit within the requested limit.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      limit: z.number().default(20).describe("Maximum number of messages to return"),
    },
    annotations: CONFIRMED_WRITE_LOCAL,
    handler: async ({ chatId, limit }, { telegram }) => {
      const messages = await telegram.getUnreadReactions(chatId, limit);
      const text = messages.map(renderMessage).join("\n\n");
      return textResult(sanitize(text) || "No messages with unread reactions");
    },
  },

  {
    name: "telegram-create-poll",
    description:
      "Create a poll in a Telegram chat. Supports multiple choice and quiz mode (one correct answer). Returns the new message ID.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      question: z.string().min(1).max(300).describe("Poll question"),
      answers: z.array(z.string().min(1).max(100)).min(2).max(10).describe("Answer options (2-10)"),
      multipleChoice: z.boolean().default(false).describe("Allow multiple answers"),
      quiz: z.boolean().default(false).describe("Quiz mode (one correct answer)"),
      correctAnswer: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("Index of correct answer (0-based, required for quiz mode)"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    preValidate: ({ answers, multipleChoice, quiz, correctAnswer }) => {
      if (multipleChoice && quiz) return errorResult("multipleChoice and quiz are mutually exclusive");
      if (quiz && correctAnswer === undefined) return errorResult("quiz=true requires correctAnswer (0-based index)");
      if (correctAnswer !== undefined && correctAnswer >= answers.length) {
        return errorResult(`correctAnswer index ${correctAnswer} is out of bounds (answers.length=${answers.length})`);
      }
      return null;
    },
    handler: async ({ chatId, question, answers, multipleChoice, quiz, correctAnswer }, { telegram }) => {
      const safeAnswers = answers.map(sanitize);
      const msgId = await telegram.createPoll(chatId, sanitize(question), safeAnswers, {
        multipleChoice,
        quiz,
        correctAnswer,
      });
      return textResult(`Poll created in ${chatId}${msgId ? ` (message #${msgId})` : ""}`);
    },
  },

  {
    name: "telegram-close-poll",
    description: "Close a poll permanently. This is a one-way operation — closed polls cannot be reopened.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      messageId: z.number().int().positive().describe("Message ID of the poll to close"),
    },
    annotations: DESTRUCTIVE_PUBLIC,
    handler: async ({ chatId, messageId }, { telegram }) => {
      const result = await telegram.closePoll(chatId, messageId);
      return textResult(`Closed poll #${messageId} (final: ${result.totalVoters} voters)`);
    },
  },

  {
    name: "telegram-pin-message",
    description: "Pin a message in a Telegram chat",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      messageId: z.number().int().positive().describe("Message ID to pin"),
      silent: z.boolean().default(false).describe("Pin without notification"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    handler: async ({ chatId, messageId, silent }, { telegram }) => {
      await telegram.pinMessage(chatId, messageId, silent);
      return textResult(`Message ${messageId} pinned in ${chatId}`);
    },
  },

  {
    name: "telegram-unpin-message",
    description: "Unpin a message in a Telegram chat",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      messageId: z.number().int().positive().describe("Message ID to unpin"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    handler: async ({ chatId, messageId }, { telegram }) => {
      await telegram.unpinMessage(chatId, messageId);
      return textResult(`Message ${messageId} unpinned in ${chatId}`);
    },
  },

  {
    name: "telegram-send-scheduled",
    description:
      "Send a scheduled message to a Telegram chat. The message will be delivered at the specified time by Telegram servers.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username (use 'me' or 'self' for Saved Messages)"),
      text: z.string().min(1).describe("Message text"),
      scheduleDate: z
        .number()
        .int()
        .positive()
        .describe("Unix timestamp when to send the message (must be in the future)"),
      replyTo: z.number().int().positive().optional().describe("Message ID to reply to"),
      parseMode: z.enum(["md", "html"]).optional().describe("Message format: md (Markdown) or html"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    preValidate: ({ text, parseMode, scheduleDate }) => {
      const tooLong = checkMessageLength(text, parseMode);
      if (tooLong) return tooLong;
      const nowSec = Math.floor(Date.now() / 1000);
      return scheduleDate <= nowSec ? errorResult("scheduleDate must be a Unix timestamp in the future") : null;
    },
    handler: async ({ chatId, text, scheduleDate, replyTo, parseMode }, { telegram }) => {
      // Mirror upstream's Saved-Messages alias resolution: TelegramService.resolvePeer
      // only intercepts "@me", so plain "me"/"self" fall through to dialog lookup.
      // Upstream extras.js explicitly pre-resolves both via getMe() before calling sendScheduledMessage.
      const target = chatId === "me" || chatId === "self" ? (await telegram.getMe()).id : chatId;
      await telegram.sendScheduledMessage(target, sanitize(text), scheduleDate, replyTo, parseMode);
      return textResult(`Scheduled message for ${chatId} at ${new Date(scheduleDate * 1000).toISOString()}`);
    },
  },

  {
    name: "telegram-inline-query-send",
    description:
      "Send an inline bot result to a chat by queryId + resultId (as returned by telegram-inline-query). The queryId expires about 60s after the original query.",
    inputSchema: {
      chatId: z.string().describe("Target chat ID or username to send the result into"),
      queryId: z
        .string()
        .regex(/^\d+$/, "queryId must be a numeric string")
        .describe("queryId from a prior telegram-inline-query call (valid ~60s)"),
      resultId: z.string().describe("id of the chosen result from telegram-inline-query results[]"),
      replyTo: z.number().int().positive().optional().describe("Message ID to reply to"),
      silent: z.boolean().optional().describe("Send without notification"),
      hideVia: z.boolean().optional().describe("Hide the 'via @bot' label on the sent message"),
      clearDraft: z.boolean().optional().describe("Clear the chat draft after sending"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    handler: async ({ chatId, queryId, resultId, replyTo, silent, hideVia, clearDraft }, { telegram }) => {
      const { messageId } = await telegram.sendInlineBotResult(chatId, queryId, resultId, {
        replyTo,
        silent,
        hideVia,
        clearDraft,
      });
      const idInfo = messageId ? ` [#${messageId}]` : "";
      return textResult(`Inline result ${exactValue(resultId)} sent to ${chatId}${idInfo}`);
    },
  },

  {
    name: "telegram-press-button",
    description:
      "Press an inline keyboard callback button on a message. The button is identified by its (row, column) position as listed by telegram-get-message-buttons, or by raw callback_data in base64. URL, switch-inline, game and 2FA-password buttons are rejected with a clear error.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username where the message lives"),
      messageId: z.number().int().positive().describe("Message ID whose inline button to press"),
      row: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("Button row index (0-based) — required unless data is provided"),
      column: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("Button column index (0-based) — required unless data is provided"),
      data: z.string().optional().describe("Raw callback_data as base64 string (escape hatch — prefer row/column)"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    preValidate: ({ row, column, data }) => {
      const hasIndex = row !== undefined && column !== undefined;
      const hasPartialIndex = (row !== undefined) !== (column !== undefined);
      if (hasPartialIndex) return errorResult("Provide both row and column together, or neither");
      if (!hasIndex && data === undefined)
        return errorResult("Provide either both row+column, or data (base64 callback_data)");
      if (hasIndex && data !== undefined) return errorResult("Provide either row+column OR data, not both");
      return null;
    },
    handler: async ({ chatId, messageId, row, column, data }, { telegram }) => {
      const hasIndex = row !== undefined && column !== undefined;
      const answer = await telegram.pressButton(chatId, messageId, {
        buttonIndex: hasIndex ? { row: row as number, column: column as number } : undefined,
        data,
      });
      return textResult(sanitize(renderCallbackAnswer(answer)));
    },
  },

  {
    name: "telegram-transcribe-audio",
    description:
      "Request server-side transcription of a voice note or video note (Telegram Premium feature). Returns immediately with a transcriptionId; pending:true means the text is not ready yet, and telegram-get-transcription returns it once it is.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      messageId: z.number().int().positive().describe("Message ID of the voice or video note"),
    },
    annotations: OUTBOUND_WRITE,
    handler: async ({ chatId, messageId }, { telegram }) => {
      const result = await telegram.transcribeAudio(chatId, messageId);
      if (!result) return textResult(NOT_A_VOICE_TEXT);
      const trialInfo =
        result.trialRemainsNum !== undefined
          ? `\nTrial remaining: ${result.trialRemainsNum} free transcription(s)`
          : "";
      if (result.pending) {
        return textResult(
          `Transcription started for message #${messageId}\nTranscriptionId: ${result.transcriptionId}\nStatus: pending${trialInfo}`,
        );
      }
      return textResult(
        sanitize(
          `Transcription for message #${messageId}:\nTranscriptionId: ${result.transcriptionId}\nStatus: complete\n\n${messageText(result.text)}`,
        ),
      );
    },
    onError: premiumOnlyOnError("Audio transcription requires Telegram Premium on this account."),
  },

  // ─── Destructive (Phase 2.1, gated by DestructiveGuard) ─────────────────
  {
    name: "telegram-delete-message",
    description: "Delete messages in a Telegram chat for everyone, not only for you. Irreversible.",
    inputSchema: {
      // Cloud tightens vs upstream `z.array(z.number())` to match the
      // `telegram-delete-scheduled` shape and the actual MTProto
      // `messages.deleteMessages` per-call limit (100 IDs).
      chatId: z.string().describe("Chat ID or username"),
      messageIds: z.array(z.number().int().positive()).min(1).max(100).describe("Message IDs to delete (1-100)"),
    },
    annotations: DESTRUCTIVE_PUBLIC,
    handler: async ({ chatId, messageIds }, { telegram }) => {
      const result = await telegram.deleteMessages(chatId, messageIds);
      return textResult(sanitize(deleteMessagesText(result, chatId)));
    },
  },

  {
    name: "telegram-delete-scheduled",
    description: "Delete scheduled messages in a Telegram chat. Irreversible.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      messageIds: z
        .array(z.number().int().positive())
        .min(1)
        .max(100)
        .describe("Scheduled message IDs to delete (1-100)"),
    },
    annotations: DESTRUCTIVE_LOCAL,
    handler: async ({ chatId, messageIds }, { telegram }) => {
      await telegram.deleteScheduledMessages(chatId, messageIds);
      return textResult(`Deleted ${messageIds.length} scheduled message(s) in ${chatId}`);
    },
  },

  {
    name: "telegram-edit-fact-check",
    description:
      "Add or update a fact-check annotation on a channel message. Requires fact-checker privileges (limited to independent verifiers in supported countries).",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username (channel)"),
      messageId: z.number().int().positive().describe("Message ID to annotate"),
      text: z.string().min(1).max(1024).describe("Fact-check annotation text (1-1024 chars)"),
      parseMode: z.enum(["md", "html"]).optional().describe("Text format (currently ignored — plain text only)"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    handler: async ({ chatId, messageId, text, parseMode }, { telegram }) => {
      const safeText = sanitize(text);
      await telegram.editFactCheck(chatId, messageId, safeText, { parseMode });
      const preview = `${safeText.slice(0, 80)}${safeText.length > 80 ? "..." : ""}`;
      return textResult(`Fact-check set on message #${messageId} in ${chatId}: "${preview}"`);
    },
  },
];
