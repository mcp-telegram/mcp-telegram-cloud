import { z } from "zod";
import { config as appConfig } from "../config.js";
import { withDeadline } from "../deadline.js";
import type { ToolDefinition } from "../tool-registry.js";
import {
  businessOnlyOnError,
  CONFIRMED_WRITE_LOCAL,
  CONFIRMED_WRITE_PUBLIC,
  DESTRUCTIVE_LOCAL,
  DESTRUCTIVE_PUBLIC,
  errorResult,
  LOCAL_WRITE,
  messageText,
  OUTBOUND_WRITE,
  oneLine,
  premiumOnlyOnError,
  READ_ONLY,
  READ_OPEN,
  safeOpt,
  sanitize,
  textResult,
} from "./helpers.js";

// add-contact: проверка и запись в одной очереди на аккаунт. Ключ - пользователь и аккаунт,
// а не объект клиента: после таймаута реестр пересоздаёт клиент, а защита должна остаться.
const addContactQueues = new Map<unknown, Promise<unknown>>();
// Пользователи, чей AddContact ушёл и ещё не завершился (в том числе после таймаута), со сроком
// отметки: повторное добавление ждёт результата, иначе поздняя запись переименует контакт
const addContactInFlight = new Map<unknown, Map<string, number>>();
/** Сроки add-contact; тесты уменьшают их. `callBudgetMs` - бюджет, которым реестр ограничивает
 * обработчик (add-contact не из медленных инструментов): ни один шаг не выходит за его конец. */
export const ADD_CONTACT_DEADLINES = {
  lookupMs: 30_000,
  writeMs: 60_000,
  callBudgetMs: appConfig.toolTimeoutMs,
  inFlightMs: 10 * 60_000,
};
/** Запас до конца бюджета вызова: шаг, который начнётся позже, уже не успеет ответить. */
const CALL_BUDGET_MARGIN_MS = 1_000;

/** Срок шага: свой или остаток бюджета вызова, если он меньше; null - времени не осталось. */
function stepBudget(stepMs: number, deadlineAt: number): number | null {
  const left = deadlineAt - Date.now();
  if (left <= 0) return null;
  return Math.min(stepMs, left);
}

/** Для тестов: сколько отметок «запись в процессе» хранится у аккаунта. */
export function addContactPendingCount(userId: string, sourceAccountId: number): number {
  return addContactInFlight.get(`${userId}:${sourceAccountId}`)?.size ?? 0;
}

function accountKey(deps: { telegram: object; userId?: string; sourceAccountId?: number }): unknown {
  return deps.userId !== undefined && deps.sourceAccountId !== undefined
    ? `${deps.userId}:${deps.sourceAccountId}`
    : deps.telegram;
}

function serializePerAccount<T>(key: unknown, task: () => Promise<T>): Promise<T> {
  const previous = addContactQueues.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(task);
  const tail = run.catch(() => undefined);
  addContactQueues.set(key, tail);
  // Очередь не копит записи по аккаунтам: последний в очереди убирает её за собой
  tail.then(() => {
    if (addContactQueues.get(key) === tail) addContactQueues.delete(key);
  });
  return run;
}

export const PROFILE_TOOLS: ToolDefinition[] = [
  {
    name: "telegram-add-contact",
    description:
      "Add a user to your contacts (address book) by username or user ID, under the name you choose. No phone number is needed or sent. If your phone number privacy is set to My Contacts, the new contact will be able to see your number. Refuses users who are already contacts: use telegram-rename-contact to change their name.",
    inputSchema: {
      userId: z.string().describe("User ID or username to add"),
      firstName: z.string().min(1).describe("First name to show for the contact"),
      lastName: z.string().optional().describe("Last name for the contact"),
    },
    annotations: LOCAL_WRITE,
    // Без номера телефона: по username/ID, как переименование и удаление контактов.
    // Существующий контакт Telegram молча переименовал бы - отказываем, инструмент только добавляет.
    requiresEnv: "MCP_TELEGRAM_ENABLE_CONTACT_EDITS",
    handler: async ({ userId, firstName, lastName }, deps) => {
      // Номер телефона GramJS ищет через полный список контактов, а поиск по номеру
      // облако не делает: только username или числовой ID
      if (/^\+/.test(userId.trim())) {
        return errorResult("Phone numbers are not supported here; pass the user's username or numeric user ID");
      }
      const { telegram } = deps;
      const key = accountKey(deps);
      // Абсолютный конец вызова: реестр считает бюджет от начала обработчика
      const budget = ADD_CONTACT_DEADLINES.callBudgetMs;
      const deadlineAt = budget > 0 ? Date.now() + budget - CALL_BUDGET_MARGIN_MS : Number.POSITIVE_INFINITY;
      const outOfTime = () =>
        errorResult("Ran out of time before adding the contact; nothing was changed. Try again in a minute");
      // Проверка и запись в одной очереди на аккаунт: два параллельных вызова
      // иначе оба пройдут проверку, и второй переименует только что добавленный контакт
      return serializePerAccount(key, async () => {
        // Вызов, чей бюджет кончился в очереди, уже снят по таймауту: в сеть не идём
        const lookupBudget = stepBudget(ADD_CONTACT_DEADLINES.lookupMs, deadlineAt);
        if (lookupBudget === null) return outOfTime();
        // Одна точечная свежая проверка пользователя (users.GetUsers в ядре): кеш getChatInfo
        // устаревает, а полный список контактов на каждое добавление ловит FLOOD_WAIT
        const status = await withDeadline("add-contact lookup", lookupBudget, () => telegram.getContactStatus(userId));
        if (status.kind === "other") return errorResult(sanitize(`${userId} is not a user`));
        if (status.kind === "bot") return errorResult(sanitize(`${userId} is a bot; bots cannot be added to contacts`));
        const inFlight = addContactInFlight.get(key) ?? new Map<string, number>();
        const pendingUntil = inFlight.get(status.id);
        if (pendingUntil !== undefined && pendingUntil > Date.now()) {
          return errorResult(
            sanitize(
              `A previous add of ${userId} has not finished yet and may still complete; check telegram-get-contacts before retrying`,
            ),
          );
        }
        if (status.isContact) {
          return errorResult(
            sanitize(`${userId} is already in your contacts; use telegram-rename-contact to change the name`),
          );
        }
        // Повторная проверка времени прямо перед записью: после конца бюджета не пишем
        const writeBudget = stepBudget(ADD_CONTACT_DEADLINES.writeMs, deadlineAt);
        if (writeBudget === null) return outOfTime();
        const sanFirst = sanitize(firstName);
        const sanLast = safeOpt(lastName);
        const mark = Date.now() + ADD_CONTACT_DEADLINES.inFlightMs;
        inFlight.set(status.id, mark);
        addContactInFlight.set(key, inFlight);
        // Пишем по проверенному ID, а не по исходной строке: username мог сменить владельца,
        // и кеш GramJS иначе отдал бы прежнего (проверили одного - переименовали другого)
        const write = telegram.addContact(status.id, sanFirst, sanLast);
        // Отметку снимаем, когда запрос действительно завершился, а не по таймауту;
        // запись, которая не завершится никогда, снимает таймер срока отметки
        const clear = () => {
          clearTimeout(expiry);
          if (inFlight.get(status.id) === mark) inFlight.delete(status.id);
          if (inFlight.size === 0 && addContactInFlight.get(key) === inFlight) addContactInFlight.delete(key);
        };
        const expiry = setTimeout(clear, ADD_CONTACT_DEADLINES.inFlightMs);
        expiry.unref?.();
        write.then(clear, clear);
        // Таймаут записи - в реестр как есть: он пометит клиент нездоровым и скажет,
        // что операция могла завершиться
        await withDeadline("add-contact write", writeBudget, () => write);
        return textResult(sanitize(`Contact added: ${sanFirst}${sanLast ? ` ${sanLast}` : ""} (${status.id})`));
      });
    },
  },

  {
    name: "telegram-rename-contact",
    description:
      "Rename a contact in your own address book only. Their public profile does not change and they are not notified. Works only for users already in your contacts.",
    inputSchema: {
      userId: z.string().describe("Contact's user ID or username"),
      firstName: z.string().min(1).describe("New first name to show for the contact"),
      lastName: z.string().optional().describe("New last name; omit to clear it"),
    },
    annotations: CONFIRMED_WRITE_LOCAL,
    // Opt-in flag so a directory review freeze can keep them off; the hosted image enables it (Dockerfile)
    requiresEnv: "MCP_TELEGRAM_ENABLE_CONTACT_EDITS",
    handler: async ({ userId, firstName, lastName }, { telegram }) => {
      const sanFirst = sanitize(firstName);
      const sanLast = safeOpt(lastName);
      const { id, previousName } = await telegram.renameContact(userId, sanFirst, sanLast);
      return textResult(
        sanitize(
          `Contact ${id} renamed: "${oneLine(previousName)}" -> "${[sanFirst, sanLast].filter(Boolean).join(" ")}"`,
        ),
      );
    },
  },

  {
    name: "telegram-delete-contact",
    description:
      "Remove users from your contacts (address book). Chats and message history stay, nobody is blocked. Users who are not contacts are skipped.",
    inputSchema: {
      userIds: z.array(z.string()).min(1).max(100).describe("User IDs or usernames to remove from contacts"),
    },
    annotations: DESTRUCTIVE_LOCAL,
    requiresEnv: "MCP_TELEGRAM_ENABLE_CONTACT_EDITS",
    handler: async ({ userIds }, { telegram }) => {
      const { deleted, notContacts } = await telegram.deleteContacts(userIds);
      const lines = [deleted.length > 0 ? `Removed from contacts: ${deleted.join(", ")}` : "No contacts removed"];
      if (notContacts.length > 0) lines.push(`Not in contacts, skipped: ${notContacts.join(", ")}`);
      return textResult(sanitize(lines.join("\n")));
    },
  },

  {
    name: "telegram-set-emoji-status",
    description:
      "Set your profile emoji status (custom animated emoji shown next to your name). Requires Telegram Premium. Pass documentId or collectibleId to set — omit both to clear the status. Available IDs are listed by telegram-list-emoji-statuses.",
    inputSchema: {
      documentId: z
        .string()
        .optional()
        .describe("Custom emoji document ID (stringified long). Omit to clear the status."),
      collectibleId: z
        .string()
        .optional()
        .describe(
          "Collectible emoji ID (stringified long) — for paid unique emoji. Exactly one of documentId/collectibleId may be set.",
        ),
      untilUnix: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Unix timestamp when status expires. Omit for permanent."),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    preValidate: ({ documentId, collectibleId }) => {
      if (documentId && collectibleId) return errorResult("Only one of documentId or collectibleId may be set");
      return null;
    },
    handler: async ({ documentId, collectibleId, untilUnix }, { telegram }) => {
      await telegram.setEmojiStatus({ documentId, collectibleId, untilUnix });
      if (!documentId && !collectibleId) return textResult("Emoji status cleared");
      const id = collectibleId ?? documentId;
      const until = untilUnix ? ` until ${new Date(untilUnix * 1000).toISOString()}` : "";
      return textResult(sanitize(`Emoji status set: ${id}${until}`));
    },
    onError: premiumOnlyOnError("Setting an emoji status requires Telegram Premium."),
  },

  {
    name: "telegram-clear-recent-emoji-statuses",
    description: "Clear your recently-used emoji status list (the 'recent' section in the emoji status picker).",
    inputSchema: {},
    annotations: DESTRUCTIVE_LOCAL,
    handler: async (_args, { telegram }) => {
      await telegram.clearRecentEmojiStatuses();
      return textResult("Recent emoji statuses cleared");
    },
  },

  {
    name: "telegram-list-emoji-statuses",
    description:
      "List default or recently-used emoji statuses available for your account. Each entry carries the documentId that telegram-set-emoji-status accepts.",
    inputSchema: {
      kind: z
        .enum(["default", "recent", "channel_default", "collectible"])
        .default("default")
        .describe(
          "Which list: default (popular set), recent (your recent usage), channel_default (for channels), collectible (paid unique)",
        ),
      limit: z.number().int().positive().max(200).default(50).describe("Max items to return"),
    },
    annotations: READ_ONLY,
    handler: async ({ kind, limit }, { telegram }) => {
      const items = await telegram.listEmojiStatuses(kind, limit);
      if (items.length === 0) return textResult(`[${kind}] (no statuses)`);
      const lines = items.map((s) => {
        const id = s.collectibleId ?? s.documentId ?? "empty";
        const until = s.until ? ` until=${s.until}` : " until=permanent";
        const title = s.title ? ` title="${oneLine(s.title)}"` : "";
        return `${s.kind} id=${id}${until}${title}`;
      });
      return textResult(sanitize(lines.join("\n")));
    },
  },

  {
    name: "telegram-get-saved-music",
    description:
      "List the songs pinned to a user's profile (users.GetSavedMusic) — the tracks behind the music row on a Telegram profile. Returns count plus tracks with title, performer, duration, fileName, mimeType and size; element 0 is the track shown on the profile. Defaults to your own profile. Supports pagination via offset/limit and returns nextOffset when more remain. Read-only.",
    inputSchema: {
      user: z
        .string()
        .optional()
        .describe("User to query — id, @username, or display name fragment. Defaults to yourself"),
      offset: z.number().int().min(0).optional().describe("Pagination offset (default 0)"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Max tracks to return per page (default 50, max 100)"),
    },
    annotations: READ_OPEN,
    handler: async ({ user, offset, limit }, { telegram }) => {
      const result = await telegram.getSavedMusic(safeOpt(user), { offset, limit });
      return textResult(JSON.stringify(result));
    },
  },

  {
    name: "telegram-set-profile-color",
    description:
      "Set your profile name color or profile background color. Requires Telegram Premium for colors above index 6 and for profile background patterns. Omit color to reset to default.",
    inputSchema: {
      forProfile: z
        .boolean()
        .default(false)
        .describe("true = profile page color + background pattern (Premium); false = name color in chat lists"),
      color: z
        .number()
        .int()
        .min(0)
        .max(20)
        .optional()
        .describe("Color index (0-6 free palette; 7+ Premium custom). Omit to reset to default."),
      backgroundEmojiId: z
        .string()
        .optional()
        .describe(
          "Custom emoji document ID (stringified long) for profile background pattern (Premium). Omit to remove.",
        ),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    handler: async ({ forProfile, color, backgroundEmojiId }, { telegram }) => {
      await telegram.setProfileColor({ forProfile, color, backgroundEmojiId });
      if (color === undefined && !backgroundEmojiId) return textResult("Profile color reset");
      return textResult(
        `Profile color updated: forProfile=${forProfile} color=${color ?? "default"} bg=${backgroundEmojiId ?? "none"}`,
      );
    },
    onError: premiumOnlyOnError(
      "Telegram refused: this change needs Telegram Premium. That covers colors above index 6, background patterns and resetting the color.",
    ),
  },

  {
    name: "telegram-set-birthday",
    description:
      "Set your birthday in your Telegram profile. Year is optional (omit to hide age). Pass clear=true to remove birthday. Requires day and month unless clearing.",
    inputSchema: {
      day: z.number().int().min(1).max(31).optional().describe("Day of month (1-31)"),
      month: z.number().int().min(1).max(12).optional().describe("Month (1-12)"),
      year: z.number().int().min(1900).max(2100).optional().describe("Year (optional — omit to hide age)"),
      clear: z.boolean().optional().describe("Pass true to remove birthday from profile"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    // Precise location, phone numbers or a birth date: off on the hosted service
    // (OpenAI plugin guidelines on restricted and sensitive data). Self-hosters opt in.
    requiresEnv: "MCP_TELEGRAM_ENABLE_PERSONAL_DATA",
    preValidate: ({ clear, day, month }) => {
      if (!clear && (!day || !month)) return errorResult("day and month are required when not clearing");
      return null;
    },
    handler: async ({ day, month, year, clear }, { telegram }) => {
      await telegram.setBirthday({ day, month, year, clear });
      if (clear) return textResult("Birthday cleared");
      const yearStr = year ? `/${year}` : "";
      return textResult(`Birthday set: ${day}/${month}${yearStr}`);
    },
  },

  {
    name: "telegram-set-personal-channel",
    description:
      "Set the channel displayed on your profile as 'Personal Channel'. Pass clear=true to remove. Pass channelId or @username of a channel you own or are subscribed to.",
    inputSchema: {
      channelId: z.string().optional().describe("Channel ID or @username to feature on profile"),
      clear: z.boolean().optional().describe("Pass true to remove personal channel from profile"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    preValidate: ({ channelId, clear }) => {
      if (!clear && !channelId) return errorResult("channelId is required when not clearing");
      if (clear && channelId) return errorResult("Cannot set channelId and clear=true simultaneously");
      return null;
    },
    handler: async ({ channelId, clear }, { telegram }) => {
      const title = await telegram.setPersonalChannel({ channelId, clear });
      if (clear) return textResult("Personal channel cleared");
      return textResult(sanitize(`Personal channel set to ${oneLine(title ?? channelId ?? "")}`));
    },
  },

  {
    name: "telegram-delete-profile-photo",
    description:
      "Delete one or more profile photos by their photo IDs. Photo IDs are the ones telegram-get-profile-photo returns. Returns which IDs were deleted and which were not found.",
    inputSchema: {
      photoIds: z
        .array(z.string().regex(/^\d{1,20}$/, "must be a numeric photo ID"))
        .min(1)
        .max(100)
        .describe("Array of photo IDs (stringified long) to delete from your profile photo history"),
    },
    annotations: DESTRUCTIVE_PUBLIC,
    handler: async ({ photoIds }, { telegram }) => {
      const { deleted, missing } = await telegram.deleteProfilePhotos(photoIds);
      const parts = [`Deleted ${deleted.length} profile photo(s): ${deleted.join(", ")}`];
      if (missing.length) parts.push(`Not found: ${missing.join(", ")}`);
      return textResult(parts.join(". "));
    },
  },

  {
    name: "telegram-update-profile",
    description:
      "Update your Telegram profile: first name, last name, bio, or username. The change is visible to everyone who can see your profile.",
    inputSchema: {
      firstName: z.string().optional().describe("New first name"),
      lastName: z.string().optional().describe("New last name"),
      bio: z.string().optional().describe("New bio/about text (max 70 chars, 300 for Premium)"),
      username: z.string().optional().describe("New username (without @)"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    handler: async ({ firstName, lastName, bio, username }, { telegram }) => {
      const updates: string[] = [];
      const sanFirst = safeOpt(firstName);
      const sanLast = safeOpt(lastName);
      const sanBio = safeOpt(bio);
      if (sanFirst !== undefined || sanLast !== undefined || sanBio !== undefined) {
        await telegram.updateProfile({ firstName: sanFirst, lastName: sanLast, bio: sanBio });
        if (sanFirst !== undefined) updates.push(`firstName: ${sanFirst}`);
        if (sanLast !== undefined) updates.push(`lastName: ${sanLast}`);
        if (sanBio !== undefined) updates.push(`bio: ${sanBio}`);
      }
      if (username !== undefined) {
        const normalizedUsername = username.replace(/^@/, "");
        await telegram.updateUsername(normalizedUsername);
        updates.push(`username: @${normalizedUsername}`);
      }
      return textResult(sanitize(updates.length ? `Profile updated: ${updates.join(", ")}` : "No changes specified"));
    },
  },

  {
    name: "telegram-set-privacy",
    description:
      "Configure privacy settings for your Telegram account. Controls who can see your phone number, last seen, profile photo, etc.",
    inputSchema: {
      setting: z
        .enum(["phone_number", "last_seen", "profile_photo", "forwards", "calls", "groups", "bio"])
        .describe("Privacy setting to change"),
      rule: z.enum(["everyone", "contacts", "nobody"]).describe("Who can see/access this"),
      allowUsers: z.array(z.string()).optional().describe("User IDs/usernames to always allow (exceptions)"),
      disallowUsers: z.array(z.string()).optional().describe("User IDs/usernames to always disallow (exceptions)"),
    },
    annotations: CONFIRMED_WRITE_LOCAL,
    handler: async ({ setting, rule, allowUsers, disallowUsers }, { telegram }) => {
      await telegram.setPrivacy(setting, rule, allowUsers, disallowUsers);
      return textResult(`Privacy: ${setting} set to "${rule}"`);
    },
  },

  {
    name: "telegram-get-global-privacy-settings",
    description:
      "Get your account-level global privacy settings: whether new non-contacts are auto-archived/muted, whether archived chats are kept unmuted, whether read receipts are hidden, and whether non-contacts must have Premium to message you.",
    inputSchema: {},
    annotations: READ_ONLY,
    handler: async (_args, { telegram }) => {
      const s = await telegram.getGlobalPrivacySettings();
      const lines = [
        `archiveAndMuteNewNoncontactPeers: ${s.archiveAndMuteNewNoncontactPeers}`,
        `keepArchivedUnmuted: ${s.keepArchivedUnmuted}`,
        `keepArchivedFolders: ${s.keepArchivedFolders}`,
        `hideReadMarks: ${s.hideReadMarks}`,
        `newNoncontactPeersRequirePremium: ${s.newNoncontactPeersRequirePremium}`,
      ];
      return textResult(lines.join("\n"));
    },
  },

  {
    name: "telegram-set-global-privacy-settings",
    description:
      "Update account-level global privacy settings. Only pass the fields you want to change — omitted fields keep their current values. hideReadMarks and newNoncontactPeersRequirePremium require Telegram Premium.",
    inputSchema: {
      archiveAndMuteNewNoncontactPeers: z
        .boolean()
        .optional()
        .describe("Auto-archive and mute messages from unknown users"),
      keepArchivedUnmuted: z.boolean().optional().describe("Keep archived chats unmuted when archiving"),
      keepArchivedFolders: z.boolean().optional().describe("Keep archived chats in their folders"),
      hideReadMarks: z
        .boolean()
        .optional()
        .describe("Hide read receipts — others cannot see when you read their messages (Premium)"),
      newNoncontactPeersRequirePremium: z
        .boolean()
        .optional()
        .describe("Only allow users with Telegram Premium to message you if they are not in your contacts (Premium)"),
    },
    annotations: CONFIRMED_WRITE_LOCAL,
    handler: async (
      {
        archiveAndMuteNewNoncontactPeers,
        keepArchivedUnmuted,
        keepArchivedFolders,
        hideReadMarks,
        newNoncontactPeersRequirePremium,
      },
      { telegram },
    ) => {
      await telegram.setGlobalPrivacySettings({
        archiveAndMuteNewNoncontactPeers,
        keepArchivedUnmuted,
        keepArchivedFolders,
        hideReadMarks,
        newNoncontactPeersRequirePremium,
      });
      const changed = Object.entries({
        archiveAndMuteNewNoncontactPeers,
        keepArchivedUnmuted,
        keepArchivedFolders,
        hideReadMarks,
        newNoncontactPeersRequirePremium,
      })
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ");
      return textResult(`Global privacy updated: ${changed || "no fields changed"}`);
    },
    onError: premiumOnlyOnError("hideReadMarks and newNoncontactPeersRequirePremium require Telegram Premium."),
  },

  {
    name: "telegram-toggle-paid-reaction-privacy",
    description: "Change leaderboard visibility of your paid reaction on a specific channel post (Layer 198 API).",
    inputSchema: {
      chatId: z.string().describe("Chat ID or username (channel)"),
      messageId: z.number().int().positive().describe("Message ID of the channel post"),
      private: z.boolean().describe("true = anonymous on leaderboard, false = show name"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    handler: async ({ chatId, messageId, private: privateFlag }, { telegram }) => {
      await telegram.togglePaidReactionPrivacy(chatId, messageId, privateFlag);
      return textResult(
        `Updated paid reaction privacy on message #${messageId} in ${chatId}: ${privateFlag ? "anonymous" : "show name"}`,
      );
    },
  },

  {
    name: "telegram-set-default-reaction",
    description: "Set the default emoji reaction used in quick-reaction menus across Telegram",
    inputSchema: {
      emoji: z.string().min(1).max(8).describe("Emoji character (e.g. 👍 ❤️ 🔥)"),
    },
    annotations: CONFIRMED_WRITE_LOCAL,
    handler: async ({ emoji }, { telegram }) => {
      await telegram.setDefaultReaction(emoji);
      return textResult(sanitize(`Default reaction set to ${emoji}`));
    },
  },

  {
    name: "telegram-get-business-chat-links",
    description:
      "List Telegram Business chat links configured for the account. Each entry includes the t.me/m/<slug> link, the prefilled message, optional title (admin-facing label), views count, and entityCount. Requires Telegram Business — returns empty list when none configured.",
    inputSchema: {},
    annotations: READ_ONLY,
    handler: async (_args, { telegram }) => {
      const r = await telegram.getBusinessChatLinks();
      if (r.count === 0) return textResult("No business chat links configured.");
      const lines = [`${r.count} link(s):`];
      for (const l of r.links) {
        const label = l.title ? ` (${oneLine(l.title)})` : "";
        lines.push(`  ${l.link}${label} — ${l.views} views: ${messageText(l.message.slice(0, 100), "      ")}`);
      }
      return textResult(sanitize(lines.join("\n")));
    },
  },

  {
    name: "telegram-resolve-business-chat-link",
    description:
      "Resolve a Telegram Business chat link by slug to see whose chat it opens and the pre-filled message. Telegram may count this as a view of the link, which its owner can see.",
    inputSchema: {
      slug: z.string().min(1).describe("Link slug to resolve (from t.me/m/<slug>)"),
    },
    annotations: OUTBOUND_WRITE,
    handler: async ({ slug }, { telegram }) => {
      const r = await telegram.resolveBusinessChatLink(slug);
      const lines = [
        `Peer: ${r.peer.type}:${r.peer.id}`,
        `Entities: ${r.entityCount}`,
        `Message: ${messageText(r.message)}`,
      ];
      return textResult(sanitize(lines.join("\n")));
    },
  },

  {
    name: "telegram-create-business-chat-link",
    description:
      "Create a Telegram Business chat link (t.me/m/<slug> deep-link that opens a chat with you pre-filled with a message). Returns JSON with link, slug, message, title, and views. Requires Telegram Business subscription.",
    inputSchema: {
      message: z.string().min(1).max(4096).describe("Pre-filled message text shown to users who click the link"),
      title: z.string().max(32).optional().describe("Admin-facing label (not visible to visitors, max 32 chars)"),
      parseMode: z.enum(["md", "html"]).optional().describe("Format message as Markdown or HTML"),
    },
    annotations: OUTBOUND_WRITE,
    handler: async ({ message, title, parseMode }, { telegram }) => {
      const r = await telegram.createBusinessChatLink({
        message: sanitize(message),
        title: safeOpt(title),
        parseMode,
      });
      const label = r.title ? ` "${r.title}"` : "";
      return textResult(sanitize(`Business chat link created: ${r.link}${label} (slug=${r.slug})`));
    },
    onError: businessOnlyOnError("Business chat links require a Telegram Business subscription."),
  },

  {
    name: "telegram-edit-business-chat-link",
    description:
      "Edit an existing Telegram Business chat link by its slug (the trailing segment after t.me/m/). Returns JSON with updated fields. Requires Telegram Business subscription.",
    inputSchema: {
      slug: z.string().min(1).describe("Link slug — the last path segment of t.me/m/<slug>"),
      message: z.string().min(1).max(4096).describe("New pre-filled message text"),
      title: z.string().max(32).optional().describe("New admin-facing label (max 32 chars)"),
      parseMode: z.enum(["md", "html"]).optional().describe("Format message as Markdown or HTML"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    handler: async ({ slug, message, title, parseMode }, { telegram }) => {
      const r = await telegram.editBusinessChatLink({
        slug,
        message: sanitize(message),
        title: safeOpt(title),
        parseMode,
      });
      const label = r.title ? ` "${r.title}"` : "";
      return textResult(sanitize(`Business chat link updated: ${r.link}${label}`));
    },
    onError: businessOnlyOnError("Business chat links require a Telegram Business subscription."),
  },

  {
    name: "telegram-delete-business-chat-link",
    description: "Delete a Telegram Business chat link by its slug. Requires Telegram Business subscription.",
    inputSchema: {
      slug: z.string().min(1).describe("Link slug to delete (from t.me/m/<slug>)"),
    },
    annotations: DESTRUCTIVE_PUBLIC,
    handler: async ({ slug }, { telegram }) => {
      await telegram.deleteBusinessChatLink(slug);
      return textResult(sanitize(`Business chat link '${slug}' deleted`));
    },
    onError: businessOnlyOnError("Business chat links require a Telegram Business subscription."),
  },

  {
    name: "telegram-set-business-hours",
    description:
      "Set Telegram Business work hours — days and time ranges when your business is open. Requires Telegram Business subscription. Pass clear=true to disable the work hours display entirely.",
    inputSchema: {
      timezone: z
        .string()
        .optional()
        .describe("IANA timezone ID (e.g. 'Europe/Moscow', 'America/New_York'). Required when setting schedule."),
      openNow: z
        .boolean()
        .optional()
        .describe("Manually override current open/closed status. Omit to derive from schedule."),
      schedule: z
        .array(
          z.object({
            day: z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]).describe("Day of week"),
            openFrom: z
              .string()
              .regex(/^\d{2}:\d{2}$/)
              .describe("Opening time in 24h HH:MM format"),
            openTo: z
              .string()
              .regex(/^\d{2}:\d{2}$/)
              .describe("Closing time in 24h HH:MM. Use '24:00' for end of day."),
          }),
        )
        .optional()
        .describe("Weekly schedule. Multiple ranges per day are allowed."),
      clear: z.boolean().optional().describe("Pass true to remove business hours entirely"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    preValidate: ({ clear, timezone, schedule }) => {
      if (!clear && (!timezone || !schedule?.length)) {
        return errorResult("timezone and schedule are required when not clearing");
      }
      return null;
    },
    handler: async ({ timezone, openNow, schedule, clear }, { telegram }) => {
      await telegram.setBusinessWorkHours({ timezone, openNow, schedule, clear });
      if (clear) return textResult("Business hours cleared");
      return textResult(sanitize(`Business hours set: ${schedule?.length} range(s) in ${timezone}`));
    },
    onError: businessOnlyOnError("Business hours require a Telegram Business subscription."),
  },

  {
    name: "telegram-set-business-location",
    description:
      "Set Telegram Business physical location (address + optional geo coordinates). Requires Telegram Business subscription. Pass clear=true to remove.",
    inputSchema: {
      address: z.string().min(1).max(512).optional().describe("Street address text"),
      latitude: z.number().min(-90).max(90).optional().describe("Geo latitude (-90 to 90)"),
      longitude: z.number().min(-180).max(180).optional().describe("Geo longitude (-180 to 180)"),
      clear: z.boolean().optional().describe("Pass true to remove business location"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    // Precise location, phone numbers or a birth date: off on the hosted service
    // (OpenAI plugin guidelines on restricted and sensitive data). Self-hosters opt in.
    requiresEnv: "MCP_TELEGRAM_ENABLE_PERSONAL_DATA",
    preValidate: ({ clear, address, latitude, longitude }) => {
      if (!clear && !address) return errorResult("address is required when not clearing");
      if ((latitude === undefined) !== (longitude === undefined)) {
        return errorResult("latitude and longitude must both be set or both omitted");
      }
      return null;
    },
    handler: async ({ address, latitude, longitude, clear }, { telegram }) => {
      await telegram.setBusinessLocation({
        address: safeOpt(address),
        latitude,
        longitude,
        clear,
      });
      if (clear) return textResult("Business location cleared");
      const geo = latitude !== undefined ? ` @ ${latitude},${longitude}` : "";
      return textResult(sanitize(`Business location set: ${address}${geo}`));
    },
    onError: businessOnlyOnError("Business location requires a Telegram Business subscription."),
  },

  {
    name: "telegram-set-business-greeting",
    description:
      "Set Telegram Business greeting message — auto-reply sent to new conversations using a quick reply shortcut as template. Requires Telegram Business subscription. Pass clear=true to disable.",
    inputSchema: {
      shortcutId: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Quick reply shortcut ID (from telegram-get-quick-replies) used as the greeting template"),
      audience: z
        .enum(["all_new", "contacts_only", "non_contacts", "existing_only"])
        .default("all_new")
        .describe(
          "Who receives the greeting: all_new (new contacts+non-contacts), contacts_only, non_contacts, existing_only",
        ),
      includeUsers: z.array(z.string()).optional().describe("Additional usernames/IDs to always include"),
      excludeUsers: z
        .array(z.string())
        .optional()
        .describe("Usernames/IDs to exclude — overrides audience. Cannot be combined with includeUsers."),
      noActivityDays: z
        .number()
        .int()
        .min(1)
        .max(365)
        .default(7)
        .describe("Send greeting if user has been inactive for N days"),
      clear: z.boolean().optional().describe("Pass true to disable greeting message"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    preValidate: ({ clear, shortcutId, includeUsers, excludeUsers }) => {
      if (!clear && shortcutId === undefined) return errorResult("shortcutId is required when not clearing");
      if (includeUsers?.length && excludeUsers?.length) {
        return errorResult("includeUsers and excludeUsers cannot both be set");
      }
      return null;
    },
    handler: async ({ shortcutId, audience, includeUsers, excludeUsers, noActivityDays, clear }, { telegram }) => {
      await telegram.setBusinessGreeting({
        shortcutId,
        audience,
        includeUsers,
        excludeUsers,
        noActivityDays,
        clear,
      });
      if (clear) return textResult("Business greeting cleared");
      return textResult(
        `Business greeting set: shortcut=${shortcutId} audience=${audience} noActivityDays=${noActivityDays}`,
      );
    },
    onError: businessOnlyOnError("Business greeting requires a Telegram Business subscription."),
  },

  {
    name: "telegram-set-business-away",
    description:
      "Set Telegram Business away message — auto-reply when you are offline or outside work hours. Uses a quick reply shortcut as template. Requires Telegram Business subscription. Pass clear=true to disable.",
    inputSchema: {
      shortcutId: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Quick reply shortcut ID used as the away message template"),
      schedule: z
        .enum(["always", "outside_hours", "custom"])
        .default("outside_hours")
        .describe(
          "When to send: always (any time offline), outside_hours (based on business hours), custom (time range)",
        ),
      customFrom: z.number().int().positive().optional().describe("For schedule=custom: Unix timestamp range start"),
      customTo: z.number().int().positive().optional().describe("For schedule=custom: Unix timestamp range end"),
      offlineOnly: z
        .boolean()
        .default(true)
        .describe("Send only when you appear offline (true) or regardless of online status (false)"),
      audience: z
        .enum(["all_new", "contacts_only", "non_contacts", "existing_only"])
        .default("all_new")
        .describe("Who receives the away message"),
      includeUsers: z.array(z.string()).optional(),
      excludeUsers: z.array(z.string()).optional(),
      clear: z.boolean().optional().describe("Pass true to disable away message"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    preValidate: ({ clear, shortcutId, schedule, customFrom, customTo, includeUsers, excludeUsers }) => {
      if (!clear && shortcutId === undefined) return errorResult("shortcutId is required when not clearing");
      if (schedule === "custom" && (customFrom === undefined || customTo === undefined)) {
        return errorResult("customFrom and customTo are required when schedule=custom");
      }
      if (includeUsers?.length && excludeUsers?.length) {
        return errorResult("includeUsers and excludeUsers cannot both be set");
      }
      return null;
    },
    handler: async (
      { shortcutId, schedule, customFrom, customTo, offlineOnly, audience, includeUsers, excludeUsers, clear },
      { telegram },
    ) => {
      await telegram.setBusinessAway({
        shortcutId,
        schedule,
        customFrom,
        customTo,
        offlineOnly,
        audience,
        includeUsers,
        excludeUsers,
        clear,
      });
      if (clear) return textResult("Business away message cleared");
      return textResult(`Business away message set: shortcut=${shortcutId} schedule=${schedule}`);
    },
    onError: businessOnlyOnError("Business away message requires a Telegram Business subscription."),
  },

  {
    name: "telegram-set-business-intro",
    description:
      "Set Telegram Business intro card — title and description shown to new users opening your chat, with an optional sticker. Requires Telegram Business subscription. Pass clear=true to remove.",
    inputSchema: {
      title: z.string().min(1).max(32).optional().describe("Intro title (max 32 chars)"),
      description: z.string().min(1).max(70).optional().describe("Intro description (max 70 chars)"),
      stickerId: z
        .string()
        .optional()
        .describe(
          "Sticker document ID (stringified long) — optional illustrative sticker. Requires stickerAccessHash and stickerFileReference.",
        ),
      stickerAccessHash: z
        .string()
        .optional()
        .describe("Access hash of the sticker document (required with stickerId)"),
      stickerFileReference: z
        .string()
        .regex(/^[\da-fA-F]{2,}$/)
        .refine((v) => v.length % 2 === 0, "must be even-length hex")
        .optional()
        .describe("Hex-encoded file_reference bytes (required with stickerId)"),
      clear: z.boolean().optional().describe("Pass true to remove the intro card"),
    },
    annotations: CONFIRMED_WRITE_PUBLIC,
    preValidate: ({ clear, title, description, stickerId, stickerAccessHash, stickerFileReference }) => {
      if (!clear && (!title || !description)) {
        return errorResult("title and description are required when not clearing");
      }
      const stickerFields = [stickerId, stickerAccessHash, stickerFileReference].filter(Boolean);
      if (stickerFields.length > 0 && stickerFields.length < 3) {
        return errorResult("stickerId, stickerAccessHash, and stickerFileReference must all be set together");
      }
      return null;
    },
    handler: async (
      { title, description, stickerId, stickerAccessHash, stickerFileReference, clear },
      { telegram },
    ) => {
      await telegram.setBusinessIntro({
        title: safeOpt(title),
        description: safeOpt(description),
        stickerId,
        stickerAccessHash,
        stickerFileReference,
        clear,
      });
      if (clear) return textResult("Business intro cleared");
      return textResult(sanitize(`Business intro set: "${title}"`));
    },
    onError: businessOnlyOnError("Business intro requires a Telegram Business subscription."),
  },
];
