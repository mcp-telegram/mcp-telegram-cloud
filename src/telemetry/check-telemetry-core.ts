/**
 * Pure scan logic extracted from `scripts/check-telemetry.ts` so it can be
 * unit-tested without spawning a subprocess. The script wraps this with file
 * walking, CLI flags, and the exit-code contract.
 *
 * This is the runtime-grep half of a two-layer PII guard. The compile-time
 * half lives in `src/telemetry/log-fields.ts` (the `LogFields` whitelist
 * type). Both run in CI; the type stops new PII-shaped keys, the grep
 * catches BLACKLIST keys behind `// telemetry-allow` escape hatches.
 */

/** Blacklisted attribute keys: raw PII, secrets, credentials, payload bodies. */
export const BLACKLIST = [
  "userId",
  "user_id",
  "peer",
  "chatId",
  "chat_id",
  "messageId",
  "message_id",
  "messageText",
  "message_text",
  "text",
  "phone",
  "email",
  "firstName",
  "lastName",
  "username",
  "authKey",
  "auth_key",
  "sessionString",
  "session_string",
  "apiHash",
  "api_hash",
  "accessToken",
  "access_token",
  "refreshToken",
  "refresh_token",
  "code",
  "state",
  "authorization",
  "cookie",
] as const;

/**
 * Events that must say who made the call: `client` and a hashed `userId`, or a spread of
 * `callerLogFields()` / a variable named `caller`. Otherwise errors cannot be grouped by client.
 */
export const CALLER_EVENTS = [
  "tool.call",
  "tool.duration",
  "tool.error",
  "tool.auth_error",
  "tool.not_connected",
  "rate_limit.exceeded",
] as const;

export interface Finding {
  file: string;
  line: number;
  key: string;
  snippet: string;
  /** `raw`: a blacklisted key is logged; `missing`: a caller event lacks this key. */
  kind: "raw" | "missing";
}

/**
 * Match logger.<level>( | logger[<level>]( | logger["<level>"]( | recordError(
 * | span.setAttributes(  | <ident>.setAttributes(  (tracer attrs object)
 * | withSpan(name, { attributes: {...} })  — caught by the `attributes:` shape
 *
 * The bracket form (`logger[level](...)`) is used in `src/middleware/access-log.ts`
 * to pick a severity from a runtime variable. Without this branch the grep
 * gate would silently miss any blacklisted attribute passed to that callsite.
 *
 * The `(?<!\.)` lookbehind on the bracket branch rejects `obj.logger[x](`
 * — only the bare `logger` identifier (matching the import) is in scope.
 *
 * `setAttributes(` covers the tracer's bulk-set path. The single-attr form
 * `setAttribute(key, value)` is two positional arguments, not an attrs literal,
 * so the same grep wouldn't catch it; the compile-time `SpanAttrs` whitelist
 * blocks it instead.
 */
const CALL_OPENER =
  /\b(?:logger\.(?:error|warn|info|debug)|(?<!\.)\blogger\s*\[\s*['"]?[a-zA-Z_]+['"]?\s*\]|recordError|setAttributes)\s*\(/;

/** Bounds of the attrs object after `from`; `${...}` inside a template message is not one. */
function attrsBounds(slice: string, from: number): [number, number] | null {
  let depth = 0;
  let start = -1;
  for (let p = from; p < slice.length; p++) {
    if (slice[p] === "{") {
      if (depth === 0) start = p;
      depth++;
    } else if (slice[p] === "}" && depth > 0) {
      depth--;
      if (depth === 0 && slice[start - 1] !== "$") return [start, p];
    }
  }
  return null;
}

/** Comments blanked out in place, so offsets and lines stay. `//` inside a URL is not a comment. */
function blankComments(code: string): string {
  const blank = (text: string) => text.replace(/[^\n]/g, " ");
  return code
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/(^|[\s,{])(\/\/.*)$/gm, (_all, before: string, comment: string) => before + blank(comment));
}

function hasKey(attrsBlob: string, key: string): boolean {
  return new RegExp(`[\\s,{]${key}\\s*[:,}]`).test(attrsBlob);
}

/** Scan one file's text for blacklisted keys inside logger/recordError attrs.
 * `path` is recorded verbatim in findings; pass whatever label is meaningful. */
export function scanText(text: string, path: string): Finding[] {
  const lines = text.split("\n");
  const findings: Finding[] = [];

  for (let i = 0; i < lines.length; i++) {
    if (!CALL_OPENER.test(lines[i])) continue;
    // Slice up to 20 lines or until balanced braces of the attrs object.
    const slice = lines.slice(i, Math.min(i + 20, lines.length)).join("\n");
    // Restrict scan to text between the first `{` after the call opener and matching `}`.
    const callIdx = slice.search(CALL_OPENER);
    const bounds = attrsBounds(slice, callIdx);
    if (!bounds) continue;
    const attrsBlob = slice.slice(bounds[0], bounds[1] + 1);
    const attrsLine = i + (slice.slice(0, bounds[0]).match(/\n/g) ?? []).length;

    const live = blankComments(attrsBlob);
    const loggedEvent = live.match(/\bevent\s*:\s*["'`]([^"'`]+)["'`]/)?.[1];
    const event = CALLER_EVENTS.find((name) => name === loggedEvent);
    if (event && !/\.\.\.\s*(caller\b|callerLogFields\()/.test(live)) {
      for (const key of ["userId", "client"]) {
        if (hasKey(live, key)) continue;
        findings.push({ file: path, line: attrsLine + 1, key, snippet: `event: "${event}"`, kind: "missing" });
      }
    }

    for (const key of BLACKLIST) {
      const safe = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      // Match `key:` (regular prop) or `key,` / `key }` / end-of-blob (shorthand prop).
      // Closing boundary excludes word chars so `userIdHash` doesn't trip on `userId`.
      const pattern = new RegExp(`(^|[\\s,{])${safe}\\s*(?::|,|\\})`, "gm");
      for (const m of live.matchAll(pattern)) {
        const beforeMatch = live.slice(0, m.index + m[0].length);
        const lineOffset = (beforeMatch.match(/\n/g) ?? []).length;
        const absLine = attrsLine + lineOffset;
        const sourceLine = lines[absLine] ?? "";
        // Allowlist: explicit opt-out comment OR value goes through logUser(
        if (sourceLine.includes("telemetry-allow")) continue;
        if (sourceLine.includes("logUser(")) continue;
        findings.push({
          file: path,
          line: absLine + 1,
          key,
          snippet: sourceLine.trim(),
          kind: "raw",
        });
      }
    }
  }

  return findings;
}
