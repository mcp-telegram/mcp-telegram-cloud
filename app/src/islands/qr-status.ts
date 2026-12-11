/**
 * Localized text for a QR-login SSE `status` event.
 *
 * The server sends `{ message, code? }`: `message` is English, `code` is a stable
 * QrStatusCode (src/qr-login-core.ts). The page passes the localized texts in
 * data-msg-status-* attributes; this picks the one for the code and falls back
 * to the server message for an unknown or missing code (older server, new code).
 *
 * The code is looked up in a FIXED Map, never turned into a dataset key
 * directly: a value from the network must not choose arbitrary attributes.
 * A Map (not a plain object + Object.hasOwn) keeps prototype keys out and works
 * on old Safari, where Object.hasOwn is missing (< 15.4).
 * An attribute that is present but empty is honoured (the page hides the line).
 */
const STATUS_ATTR = new Map<string, string>([
  ["starting", "msgStatusStarting"],
  ["scan", "msgStatusScan"],
  ["password_required", "msgStatusPassword"],
  ["password_rejected", "msgStatusPasswordRejected"],
]);

/**
 * Text to show, or `null` to keep the current line.
 *
 * After a wrong cloud password Telegram immediately asks for the password again
 * (`password_rejected` then `password_required`). On a localized page the
 * re-prompt line is empty, which would wipe the error the user still needs to
 * see; so `password_required` right after `password_rejected` keeps the line.
 * English pages (no attributes) keep the server's lines exactly as before.
 */
export function statusText(
  data: { message?: unknown; code?: unknown },
  dataset: DOMStringMap,
  prevCode?: unknown,
): string | null {
  const message = typeof data.message === "string" ? data.message : "";
  const attr = typeof data.code === "string" ? STATUS_ATTR.get(data.code) : undefined;
  if (attr === undefined) return message;
  const localized = dataset[attr];
  if (typeof localized !== "string") return message;
  if (data.code === "password_required" && prevCode === "password_rejected") return null;
  return localized;
}
