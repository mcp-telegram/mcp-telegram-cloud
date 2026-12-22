import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ShapeOutput, ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { TelegramService } from "@overpod/mcp-telegram/service";
import { isTelegramAuthError } from "./auth-errors.js";
// Aliased: `config` is shadowed by a local per-tool registration object below.
import { config as appConfig } from "./config.js";
import { isDeadlineError, withDeadline } from "./deadline.js";
import type { DownloadStore } from "./download-store.js";
import {
  HeavyCallBusyError,
  type HeavySlot,
  heavyBusyMessage,
  heavyCallGate,
  heavyHoldMaxMs,
  isHeavyCall,
} from "./heavy-call-gate.js";
import { logger, logUser } from "./logger.js";
import {
  confirmSessionRevoked,
  UNCONFIRMED_REVOCATION_MESSAGE,
  UNCONFIRMED_REVOCATION_RETRY_MS,
} from "./session-confirm.js";
import type { SessionManager } from "./session-manager.js";
import { incr, observe, TOOL_CALLS, TOOL_DURATION, TOOL_TIMEOUTS } from "./telemetry/metrics.js";
import { getActiveSpanContext, SpanKind, withSpan } from "./telemetry/tracer.js";
import { toolErrorText } from "./tool-error-text.js";
import { deriveTitle, isGuardedDestructive } from "./tools/helpers.js";
import type { UploadStore } from "./upload-store.js";
import type { openUrlStream } from "./url-fetcher.js";

/** Without `accountId`, the active account is checked. */
export type RequireConnection = (accountId?: number) => Promise<string | null>;
/** `client` is the instance whose call failed, so only that session is judged dead (cloud#42). */
export type OnSessionRevoked = (client?: TelegramService) => Promise<void>;
/**
 * issue #19 — invoked when a tool call or its connection check breached its deadline.
 * The implementation (mcp-handler) drops the user's in-memory TelegramService so the next
 * call rebuilds it from the persisted session string. Non-destructive by contract: it must
 * never log out of Telegram, revoke OAuth, or delete the stored session.
 * `accountId` is the account the call was made for; it matters when no client is known yet.
 */
export type OnToolTimeout = (toolName: string, client?: TelegramService, accountId?: number) => void;
export type RateLimitCheck = (toolName: string) => string | null;
export type OnToolCall = (toolName: string, args?: unknown) => void;

/**
 * Tool calls currently executing, counted from the SDK callback entry to its settle.
 *
 * Shutdown waits for this as well as for HTTP requests: the SDK answers a call over an SSE
 * `Response` that is returned before the tool finishes, so the HTTP in-flight counter drops to
 * zero while the handler is still running. Force-closing connections at that point would cut a
 * write off after it reached Telegram but before its result reached the client.
 */
let toolCallsInFlight = 0;

export function getToolCallsInFlight(): number {
  return toolCallsInFlight;
}

/**
 * The `limit` a client asked for, when it is a finite number. Logged with `tool.call` so slow
 * or memory-heavy calls can be tied to the page size requested (several tools take an
 * unbounded `limit`). A number only: never any other argument value.
 */
export function numericLimitArg(args: unknown): number | undefined {
  if (!args || typeof args !== "object") return undefined;
  const limit = (args as { limit?: unknown }).limit;
  return typeof limit === "number" && Number.isFinite(limit) ? limit : undefined;
}

/** Phase 2.1 hook for tools whose annotation has `destructiveHint=true`. Returns
 * a human-readable error to short-circuit, or null to proceed. The hook is
 * responsible for writing its own audit row on deny — the registry only relays. */
export type DestructiveCheck = (toolName: string, args: unknown) => string | null;
/** Phase 2.1 result hook: invoked after a destructive tool finishes (success or
 * thrown). The registry passes a normalized outcome so the guard can record an
 * audit row without re-running its summarizer. */
export type DestructiveRecord = (toolName: string, args: unknown, result: "ok" | "error") => void;

export interface ToolAnnotations {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly openWorldHint: boolean;
}

export interface ToolDeps {
  readonly telegram: TelegramService;
  /** Owner of the active MCP session. Set by mcp-handler.ts; absent in unit-test fixtures
   * that exercise tools not requiring user identity. Phase X upload tools require it. */
  readonly userId?: string;
  /** Phase X: per-user pending uploads. Required for the 6 FS-bound tools
   * (`telegram-send-file/voice/video-note/album/story`, `telegram-set-profile-photo`). */
  readonly uploads?: UploadStore;
  readonly downloads?: DownloadStore;
  /** Account bound to the exact TelegramService captured for this call. */
  readonly sourceAccountId?: number;
  readonly sourceAttachmentId?: string;
  /** SSRF-hardened streaming URL fetcher. Required for the URL variant of the 6 upload-backed tools. */
  readonly openUrl?: typeof openUrlStream;
  /** v2.32.0 multi-account: session manager handle for the `accounts-*` tools. */
  readonly sessions?: SessionManager;
  /** v2.32.0: public-facing base URL used by `accounts-add` to build the QR-login link. */
  readonly baseUrl?: string;
}

type Args<TShape extends ZodRawShapeCompat> = ShapeOutput<TShape>;

export interface ToolDefinition<TShape extends ZodRawShapeCompat = ZodRawShapeCompat> {
  name: string;
  description: string;
  /**
   * Optional human-readable display title (MCP `tool.title`). The Claude Connectors
   * Directory requires every tool to carry one. When omitted, the registry derives it
   * from `name` via {@link deriveTitle}; set this only to override (e.g. acronyms).
   */
  title?: string;
  inputSchema?: TShape;
  annotations: ToolAnnotations;
  /** Skip requireConnection() — tool handles disconnected state itself (e.g. telegram-status). */
  skipRequireConnection?: boolean;
  /** Local snapshot reads don't need a live MTProto connection. */
  skipConnectionFor?: (args: Args<TShape>) => boolean;
  /**
   * Opt-in env flag: tool is registered only when `process.env[requiresEnv] === "1"`.
   * Mirrors upstream's opt-in pattern (e.g. MCP_TELEGRAM_ENABLE_GROUP_CALLS) so self-hosters
   * can disable categories of tools by overriding the env in their image/compose.
   */
  requiresEnv?: string;
  /** Synchronous pre-handler check, runs after rate-limit but before requireConnection. */
  preValidate?: (args: Args<TShape>) => CallToolResult | null;
  /** Main handler. Errors thrown propagate to handleToolError unless onError handles them. */
  handler: (args: Args<TShape>, deps: ToolDeps) => Promise<CallToolResult>;
  /** Custom error mapper. Return a result to short-circuit, null to fall through to default. */
  onError?: (e: unknown) => CallToolResult | null | Promise<CallToolResult | null>;
}

/**
 * `tool:env` pairs already reported as env-gated in this process. See the dedupe rationale
 * at the `tool.skipped` call site.
 */
const loggedSkips = new Set<string>();

/** Test-only: clear the per-process `tool.skipped` dedupe set. */
export function resetSkipLogDedupe(): void {
  loggedSkips.clear();
}

export const SESSION_REVOKED_MSG =
  "Telegram session was revoked or expired. Please reconnect: Disconnect → Connect again in your app settings.";

/**
 * Tools allowed the long budget (`config.toolTimeoutSlowMs`): they move bytes over the
 * wire or wait on Telegram-side processing, so minutes are normal rather than a symptom.
 * Everything else gets `config.toolTimeoutMs`.
 */
export const SLOW_TOOLS: ReadonlySet<string> = new Set([
  "telegram-send-file",
  "telegram-send-voice",
  "telegram-send-video-note",
  "telegram-send-album",
  "telegram-send-story",
  "telegram-edit-story",
  "telegram-set-profile-photo",
  "telegram-download-media",
  "telegram-transcribe-audio",
  "telegram-get-transcription",
]);

/** Budget for one tool, in ms. Exported for the guard test. */
export function toolBudgetMs(toolName: string): number {
  return SLOW_TOOLS.has(toolName) ? appConfig.toolTimeoutSlowMs : appConfig.toolTimeoutMs;
}

/**
 * Outer backstop for the whole connection check.
 *
 * `requireConnection` can legitimately spend up to one connect budget inside
 * `ensureActiveSession` and another on its own `ensureConnected()`, and both of those mark
 * their own precise target when they expire. This wrapper exists only for the case where
 * neither fires — so it must be comfortably larger than their sum, otherwise it would cut
 * in first, win the race, and throw away the accurate attribution (review finding).
 */
function connectBackstopMs(): number {
  return appConfig.telegramConnectTimeoutMs > 0 ? appConfig.telegramConnectTimeoutMs * 3 : 0;
}

/** Budget that applies at a given stage — used only as a fallback when a deadline error
 *  arrives without its own `timeoutMs` (cross-module-instance case). Exported for the test
 *  that pins the review finding: a connect-stage breach must not report the tool budget. */
export function stageBudgetMs(toolName: string, stage: "connect" | "handler"): number {
  return stage === "connect" ? connectBackstopMs() : toolBudgetMs(toolName);
}

/**
 * Log + count a deadline breach and hand the session to `onToolTimeout` for a
 * memory-only rebuild. Never throws: self-healing is best-effort and must not turn a
 * timeout into a second failure on the response path.
 */
function reportTimeout(
  toolName: string,
  timeoutMs: number,
  stage: "connect" | "handler",
  onToolTimeout: OnToolTimeout | undefined,
  client?: TelegramService,
  accountId?: number,
): void {
  // Fallback must match the STAGE that timed out (review finding): using the tool budget
  // for a connect-stage breach reported "timed out at connect after 180000ms" when the
  // connect budget was 15s, which would send an operator hunting the wrong knob.
  const budget = Number.isFinite(timeoutMs) ? timeoutMs : stageBudgetMs(toolName, stage);
  logger.warn(`Tool ${toolName} timed out at ${stage} after ${budget}ms`, {
    component: "tools",
    event: "tool.timeout",
    tool: toolName,
    reason: stage,
    durationMs: budget,
  });
  incr(TOOL_TIMEOUTS, { tool: toolName, stage });
  try {
    onToolTimeout?.(toolName, client, accountId);
  } catch (err) {
    logger.error(`onToolTimeout hook failed for ${toolName}: ${(err as Error).message}`, {
      component: "tools",
      event: "tool.timeout.hook_failed",
      tool: toolName,
    });
  }
}

/**
 * A timeout is NOT proof the action did not happen — promises are not cancellable, so the
 * Telegram call may still land. The wording says so explicitly, because the failure mode
 * we are guarding against is an agent "retrying" a send that already went through.
 */
function timeoutMessage(toolName: string, timeoutMs: number, stage: "connect" | "handler" = "handler"): string {
  // `isDeadlineError` also accepts a same-named error from another module instance, which
  // may not carry our fields — never render `NaNs` into a user-facing string.
  const seconds = Number.isFinite(timeoutMs)
    ? Math.round(timeoutMs / 1000)
    : Math.round(stageBudgetMs(toolName, stage) / 1000);
  return (
    `Telegram did not answer ${toolName} within ${seconds}s, so the call was abandoned. ` +
    "The connection has been reset and the next call will reconnect automatically. " +
    "Note the operation may still have completed on Telegram's side — check before retrying a send or delete."
  );
}

/**
 * Who made the call, in the same form `tool.call` already logs it (hashed user + MCP client).
 *
 * `tool.duration` / `tool.error` used to carry only the tool name, so slow or failing calls
 * could not be told apart as "one heavy user" vs "everyone": a single user whose calls queue
 * behind their own per-user lock routinely pushes 20-35% of all calls over 5s, which made a
 * tool-latency alert impossible. With these fields the alert can count distinct users.
 */
type CallerLogFields = { userId?: string; client?: string };

function callerLogFields(opts: Pick<RegisterAllOptions, "userId" | "clientName">): CallerLogFields {
  return {
    ...(opts.userId !== undefined && { userId: logUser(opts.userId) }),
    ...(opts.clientName !== undefined && { client: opts.clientName }),
  };
}

async function handleToolError(
  e: unknown,
  onRevoked: OnSessionRevoked,
  toolName: string,
  caller: CallerLogFields = {},
  client?: TelegramService,
): Promise<CallToolResult> {
  const msg = (e as Error).message ?? String(e);
  // Only a real Telegram RPC error counts: text matching let a chat title or a remote URL
  // inside an error message revoke a healthy session.
  if (isTelegramAuthError(e)) {
    // Many calls (profile photos, media, stickers) fetch bytes through a file DC's exported
    // authorization, which Telegram can drop while the account is fine: revoke only once
    // the main connection confirms it.
    const confirmed = client ? await confirmSessionRevoked(client) : true;
    logger.warn(`Auth error in ${toolName}: ${msg}`, {
      component: "tools",
      event: "tool.auth_error",
      tool: toolName,
      outcome: confirmed ? "revoked" : "unconfirmed",
      ...caller,
    });
    if (!confirmed) {
      return {
        content: [
          {
            type: "text",
            text: `[ACCOUNT_UNAVAILABLE retryable retryAfterMs=${UNCONFIRMED_REVOCATION_RETRY_MS}] ${UNCONFIRMED_REVOCATION_MESSAGE}`,
          },
        ],
        isError: true,
      };
    }
    onRevoked(client).catch(() => {});
    return { content: [{ type: "text", text: SESSION_REVOKED_MSG }], isError: true };
  }
  const logged = loggableToolError(msg);
  logger.error(`Tool error in ${toolName}: ${logged}`, {
    component: "tools",
    event: "tool.error",
    tool: toolName,
    error: logged,
    ...tlParseErrorFields(e),
    ...caller,
  });
  return { content: [{ type: "text", text: toolErrorText(msg) }], isError: true };
}

/**
 * teleproto's TypeNotFoundError ("Could not find a matching Constructor ID…") names the unknown
 * constructor only on its second line, which loggableToolError drops. Its numeric fields are
 * safe to log (no user content) and identify the TL object teleproto failed to read; the
 * remaining bytes themselves may hold message text and are never logged, only their count.
 */
export function tlParseErrorFields(e: unknown): { tlConstructorId?: string; tlRemainingBytes?: number } {
  let current: unknown = e;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    const { invalidConstructorId: id, remaining } = current as { invalidConstructorId?: unknown; remaining?: unknown };
    if (typeof id === "number" && Number.isFinite(id)) {
      const length = (remaining as { length?: unknown } | undefined)?.length;
      return {
        tlConstructorId: `0x${(id >>> 0).toString(16).padStart(8, "0")}`,
        ...(typeof length === "number" && { tlRemainingBytes: length }),
      };
    }
    current = (current as { cause?: unknown }).cause;
  }
  return {};
}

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
  const multi = /^(?:Error: )?((?:Network|Temporary) error after \d+ retries: )?Multiple chats match "/i.exec(msg);
  if (multi) return `${multi[1] ?? ""}Multiple chats match "…".`;
  // The whole text is core's template, so nothing else the user typed or owns is in it.
  const notFound = /^(?:Error: )?Cannot find chat "(-?\d{1,20})"([\s\S]*)$/.exec(msg);
  if (notFound?.[1] && notFound[2] === NOT_FOUND_TAIL) {
    return `Cannot find chat "${loggableChatRef(notFound[1])}"${NOT_FOUND_TAIL}`;
  }
  // Mask first, across lines: the typed reference may itself contain quotes or a newline.
  // Greedy up to the last quote before a sentence end.
  const masked = msg.replace(/\b(chats? match|chat) "[\s\S]*"(?=\.)/gi, '$1 "…"');
  return (masked.split("\n", 1)[0] ?? "").slice(0, 300);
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

export interface RegisterAllOptions {
  /** Client of the given account of this user; without a number, of the active one. */
  getTelegram: (accountId?: number) => TelegramService;
  requireConnection: RequireConnection;
  onSessionRevoked?: OnSessionRevoked;
  /** issue #19 — called on a deadline breach so the stale session can be dropped. */
  onToolTimeout?: OnToolTimeout;
  onToolCall?: OnToolCall;
  checkRateLimit?: RateLimitCheck;
  /** Pre-handler check for destructive tools (annotation `destructiveHint=true`).
   * Skipped for non-destructive tools — they never reach the guard.
   * Both `checkDestructive` and `recordDestructive` should be wired together;
   * the registry will not call one without the other being meaningful. */
  checkDestructive?: DestructiveCheck;
  recordDestructive?: DestructiveRecord;
  /** Phase X: piped through to {@link ToolDeps.userId} for upload-backed tools.
   *  Also logged (hashed via logUser) on tool.duration / tool.error / tool.auth_error. */
  userId?: string;
  /** MCP client name ("Claude", "ChatGPT", …), logged on tool.duration / tool.error. */
  clientName?: string;
  /** Phase X: piped through to {@link ToolDeps.uploads}. */
  uploads?: UploadStore;
  downloads?: DownloadStore;
  /** Piped through to {@link ToolDeps.openUrl}. */
  openUrl?: typeof openUrlStream;
  /** v2.32.0: piped through to {@link ToolDeps.sessions} for `accounts-*` tools. */
  sessions?: SessionManager;
  /** v2.32.0: piped through to {@link ToolDeps.baseUrl}. */
  baseUrl?: string;
}

/** The account a call belongs to: its number plus the session generation behind it. */
interface CallAccount {
  accountId?: number | undefined;
  /** Absent when the account has no stored session (never signed in, or revoked). */
  attachmentId?: string | undefined;
}

function activeAccount(sessions: SessionManager | undefined, userId: string | undefined): CallAccount {
  if (!sessions || userId === undefined) return {};
  const accountId = sessions.getActiveAccountId(userId);
  return { accountId, attachmentId: sessions.getAccountAttachmentId?.(userId, accountId) ?? undefined };
}

const sameAccount = (a: CallAccount, b: CallAccount): boolean =>
  a.accountId === b.accountId && a.attachmentId === b.attachmentId;

/**
 * Wire a list of ToolDefinition entries onto an MCP server, applying common cross-cutting concerns
 * (rate-limit check → onToolCall logging → connection check → handler invocation → duration logging
 * → centralized error mapping).
 */
export function registerAllTools(server: McpServer, tools: readonly ToolDefinition[], opts: RegisterAllOptions): void {
  const onRevoked = opts.onSessionRevoked ?? (async () => {});
  const caller = callerLogFields(opts);

  for (const tool of tools) {
    if (tool.requiresEnv && process.env[tool.requiresEnv] !== "1") {
      // Registration runs once per MCP session, but which tools are env-gated is a
      // process-level constant, so re-logging it per session said nothing new and made
      // `tool.skipped` ~45% of all log volume (136k records/week against 10k tool calls).
      // Emit once per process: same diagnostic for self-hosters, no per-session repetition.
      // Keyed by tool AND env var: two definitions gated on different flags must each be
      // reported, so the dedupe can never hide a distinct skip reason.
      const skipKey = `${tool.name}:${tool.requiresEnv}`;
      if (!loggedSkips.has(skipKey)) {
        loggedSkips.add(skipKey);
        logger.info(`Skipping tool ${tool.name}: env ${tool.requiresEnv} not set`, {
          component: "tools",
          event: "tool.skipped",
          tool: tool.name,
          env: tool.requiresEnv,
        });
      }
      continue;
    }

    const config: {
      title: string;
      description: string;
      annotations: ToolAnnotations & { title?: string };
      inputSchema?: ZodRawShapeCompat;
    } = {
      title: tool.title ?? deriveTitle(tool.name),
      description: tool.description,
      annotations: tool.annotations,
    };
    // The same title again inside the annotations: the Claude directory portal checks
    // `annotations.title` (Software Directory Policy 1E), not the top-level `tool.title`,
    // and flagged all 174 tools without it. Additive only: the value is identical and no
    // hint changes, so the tool contract under OpenAI review is untouched.
    config.annotations = { ...tool.annotations, title: config.title };
    if (tool.inputSchema) config.inputSchema = tool.inputSchema;

    // Gated set, not the raw hint: CONFIRMED_WRITE tools carry destructiveHint for the
    // host's confirmation prompt but must not require the destructive opt-in.
    const isDestructive = isGuardedDestructive(tool.annotations);

    const currentAccount = () => activeAccount(opts.sessions, opts.userId);

    /** Refusal for a call whose account is no longer the active one; nothing was done. */
    // biome-ignore lint/suspicious/noExplicitAny: same opaque args as in invoke.
    const accountChanged = (args: any): CallToolResult => {
      logger.info(`Tool ${tool.name} not started: active account changed`, {
        component: "tools",
        event: "tool.account_changed",
        tool: tool.name,
        ...caller,
      });
      // checkDestructive already approved this call, so its audit trail needs an outcome.
      if (isDestructive) opts.recordDestructive?.(tool.name, args, "error");
      return {
        content: [
          {
            type: "text",
            text:
              `The active Telegram account changed while this ${tool.name} call was waiting, so it was not started. ` +
              "Check the active account with telegram-accounts-current, then call it again.",
          },
        ],
        isError: true,
      };
    };

    const invoke = async (rawArgs: unknown, signal?: AbortSignal): Promise<CallToolResult> => {
      // The call was made for the account active now. Waiting (for another listing, for the
      // connection) must not hand it another one, whether the user switched accounts or an
      // import replaced the session behind the same account number (a new session gets a new
      // attachment id).
      const account = currentAccount();
      opts.onToolCall?.(tool.name, rawArgs);
      const limitErr = opts.checkRateLimit?.(tool.name);
      if (limitErr) return { content: [{ type: "text", text: limitErr }] };

      // biome-ignore lint/suspicious/noExplicitAny: SDK passes opaque args; tool handler casts via shape.
      const args = (rawArgs ?? {}) as any;

      const preErr = tool.preValidate?.(args);
      if (preErr) return preErr;

      if (isDestructive && opts.checkDestructive) {
        const destErr = opts.checkDestructive(tool.name, args);
        if (destErr) return { content: [{ type: "text", text: destErr }], isError: true };
      }

      // One large listing per user at a time (see heavy-call-gate.ts). Taken before the
      // connection check so a call that gives up waiting never touches Telegram.
      const limit = numericLimitArg(args);
      let slot: HeavySlot | undefined;
      let waitStart = 0;
      // The demo account behind a live review link is never queued: directory reviewers
      // share it, and limits must not cut review accounts (directory-review guardrail 4).
      if (
        opts.userId !== undefined &&
        isHeavyCall(tool.name, limit) &&
        opts.sessions?.isReviewAccount(opts.userId) !== true
      ) {
        waitStart = Date.now();
        try {
          slot = await heavyCallGate.acquire(opts.userId, {
            waitMs: appConfig.heavyCallWaitMs,
            // Backstop for work that never settles: a wedged fetch must not block this
            // user's large listings forever (issue #19).
            holdMaxMs: heavyHoldMaxMs(toolBudgetMs(tool.name)),
            ...(signal !== undefined && { signal }),
          });
        } catch (e) {
          if (!(e instanceof HeavyCallBusyError)) throw e;
          logger.warn(`Tool ${tool.name} not started: large listing already running`, {
            component: "tools",
            event: "tool.heavy_busy",
            tool: tool.name,
            reason: e.reason,
            durationMs: Date.now() - waitStart,
            ...(limit !== undefined && { argLimit: limit }),
            ...caller,
          });
          return {
            content: [{ type: "text", text: heavyBusyMessage(tool.name, appConfig.heavyCallWaitMs, e.reason) }],
            isError: true,
          };
        }
      }
      // Everything after the slot was granted runs under this finally, so a throw anywhere
      // (even re-reading the account) frees the slot at once instead of at the backstop.
      try {
        if (slot !== undefined) {
          if (!sameAccount(currentAccount(), account)) return accountChanged(args);
          const waited = Date.now() - waitStart;
          if (waited >= 1000) {
            logger.info(`Tool ${tool.name} waited ${waited}ms for a previous large listing`, {
              component: "tools",
              event: "tool.heavy_wait",
              tool: tool.name,
              durationMs: waited,
              ...(limit !== undefined && { argLimit: limit }),
              ...caller,
            });
          }
        }
        return await runTool(args, slot, account);
      } finally {
        // The handler took over the slot if it started; otherwise free it now.
        slot?.releaseIfIdle();
      }
    };

    const runTool = async (
      // biome-ignore lint/suspicious/noExplicitAny: same opaque args as in invoke.
      args: any,
      slot: HeavySlot | undefined,
      account: CallAccount,
    ): Promise<CallToolResult> => {
      const skipConnection = tool.skipRequireConnection || tool.skipConnectionFor?.(args) === true;
      if (!skipConnection) {
        // Bounded even though requireConnection swallows its own errors: it reaches
        // GramJS `ensureConnected()` through the per-user lock, which is exactly where
        // issue #19's permanent wedge formed.
        let connErr: string | null;
        try {
          connErr = await withDeadline(`connect:${tool.name}`, connectBackstopMs(), () =>
            opts.requireConnection(account.accountId),
          );
        } catch (e) {
          if (!isDeadlineError(e)) throw e;
          // No client handle exists yet at this stage — the hang happened while obtaining
          // one — so the hook gets the call's account instead of "whatever is active now".
          reportTimeout(tool.name, e.timeoutMs, "connect", opts.onToolTimeout, undefined, account.accountId);
          if (isDestructive) {
            // Review finding: `checkDestructive` already approved (and charged) this call,
            // so returning here without a result row left the audit trail claiming a
            // destructive action was authorised and never resolved.
            opts.recordDestructive?.(tool.name, args, "error");
          }
          return {
            content: [{ type: "text", text: timeoutMessage(tool.name, e.timeoutMs, "connect") }],
            isError: true,
          };
        }
        if (connErr) {
          // After a switch or an import the error is about the other session. No session at all
          // (revoked) is not another account: the error's own text must get through. One read,
          // since another container may remove the session between two.
          const now = currentAccount();
          if (now.attachmentId !== undefined && !sameAccount(now, account)) return accountChanged(args);
          if (isDestructive) opts.recordDestructive?.(tool.name, args, "error");
          return { content: [{ type: "text", text: connErr }] };
        }
      }

      // Wrap handler in a child span. Parent context (HTTP server-span) is
      // picked up via AsyncLocalStorage from the surrounding request — when
      // the tool is invoked outside an HTTP context (rare; SDK direct call),
      // the span becomes a fresh root, which is fine for trace exploration.
      const parent = getActiveSpanContext() ?? null;
      const start = Date.now();
      return withSpan(
        `mcp.tool ${tool.name}`,
        {
          kind: SpanKind.INTERNAL,
          parent,
          attributes: { component: "mcp", "mcp.tool": tool.name },
        },
        async (span) => {
          // Hoisted out of the try so the catch can fence the timeout report to the exact
          // client this call used (review finding): reporting against "whatever is pooled
          // now" can discard a session that a concurrent call already rebuilt.
          let handlerClient: TelegramService | undefined;
          try {
            // The client below is looked up by this same account, not by "the active one", so a
            // switch landing right after the check (another container during a rolling update)
            // cannot redirect the call either.
            if (!sameAccount(currentAccount(), account)) return accountChanged(args);
            // For tools that skip requireConnection (e.g. accounts-list runs
            // even when no Telegram session is alive) `getTelegram()` can throw.
            // The handler is opted out via `skipRequireConnection: true` and
            // works through `sessions` instead, so we tolerate the absence.
            let telegram: TelegramService;
            try {
              telegram = opts.getTelegram(account.accountId);
            } catch (err) {
              if (!skipConnection) throw err;
              // SAFETY: reached only when `tool.skipRequireConnection` is true (guarded on
              // the line above). Those handlers are contractually barred from dereferencing
              // `deps.telegram` — they work through `deps.sessions` instead — so the value is
              // never observed. The cast keeps `telegram` non-nullable in ToolDeps for the
              // other ~170 tools rather than forcing a null check into every one of them.
              telegram = undefined as unknown as TelegramService;
            }
            handlerClient = telegram;
            const deps: ToolDeps = {
              telegram,
              ...(account.accountId !== undefined && { sourceAccountId: account.accountId }),
              ...(account.attachmentId !== undefined && { sourceAttachmentId: account.attachmentId }),
              ...(opts.userId !== undefined && { userId: opts.userId }),
              ...(opts.uploads !== undefined && { uploads: opts.uploads }),
              ...(opts.downloads !== undefined && { downloads: opts.downloads }),
              ...(opts.openUrl !== undefined && { openUrl: opts.openUrl }),
              ...(opts.sessions !== undefined && { sessions: opts.sessions }),
              ...(opts.baseUrl !== undefined && { baseUrl: opts.baseUrl }),
            };
            // The slot can expire (backstop) while connecting took unusually long; never start
            // a large listing next to the one that took the slot over.
            if (slot !== undefined && !slot.isHeld()) {
              return {
                content: [{ type: "text", text: heavyBusyMessage(tool.name, appConfig.heavyCallWaitMs, "lost") }],
                isError: true,
              };
            }
            const result = await withDeadline(`tool:${tool.name}`, toolBudgetMs(tool.name), () => {
              const work = tool.handler(args, deps);
              // The deadline only stops us waiting; the fetch keeps running and keeps the
              // heap busy, so the slot is freed when the work itself settles.
              slot?.holdUntil(work);
              return work;
            });
            const duration = Date.now() - start;
            const outcome = result.isError === true ? "error" : "ok";
            span.setAttribute("mcp.outcome", outcome);
            incr(TOOL_CALLS, { tool: tool.name, outcome });
            observe(TOOL_DURATION, duration, { tool: tool.name, outcome });
            logger.info(`Tool ${tool.name} completed in ${duration}ms`, {
              component: "tools",
              event: "tool.duration",
              tool: tool.name,
              durationMs: duration,
              ...caller,
            });
            if (isDestructive) {
              // `result.isError === true` is the convention for handler-returned faults;
              // record those as 'error' so the audit page distinguishes denied/error/ok.
              opts.recordDestructive?.(tool.name, args, outcome);
            }
            return result;
          } catch (e) {
            const duration = Date.now() - start;
            const timedOut = isDeadlineError(e);
            const outcome = timedOut ? "timeout" : "error";
            span.setAttribute("mcp.outcome", outcome);
            incr(TOOL_CALLS, { tool: tool.name, outcome });
            observe(TOOL_DURATION, duration, { tool: tool.name, outcome });
            // Until v2.59.0 `tool.duration` was logged only on the success path, so the
            // duration of everything that failed was invisible in SigNoz — which is part of
            // why issue #19 took guesswork to confirm. Failures now carry it too.
            logger.info(`Tool ${tool.name} failed after ${duration}ms`, {
              component: "tools",
              event: "tool.duration",
              tool: tool.name,
              durationMs: duration,
              outcome,
              ...caller,
            });
            if (isDestructive) {
              opts.recordDestructive?.(tool.name, args, "error");
            }
            if (timedOut) {
              reportTimeout(tool.name, e.timeoutMs, "handler", opts.onToolTimeout, handlerClient);
              return {
                content: [{ type: "text", text: timeoutMessage(tool.name, e.timeoutMs, "handler") }],
                isError: true,
              };
            }
            const custom = await tool.onError?.(e);
            if (custom) return custom;
            return await handleToolError(e, onRevoked, tool.name, caller, handlerClient);
          }
        },
      );
    };

    server.registerTool(tool.name, config, async (rawArgs: unknown, extra?: { signal?: AbortSignal }) => {
      toolCallsInFlight++;
      try {
        // With an input schema the SDK passes (args, extra); without one the only argument
        // is `extra` itself, and no heavy tool lacks a schema.
        return await invoke(rawArgs, tool.inputSchema ? extra?.signal : undefined);
      } finally {
        toolCallsInFlight--;
      }
    });
  }
}
