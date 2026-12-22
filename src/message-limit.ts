import { config } from "./config.js";

/** `limit` lowered to `config.messagesPerCallMax`; the schema keeps accepting any number. */
export function capMessageLimit(limit: number): number {
  const max = config.messagesPerCallMax;
  return max > 0 && limit > max ? max : limit;
}

/**
 * Note after a listing cut by {@link capMessageLimit}, else "". A list shorter than the cap
 * normally ended by itself (history or `minDate`), so it gets no note.
 */
export function messageCapNote(requested: number, shown: number, next: string): string {
  const max = capMessageLimit(requested);
  if (max === requested || shown < max) return "";
  return `\n\n[Only the newest ${max} of the ${requested} requested messages are shown: that is the maximum per call. For older ones, repeat the call with ${next}.]`;
}

/**
 * How to continue a search: it has no `offsetId`, only `maxDate`. Telegram returns messages strictly
 * before that second, so one more second keeps the rest of the last one. When the whole page is one
 * second, that would return the same page forever; the second itself is the only way forward.
 */
export function nextSearchPage(messages: ReadonlyArray<{ date: string }>): string {
  const second = (m?: { date: string }) => Math.floor(Date.parse(m?.date ?? "") / 1000);
  const last = second(messages.at(-1));
  return second(messages[0]) === last
    ? `maxDate ${last} (more matches of that same second, if any, cannot be listed)`
    : `maxDate ${last + 1} (the last ones may repeat, skip them by ID)`;
}

/** Telegram returns at most this many messages of a forum topic per request, whatever the `limit`. */
const TOPIC_PAGE_MAX = 100;

export function capTopicLimit(limit: number): number {
  return Math.min(capMessageLimit(limit), TOPIC_PAGE_MAX);
}

/**
 * Text of a topic page. The core drops service messages, so a page cut by {@link capTopicLimit}
 * can hold fewer than the cap or none: whether older ones exist is unknown, and it says so.
 */
export function topicPageText(text: string, requested: number, messages: ReadonlyArray<{ id: number }>): string {
  const max = capTopicLimit(requested);
  const last = messages.at(-1);
  if (max === requested) return text || "No messages in topic";
  if (last === undefined) {
    return `No messages among the ${max} topic entries one call can read. Service events are not shown; there may be older messages.`;
  }
  return `${text}\n\n[${messages.length} of the ${requested} requested messages are shown: one call reads at most ${max} from a topic. If there are older ones, get them by repeating the call with offsetId ${last.id}.]`;
}
