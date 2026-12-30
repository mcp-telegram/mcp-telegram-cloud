import { z } from "zod";
import { AccountSignedOutError, PrimarySignedOutError } from "../account-signed-out.js";
import { type AccountSummary, AmbiguousAccountError, type SessionManager } from "../session-manager.js";
import type { ToolDefinition } from "../tool-registry.js";
import { CONFIRMED_WRITE_LOCAL, errorResult, SERVER_DESTRUCTIVE, SERVER_READ, textResult } from "./helpers.js";

/**
 * v2.32.0 multi-account tools.
 *
 * Concept: every OAuth-authenticated user has one PRIMARY Telegram account
 * (the one that completed the OAuth QR-login) plus zero or more SECONDARY
 * accounts attached via `accounts-add`. At any moment exactly one is ACTIVE —
 * that's the account used for every other `telegram-*` tool call. Switching
 * is a single SQLite row update — no reconnect, no token rotation, no new
 * OAuth flow. All 170+ existing tools work unchanged because `getTelegram()`
 * routes through `SessionManager.getSession`, which honours `active_account`.
 *
 * The five tools below cover: discover (`list`, `current`), switch, attach a
 * new account via short-lived URL (`add`), and detach (`remove`). The primary
 * cannot be removed here — only via OAuth revoke.
 */

const ADD_TOKEN_TTL_SECONDS = 600; // 10 min — enough to scan QR on a different device, short enough to be safe.

/** The account the user means, null if there is none, or a text when several go by this name. */
function findAccount(sessions: SessionManager, userId: string, identifier: string): AccountSummary | string | null {
  try {
    return sessions.resolveAccount(userId, identifier);
  } catch (err) {
    if (err instanceof AmbiguousAccountError) return err.message;
    throw err;
  }
}

/** Format one account line as a short bullet. */
const fmt = (a: {
  accountId: number;
  telegramUserId: string;
  label: string | null;
  isPrimary: boolean;
  isActive: boolean;
  signedOut?: boolean;
}): string => {
  const tag = a.isActive ? "⭐ " : "   ";
  const id = a.isPrimary ? "primary" : String(a.accountId);
  const labelPart = a.label ? ` — ${a.label}` : "";
  const primaryNote = a.isPrimary ? " (primary, OAuth-bound)" : "";
  const signedOut = a.signedOut ? " (signed out by Telegram: add it again with telegram-accounts-add)" : "";
  return `${tag}[${id}] @${a.telegramUserId}${labelPart}${primaryNote}${signedOut}`;
};

export const ACCOUNTS_TOOLS: ToolDefinition[] = [
  {
    name: "telegram-accounts-list",
    description:
      "List all Telegram accounts attached to your connector — the primary OAuth-bound account plus any secondaries added via telegram-accounts-add. The active one (used for every other tool call) is marked with ⭐. telegram-accounts-switch changes it.",
    inputSchema: {},
    annotations: SERVER_READ,
    skipRequireConnection: true,
    handler: async (_args, { userId, sessions }) => {
      if (!userId || !sessions) return errorResult("Accounts tools require an authenticated MCP session.");
      const accounts = sessions.listAccounts(userId);
      if (accounts.length === 0) {
        return textResult(
          "No accounts attached yet. Reconnect your client (Disconnect → Connect) to set up the primary account.",
        );
      }
      const lines = [`${accounts.length} account(s):`, ...accounts.map(fmt)];
      lines.push("");
      lines.push("Switch with: telegram-accounts-switch identifier=<label|@username|account_id|primary>");
      lines.push("Add more with: telegram-accounts-add (returns a short-lived URL — scan QR on any device)");
      return textResult(lines.join("\n"));
    },
  },

  {
    name: "telegram-accounts-current",
    description:
      "Show which Telegram account is currently active — i.e. which account every other telegram-* tool is talking to.",
    inputSchema: {},
    annotations: SERVER_READ,
    skipRequireConnection: true,
    handler: async (_args, { userId, sessions }) => {
      if (!userId || !sessions) return errorResult("Accounts tools require an authenticated MCP session.");
      const accounts = sessions.listAccounts(userId);
      const active = accounts.find((a) => a.isActive);
      if (!active) {
        return textResult(
          "No active account. Reconnect your client (Disconnect → Connect) to set up the primary account.",
        );
      }
      const id = active.isPrimary ? "primary" : String(active.accountId);
      const labelPart = active.label ? ` — ${active.label}` : "";
      const signedOut = sessions.signedOutError(userId, active.accountId);
      return textResult(
        `Active: [${id}] @${active.telegramUserId}${labelPart}${signedOut ? `\n${signedOut.message}` : ""}`,
      );
    },
  },

  {
    name: "telegram-accounts-switch",
    description:
      "Switch the active Telegram account. Pass an identifier — a custom label (e.g. 'testing'), Telegram username with or without @, the numeric account_id from telegram-accounts-list, or the literal 'primary'. The switch is instant: the next tool call will use the new account.",
    inputSchema: {
      identifier: z.string().describe("Label, @username, account_id, or 'primary'"),
    },
    annotations: CONFIRMED_WRITE_LOCAL,
    skipRequireConnection: true,
    handler: async ({ identifier }, { userId, sessions }) => {
      if (!userId || !sessions) return errorResult("Accounts tools require an authenticated MCP session.");
      const target = findAccount(sessions, userId, identifier);
      if (typeof target === "string") return errorResult(target);
      if (!target) {
        return errorResult(
          `No account matches "${identifier}". Run telegram-accounts-list to see all attached accounts.`,
        );
      }
      const accountId = target.isPrimary ? 0 : target.accountId;
      // Before any await: a switch that waits for Telegram must not undo a later one. So an account
      // that turns out to be signed out is active too, and nothing goes out from the previous one.
      sessions.setActiveAccount(userId, accountId);
      // Materialise the new account's TelegramService eagerly so the next tool
      // call doesn't pay the connect cost itself.
      try {
        await sessions.ensureActiveSession(userId, accountId);
      } catch (err) {
        if (err instanceof PrimarySignedOutError) return errorResult(err.message);
        if (!(err instanceof AccountSignedOutError)) throw err;
        const isActive = sessions.getActiveAccountId(userId) === accountId;
        return errorResult(
          `${err.message}${isActive ? " Until then calls fail: it was made the active account, as you asked." : ""}`,
        );
      }
      const labelPart = target.label ? ` (${target.label})` : "";
      return textResult(`Switched to @${target.telegramUserId}${labelPart}. The next tool call will use this account.`);
    },
  },

  {
    name: "telegram-accounts-add",
    description:
      "Attach a NEW Telegram account to this connector. Returns a short-lived URL (10 min); open it on any device and scan the QR with the Telegram account you want to add. After login the new account becomes the active one at once, so the next tool calls read and send from it until you switch back. Adding does NOT log the primary account out.",
    inputSchema: {
      label: z
        .string()
        .max(64)
        .optional()
        .describe("Optional human label so you can switch by name later (e.g. 'testing', 'work')"),
    },
    annotations: CONFIRMED_WRITE_LOCAL,
    skipRequireConnection: true,
    handler: async ({ label }, { userId, sessions, baseUrl }) => {
      if (!userId || !sessions || !baseUrl) {
        return errorResult("Accounts tools require an authenticated MCP session.");
      }
      const normLabel = (label ?? "").trim() || null;
      const token = sessions.createAddAccountToken(userId, normLabel, ADD_TOKEN_TTL_SECONDS);
      const url = `${baseUrl}/accounts/add/${token}`;
      const lines = [
        `Open this URL on the device with the Telegram account you want to add:`,
        url,
        "",
        `Link expires in ${ADD_TOKEN_TTL_SECONDS / 60} minutes. Single-use.`,
      ];
      if (normLabel)
        lines.push(`Label: "${normLabel}" — switch later with: telegram-accounts-switch identifier=${normLabel}`);
      lines.push(
        "Once the login is complete (after the two-step password, if there is one), the new account becomes active and the next calls use it. Run telegram-accounts-list to see which account is active, and telegram-accounts-switch to choose another.",
      );
      return textResult(lines.join("\n"));
    },
  },

  {
    name: "telegram-accounts-remove",
    description:
      "Detach a secondary Telegram account from this connector. The Telegram account itself is NOT logged out — only the binding here. You cannot remove the primary account this way; use the OAuth Disconnect flow in your client for that.",
    inputSchema: {
      identifier: z.string().describe("Label, @username, or account_id of the secondary to remove"),
    },
    annotations: SERVER_DESTRUCTIVE,
    skipRequireConnection: true,
    handler: async ({ identifier }, { userId, sessions }) => {
      if (!userId || !sessions) return errorResult("Accounts tools require an authenticated MCP session.");
      const target = findAccount(sessions, userId, identifier);
      if (typeof target === "string") return errorResult(target);
      if (!target) {
        return errorResult(
          `No account matches "${identifier}". Run telegram-accounts-list to see all attached accounts.`,
        );
      }
      if (target.isPrimary) {
        return errorResult(
          "Cannot remove the primary account. Disconnect via your client's OAuth flow to fully sign out.",
        );
      }
      const removed = sessions.removeAccount(userId, target.accountId);
      if (!removed) return errorResult(`Account ${target.accountId} was already gone.`);
      return textResult(`Removed @${target.telegramUserId}. Active account fell back to primary if it was active.`);
    },
  },
];
