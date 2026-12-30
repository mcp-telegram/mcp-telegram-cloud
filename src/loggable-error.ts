/**
 * Tool error text as it may be logged (and shipped to SigNoz). Telegram error codes and
 * entity ids stay for debugging; what the user typed or owns does not: lines after the
 * first (e.g. the list of chat titles in "Multiple chats match") are dropped, and the
 * quoted chat reference is masked. Only core's exact "Cannot find chat" text with a numeric
 * reference shows it (see loggableChatRef).
 */
export function loggableToolError(msg: string): string {
  // The match list after the reference holds chat titles, and a title with `". ` inside would
  // end the greedy match below on its own line, so nothing after the header is kept. Only at
  // the start (after core's retry wrapper, whose prefix is ours): the same words inside a typed
  // reference must not keep the text before them.
  const listed =
    /^(?:Error: )?((?:Network|Temporary) error after \d+ retries: )?(Multiple chats match|There is no chat) "/i.exec(
      msg,
    );
  if (listed) return `${listed[1] ?? ""}${listed[2]} "…".`;
  // The whole text is core's template, so nothing else the user typed or owns is in it.
  const notFound = /^(?:Error: )?Cannot find chat "(-?\d{1,20})"([\s\S]*)$/.exec(msg);
  if (notFound?.[1] && notFound[2] === NOT_FOUND_TAIL) {
    return `Cannot find chat "${loggableChatRef(notFound[1])}"${NOT_FOUND_TAIL}`;
  }
  // Mask first, across lines: the typed reference may itself contain quotes or a newline.
  // Greedy up to the last quote before a sentence end.
  const masked = msg.replace(/\b(chats? match|chat) "[\s\S]*"(?=\.)/gi, '$1 "…"');
  return (maskTypedRefs(masked).split("\n", 1)[0] ?? "").slice(0, 300);
}

/**
 * Other core and teleproto error texts that quote what the caller typed: a name, @username, phone
 * or invite link. Each pattern is one template, matched across lines up to its fixed tail.
 */
const QUOTED_INPUT: ReadonlyArray<readonly [RegExp, string]> = [
  // Ours (AccountSignedOutError): the username and the label of the account.
  [/(Telegram signed this account out: \[\d+\] )[\s\S]*(?=\. Your other accounts are not affected)/, "$1…"],
  [/(No user has )"[\s\S]*"(?= as username)/, '$1"…"'],
  // Any bytes, so they may spell a text.
  [/(The poll has no option with ID )[\s\S]*(?=: read its results again)/, "$1…"],
  // The name of a file that cannot go as a photo.
  [/^((?:Error: )?)"[\s\S]*"(?= is (?:not a JPEG, PNG or WebP image|\d+ bytes; Telegram takes photos))/, '$1"…"'],
  [/(Cannot find any entity corresponding to )"[\s\S]*"/, '$1"…"'],
  [/(Cannot cast )[\s\S]*(?= to any kind of )/, "$1…"],
  [/((?:Not a user|Not a channel|entries are not valid users): )[\s\S]*$/, "$1…"],
  // The retry limiter names the call it gave up on, e.g. "transcribeAudio <chat>/<id>".
  // A quoted chat is already masked above and stays readable.
  [/( wait for [\w-]+) (?!chat "…")[\s\S]*(?=\. Try again in )/, "$1 …"],
];

/** Texts ending with a chat or user reference: a numeric one follows loggableChatRef. */
const TRAILING_REF =
  /((?:Cannot resolve peer for|Message \d+ not found in|No active group call in chat|Could not find input entity with key) )([\s\S]*)$/;

/** Texts starting with the reference: "<ref> is not a user". */
const LEADING_REF =
  /^((?:Error: )?(?:(?:Network|Temporary) error after \d+ retries: )?)([\s\S]*?)(?= is not (?:a user|a bot|in your contacts)\b)/;

function maskTypedRefs(msg: string): string {
  let out = msg;
  for (const [pattern, replacement] of QUOTED_INPUT) out = out.replace(pattern, replacement);
  const ref = (value: string) => (/^-?\d{1,20}$/.test(value) ? loggableChatRef(value) : "…");
  out = out.replace(TRAILING_REF, (_m, head: string, value: string) => `${head}${ref(value)}`);
  return out.replace(LEADING_REF, (_m, head: string, value: string) => `${head}${ref(value)}`);
}

/** Core's "Cannot find chat" text after the quoted reference. */
const NOT_FOUND_TAIL = ". Use a numeric ID, @username, or run telegram-search-chats to find it.";

/**
 * A marked chat ID (-100… channel, -… group) is logged as is: it names a chat, not a person,
 * and the privacy policy lists chat IDs in error logs. A bare number can be a user ID or a phone
 * typed without "+", so only its length is logged. Names, @usernames and phones stay masked.
 */
function loggableChatRef(ref: string): string {
  return ref.startsWith("-") ? ref : `bare number, ${ref.length} digits`;
}
