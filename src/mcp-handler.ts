import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { TelegramService } from "@overpod/mcp-telegram/service";
import { AccountSignedOutError } from "./account-signed-out.js";
import { isAuthErrorMessage } from "./auth-errors.js";
import { config, iconPng256Url, iconPngUrl, iconUrl } from "./config.js";
import { isDeadlineError, withDeadline } from "./deadline.js";
import { type DestructiveGuard, summarizeArgs } from "./destructive-guard.js";
import { DownloadStore } from "./download-store.js";
import { MCP_SSE_KEEP_ALIVE_MS } from "./http-timeouts.js";
import { logger, logUser } from "./logger.js";
import { CLIENT_CLASSES, type ClientClass, classifyClient } from "./middleware/classify-client.js";
import type { OAuthProvider } from "./oauth.js";
import type { SessionManager } from "./session-manager.js";
import { incr, RATE_LIMIT_HITS } from "./telemetry/metrics.js";
import { installCallToolInterceptor } from "./tool-call-interceptor.js";
import { numericLimitArg, SESSION_REVOKED_MSG } from "./tool-registry.js";
import { ARG_ALIASES, registerAllAllowedTools } from "./tools.js";
import type { UploadStore } from "./upload-store.js";
import { openUrlStream } from "./url-fetcher.js";
import type { UsageTracker } from "./usage.js";

/** Map of MCP session ID → transport (for multi-request sessions) */
const transports = new Map<string, WebStandardStreamableHTTPServerTransport>();
/** Download tickets shared by MCP chunk reads and HTTP downloads; lost on restart. */
export const downloads = new DownloadStore();

/** Map of MCP session ID → userId (to track which user owns which session) */
const sessionOwners = new Map<string, string>();

/** Count of active MCP sessions per userId */
const activeSessionCount = new Map<string, number>();

/**
 * Last-activity timestamp (epoch ms) per session id. Bumped on every
 * `handleMcpRequest` hit (init + every session-reuse) so the reaper can
 * tell live-but-idle from abandoned. Stored alongside `transports` rather
 * than inside it so the reaper can iterate without disturbing the existing
 * Map shape used by the SDK plumbing.
 */
const lastActivity = new Map<string, number>();

/**
 * Active MCP transport sessions broken down by UA-classified client.
 * Each entry counts open SSE/streamable-http transports — incremented in
 * `onsessioninitialized`, decremented in `onsessionclosed`. The companion
 * `sessionClient` map records the class captured at session start so
 * decrement bills the same bucket even if the close handler fires after
 * the request UA is gone.
 *
 * Cardinality bounded by {@link CLIENT_CLASSES}. Read by the
 * `mcp.sessions.by_client` gauge providers in `server.tsx`.
 */
const activeSessionsByClient = new Map<ClientClass, number>();
const sessionClient = new Map<string, ClientClass>();

/** Read the current active-session count for a single client class. */
/**
 * cloud#42 — Telegram rejected a user's stored session. Log the account out locally and
 * invalidate its OAuth tokens: the client then gets 401, its refresh fails and it sends the
 * user back through QR login, instead of opening a new MCP session every few minutes that
 * retries a connect Telegram will never accept. Wired into `SessionManager.setOnSessionDead`.
 */
export function createDeadSessionHandler(
  sessions: SessionManager,
  oauth: OAuthProvider,
): (userId: string, sessionFp: string) => Promise<void> {
  return async (userId, sessionFp) => {
    const uid = logUser(userId);
    logger.warn(`Session revoked, cleaning up`, { component: "cloud", userId: uid, event: "session.revoked" }); // telemetry-allow: uid = logUser(userId) hashed above
    await sessions.destroyDeadSession(userId, sessionFp, () => {
      const revoked = oauth.revokeAllUserTokens(userId);
      logger.info(`OAuth tokens invalidated after session revoke: ${revoked}`, {
        component: "oauth",
        userId: logUser(userId),
        event: "oauth.token.revoke_on_session_death",
      });
    });
  };
}

export function getActiveSessionsByClient(client: ClientClass): number {
  return activeSessionsByClient.get(client) ?? 0;
}

/**
 * MCP requests currently being served.
 *
 * Distinct from the session counts above, and the distinction is the whole
 * point: a Streamable HTTP session outlives the request that created it and
 * only disappears when the client disconnects or the idle reaper evicts it. A
 * connected-but-quiet client therefore keeps a session open indefinitely.
 *
 * Shutdown must wait for work, not for connections. Waiting for sessions to
 * reach zero meant every deploy burned the full drain timeout and then killed
 * whatever was in flight anyway.
 */
let inFlightRequests = 0;

export function getInFlightMcpRequests(): number {
  return inFlightRequests;
}

/**
 * Test-only: simulate session lifecycle without spinning up a full MCP transport.
 * Mirrors the increment/decrement done in `onsessioninitialized`/`onsessionclosed`
 * so tests can assert read-side correctness and decrement-on-zero behavior.
 *
 * Asserts on duplicate-`sid` track to surface test bugs early — production
 * `onsessioninitialized` is guarded by the SDK's `_initialized` flag, so a
 * second init for the same transport is unreachable; a test that double-tracks
 * is almost certainly a typo.
 *
 * Note: these helpers cover the gauge-only counts. The full transport
 * iteration path (the surface the v2.20.0 over-claim couldn't catch) is
 * exercised by the reaper tests via `_trackFullSessionForTest`.
 * @internal
 */
export function _trackSessionForTest(sid: string, client: ClientClass): void {
  if (sessionClient.has(sid)) {
    throw new Error(`_trackSessionForTest: sid "${sid}" already tracked — likely a test bug`);
  }
  sessionClient.set(sid, client);
  activeSessionsByClient.set(client, (activeSessionsByClient.get(client) ?? 0) + 1);
}

/**
 * Test-only: register a fully-fledged tracked session in the same shape as
 * production `onsessioninitialized` (transports + sessionClient + counts +
 * lastActivity), with an injected mock transport. Exists so reaper tests can
 * exercise the iteration path over `transports` without spinning up a real
 * `WebStandardStreamableHTTPServerTransport`.
 *
 * @param mockTransport stub object exposing at least `close()`
 * @internal
 */
export function _trackFullSessionForTest(
  sid: string,
  client: ClientClass,
  userId: string,
  // biome-ignore lint/suspicious/noExplicitAny: test-only mock
  mockTransport: any,
  lastActivityMs: number,
): void {
  if (sessionClient.has(sid)) {
    throw new Error(`_trackFullSessionForTest: sid "${sid}" already tracked — likely a test bug`);
  }
  sessionClient.set(sid, client);
  activeSessionsByClient.set(client, (activeSessionsByClient.get(client) ?? 0) + 1);
  transports.set(sid, mockTransport);
  sessionOwners.set(sid, userId);
  activeSessionCount.set(userId, (activeSessionCount.get(userId) ?? 0) + 1);
  lastActivity.set(sid, lastActivityMs);
}

/** @internal */
export function _untrackSessionForTest(sid: string): void {
  if (!sessionClient.has(sid)) return; // idempotent — mirrors teardownSession's guard
  const cls = sessionClient.get(sid) ?? "other";
  sessionClient.delete(sid);
  const prev = activeSessionsByClient.get(cls) ?? 0;
  if (prev > 1) activeSessionsByClient.set(cls, prev - 1);
  else activeSessionsByClient.delete(cls);
}

/** @internal */
export function _resetSessionTrackingForTest(): void {
  activeSessionsByClient.clear();
  sessionClient.clear();
  lastActivity.clear();
  transports.clear();
  sessionOwners.clear();
  activeSessionCount.clear();
  if (reaperTimer) {
    clearInterval(reaperTimer);
    reaperTimer = null;
  }
}

/**
 * Module-level teardown shared by the request-handler `onsessionclosed` /
 * `transport.onclose` callbacks AND the idle reaper. Decrements the
 * `mcp.sessions.by_client` gauge buckets, drops the transport from `transports`,
 * fires Telegram-disconnect (NOT logOut/destroy) when this was the last live MCP
 * session for the user — session_string stays in SQLite so the next tool call
 * from any client (Claude, ChatGPT, …) resumes via `getOrCreateSession` without
 * a forced QR re-login.
 *
 * `destroyUserSession` (logOut + DELETE) is reserved for explicit OAuth revoke
 * (`/oauth/revoke`) and Telegram-side session revocation (`onSessionRevoked`).
 * The previous cleanup-timer path conflated idle-eviction with explicit
 * disconnect and cross-killed all clients sharing a userId after 15 min idle.
 *
 * Idempotent — second call for same sid is a no-op (guard via `sessionClient.has`).
 *
 * @internal — exported only because the reaper lives in this same module;
 *             not meant for external callers.
 */
function teardownSessionImpl(sid: string, userId: string, sessions: SessionManager | null): void {
  if (!sessionClient.has(sid)) return; // already torn down via the other path
  transports.delete(sid);
  sessionOwners.delete(sid);
  lastActivity.delete(sid);

  const cls = sessionClient.get(sid) ?? "other";
  sessionClient.delete(sid);
  const prev = activeSessionsByClient.get(cls) ?? 0;
  if (prev > 1) {
    activeSessionsByClient.set(cls, prev - 1);
  } else {
    activeSessionsByClient.delete(cls);
  }

  const remaining = (activeSessionCount.get(userId) ?? 1) - 1;
  activeSessionCount.set(userId, remaining);
  logger.info(`MCP session closed: ${sid}`, {
    component: "cloud",
    userId: logUser(userId),
    event: "session.close",
    sessionId: sid,
    remaining,
    clientClass: cls,
  });

  // Only disconnect Telegram when the LAST MCP session for this user closes.
  if (remaining > 0) return;
  activeSessionCount.delete(userId);

  // Reaper passes `sessions=null` for users we don't own (defensive — should
  // not happen in practice since reaper iterates only `transports`, all of
  // which were registered through a request handler that knows `sessions`).
  if (!sessions) return;

  // Releases the GramJS instance from memory; session_string is preserved in
  // SQLite so any subsequent client request resurrects via `getOrCreateSession`.
  sessions.disconnectUser(userId);
}

/**
 * Reap MCP transport sessions whose last activity is older than {@link config.mcpIdleReapMs}.
 * Closes the transport (which fires our `onclose` → teardown chain when SDK
 * cooperates) AND drives `teardownSessionImpl` directly to cover the case
 * where `transport.close()` does not fire `onclose` (e.g. transport already
 * detached from its stream — same SDK shape we observed in v2.20.0 review).
 *
 * Idempotent — if a sid is already gone from `sessionClient`, teardown is a no-op.
 *
 * @param nowMs current time in epoch milliseconds — injectable for tests
 * @returns count of sessions reaped
 */
export function reapIdleSessions(nowMs: number = Date.now()): number {
  const threshold = config.mcpIdleReapMs;
  if (threshold <= 0) return 0; // disabled
  const sessions = reaperSessionManager;
  let reaped = 0;
  // Snapshot keys to avoid mutating during iteration.
  const sids = Array.from(transports.keys());
  for (const sid of sids) {
    const seen = lastActivity.get(sid) ?? 0;
    if (nowMs - seen <= threshold) continue;

    const transport = transports.get(sid);
    const userId = sessionOwners.get(sid) ?? "unknown";
    const cls = sessionClient.get(sid) ?? "other";
    logger.info(`Reaping idle MCP session: ${sid}`, {
      component: "cloud",
      event: "session.reap",
      sessionId: sid,
      userId: logUser(userId),
      clientClass: cls,
      idleMs: nowMs - seen,
    });

    // Drive teardown directly first — covers the SDK's silent stream-cancel
    // case where `transport.close()` may not refire `onclose`. Idempotent
    // guard inside teardownSessionImpl prevents double-decrement if onclose
    // still fires.
    teardownSessionImpl(sid, userId, sessions);

    // Then close the transport itself so any lingering SSE write attempts
    // surface as errors instead of silently buffering.
    if (transport) {
      try {
        const maybe = transport.close() as unknown;
        if (maybe && typeof (maybe as Promise<unknown>).then === "function") {
          (maybe as Promise<unknown>).catch(() => {});
        }
      } catch {
        // ignore — transport may already be half-closed
      }
    }
    reaped += 1;
  }
  return reaped;
}

let reaperTimer: ReturnType<typeof setInterval> | null = null;
let reaperSessionManager: SessionManager | null = null;

/**
 * Start the idle reaper timer. Idempotent — safe to call once at boot.
 * Captures a reference to `SessionManager` for the duration of the process
 * so reaped last-of-user sessions also drop the Telegram pool entry.
 *
 * Disables itself if EITHER the TTL or the sweep interval is non-positive
 * (operator footgun: `MCP_IDLE_REAP_INTERVAL_MS=0` would otherwise create
 * a hot-looping `setInterval` and burn CPU on an empty `transports` Map).
 */
export function startIdleReaper(sessions: SessionManager): void {
  reaperSessionManager = sessions;
  if (reaperTimer) return;
  const intervalMs = config.mcpIdleReapIntervalMs;
  if (config.mcpIdleReapMs <= 0 || intervalMs <= 0) {
    logger.info("Idle reaper disabled (non-positive TTL or interval)", {
      component: "cloud",
      event: "session.reap.disabled",
    });
    return;
  }
  reaperTimer = setInterval(() => {
    try {
      const n = reapIdleSessions();
      if (n > 0) {
        logger.info(`Idle reaper swept ${n} session${n === 1 ? "" : "s"}`, {
          component: "cloud",
          event: "session.reap.batch",
          count: n,
        });
      }
    } catch (err) {
      logger.error("Idle reaper crashed (timer continues)", {
        component: "cloud",
        event: "session.reap.error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }, intervalMs);
}

/** Stop the reaper timer. Used by graceful shutdown so the process can exit. */
export function stopIdleReaper(): void {
  if (reaperTimer) {
    clearInterval(reaperTimer);
    reaperTimer = null;
  }
  reaperSessionManager = null;
}

/** @internal */
export function _setReaperSessionsForTest(sessions: SessionManager | null): void {
  reaperSessionManager = sessions;
}

/**
 * Create or retrieve an MCP transport for the given request.
 * Each MCP session gets its own McpServer + Transport pair wired to the user's TelegramService.
 */
export async function handleMcpRequest(
  sessions: SessionManager,
  usage: UsageTracker,
  destructive: DestructiveGuard,
  uploads: UploadStore,
  userId: string,
  clientName: string,
  req: Request,
): Promise<Response> {
  // Counted around every path below, including the error paths, so a throw
  // cannot leak a permanently "in-flight" request and block shutdown forever.
  inFlightRequests++;
  try {
    return await handleMcpRequestInner(sessions, usage, destructive, uploads, userId, clientName, req);
  } finally {
    inFlightRequests--;
  }
}

async function handleMcpRequestInner(
  sessions: SessionManager,
  usage: UsageTracker,
  destructive: DestructiveGuard,
  uploads: UploadStore,
  userId: string,
  clientName: string,
  req: Request,
): Promise<Response> {
  // Check for existing session via header
  const sessionId = req.headers.get("mcp-session-id");

  // Streamable HTTP requires 404 for a terminated/unknown session. Passing
  // it to a new, uninitialized SDK transport produces 400 instead, leaving
  // clients stuck after an idle reap or restart rather than re-initializing.
  // Authentication has already run at the route boundary; no Telegram/OAuth
  // state should be touched merely because an MCP transport has expired.
  if (sessionId && !transports.has(sessionId)) {
    return Response.json(
      { jsonrpc: "2.0", error: { code: -32001, message: "MCP session not found; initialize a new session" }, id: null },
      { status: 404 },
    );
  }

  if (sessionId && transports.has(sessionId)) {
    // A valid token for B must never reuse the McpServer wired to A.
    if (sessionOwners.get(sessionId) !== userId) {
      return new Response("MCP session belongs to another user", { status: 403 });
    }
    const transport = transports.get(sessionId);
    if (transport) {
      // Bump last-activity so the idle reaper does not consider this session
      // abandoned. The reuse path is the hot path — every tool call hits this.
      lastActivity.set(sessionId, Date.now());
      return transport.handleRequest(req);
    }
  }

  // Capture UA-derived client class at session-creation time. The close handler
  // can fire long after the originating request is gone, so we must remember
  // which bucket to decrement — `sessionClient` carries this across the lifetime.
  const clientClass = classifyClient(req.headers.get("user-agent") ?? "");

  // KNOWN LIMITATION: The MCP SDK fires `_onsessionclosed` ONLY from
  // `handleDeleteRequest` (DELETE /mcp). For abandoned sessions (network drop,
  // process exit, idle TCP timeout, "Disconnect" buttons that just stop sending
  // requests) the SDK only deletes its internal `_streamMapping` entry — it
  // does NOT call `transport.close()`, so `transport.onclose` does not fire
  // either. The idle reaper (`reapIdleSessions` + `startIdleReaper`) handles
  // that case via TTL on `lastActivity`. Both DELETE and reaper feed the same
  // `teardownSessionImpl` so accounting stays consistent.
  const teardownSession = (sid: string): void => teardownSessionImpl(sid, userId, sessions);

  // New session — create MCP server + transport
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    // Pinned, not inherited: the SDK default (15s) must stay comfortably under
    // the server's socket idle timeout, or quiet streams die as upstream 500s.
    keepAliveMs: MCP_SSE_KEEP_ALIVE_MS,
    onsessioninitialized: (sid) => {
      transports.set(sid, transport);
      sessionOwners.set(sid, userId);
      activeSessionCount.set(userId, (activeSessionCount.get(userId) ?? 0) + 1);
      sessionClient.set(sid, clientClass);
      activeSessionsByClient.set(clientClass, (activeSessionsByClient.get(clientClass) ?? 0) + 1);
      lastActivity.set(sid, Date.now());
      logger.info(`MCP session started: ${sid}`, {
        component: "cloud",
        userId: logUser(userId),
        event: "session.start",
        sessionId: sid,
        active: activeSessionCount.get(userId),
        clientClass,
      });
    },
    onsessionclosed: teardownSession,
  });

  // Wire `onclose` for any future explicit `transport.close()` callsite (our
  // own shutdown path, manual revocation, etc). NOTE: SDK does NOT call
  // `transport.close()` on client-side abort/network-drop — only the internal
  // `_streamMapping` is cleaned up. So this hook does NOT close the abandoned-
  // session leak; see `teardownSession` rationale block above. Idempotent via
  // `sessionClient.has(sid)` guard inside teardown.
  transport.onclose = () => {
    if (transport.sessionId) teardownSession(transport.sessionId);
  };

  const server = new McpServer({
    name: config.logServiceName,
    version: "0.1.0",
    // PNG listed first because ChatGPT (as of 2026-04) does not appear to consume
    // the SVG variant in its connector avatar — Apps Directory submission requires
    // a 128×128 PNG. The SVG remains as a high-quality fallback for clients that
    // do prefer scalable graphics.
    icons: [
      { src: iconPngUrl, mimeType: "image/png", sizes: ["128x128"] },
      { src: iconPng256Url, mimeType: "image/png", sizes: ["256x256"] },
      { src: iconUrl, mimeType: "image/svg+xml", sizes: ["any"] },
    ],
  });

  // v2.32.0 multi-account: ensureActiveSession resolves to the secondary
  // account if the user has switched, otherwise to the primary (same code path
  // as before). getSession also routes through active_account internally.
  // A signed-out secondary account is not a reason to refuse the MCP session: every tool says so,
  // and the accounts tools are what gets the user out of it.
  await sessions.ensureActiveSession(userId).catch((e: unknown) => {
    if (!(e instanceof AccountSignedOutError)) throw e;
  });

  // Dynamic lookup: always get the CURRENT telegram instance from the pool
  // This prevents stale references when a login replaces the instance after QR re-login
  // and ALSO honours runtime account switches (getSession reads active_account).
  const getTelegram = (accountId?: number) => {
    const current = sessions.getSession(userId, accountId);
    if (!current) throw new Error("No Telegram session — please reconnect");
    return current;
  };

  /** What to say once Telegram refused the session of `accountId` and that was reported. */
  const revokedText = (accountId: number | undefined): string => {
    if (!accountId) return SESSION_REVOKED_MSG;
    return (
      sessions.signedOutError(userId, accountId)?.message ??
      // Not marked: the refusal was about a session that has been replaced or removed since.
      "The session of this Telegram account was replaced while the call was running. Check telegram-accounts-list, then try again."
    );
  };

  const requireConnection = async (accountId?: number): Promise<string | null> => {
    // Captured per invocation, NOT in a shared closure variable (review finding): several
    // tool calls run concurrently inside one MCP session, and a shared variable could be
    // overwritten by a later call before this one's timeout was handled — marking an
    // account that was never in trouble while leaving the wedged one alone.
    const accountIdAtStart = accountId ?? sessions.getActiveAccountId(userId);
    try {
      // Hot-path: if a switch happened between tool calls, the secondary
      // account may not be in the pool yet — materialise it lazily here so
      // the next getTelegram() finds a live instance.
      const attempted = await sessions.ensureActiveSession(userId, accountIdAtStart);
      // By account, not "the active one": a switch during the await above must not have this
      // check inspect, and on a timeout blame, the wrong client.
      const telegram = sessions.getSession(userId, accountIdAtStart);
      if (!telegram) {
        // The first connect failed, so nothing was pooled: only this client knows why.
        if (isAuthErrorMessage(attempted.lastError)) return SESSION_REVOKED_MSG;
        // telegram-status has no client to retry with here; the next call connects anew.
        const reason = attempted.lastError.replace("Run telegram-status to retry connection.", "Try again.");
        return `Not connected to Telegram. ${reason || "Session not found — please reconnect."}`;
      }
      // issue #19: bounded here too. `ensureActiveSession` protects the calls it makes
      // inside the per-user lock, but this second `ensureConnected()` runs outside it and
      // was its own unbounded await on the hot path of every tool call.
      const ok = await withDeadline("requireConnection", config.telegramConnectTimeoutMs, () =>
        telegram.ensureConnected(),
      );
      // Another container may have marked the account meanwhile; the next call drops the client.
      const signedOut = sessions.signedOutError(userId, accountIdAtStart);
      if (signedOut) return signedOut.message;
      if (ok) return null;
      // A pooled client whose reconnect Telegram refused (cloud#42). Judged by the client
      // actually inspected, not the account id read before the await: a concurrent account
      // switch must not let a dead secondary take the primary down with it.
      if (isAuthErrorMessage(telegram.lastError)) {
        sessions.reportDeadSession(userId, telegram);
        return revokedText(accountIdAtStart);
      }
      const reason = telegram.lastError ? ` ${telegram.lastError}` : "";
      return `Not connected to Telegram.${reason}`;
    } catch (e) {
      if (isDeadlineError(e)) {
        // Mark HERE, where the account being connected is a local constant. Then rethrow so
        // the registry still records the timeout and answers the client. Returning a string
        // instead would read as a plain "not connected" and leave the dead client pooled.
        sessions.markUnhealthy(userId, { accountId: accountIdAtStart });
        throw e;
      }
      if (e instanceof AccountSignedOutError) return e.message;
      return "Not connected to Telegram. Session not found — please reconnect.";
    }
  };

  /**
   * issue #19 — a tool call (or its connection check) blew its deadline, so the live
   * Telegram client is presumed half-open. Drop it from memory only: the encrypted session
   * string stays in SQLite, so the next call transparently reconnects with the same auth
   * key. Explicitly NOT `destroyUserSession` / `onSessionRevoked`, which would log out of
   * Telegram and force the user through OAuth again for what may be a transient network
   * fault.
   */
  const onToolTimeout = (toolName: string, client?: TelegramService, accountId?: number) => {
    logger.warn(`Dropping in-memory Telegram client after ${toolName} timeout`, {
      component: "cloud",
      userId: logUser(userId),
      event: "session.unhealthy",
      tool: toolName,
    });
    // `client` fences the mark to the instance that actually timed out, so a late report
    // cannot knock offline a session a concurrent call already replaced (review finding).
    //
    // It is absent only when the registry's outer backstop fired before the inner, precise
    // deadlines did — `requireConnection` and `SessionManager` both mark their own target
    // first, so reaching here without a handle means we never learned which client hung.
    // The account the call was made for is known, so a switch in between cannot redirect the
    // mark to a healthy client.
    if (client) sessions.markUnhealthy(userId, { expected: client });
    else sessions.markUnhealthy(userId, accountId === undefined ? {} : { accountId });
  };

  // Same path as a revocation seen at connect time (cloud#42): one handler, review guard included.
  const onSessionRevoked = async (client?: TelegramService, accountId?: number) => {
    if (client) sessions.reportDeadSession(userId, client);
    return revokedText(accountId);
  };

  const FREE_TIER_LIMIT = config.freeTierLimit;

  const onToolCall = (toolName: string, args?: unknown) => {
    usage.logToolCall(userId, toolName, clientName);
    const argLimit = numericLimitArg(args);
    logger.info(`Tool call: ${toolName}`, {
      component: "tools",
      userId: logUser(userId),
      client: clientName,
      event: "tool.call",
      tool: toolName,
      ...(argLimit !== undefined && { argLimit }),
    });
  };

  const checkRateLimit = (toolName: string): string | null => {
    if (FREE_TIER_LIMIT <= 0) return null; // 0 = unlimited
    const todayCount = usage.getTodayCount(userId);
    if (todayCount >= FREE_TIER_LIMIT) {
      incr(RATE_LIMIT_HITS, { tier: "free", tool: toolName });
      logger.warn(`Rate limit hit: ${todayCount}/${FREE_TIER_LIMIT}`, {
        component: "tools",
        userId: logUser(userId),
        event: "rate_limit.hit",
        tool: toolName,
        count: todayCount,
      });
      const base = `Daily limit reached (${todayCount}/${FREE_TIER_LIMIT} calls today).`;
      // The hosted instance has a fair-use cap; self-hosters lift it via FREE_TIER_LIMIT.
      // No paid tier — both messages point at self-host as the unlimited path.
      return `${base} For unlimited usage, self-host the open source server: ${config.sourceRepoUrl}`;
    }
    return null;
  };

  // Cache args summary once per (toolName, args) pair so checkDestructive's
  // pre-handler write and recordDestructive's post-handler write share the
  // exact same audit string — avoids subtle drift if args mutate, and one
  // less call to summarizeArgs per destructive call.
  const lastSummary = new WeakMap<object, string>();
  const summaryFor = (args: unknown): string => {
    if (!args || typeof args !== "object") return "";
    const obj = args as object;
    const cached = lastSummary.get(obj);
    if (cached !== undefined) return cached;
    const s = summarizeArgs(args);
    lastSummary.set(obj, s);
    return s;
  };

  const checkDestructive = (toolName: string, args: unknown): string | null => {
    const summary = summaryFor(args);
    const err = destructive.preflight(userId, toolName, summary);
    if (err) {
      incr(RATE_LIMIT_HITS, { tier: "destructive", tool: toolName });
      logger.warn(`Destructive denied: ${toolName}`, {
        component: "tools",
        userId: logUser(userId),
        event: "destructive.denied",
        tool: toolName,
        // The first sentence of the message classifies the deny reason
        // (Destructive tools are disabled / Daily destructive-action limit reached).
        reason: err.split(".")[0],
      });
    }
    return err;
  };

  const recordDestructive = (toolName: string, args: unknown, result: "ok" | "error"): void => {
    destructive.recordResult(userId, toolName, summaryFor(args), result);
  };

  registerAllAllowedTools(
    server,
    getTelegram,
    requireConnection,
    onSessionRevoked,
    onToolCall,
    checkRateLimit,
    checkDestructive,
    recordDestructive,
    {
      userId,
      uploads,
      downloads,
      openUrl: openUrlStream,
      sessions,
      baseUrl: config.issuer,
      onToolTimeout,
      clientName,
    },
  );

  // Must run after registration: McpServer installs the `tools/call` handler lazily on the
  // first registerTool, and this wraps that handler to normalize argument aliases and to
  // log schema-rejected calls the SDK would otherwise swallow before any of our code runs.
  installCallToolInterceptor(server, ARG_ALIASES, { userId: logUser(userId), client: clientName });

  await server.connect(transport);
  return transport.handleRequest(req);
}
