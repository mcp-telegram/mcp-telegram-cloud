import type { TelegramService } from "@overpod/mcp-telegram/service";
import { logger, logUser } from "./logger.js";

type Outcome = Parameters<NonNullable<TelegramService["onUsernameLookup"]>>[0];

/**
 * How an @username was found. Telegram allows a limited number of lookups per account and day, so
 * the share of "telegram" shows who is close to the limit. The username itself is never logged.
 */
export function logUsernameLookup(userId: string, outcome: Outcome): void {
  logger.info(`Username lookup: ${outcome}`, {
    component: "telegram",
    event: "telegram.username_lookup",
    outcome,
    userId: logUser(userId),
  });
}
