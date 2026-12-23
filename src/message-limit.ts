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
export function nextSearchPage(
  messages: ReadonlyArray<{ date: string }>,
  maxDate?: number,
  repeats = "skip them by ID",
): string {
  // A deleted message has no date (it reads as 1970), so the page is bounded by the dated ones.
  const seconds = messages.map((m) => Math.floor(Date.parse(m.date) / 1000));
  const dated = seconds.filter((second) => second > 0);
  const last = dated.at(-1);
  if (last === undefined) return "an earlier maxDate";
  // One second alone: asking for it again gives the same page. Behind a deleted message there may be
  // more of that second, so it is asked for once more, unless this page is that second request.
  const whole = seconds[0] === last || (dated[0] === last && maxDate === last + 1);
  return whole
    ? `maxDate ${last} (more matches of that same second, if any, cannot be listed)`
    : `maxDate ${last + 1} (the last ones may repeat, ${repeats})`;
}
