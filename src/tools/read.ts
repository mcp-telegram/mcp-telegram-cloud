import {
  formatChatFolder,
  type MediaInfo,
  messageLinkText,
  missingChatDetails,
  NO_DISCUSSION_TEXT,
  NO_OLDER_REPLIES_TEXT,
  NO_REPLIES_TEXT,
  NO_TOPICS_TEXT,
  NOT_A_VOICE_TEXT,
  type TelegramService,
} from "@overpod/mcp-telegram/service";
import { z } from "zod";
import { SESSION_REVOKED_MSG } from "../account-signed-out.js";
import { isAuthErrorMessage } from "../auth-errors.js";
import { config as appConfig } from "../config.js";
import { DOWNLOAD_CHUNK_BYTES, DOWNLOAD_LIMITS, normalizeMimeType } from "../download-store.js";
import { sanitizeFileName } from "../filename.js";
import { type InlinePreview, isInlineImage, openMessageMedia } from "../inline-preview.js";
import { markWedged, onAccount, openTicketMedia, telegramForAccount } from "../media-access.js";
import { classifyMediaError, MediaError, mediaToolOnError } from "../media-errors.js";
import { mediaTimeouts, previewQueue } from "../media-queue.js";
import { capMessageLimit, messageCapNote, nextSearchPage } from "../message-limit.js";
import type { ToolDefinition } from "../tool-registry.js";
import {
  errorResult,
  exactValue,
  formatMediaSuffix,
  formatReactions,
  MAX_INLINE_MEDIA,
  MAX_POLL_OPTIONS,
  messageText,
  OUTBOUND_WRITE,
  oneLine,
  pollOptionIdField,
  READ_ONLY,
  READ_OPEN,
  renderDialog,
  renderMessage,
  sanitize,
  textResult,
} from "./helpers.js";
import { answerPeriod, periodOf, periodProblem } from "./period-chats.js";

const kilobytes = (bytes: number) => (bytes / 1024).toFixed(0);

/** An image block and a line about it. */
const imageResult = ({ buffer, mimeType }: InlinePreview, note: string) => ({
  content: [
    { type: "image" as const, data: buffer.toString("base64"), mimeType },
    { type: "text" as const, text: note },
  ],
});

/** Photos, videos and stickers: static (webp), video (webm) and animated (tgs). */
const HAS_PICTURE = /^(?:image|video)\/|^application\/x-tgsticker$/;

/** The type of a file sent without one; only its bytes tell whether it is a picture. */
const UNKNOWN_TYPE = normalizeMimeType(undefined);

/** Final answers of Telegram: there are no bytes to look at, and a retry will not help. */
const NO_BYTES = new Set(["MEDIA_UNAVAILABLE", "MEDIA_NOT_DOWNLOADABLE"]);

/** A file name as ` "name"`, or nothing. It was chosen by whoever sent the file. */
function quotedName(fileName: string | undefined): string {
  const name = sanitizeFileName(fileName);
  return name ? ` ${JSON.stringify(sanitize(oneLine(name)))}` : "";
}

/** What a file is, in one line. */
function describeFile({ fileName, mimeType, size }: MediaInfo): string {
  return `a file${quotedName(fileName)}, ${normalizeMimeType(mimeType)}, ${kilobytes(size)} KB`;
}

/** Different chats reuse the same message numbers, so the number alone does not tell a repeat. */
const GLOBAL_REPEATS = "skip those with the same chat, ID and text";

export const READ_TOOLS: ToolDefinition[] = [
  {
    name: "telegram-status",
    description: "Check Telegram connection status",
    annotations: READ_ONLY,
    skipRequireConnection: true,
    handler: async (_args, { telegram, sessions, userId, sourceAccountId, sourceAttachmentId }) => {
      const signedOut = () => (userId ? sessions?.signedOutError(userId, sourceAccountId)?.message : undefined);
      if (userId && sourceAccountId && sessions) {
        if (await sessions.isPrimaryRevoked(userId)) return textResult(SESSION_REVOKED_MSG);
        // A client of this session may still look connected, here or in another container.
        const refused = signedOut();
        if (refused) return textResult(refused);
        // The account may have been removed or signed in anew during the wait, here or in another
        // container: the client from before it would connect again, with nobody to close it.
        if (
          sessions.getAccountAttachmentId(userId, sourceAccountId) !== (sourceAttachmentId ?? null) ||
          sessions.getSession(userId, sourceAccountId) !== telegram
        ) {
          return textResult(
            "The Telegram account changed while its status was being checked. Check telegram-accounts-current, then try again.",
          );
        }
      }
      // `skipRequireConnection` means the registry hands us the `undefined`
      // placeholder when no session is in the pool (see tool-registry.ts).
      // Reporting that state IS this tool's job, so answer instead of throwing.
      if (!telegram) return textResult("Not connected. No active Telegram session — please reconnect.");
      if (await telegram.ensureConnected()) {
        const me = await telegram.getMe();
        return textResult(
          signedOut() ?? `Connected as ${me.firstName ?? ""} (@${me.username ?? "unknown"}, id: ${me.id})`,
        );
      }
      // Only a secondary account: the primary one is cleaned up by the next connect (cloud#42).
      if (userId && sourceAccountId && isAuthErrorMessage(telegram.lastError)) {
        sessions?.reportDeadSession(userId, telegram);
      }
      const reason = telegram.lastError ? ` Reason: ${telegram.lastError}` : "";
      return textResult(signedOut() ?? `Not connected.${reason}`);
    },
  },

  {
    name: "telegram-list-chats",
    description:
      "List Telegram chats. With minDate or maxDate lists only the chats that had messages in that period, sent or received, archived chats included, with the time of the last message of the period",
    inputSchema: {
      limit: z.number().default(20).describe("Number of chats to return"),
      offsetDate: z
        .number()
        .optional()
        .describe(
          "Unix timestamp offset for pagination. With minDate or maxDate pass only the value given by the previous answer",
        ),
      minDate: z.number().optional().describe("Unix timestamp: only chats with messages at or after this date"),
      maxDate: z.number().optional().describe("Unix timestamp: only chats with messages before this date"),
      filterType: z
        .enum(["private", "group", "channel", "contact_requests"])
        .optional()
        .describe("Filter by chat type. 'contact_requests' shows only private chats from non-contacts"),
    },
    annotations: READ_ONLY,
    preValidate: (args) => {
      const problem = periodProblem(args);
      return problem ? errorResult(problem) : null;
    },
    handler: async ({ limit, filterType, ...dates }, deps) => {
      const period = periodOf(dates);
      if (period) return answerPeriod({ ...period, limit, filterType }, deps);
      const dialogs = await deps.telegram.getDialogs(limit, dates.offsetDate, filterType);
      const text = dialogs.map(renderDialog).join("\n");
      return textResult(sanitize(text) || "No chats");
    },
  },

  {
    name: "telegram-read-messages",
    description: "Read recent messages from a Telegram chat",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      limit: z.number().default(10).describe("Number of messages to return"),
      offsetId: z.number().optional().describe("Message ID to start from (for pagination)"),
      minDate: z.number().optional().describe("Unix timestamp: only messages after this date"),
      maxDate: z.number().optional().describe("Unix timestamp: only messages before this date"),
    },
    annotations: READ_OPEN,
    handler: async ({ chatId, limit, offsetId, minDate, maxDate }, { telegram }) => {
      const messages = await telegram.getMessages(chatId, capMessageLimit(limit), offsetId, minDate, maxDate);
      const text = messages.map(renderMessage).join("\n\n");
      const note = messageCapNote(limit, messages.length, `offsetId ${messages.at(-1)?.id}`);
      return textResult(sanitize(text) + note || "No messages");
    },
  },

  {
    name: "telegram-search-chats",
    description: "Search for Telegram chats/users/channels by name or username",
    inputSchema: {
      query: z.string().describe("Search query (name or username)"),
      limit: z.number().default(10).describe("Max results"),
    },
    annotations: READ_OPEN,
    handler: async ({ query, limit }, { telegram }) => {
      const results = await telegram.searchChats(query, limit);
      const text = results
        .map(
          (c) =>
            `${c.type === "group" ? "G" : c.type === "channel" ? "C" : "P"} ${oneLine(c.name)}${c.username ? ` (@${c.username})` : ""} (${c.id})${c.membersCount ? ` [${c.membersCount} members]` : ""}${c.description ? ` — ${oneLine(c.description.split(/[\n\r\u0085\u2028\u2029]/)[0] ?? "").slice(0, 100)}` : ""}`,
        )
        .join("\n");
      return textResult(sanitize(text) || "No results");
    },
  },

  {
    name: "telegram-search-global",
    description:
      "Search messages by text across all chats of this account: private chats, groups, channels and Saved Messages",
    inputSchema: {
      query: z.string().describe("Search text"),
      limit: z.number().default(20).describe("Max results"),
      minDate: z.number().optional().describe("Unix timestamp: only messages after this date"),
      maxDate: z.number().optional().describe("Unix timestamp: only messages before this date"),
    },
    annotations: READ_OPEN,
    handler: async ({ query, limit, minDate, maxDate }, { telegram }) => {
      const messages = await telegram.searchGlobal(query, capMessageLimit(limit), minDate, maxDate);
      const text = messages
        .map(
          (m) =>
            `[#${m.id}] [${m.date}] [${m.chat.type === "channel" ? "C" : m.chat.type === "group" ? "G" : "P"} ${oneLine(m.chat.name)}${m.chat.username ? ` @${m.chat.username}` : ""}] ${oneLine(m.sender)}: ${messageText(m.text)}${formatMediaSuffix(m.media)}${formatReactions(m.reactions)}`,
        )
        .join("\n\n");
      const note = messageCapNote(limit, messages.length, nextSearchPage(messages, maxDate, GLOBAL_REPEATS));
      return textResult(sanitize(text) + note || "No messages found");
    },
  },

  {
    name: "telegram-search-messages",
    description: "Search messages in a Telegram chat by text",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      query: z.string().describe("Search text"),
      limit: z.number().default(20).describe("Max results"),
      minDate: z.number().optional().describe("Unix timestamp: only messages after this date"),
      maxDate: z.number().optional().describe("Unix timestamp: only messages before this date"),
    },
    annotations: READ_OPEN,
    handler: async ({ chatId, query, limit, minDate, maxDate }, { telegram }) => {
      const messages = await telegram.searchMessages(chatId, query, capMessageLimit(limit), minDate, maxDate);
      const text = messages.map(renderMessage).join("\n\n");
      const note = messageCapNote(limit, messages.length, nextSearchPage(messages, maxDate));
      return textResult(sanitize(text) + note || "No messages found");
    },
  },

  {
    name: "telegram-get-unread",
    description: "Get unread Telegram chats",
    inputSchema: {
      limit: z.number().default(20).describe("Number of unread chats to return"),
    },
    annotations: READ_ONLY,
    handler: async ({ limit }, { telegram }) => {
      const dialogs = await telegram.getUnreadDialogs(limit);
      const text = dialogs
        .map((d) => {
          const prefix = d.type === "group" ? "G" : d.type === "channel" ? "C" : "P";
          const botTag = d.isBot ? " [bot]" : "";
          const contactTag = d.type === "private" && d.isContact === false ? " [not in contacts]" : "";
          const forumTag = d.forum ? " [forum]" : "";
          let line = `${prefix} ${oneLine(d.name)} (${d.id})${botTag}${contactTag}${forumTag} [${d.unreadCount} unread]`;
          if (d.topics) {
            for (const t of d.topics) {
              line += `\n  # ${oneLine(t.title)} [${t.unreadCount} unread]`;
            }
          }
          return line;
        })
        .join("\n");
      return textResult(sanitize(text) || "No unread chats");
    },
  },

  {
    name: "telegram-get-chat-members",
    description: "Get members/participants of a Telegram group or channel",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      limit: z.number().default(50).describe("Max number of members to return"),
    },
    annotations: READ_OPEN,
    handler: async ({ chatId, limit }, { telegram }) => {
      const members = await telegram.getChatMembers(chatId, limit);
      const text = members
        .map((m) => `${oneLine(m.name)}${m.username ? ` (@${m.username})` : ""} [${m.id}]`)
        .join("\n");
      return textResult(sanitize(text) || "No members found (may require joining the group)");
    },
  },

  {
    name: "telegram-get-contacts",
    description: "Get your Telegram contacts list",
    inputSchema: {
      limit: z.number().default(50).describe("Max number of contacts to return"),
    },
    annotations: READ_ONLY,
    handler: async ({ limit }, { telegram }) => {
      const contacts = await telegram.getContacts(limit);
      const text = contacts
        .map(
          (c) =>
            `${oneLine(c.name)}${c.username ? ` (@${c.username})` : ""}${c.phone ? ` [+${c.phone}]` : ""} (${c.id})`,
        )
        .join("\n");
      return textResult(sanitize(text) || "No contacts");
    },
  },

  {
    name: "telegram-get-chat-info",
    description: "Get detailed info about a Telegram chat",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
    },
    annotations: READ_OPEN,
    handler: async ({ chatId }, { telegram }) => {
      const info = await telegram.getChatInfo(chatId);
      const lines = [
        `Name: ${oneLine(info.name)}`,
        `ID: ${info.id}`,
        `Type: ${info.type}`,
        ...(info.username ? [`Username: @${info.username}`] : []),
        ...(info.description ? [`Description: ${messageText(info.description)}`] : []),
        ...(info.membersCount != null ? [`Members: ${info.membersCount}`] : []),
        ...(info.forum ? ["Forum: yes"] : []),
        ...(info.isBot != null ? [`Bot: ${info.isBot ? "yes" : "no"}`] : []),
        ...(info.isContact != null ? [`In contacts: ${info.isContact ? "yes" : "no"}`] : []),
        ...missingChatDetails(info),
      ];
      return textResult(lines.join("\n"));
    },
  },

  {
    name: "telegram-get-contact-requests",
    description:
      "Get incoming messages from non-contacts (contact requests). Shows who messaged you without being in your contacts, with message preview",
    inputSchema: {
      limit: z.number().default(20).describe("Number of contact requests to return"),
    },
    annotations: READ_ONLY,
    handler: async ({ limit }, { telegram }) => {
      const requests = await telegram.getContactRequests(limit);
      if (requests.length === 0) return textResult("No contact requests");
      const text = requests
        .map((r) => {
          const tag = r.isBot ? "[bot]" : "[user]";
          const username = r.username ? ` @${r.username}` : "";
          const unread = r.unreadCount > 0 ? ` [${r.unreadCount} unread]` : "";
          // The message of a stranger: on one line, or it could fake another request.
          const preview = r.lastMessage ? `\n  > ${oneLine(r.lastMessage).slice(0, 100)}` : "";
          return `${tag} ${oneLine(r.name)}${username} (${r.id})${unread}${preview}`;
        })
        .join("\n");
      return textResult(sanitize(text));
    },
  },

  {
    name: "telegram-download-media",
    description:
      "Get a file from a Telegram message to save or pass on; to only look at a picture, telegram-view-media is enough. Images default to a small inline thumbnail; full:true returns the full image inline (up to ~950 KB). " +
      "file:true returns a download ticket instead of bytes: downloadId, fileName, safeFileName, mimeType, size, url, oneTimeUrl, linkExpiresAt (5 minutes), expiresAt (15 minutes) and chunkBytes, for files up to 4000 MiB, the largest file Telegram stores. " +
      "fileName is the name from the chat, chosen by whoever sent the file: show it to the user, but never put it into a shell command or path; use safeFileName for that: always tg-<messageId>-<name>-tg.<ext> in letters, digits, '_', '-' and one '.', so it is never a dotfile, an option, a special file such as AGENTS.md or a test file a runner would pick up. " +
      "url needs the user's browser sign-in or this connection's OAuth Bearer token; oneTimeUrl works once without sign-in within 5 minutes, so fetch it right away into a folder of its own, e.g. curl -fsS --create-dirs -o 'telegram-downloads/<safeFileName>' '<oneTimeUrl>'. " +
      "The server reads the file from Telegram while it is downloaded and keeps no copy, so there is no hash: check the received byte count against size. " +
      "To pull bytes through MCP instead, repeat the call with the same chatId/messageId plus downloadId and offset (0, then nextOffset; multiples of 65536): each response has up to 64 KiB of base64, nextOffset and eof; keep chunks out of the conversation. " +
      "Asking again for the same message while its ticket is live returns the same downloadId with a fresh oneTimeUrl. " +
      "Fetch media one call at a time; extra calls wait in a queue. Errors start with a code, e.g. [DOWNLOAD_BUSY retryable retryAfterMs=3000] or [MEDIA_NOT_DOWNLOADABLE].",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      messageId: z.number().int().positive().describe("Message ID containing media"),
      file: z
        .boolean()
        .optional()
        .describe(
          "Return a download ticket for the ORIGINAL file (no bytes in the response) instead of an inline image/thumbnail. Up to 4000 MiB.",
        ),
      downloadId: z
        .string()
        .regex(/^dl_[a-f0-9]{32}$/)
        .optional()
        .describe(
          "downloadId from an earlier file:true call. Reads one 64 KiB chunk of that file from Telegram. Keep the original chatId/messageId.",
        ),
      offset: z
        .number()
        .int()
        .nonnegative()
        .max(DOWNLOAD_LIMITS.fileBytes)
        .optional()
        .describe(
          "Byte offset when reading downloadId: 0, then nextOffset, until eof. Must be a multiple of 65536. Repeating an offset returns the same bytes.",
        ),
      full: z
        .boolean()
        .optional()
        .describe(
          "Fetch the full-resolution image instead of a thumbnail. Default false. A full image can be hundreds of KB of base64 in the response — only set true when the thumbnail is not enough (e.g. reading fine text/details).",
        ),
    },
    annotations: OUTBOUND_WRITE,
    skipConnectionFor: ({ downloadId }) => downloadId !== undefined,
    onError: mediaToolOnError("telegram-download-media"),
    handler: async ({ chatId, messageId, full, file, downloadId, offset }, deps) => {
      const { downloads, userId, sessions, baseUrl } = deps;
      if (!downloads || !userId || !sessions || !baseUrl)
        throw new MediaError("SERVER_MISCONFIGURED", "Private downloads are unavailable on this server.");
      if (downloadId !== undefined) {
        const ticket = downloads.get(userId, downloadId);
        if (!ticket || ticket.metadata.chatId !== chatId || ticket.metadata.messageId !== messageId)
          throw new MediaError(
            "DOWNLOAD_NOT_FOUND",
            "Download unknown, expired (15 min) or not yours. Call again with file:true for a new ticket.",
          );
        const at = offset ?? 0;
        const size = ticket.metadata.size;
        if (at % DOWNLOAD_CHUNK_BYTES !== 0 || at > size)
          throw new MediaError(
            "INVALID_RANGE",
            `offset must be a multiple of ${DOWNLOAD_CHUNK_BYTES} and at most the file size (${size}).`,
          );
        // Lookup and read share one deadline, so a hung Telegram call can't pin the queue slot.
        let client: TelegramService | undefined;
        const bytes = await previewQueue.runWithDeadline(
          userId,
          async (signal) => {
            client = await telegramForAccount(
              sessions,
              userId,
              ticket.accountId,
              ticket.canRead,
              appConfig.telegramConnectTimeoutMs,
            );
            signal.throwIfAborted();
            const accountClient = client;
            // The ticket's account may not be the caller's active one: attribute a
            // revocation to the client that raised it, never to the active session.
            return onAccount(sessions, userId, accountClient, async () => {
              const reader = await openTicketMedia(accountClient, ticket);
              return reader.readRange(at, DOWNLOAD_CHUNK_BYTES, signal);
            });
          },
          mediaTimeouts.stepMs,
          "DOWNLOAD_FAILED",
          () => markWedged(sessions, userId, client),
        );
        // The account may have been detached or replaced while the chunk was read.
        if (!ticket.canRead())
          throw new MediaError(
            "ACCOUNT_UNAVAILABLE",
            "Source account is no longer available. Reconnect and try again.",
          );
        if (bytes.length !== Math.min(DOWNLOAD_CHUNK_BYTES, size - at))
          throw new MediaError("DOWNLOAD_FAILED", "Telegram returned a short read. Retry the same offset.", 3000);
        const end = at + bytes.length;
        const chunk = { downloadId, offset: at, nextOffset: end, eof: end >= size, base64: bytes.toString("base64") };
        return { content: [{ type: "text", text: JSON.stringify(chunk) }], structuredContent: chunk };
      }
      if (offset !== undefined) throw new MediaError("INVALID_RANGE", "offset requires downloadId.");
      const { info, accountId, canRead, assertReadable, loadPreview } = await openMessageMedia(chatId, messageId, deps);
      const ticketResult = () => {
        if (info.size > DOWNLOAD_LIMITS.fileBytes)
          throw new MediaError(
            "MEDIA_TOO_LARGE",
            `The file is ${info.size} bytes, above the ${DOWNLOAD_LIMITS.fileBytes}-byte limit for downloads.`,
          );
        assertReadable();
        const { metadata, oneTimeToken } = downloads.issue(userId, { chatId, messageId, accountId, canRead }, info);
        const result = {
          ...metadata,
          url: `${baseUrl}/my/download/${metadata.downloadId}`,
          oneTimeUrl: `${baseUrl}/d/${oneTimeToken}`,
          chunkBytes: DOWNLOAD_CHUNK_BYTES,
        };
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result };
      };
      if (file) return ticketResult();

      // Inline previews never hold more than the inline cap and never touch the ticket store.
      const preview = await loadPreview(full ? "full" : "smallest");
      const infoMime = normalizeMimeType(info.mimeType);
      if (preview === "too-large" && infoMime.startsWith("image/")) {
        assertReadable(); // Even the size note must not come from an account detached meanwhile.
        return textResult(
          `Image too large for inline display (${kilobytes(info.size)} KB ${infoMime}, limit ~950 KB). Use file:true to get a download ticket instead of inline base64.`,
        );
      }
      // Anything that is not an image every client renders goes via a ticket.
      if (!preview || preview === "too-large") return ticketResult();
      assertReadable();
      const what = `(${kilobytes(preview.buffer.length)} KB ${preview.mimeType})`;
      return imageResult(
        preview,
        preview.isThumb
          ? `Thumbnail preview ${what}. Pass full:true for the full-resolution image if you need finer detail.`
          : `Full image ${what}.`,
      );
    },
  },

  {
    name: "telegram-view-media",
    description:
      "Look at a photo, sticker or the preview frame of a video in a Telegram message, or at a picture sent as a file without a type. " +
      "Returns the picture itself: a small preview by default, the full image with full:true (up to ~950 KB). " +
      "For other files says what the file is: name, type and size; for a file without a type shows its thumbnail, if there is one. " +
      "Changes nothing, creates no download link and does not mark the message as read.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      messageId: z.number().int().positive().describe("Message ID containing media"),
      full: z
        .boolean()
        .optional()
        .describe(
          "Return the full-resolution image instead of the small preview. Default false; set true only when the preview is not enough, e.g. to read fine text.",
        ),
    },
    annotations: READ_OPEN,
    onError: mediaToolOnError("telegram-view-media"),
    handler: async ({ chatId, messageId, full }, deps) => {
      const { info, assertReadable, loadPreview } = await openMessageMedia(chatId, messageId, deps);
      const mimeType = normalizeMimeType(info.mimeType);
      const isImage = isInlineImage(mimeType);
      const untyped = mimeType === UNKNOWN_TYPE;
      // Only an image has a full version to show; of a video or an animated sticker, just the preview.
      const size = full && (isImage || untyped) ? "full" : "preview";
      let unavailable = false;
      const preview =
        isImage || untyped || HAS_PICTURE.test(mimeType)
          ? await loadPreview(size).catch((e: unknown) => {
              // Looking inside an untyped file is a guess: without its bytes, still say what it is.
              if (!untyped || !NO_BYTES.has(classifyMediaError(e).code)) throw e;
              unavailable = true;
              return undefined;
            })
          : undefined;
      assertReadable();
      if (preview && preview !== "too-large") {
        const what = `(${kilobytes(preview.buffer.length)} KB ${preview.mimeType})`;
        if (!preview.isThumb) return imageResult(preview, `Full image ${what}.`);
        if (isImage)
          return imageResult(
            preview,
            `Preview ${what}. Pass full:true for the full-resolution image if you need finer detail.`,
          );
        if (!untyped) return imageResult(preview, `Preview ${what} of ${describeFile(info)}.`);
        // The thumbnail may belong to a document, so the full picture is only a possibility.
        return imageResult(
          preview,
          `Preview ${what} of a file${quotedName(preview.fileName)}. If the file itself is a JPEG, PNG, GIF or WebP picture of up to ~950 KB, full:true shows it whole.`,
        );
      }
      if (isImage)
        return textResult(
          `The image is too large to show (${kilobytes(info.size)} KB ${mimeType}, limit ~950 KB)${full ? "; try without full:true for the small preview" : ""}.`,
        );
      const notes = [`No picture to show. The message has ${describeFile(info)}.`];
      if (unavailable) notes.push("Its content could not be loaded.");
      if (untyped && preview === "too-large") {
        const over = info.size > MAX_INLINE_MEDIA;
        notes.push(
          over ? "It is over the ~950 KB limit, so its content was not checked." : "Loading it hit the ~950 KB limit.",
        );
        if (over && full) notes.push("Without full:true a small preview is shown if the file has one.");
      }
      return textResult(notes.join(" "));
    },
  },

  {
    name: "telegram-list-topics",
    description:
      "List forum topics in a Telegram group with Topics enabled. Shows topic names, unread counts, and status",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username of a group with Topics enabled"),
      limit: z.number().default(100).describe("Max topics to return"),
    },
    annotations: READ_OPEN,
    handler: async ({ chatId, limit }, { telegram }) => {
      const topics = await telegram.getForumTopics(chatId, limit);
      const text = topics
        .map((t) => {
          const flags = [
            t.pinned ? "pinned" : "",
            t.closed ? "closed" : "",
            t.unreadCount > 0 ? `${t.unreadCount} unread` : "",
          ]
            .filter(Boolean)
            .join(", ");
          return `# ${oneLine(t.title)} (id: ${t.id})${flags ? ` [${flags}]` : ""}`;
        })
        .join("\n");
      return textResult(sanitize(text) || NO_TOPICS_TEXT);
    },
  },

  {
    name: "telegram-read-topic-messages",
    description: "Read messages from a specific forum topic in a Telegram group",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      topicId: z.number().describe("Topic ID (get from telegram-list-topics)"),
      limit: z.number().default(20).describe("Number of messages to return"),
      offsetId: z.number().optional().describe("Message ID to start from (for pagination)"),
    },
    annotations: READ_OPEN,
    handler: async ({ chatId, topicId, limit, offsetId }, { telegram }) => {
      const messages = await telegram.getTopicMessages(chatId, topicId, capMessageLimit(limit), offsetId);
      const text = messages.map(renderMessage).join("\n\n");
      const note = messageCapNote(limit, messages.length, `offsetId ${messages.at(-1)?.id}`);
      return textResult(sanitize(text) + note || "No messages in topic");
    },
  },

  {
    name: "telegram-get-reactions",
    description: "Get detailed reaction info for a message: which reactions, counts, and who reacted (when visible)",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      messageId: z.number().describe("Message ID to get reactions for"),
    },
    annotations: READ_OPEN,
    handler: async ({ chatId, messageId }, { telegram }) => {
      const result = await telegram.getMessageReactions(chatId, messageId);
      if (result.reactions.length === 0) return textResult(`No reactions on message ${messageId}`);
      const lines = result.reactions.map((r) => {
        const usersStr = r.users.length > 0 ? `: ${r.users.map((u) => oneLine(u.name)).join(", ")}` : "";
        return `${r.emoji} × ${r.count}${usersStr}`;
      });
      lines.push(`\nTotal: ${result.total} reactions`);
      return textResult(lines.join("\n"));
    },
  },

  {
    name: "telegram-get-profile",
    description: "Get detailed profile info of a Telegram user including bio, birthday, business info and more",
    inputSchema: {
      userId: z.string().describe("User ID or username"),
    },
    annotations: READ_OPEN,
    handler: async ({ userId }, { telegram }) => {
      const profile = await telegram.getProfile(userId);
      const lines = [
        `Name: ${oneLine(profile.name)}`,
        `ID: ${profile.id}`,
        ...(profile.username ? [`Username: @${profile.username}`] : []),
        ...(profile.bio ? [`Bio: ${messageText(profile.bio)}`] : []),
        `Photo: ${profile.photo ? "yes" : "no"}`,
        ...(profile.premium ? ["Premium: yes"] : []),
        ...(profile.lastSeen ? [`Last seen: ${profile.lastSeen}`] : []),
        ...(profile.birthday ? [`Birthday: ${profile.birthday}`] : []),
        ...(profile.commonChatsCount ? [`Common chats: ${profile.commonChatsCount}`] : []),
        ...(profile.personalChannelId ? [`Personal channel ID: ${profile.personalChannelId}`] : []),
        ...(profile.businessLocation ? [`Business location: ${messageText(profile.businessLocation)}`] : []),
        ...(profile.businessWorkHours ? [`Business hours timezone: ${profile.businessWorkHours}`] : []),
      ];
      return textResult(lines.join("\n"));
    },
  },

  {
    name: "telegram-get-profile-photo",
    description: "Download profile photo of a Telegram user, group, or channel and return it inline",
    inputSchema: {
      entityId: z.string().describe("User/Chat/Channel ID or username"),
    },
    annotations: READ_OPEN,
    handler: async ({ entityId }, { telegram }) => {
      const result = await telegram.downloadProfilePhoto(entityId);
      if (!result || !("buffer" in result)) return textResult("No profile photo found");
      if (result.buffer.length > MAX_INLINE_MEDIA) {
        return textResult(
          `Profile photo too large for inline display (${(result.buffer.length / 1024).toFixed(0)} KB, limit ~950 KB).`,
        );
      }
      return {
        content: [
          { type: "image", data: result.buffer.toString("base64"), mimeType: result.mimeType },
          {
            type: "text",
            text: `Profile photo (${(result.buffer.length / 1024).toFixed(0)} KB, ${result.mimeType})`,
          },
        ],
      };
    },
  },

  {
    name: "telegram-get-chat-folders",
    description:
      "Get list of your Telegram chat folders (filters) with their names and chat counts. Pass folderId to see one folder in full: its type filters and the pinned, included and excluded chats with IDs",
    inputSchema: {
      folderId: z
        .number()
        .int()
        .min(2)
        .optional()
        .describe("Folder ID from the list; returns that folder's full setup including its chats"),
    },
    annotations: READ_ONLY,
    handler: async ({ folderId }, { telegram }) => {
      if (folderId !== undefined) return textResult(sanitize(formatChatFolder(await telegram.getChatFolder(folderId))));
      const folders = await telegram.getChatFolders();
      if (folders.length === 0) return textResult("No chat folders");
      const text = folders
        .map(
          (f) =>
            `[${f.id}] ${f.emoticon ? `${oneLine(f.emoticon)} ` : ""}${oneLine(f.title)} (${f.includeCount} chats, ${f.pinnedCount} pinned)`,
        )
        .join("\n");
      return textResult(sanitize(`${text}\n\nPass folderId to list the chats in a folder.`));
    },
  },

  {
    name: "telegram-get-invite-links",
    description:
      "Get list of invite links for a group or channel. By default returns links created by the current account",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      limit: z.number().default(20).describe("Max links to return"),
    },
    annotations: READ_ONLY,
    handler: async ({ chatId, limit }, { telegram }) => {
      const links = await telegram.getInviteLinks(chatId, limit);
      if (links.length === 0) return textResult("No invite links");
      const text = links
        .map(
          (l) =>
            `${l.link}${l.title ? ` (${oneLine(l.title)})` : ""} — ${l.usageCount} uses${l.expired ? " [EXPIRED]" : ""}${l.revoked ? " [REVOKED]" : ""}`,
        )
        .join("\n");
      return textResult(sanitize(text));
    },
  },

  {
    name: "telegram-get-message-link",
    description:
      "Get a t.me link to a specific message in a Telegram channel or supergroup. Private chats, basic groups, communities and the direct messages of a channel have no message links.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username (channel or supergroup)"),
      messageId: z.number().int().positive().describe("ID of the message to link to"),
      thread: z.boolean().default(false).describe("Link to the message thread instead of the message itself"),
    },
    annotations: READ_OPEN,
    handler: async ({ chatId, messageId, thread }, { telegram }) => {
      const result = await telegram.getMessageLink(chatId, messageId, thread);
      return textResult(sanitize(messageLinkText(result)));
    },
  },

  {
    name: "telegram-get-replies",
    description: "Read reply thread / comments under a Telegram message (channel comments, group thread replies).",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      messageId: z.number().describe("Top-level message ID whose replies you want"),
      limit: z.number().default(20).describe("Max replies to return"),
      offsetId: z.number().optional().describe("Reply ID to start from (for pagination): only older replies"),
    },
    annotations: READ_OPEN,
    handler: async ({ chatId, messageId, limit, offsetId }, { telegram }) => {
      const replies = await telegram.getReplies(chatId, messageId, capMessageLimit(limit), offsetId);
      const text = replies.map(renderMessage).join("\n\n");
      const note = messageCapNote(limit, replies.length, `offsetId ${replies.at(-1)?.id}`);
      return textResult(sanitize(text) + note || (offsetId ? NO_OLDER_REPLIES_TEXT : NO_REPLIES_TEXT));
    },
  },

  {
    name: "telegram-get-discussion-message",
    description:
      "For a channel post with comments enabled, returns the linked discussion-group info (discussionGroupId, discussionMsgId, unreadCount, topMessage). The comment thread is addressed by (discussionGroupId, discussionMsgId), the pair telegram-get-replies takes.",
    inputSchema: {
      chatId: z.string().describe("Channel ID or @username that contains the post"),
      messageId: z.number().int().positive().describe("ID of the channel post to get discussion info for"),
    },
    annotations: READ_OPEN,
    handler: async ({ chatId, messageId }, { telegram }) => {
      const d = await telegram.getDiscussionMessage(chatId, messageId);
      if (!d) return textResult(NO_DISCUSSION_TEXT);
      const lines: string[] = [
        `Discussion group: ${d.discussionGroupId}`,
        `Discussion message id: ${d.discussionMsgId}`,
        `Unread comments: ${d.unreadCount}`,
      ];
      if (d.topMessage) {
        lines.push(`Top message [#${d.topMessage.id}] (${d.topMessage.date}): ${messageText(d.topMessage.text ?? "")}`);
      }
      return textResult(sanitize(lines.join("\n")));
    },
  },

  {
    name: "telegram-get-saved-dialogs",
    description:
      "List Saved Messages sub-dialogs — Telegram's per-sender grouping of messages forwarded to your Saved Messages.",
    inputSchema: {
      limit: z.number().int().positive().default(20).describe("Max saved dialogs to return"),
    },
    annotations: READ_ONLY,
    handler: async ({ limit }, { telegram }) => {
      const dialogs = await telegram.getSavedDialogs(limit);
      if (dialogs.length === 0) return textResult("No saved dialogs.");
      const text = dialogs.map((d) => `${oneLine(d.peerTitle)} (${d.peerId}) — last msg #${d.lastMsgId}`).join("\n");
      return textResult(sanitize(text));
    },
  },

  {
    name: "telegram-get-scheduled",
    description: "List scheduled (not yet sent) messages in a chat.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
    },
    annotations: READ_ONLY,
    handler: async ({ chatId }, { telegram }) => {
      const messages = await telegram.getScheduledMessages(chatId);
      if (messages.length === 0) return textResult("No scheduled messages.");
      const text = messages
        .map((m) => `[#${m.id}] [${m.date}] ${messageText(m.text)}${formatMediaSuffix(m.media)}`)
        .join("\n\n");
      return textResult(sanitize(text));
    },
  },

  {
    name: "telegram-get-drafts",
    description:
      "List all draft messages across chats (unsent text the user typed and left). Lines of a draft after the first are indented by two spaces, which are not part of the draft.",
    inputSchema: {},
    annotations: READ_ONLY,
    handler: async (_args, { telegram }) => {
      const drafts = await telegram.getAllDrafts();
      if (drafts.length === 0) return textResult("No drafts.");
      const text = drafts
        .map((d) => `${oneLine(d.chatTitle)} (${d.chatId}) [${d.date}]: ${messageText(d.text)}`)
        .join("\n");
      return textResult(sanitize(text));
    },
  },

  {
    name: "telegram-get-poll-results",
    description:
      "Get current results of a poll message: counts, percentages, your chosen options (✓), the right answer of a quiz (★) when it is known, and the ID of each option. Counts that Telegram hides until you vote or until the poll closes are left out, not shown as zeros.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      messageId: z.number().int().positive().describe("Message ID of the poll"),
    },
    annotations: READ_OPEN,
    handler: async ({ chatId, messageId }, { telegram }) => {
      const p = await telegram.getPollResults(chatId, messageId);
      // Counts the server withholds read 0, so they are not shown.
      const hidden = p.resultsHidden === true;
      const why =
        p.resultsHiddenReason === "until_closed"
          ? "hidden until the poll closes"
          : p.resultsHiddenReason === "until_voted"
            ? "hidden until you vote"
            : "unavailable";
      const header = `${oneLine(p.question)}${p.isQuiz ? " [quiz]" : ""}${p.isMulti ? " [multi]" : ""}${p.isClosed ? " [closed]" : ""} — ${p.totalVoters} voters${hidden ? ` (per-option results ${why})` : ""}`;
      const opts = p.options
        .map((o) => {
          const tags = [o.chosen ? "✓" : "", o.correct ? "★" : ""].filter(Boolean).join("");
          const counts = hidden ? "" : ` — ${o.votes} (${o.percent}%)`;
          // The text is not ours, so it is quoted: it could hold an ID or a mark of its own.
          return `  [${o.index}] (id ${o.id}) ${tags && `${tags} `}${JSON.stringify(oneLine(o.text))}${counts}`;
        })
        .join("\n");
      return textResult(sanitize(`${header}\n${opts}`));
    },
  },

  {
    name: "telegram-get-poll-voters",
    description: "List users who voted in a poll and what they chose (public polls only, paginated).",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      messageId: z.number().int().positive().describe("Message ID of the poll"),
      optionIndex: z
        .number()
        .int()
        .min(0)
        .max(MAX_POLL_OPTIONS - 1)
        .optional()
        .describe("Zero-based option index to filter by. Omit both filters to get all voters"),
      optionId: pollOptionIdField
        .optional()
        .describe(
          "ID of the option to filter by, from telegram-get-poll-results. When given, it decides instead of optionIndex.",
        ),
      limit: z.number().int().min(1).max(100).default(20).describe("Max voters to return"),
      offset: z.string().optional().describe("Pagination offset from previous call"),
    },
    annotations: READ_OPEN,
    handler: async ({ chatId, messageId, optionIndex, optionId, limit, offset }, { telegram }) => {
      const r = await telegram.getPollVoters(chatId, messageId, { optionIndex, optionId, limit, offset });
      if (r.voters.length === 0) return textResult("No voters yet.");
      const lines: string[] = [
        `${r.total} total voters${r.nextOffset ? ` (more available; nextOffset=${r.nextOffset})` : ""}`,
      ];
      for (const v of r.voters) {
        const id = v.username ? `@${v.username}` : v.peerId;
        const chosen = v.options.map((id, i) => `(id ${id}) ${JSON.stringify(oneLine(v.optionLabels[i] ?? id))}`);
        const opts = chosen.length ? ` → ${chosen.join(", ")}` : "";
        lines.push(`${oneLine(v.name ?? id)} (${v.peerId})${opts} at ${v.date}`);
      }
      return textResult(sanitize(lines.join("\n")));
    },
  },

  {
    name: "telegram-get-recent-reactions",
    description: "List the user's most recently used reaction emojis.",
    inputSchema: {
      limit: z.number().default(20).describe("Max reactions to return"),
    },
    annotations: READ_ONLY,
    handler: async ({ limit }, { telegram }) => {
      const reactions = await telegram.getRecentReactions(limit);
      if (reactions.length === 0) return textResult("No recent reactions.");
      return textResult(sanitize(reactions.map((r) => r.emoji).join(" ")));
    },
  },

  {
    name: "telegram-get-top-reactions",
    description: "List globally popular reaction emojis (Telegram-curated trending).",
    inputSchema: {
      limit: z.number().default(20).describe("Max reactions to return"),
    },
    annotations: READ_ONLY,
    handler: async ({ limit }, { telegram }) => {
      const reactions = await telegram.getTopReactions(limit);
      if (reactions.length === 0) return textResult("No top reactions.");
      return textResult(sanitize(reactions.map((r) => r.emoji).join(" ")));
    },
  },

  {
    name: "telegram-get-message-buttons",
    description:
      "Read the inline keyboard / reply markup buttons attached to a message. Returns each button's row, column, type, label, and target (data, url, switch query, etc.). A target in double quotes is a JSON string: use it decoded.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      messageId: z.number().describe("Message ID"),
    },
    annotations: READ_OPEN,
    handler: async ({ chatId, messageId }, { telegram }) => {
      const r = await telegram.getMessageButtons(chatId, messageId);
      if (r.buttons.length === 0) return textResult(`No buttons (markup: ${r.markupType}).`);
      const lines = [`Markup: ${r.markupType}`];
      for (const b of r.buttons) {
        const target = b.url
          ? ` url=${exactValue(b.url)}`
          : b.data
            ? ` data=${exactValue(b.data)}`
            : b.switchQuery
              ? ` switch=${exactValue(b.switchQuery)}`
              : "";
        lines.push(`  [${b.row}.${b.col}] ${b.type}: ${oneLine(b.label)}${target}`);
      }
      return textResult(sanitize(lines.join("\n")));
    },
  },

  {
    name: "telegram-get-message-read-participants",
    description:
      "List who has read a message in a small group (≤100 members, ≤7 days old). Returns readers with userId and readAt timestamp. Does NOT work for channels or groups over 100 members (CHAT_TOO_BIG error).",
    inputSchema: {
      chatId: z.string().describe("Group chat ID or @username"),
      messageId: z.number().int().positive().describe("ID of the message to check read status for"),
    },
    annotations: READ_ONLY,
    handler: async ({ chatId, messageId }, { telegram }) => {
      const r = await telegram.getMessageReadParticipants(chatId, messageId);
      if (r.count === 0) return textResult("No readers recorded.");
      const lines = [`${r.count} reader(s) for message #${r.messageId}:`];
      for (const reader of r.readers) lines.push(`  ${reader.userId} at ${reader.readAt}`);
      return textResult(sanitize(lines.join("\n")));
    },
  },

  {
    name: "telegram-get-web-preview",
    description:
      "Fetch Telegram's link preview metadata (title, description, site name) for a URL — same data shown when pasting a link into a chat.",
    inputSchema: {
      url: z
        .string()
        .url()
        .refine(
          (u) => {
            try {
              const p = new URL(u);
              if (p.protocol !== "http:" && p.protocol !== "https:") return false;
              const host = p.hostname
                .toLowerCase()
                .replace(/^\[|\]$/g, "")
                .replace(/\.$/, "");
              if (
                host === "localhost" ||
                host.endsWith(".localhost") ||
                /^0\./.test(host) ||
                /^127\./.test(host) ||
                host === "::1" ||
                host === "::" ||
                /^169\.254\./.test(host) ||
                /^10\./.test(host) ||
                /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
                /^192\.168\./.test(host)
              ) {
                return false;
              }
              return true;
            } catch {
              return false;
            }
          },
          { message: "URL must be public http(s); loopback / private / link-local addresses are not allowed" },
        )
        .describe("Public http(s) URL to preview"),
    },
    annotations: READ_OPEN,
    handler: async ({ url }, { telegram }) => {
      const p = await telegram.getWebPreview(url);
      if (!p) return textResult("No preview available.");
      const lines = [`Type: ${p.type}`];
      if (p.url) lines.push(`URL: ${p.url}`);
      if (p.siteName) lines.push(`Site: ${oneLine(p.siteName)}`);
      if (p.title) lines.push(`Title: ${oneLine(p.title)}`);
      if (p.description) lines.push(`Description: ${messageText(p.description)}`);
      return textResult(sanitize(lines.join("\n")));
    },
  },

  {
    name: "telegram-get-outbox-read-date",
    description:
      "Get when the recipient read your outgoing message in a private chat. Returns 'Not read yet' if unread. Errors if the recipient disabled read receipts (USER_PRIVACY_RESTRICTED).",
    inputSchema: {
      chatId: z.string().describe("Private chat ID or @username of the recipient"),
      messageId: z.number().int().positive().describe("ID of your outgoing message"),
    },
    annotations: READ_ONLY,
    handler: async ({ chatId, messageId }, { telegram }) => {
      const r = await telegram.getOutboxReadDate(chatId, messageId);
      return textResult(r.readAt ? `Read at ${r.readAt}` : "Not read yet.");
    },
  },

  {
    name: "telegram-get-my-role",
    description:
      "Get the current user's role in a chat. Returns one of: creator, admin, member, banned, left or not a member (channels/supergroups), user (private chats), or unknown for unsupported entity types.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
    },
    annotations: READ_OPEN,
    handler: async ({ chatId }, { telegram }) => {
      const r = await telegram.getMyRole(chatId);
      return textResult(sanitize(`${r.role} in ${oneLine(r.chatName)} (${r.chatId})`));
    },
  },

  {
    name: "telegram-get-fact-check",
    description:
      "Get fact-check annotations on channel messages. Fact-checks are added by independent fact-checkers in supported countries. Most messages will show no fact-check.",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username (channel)"),
      messageIds: z
        .array(z.number().int().positive())
        .min(1)
        .max(100)
        .describe("Message IDs to get fact-checks for (1-100)"),
    },
    annotations: READ_OPEN,
    handler: async ({ chatId, messageIds }, { telegram }) => {
      const r = await telegram.getFactCheck(chatId, messageIds);
      if (r.length === 0) return textResult("No fact-check data.");
      const lines = r.map((f) => {
        const country = f.country ? ` [${f.country}]` : "";
        const text = f.text ? `: ${messageText(f.text, "      ")}` : f.needCheck ? " (needs check)" : " (none)";
        return `  #${f.messageId}${country}${text}`;
      });
      return textResult(sanitize(lines.join("\n")));
    },
  },

  {
    name: "telegram-get-groups-for-discussion",
    description:
      "List groups that can be linked as a discussion group to a channel you admin. Helper for channel admins setting up comment threads.",
    inputSchema: {},
    annotations: READ_ONLY,
    handler: async (_args, { telegram }) => {
      const r = await telegram.getGroupsForDiscussion();
      if (r.groups.length === 0) return textResult("No eligible groups.");
      const lines = r.groups.map((g) => {
        const u = g.username ? ` @${g.username}` : "";
        const c = g.participantsCount !== undefined ? ` [${g.participantsCount} members]` : "";
        return `  ${oneLine(g.title)} (${g.id})${u}${c}`;
      });
      return textResult(sanitize(lines.join("\n")));
    },
  },

  {
    name: "telegram-get-paid-reaction-privacy",
    description: "Get your current default paid reaction privacy setting (anonymous vs show name).",
    inputSchema: {},
    annotations: READ_ONLY,
    handler: async (_args, { telegram }) => {
      const r = (await telegram.getPaidReactionPrivacy()) as { private: boolean; sendAs?: string };
      const mode = r.private ? "anonymous" : r.sendAs ? `show name (as peer ${r.sendAs})` : "show name";
      return textResult(`Default paid reaction privacy: ${mode}`);
    },
  },

  {
    name: "telegram-get-transcription",
    description:
      "Poll for an updated voice/video-note transcription result. Calls the same endpoint as telegram-transcribe-audio, so it starts the transcription if none exists yet and may use up the Premium trial. Telegram guarantees idempotency (returns the same transcriptionId with updated text once processing completes).",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username"),
      messageId: z.number().int().positive().describe("Message ID of the voice or video note"),
    },
    annotations: OUTBOUND_WRITE,
    handler: async ({ chatId, messageId }, { telegram }) => {
      const r = await telegram.transcribeAudio(chatId, messageId);
      if (!r) return textResult(NOT_A_VOICE_TEXT);
      const trial = r.trialRemainsNum !== undefined ? `\nTrial remaining: ${r.trialRemainsNum}` : "";
      if (r.pending) {
        return textResult(`Transcription pending for #${messageId}\nTranscriptionId: ${r.transcriptionId}${trial}`);
      }
      return textResult(
        sanitize(
          `Transcription for #${messageId}:\nTranscriptionId: ${r.transcriptionId}\nStatus: complete${trial}\n\n${messageText(r.text)}`,
        ),
      );
    },
  },

  {
    name: "telegram-get-suggested-folders",
    description:
      "Get Telegram's suggested chat folders based on your chat list (e.g. 'Unread', 'Personal', 'Work'). Returns folder templates only; nothing is created.",
    inputSchema: {},
    annotations: READ_ONLY,
    handler: async (_args, { telegram }) => {
      const folders = await telegram.getSuggestedFolders();
      if (folders.length === 0) return textResult("No suggested folders.");
      const text = folders.map((f) => `${oneLine(f.emoticon ?? "")} ${oneLine(f.title)}`.trim()).join("\n");
      return textResult(sanitize(text));
    },
  },
];
