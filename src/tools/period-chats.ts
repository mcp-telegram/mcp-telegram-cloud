import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { TelegramService } from "@overpod/mcp-telegram/service";
import { isTelegramAuthError } from "../auth-errors.js";
import { logger, logUser } from "../logger.js";
import type { ToolDeps } from "../tool-registry.js";
import { oneLine, renderDialog, sanitize, textResult } from "./helpers.js";

/**
 * `telegram-list-chats` with dates: what the arguments mean and how the answer reads. The search is
 * the core's (`getChatsInPeriod`); the words are the same as in the core's own tool, which
 * period-chats.test.ts checks.
 */

type PeriodChats = Awaited<ReturnType<TelegramService["getChatsInPeriod"]>>;

interface DateArgs {
  minDate?: number | undefined;
  maxDate?: number | undefined;
  offsetDate?: number | undefined;
}

/** Past this a timestamp is in milliseconds: in seconds it would be the year 5138. */
const SECONDS_MAX = 1e11;

/** The dates given, or undefined for the usual list. Some clients send 0 for a date that was not given. */
export function periodOf({ minDate, maxDate, offsetDate }: DateArgs) {
  if (!minDate && !maxDate) return undefined;
  return { ...(minDate && { minDate }), ...(maxDate && { maxDate }), ...(offsetDate && { offsetDate }) };
}

/** What is wrong with the dates, undefined when nothing is. */
export function periodProblem(args: DateArgs): string | undefined {
  const period = periodOf(args);
  if (!period) return undefined;
  const { minDate, maxDate, offsetDate } = period;
  if ([minDate, maxDate, offsetDate].some((d) => d !== undefined && (d < 0 || d > SECONDS_MAX))) {
    return "Dates are Unix timestamps in seconds: not negative, not in milliseconds";
  }
  if (minDate !== undefined && maxDate !== undefined && minDate >= maxDate) return "minDate must be before maxDate";
  return undefined;
}

const LAST_KIND = { incoming: "incoming", outgoing: "outgoing", post: "channel post", service: "service event" };

/** The answer always tells whether the list is whole: a cut one must not pass for all the chats. */
export function renderPeriodChats(
  { chats, checked, unreadable, cutOff, next }: PeriodChats,
  /** Not a continuation of an earlier answer. */
  isFirst: boolean,
): string {
  const lines = chats.map((c) => `${renderDialog(c)} [last in period: ${c.last.date}, ${LAST_KIND[c.last.kind]}]`);
  const notes = [`${chats.length} chats with messages in the period, ${checked} checked.`];
  if (unreadable.length) {
    // Quoted: in a running line a name could pass for other chats, or for the words after them.
    const names = unreadable.map((c) => `${JSON.stringify(oneLine(c.name))} (${c.id})`);
    notes.push(`Could not be checked, may belong here too: ${names.join(", ")}.`);
  }
  if (cutOff) {
    notes.push("The list may be incomplete: Telegram broke it off or answers too slowly. Try again later.");
  } else if (next) {
    const wait = next.reason === "flood" ? ` after ${next.waitSeconds} seconds (Telegram asks to wait)` : "";
    notes.push(
      `The list is NOT complete. For the rest repeat the call with the same dates and offsetDate ${next.offsetDate}${wait}.`,
    );
  } else if (!isFirst) {
    // A chat written to between the calls has moved above the place the reading goes on from.
    notes.push("This is the end of the list. Chats that got new messages between the calls may be missing.");
  } else {
    notes.push(unreadable.length ? "All other chats were looked at." : "The list is complete.");
  }
  return [...lines, ...(lines.length ? [""] : []), notes.join(" ")].join("\n");
}

type Search = Parameters<TelegramService["getChatsInPeriod"]>[0];

/** Looks for the chats and words the answer. */
export async function answerPeriod(search: Search, { telegram, userId, signal }: ToolDeps): Promise<CallToolResult> {
  let found: PeriodChats;
  try {
    found = await telegram.getChatsInPeriod({ ...search, signal });
  } catch (e) {
    // Nobody reads this answer. The core reports a cancelled search as one that ran out of time,
    // and that would count as a failure of the tool. A dead session still has to be noticed.
    if (signal?.aborted && !isTelegramAuthError(e)) return textResult("The call was cancelled.");
    throw e;
  }
  if (found.next?.reason === "flood") {
    // The core leaves this wait to the caller instead of its rate limiter, so nothing else logs it.
    logger.info("Telegram cut a search for chats in a period short with a flood wait", {
      component: "tools",
      event: "chats.period_flood_wait",
      tool: "telegram-list-chats",
      ...(found.next.waitSeconds !== undefined && { seconds: found.next.waitSeconds }),
      ...(userId !== undefined && { userId: logUser(userId) }),
    });
  }
  return textResult(sanitize(renderPeriodChats(found, search.offsetDate === undefined)));
}
