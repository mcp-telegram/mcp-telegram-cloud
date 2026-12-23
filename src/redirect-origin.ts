import { isDocumentClientId } from "./client-metadata.js";
import { LOOPBACK_HOSTS } from "./redirect-uri-matcher.js";

/**
 * Canonical "where does the authorization code actually go" key.
 *
 * WHY ORIGIN AND NOT client_id: every real MCP client re-registers constantly —
 * measured on prod 2026-09-21, one deployment held 727 `Claude` client rows, 98
 * `Cursor`, 66 `Google Antigravity`, all pointing at the same few callback URLs.
 * A consent record keyed by `client_id` would therefore expire on every
 * reconnect and put a confirmation screen in front of every returning user,
 * while a record keyed by the callback destination survives re-registration.
 * It is also the more honest security boundary: the code is delivered to this
 * origin, so this is the party being trusted — the `client_id` is just a label
 * anyone can mint via open RFC 7591 registration.
 *
 * Returns `null` only for input that cannot be parsed as a URL; callers treat
 * that as "never auto-approve".
 */
export function redirectOrigin(redirectUri: string): string | null {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return null;
  }

  // `URL.origin` is the right answer for http/https but returns the literal
  // string "null" for non-special schemes (`cursor://…`, `vscode://…`), which
  // would collapse every custom-scheme client into ONE shared grant key —
  // approving Cursor would then silently approve any other custom-scheme app.
  // Build the key by hand so each scheme+host pair stays distinct.
  const scheme = url.protocol.toLowerCase();
  const host = url.host.toLowerCase();
  if (host) return `${scheme}//${host}`;

  // Host-less custom schemes (`com.example.app:/oauth/cb`): the path is the
  // only distinguishing part, so keep it — minus query and fragment, which are
  // per-request noise, not identity.
  return `${scheme}${url.pathname}`;
}

/**
 * Key a user's approval is stored under.
 *
 * The destination alone, except for an app identified by a metadata document whose
 * destination is not on the document's own origin (Claude Code: a claude.ai document, a
 * localhost callback). There the approval belongs to that app at that destination: another
 * document may list the same callback and must ask for itself.
 */
export function grantKey(clientId: string, redirectUri: string): string | null {
  const origin = redirectOrigin(redirectUri);
  if (!origin || !isDocumentClientId(clientId) || new URL(clientId).origin === origin) return origin;
  return `${clientId} ${origin}`;
}

/** Does the code go to a program on the user's own machine? Nothing there proves which one. */
export function isLoopbackRedirect(redirectUri: string): boolean {
  try {
    const url = new URL(redirectUri);
    return /^https?:$/.test(url.protocol) && LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}
