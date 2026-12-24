// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 overpod
import "dotenv/config";
import { Hono } from "hono";
import { config, SENTINEL_LOG_HASH_SALT } from "./config.js";
import { startCheckpointer } from "./db-checkpoint.js";
import { DestructiveGuard } from "./destructive-guard.js";
import { HTTP_IDLE_TIMEOUT_S } from "./http-timeouts.js";
import { purgeLegacyUploads } from "./legacy-uploads.js";
import { startDrain, stopHttpServer } from "./lifecycle.js";
import { logger, logUser } from "./logger.js";
import {
  createDeadSessionHandler,
  downloads,
  getActiveSessionsByClient,
  startIdleReaper,
  stopIdleReaper,
} from "./mcp-handler.js";
import { accessLog } from "./middleware/access-log.js";
import { CLIENT_CLASSES } from "./middleware/classify-client.js";
import { noindex } from "./middleware/noindex.js";
import { securityHeaders } from "./middleware/security-headers.js";
import { OAuthProvider } from "./oauth.js";
import { installRateLimiterEventListener } from "./rate-limiter-events.js";
import { createAccountsRoutes } from "./routes/accounts.js";
import { createAdminRoutes } from "./routes/admin.js";
import { createLoginRoutes } from "./routes/login.js";
import { registerMcpRoutes } from "./routes/mcp.js";
import { createMyRoutes } from "./routes/my.js";
import { createOAuthRoutes, createOAuthWellKnownRoutes } from "./routes/oauth.js";
import { createQrPasswordRoutes } from "./routes/qr-password.js";
import { createReviewRoutes } from "./routes/review.js";
import { createStaticRoutes } from "./routes/static.js";
import { createTransferRoutes, MAX_REQUEST_BODY_BYTES, requestBodyLimit } from "./routes/transfer.js";
import { SessionManager } from "./session-manager.js";
import { flushMetrics, registerGauge, startMetricsFlush, stopMetricsFlush } from "./telemetry/metrics.js";
import { startProcessHealth, stopProcessHealth } from "./telemetry/process-health.js";
import { flushTraces, runDetached, stopTraceFlush } from "./telemetry/tracer.js";
import { UploadStore } from "./upload-store.js";
import { UsageTracker } from "./usage.js";

// Forward [rate-limiter] event {...} stderr lines from @overpod/mcp-telegram
// into structured logger.warn() calls so SigNoz can aggregate by event/context.
// Must run before any TelegramService is constructed.
installRateLimiterEventListener();

// PII-hashing footgun: hashed-user-id mode (the default) promises rainbow-table
// protection, but with the shipped sentinel salt the hash provides none — anyone
// with the source can rebuild the mapping. Warn loudly so it surfaces in logs.
if (!config.logUserIds && config.logHashSalt === SENTINEL_LOG_HASH_SALT) {
  logger.warn(
    "LOG_USER_IDS unset/false but LOG_HASH_SALT is unset — using sentinel default. Set a real salt; see docs/configuration.md#log_user_ids--log_hash_salt",
    {
      component: "config",
      event: "log_hash_salt.sentinel",
    },
  );
}

const sessions = new SessionManager();
const oauth = new OAuthProvider({ issuer: config.issuer, db: sessions.getDb() });
sessions.setOnSessionDead(createDeadSessionHandler(sessions, oauth));
const usage = new UsageTracker(sessions.getDb());
const destructive = new DestructiveGuard(
  sessions.getDb(),
  config.destructiveDailyLimit,
  `${config.issuer}/my/settings`,
);
// Pending uploads live in Telegram; only their handles are kept here, in memory.
const uploads = new UploadStore(config.uploadTtlSeconds * 1000);

// Periodic cleanup of expired OAuth codes/tokens. Wrapped in `runDetached`
// for symmetry with the other purge timers — `oauth.cleanup()` is currently
// log-free, but a future maintainer adding a `logger.info("Pruned N codes")`
// call wouldn't have to re-discover the trace-pollution gotcha.
// A live review link keeps directory-app clients from being pruned (review rule 4).
setInterval(() => runDetached(() => oauth.cleanup({ reviewOpen: sessions.hasLiveReviewToken() })), 3600_000);
// Fixed expiry is checked on every read; this timer reclaims idle download tickets.
setInterval(() => downloads.purgeExpired(), 60_000);

// Periodic purge of old usage_log rows (retention policy).
// `runDetached` clears the AsyncLocalStorage span context so logger calls
// inside this timer don't inherit whatever request happened to be in flight
// when the timer fired (would otherwise tag purge logs with an unrelated
// trace_id in SigNoz).
if (config.usageLogRetentionDays > 0) {
  setInterval(() => {
    runDetached(() => {
      const removed = usage.purgeOldLogs(config.usageLogRetentionDays);
      if (removed > 0) {
        logger.info(`Purged ${removed} old usage_log rows`, {
          component: "usage",
          event: "retention.purge",
          removed,
          retentionDays: config.usageLogRetentionDays,
        });
      }
    });
  }, 24 * 3600_000);
}

// Periodic purge of old destructive_audit rows (retention policy)
if (config.destructiveAuditRetentionDays > 0) {
  setInterval(() => {
    runDetached(() => {
      const removed = destructive.purgeOldRows(config.destructiveAuditRetentionDays);
      if (removed > 0) {
        logger.info(`Purged ${removed} old destructive_audit rows`, {
          component: "destructive",
          event: "retention.purge",
          removed,
          retentionDays: config.destructiveAuditRetentionDays,
        });
      }
    });
  }, 24 * 3600_000);
}

// Daily liveness probe for accounts behind a review link.
//
// A review link is only as good as the session it points at, and that session
// can die on Telegram's side at any time — the account owner logging the device
// out is enough. Directory review runs for months, so without this the first
// person to notice would be the reviewer, and they would read it as "the server
// does not work". The probe is cheap (one reconnect per distinct account, and
// there is normally exactly one) and turns a silent breakage into an event we
// can alert on.
setInterval(() => {
  runDetached(async () => {
    const nowSeconds = Date.now() / 1000;
    const liveTokens = sessions.listReviewTokens().filter((t) => !t.revoked && t.expiresAt > nowSeconds);
    for (const userId of new Set(liveTokens.map((t) => t.userId))) {
      const telegram = await sessions.tryReconnectSession(userId);
      if (telegram) continue;
      logger.error("Review-link account is not reachable", {
        component: "review",
        event: "review.session.unavailable",
        userId: logUser(userId),
      });
    }
  });
}, 24 * 3600_000);

// Periodic purge of expired upload handles and unused upload links.
const uploadPurgeIntervalMs = Math.max(60_000, (config.uploadTtlSeconds * 1000) / 4);

// One-shot removal of the disk-backed uploads of earlier versions (rows + temp files).
// Delayed past the upload TTL plus the old task's drain: during a rolling update the
// previous task may still hold pending uploads in that table.
setTimeout(
  () =>
    runDetached(async () => {
      try {
        const { rows, files, dirs } = await purgeLegacyUploads(sessions.getDb());
        if (rows + files + dirs > 0) {
          logger.info(`Removed legacy uploads: ${rows} rows, ${files} files, ${dirs} dirs`, {
            component: "uploads",
            event: "uploads.legacy_purge",
            removed: rows + files,
          });
        }
      } catch (e) {
        logger.warn(`Legacy upload cleanup failed: ${(e as Error).message}`, {
          component: "uploads",
          event: "uploads.legacy_purge_failed",
        });
      }
    }),
  config.uploadTtlSeconds * 1000 + 120_000,
).unref?.();

// Deferred one-time backfill: re-encrypt any legacy plaintext session_string rows at rest.
// Delayed 2 min — safely past the OLD container's 90s drain during a `start-first` rolling
// update (stacks/mcp-telegram.yml). The old task has no decrypt path and shares this volume,
// so re-encrypting while it still serves would feed it `v1:` envelopes and break live
// sessions. By +2 min the old task is gone. No-op in passthrough mode (no key set).
// Active users also migrate lazily on their next write (saveSessionString/addAccount encrypt).
/** See the deferred block below: compact once, retrying every 10 min while busy. */
function compactWithRetry(attemptsLeft: number): void {
  try {
    if (sessions.compactOnce("2026-11-secure-delete")) {
      logger.info("Database compacted once to clear freed pages", {
        component: "sessions",
        event: "sessions.compact_once",
      });
    }
  } catch (e) {
    logger.warn(`One-time database compaction did not finish: ${(e as Error).message}`, {
      component: "sessions",
      event: "sessions.compact_once_failed",
      count: attemptsLeft - 1,
    });
    if (attemptsLeft > 1) setTimeout(() => runDetached(() => compactWithRetry(attemptsLeft - 1)), 600_000).unref?.();
  }
}

setTimeout(() => {
  runDetached(() => {
    try {
      const n = sessions.migratePlaintextSessions();
      if (n > 0) {
        logger.info(`Encrypted ${n} legacy plaintext session string(s) at rest`, {
          component: "sessions",
          event: "sessions.encrypt_backfill",
          count: n,
        });
      }
    } catch (e) {
      logger.error(`Session encryption backfill failed: ${(e as Error).message}`, {
        component: "sessions",
        event: "sessions.encrypt_backfill_failed",
      });
    }
    // OAuth secrets (access/refresh tokens, codes, client_secret) → SHA-256 hashes.
    // Same deferral rationale as the session sweep: past the old task's drain so its
    // plaintext lookups don't miss mid-rollout.
    try {
      const m = oauth.migrateTokenHashes();
      if (m > 0) {
        logger.info(`Hashed ${m} legacy plaintext OAuth secret(s) at rest`, {
          component: "oauth",
          event: "oauth.hash_backfill",
          count: m,
        });
      }
    } catch (e) {
      logger.error(`OAuth token hash backfill failed: ${(e as Error).message}`, {
        component: "oauth",
        event: "oauth.hash_backfill_failed",
      });
    }
    // usage_log(user_id, created_at, client) for daily counts and admin reports. Holds the write lock for
    // about a second per million rows, hence here, past the old task's drain.
    try {
      const startedAt = performance.now();
      const { created, legacyDropped } = usage.ensureUserTimeIndex();
      if (created || legacyDropped) {
        logger.info(`usage_log index: created=${created}, legacy dropped=${legacyDropped}`, {
          component: "usage",
          event: "usage.index_migrated",
          durationMs: Math.round(performance.now() - startedAt),
        });
      }
    } catch (e) {
      logger.error(`usage_log index migration failed: ${(e as Error).message}`, {
        component: "usage",
        event: "usage.index_migration_failed",
      });
    }
    // One-time rewrite of the file after the backfills above: pages freed before
    // `secure_delete` was enabled may still hold plaintext session strings. Past the old
    // task's drain; if something still holds the database, retry a few times.
    compactWithRetry(6);
  });
}, 120_000);

setInterval(() => {
  const removed = uploads.purgeExpired();
  if (removed > 0) {
    runDetached(() =>
      logger.info(`Purged ${removed} expired pending uploads`, {
        component: "uploads",
        event: "uploads.purge",
        removed,
      }),
    );
  }
}, uploadPurgeIntervalMs);

// strict: false makes Hono treat `/mcp` and `/mcp/` as the same route
// (and same for all other paths) — ChatGPT and some proxies send trailing
// slash to the MCP endpoint, and default strict mode 404s those.
const app = new Hono({ strict: false });

app.use("*", accessLog);
// Security response headers (HSTS, CSP, frame-ancestors, nosniff) on every
// response — the backend serves HTML OAuth/login/my pages that render
// client-supplied values. See middleware/security-headers.ts (audit H1).
app.use("*", securityHeaders);
// This host is functional-only (OAuth/login/my/mcp) — keep it out of search
// indexes. Header form covers redirects and non-HTML responses too.
app.use("*", noindex);
// Bun's own body cap is raised for upload links (below); every other route keeps the old 128 MiB.
app.use("*", requestBodyLimit);
app.route("/", createStaticRoutes({ sessions }));
app.route("/", createOAuthWellKnownRoutes(oauth));
app.route("/oauth", createOAuthRoutes({ oauth, sessions }));
app.route("/api", createAdminRoutes({ oauth, sessions, usage }));
registerMcpRoutes(app, { oauth, sessions, usage, destructive, uploads });
app.route("/login", createLoginRoutes({ sessions, oauth }));
app.route("/my", createMyRoutes({ destructive, sessions, uploads, downloads, oauth }));
// One-time download (/d/<token>) and upload (/u/<token>) links for agents without sign-in.
app.route("/", createTransferRoutes({ sessions, downloads, uploads }));
app.route("/accounts", createAccountsRoutes({ sessions }));
// Directory-review access: hands a reviewer the demo session so the OAuth fast
// path can skip the QR code they have no way to scan.
app.route("/review", createReviewRoutes({ sessions, oauth }));
// Shared 2FA cloud-password back-channel for all QR flows (POST /qr/password).
app.route("/qr", createQrPasswordRoutes());

// Register process-wide gauges before flush starts so the first OTLP push
// already carries values (otelcol won't synthesize zero data points for us).
registerGauge("mcp.sessions.active", "Active Telegram sessions in pool", () => sessions.getActiveCount(), {}, "1");
// `mcp.sessions.by_client`: same shape as `http.requests{client}` so the
// dashboard can stack them. Distinct from `mcp.sessions.active` (Telegram
// pool size) — counts MCP transport sessions classified by UA. One provider
// per `CLIENT_CLASSES` value so SigNoz sees zero-points for quiet buckets
// and the legend stays stable across deploys.
//
// Caveat: counts "initialized-and-not-yet-closed" sessions, not strictly live
// ones. The MCP SDK fires its close callback only on DELETE /mcp; abandoned
// sessions (network drop, process exit) leak gauge state until container
// restart. See `mcp-handler.ts:teardownSession` for full rationale and the
// idle-reaper follow-up note.
for (const cls of CLIENT_CLASSES) {
  registerGauge(
    "mcp.sessions.by_client",
    "MCP transport sessions initialized-and-not-yet-closed, by UA-classified client",
    () => getActiveSessionsByClient(cls),
    { client: cls },
    "1",
  );
}
registerGauge(
  "uploads.pending.bytes",
  "Sum of pending upload bytes (all users)",
  () => uploads.pendingBytesTotal(),
  {},
  "By",
);

// Process memory and event-loop lag (cause of the unhealthy restarts, see process-health.ts).
startProcessHealth();
const checkpointer = startCheckpointer(sessions.getDb());
startMetricsFlush();
startIdleReaper(sessions);

logger.info(`${config.brandName} starting on port ${config.port}`, {
  component: "cloud",
  event: "server.start",
  issuer: config.issuer,
});
// idleTimeout is explicit on purpose: Bun's 10s default is shorter than the MCP
// SSE keep-alive, which silently turned every quiet stream into a Traefik 500.
// See src/http-timeouts.ts for the measurement.
const httpServer = Bun.serve({
  fetch: app.fetch,
  port: config.port,
  idleTimeout: HTTP_IDLE_TIMEOUT_S,
  maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
});

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, async () => {
    logger.info(`Received ${sig}, draining`, { component: "cloud", event: "server.drain.start" });
    // Phase 1: flip /health to 503 + wait out the healthcheck interval so
    // Traefik / Swarm mark this task unhealthy and stop sending new traffic.
    // Then poll in-flight MCP requests until they hit zero or the timeout
    // elapses — requests, not open sessions: a connected client keeps a
    // session open while idle, so waiting for sessions never finished early.
    // Defaults (10s health-delay, 60s timeout, 500ms poll) are tuned for our
    // Swarm `healthcheck.interval: 10s` and the typical tool-call duration;
    // override via env if traffic shape changes.
    const drainHealthDelayMs = Number(process.env.MCP_DRAIN_HEALTH_DELAY_MS ?? 10_000);
    const drainTimeoutMs = Number(process.env.MCP_DRAIN_TIMEOUT_MS ?? 60_000);
    const drainPollMs = Number(process.env.MCP_DRAIN_POLL_MS ?? 500);
    const drainResult = await startDrain({
      healthDelayMs: drainHealthDelayMs,
      timeoutMs: drainTimeoutMs,
      pollMs: drainPollMs,
      onProgress: (event, inFlight, activeSessions) => {
        // Both numbers on purpose: `inFlight` is what the drain waits for,
        // `sessions` is the connection count that used to be mistaken for it.
        logger.info(`drain ${event} inFlight=${inFlight} sessions=${activeSessions}`, {
          component: "cloud",
          event: `server.drain.${event}`,
        });
      },
    });
    logger.info(`drain ${drainResult.outcome} remaining=${drainResult.remaining}, shutting down`, {
      component: "cloud",
      event: "server.stop",
    });
    stopMetricsFlush();
    stopTraceFlush();
    stopIdleReaper();
    stopProcessHealth();
    // Not awaited: a slow disk would hold up the rest. SQLite survives an interrupted checkpoint.
    void checkpointer.stop();
    // Stop HTTP before the final flush so spans of requests still resolving land in
    // `exportQueue` first (the SIGTERM tick can race `accessLog`'s `await next()`).
    // Idle SSE streams are closed here, not awaited: see `stopHttpServer`.
    await stopHttpServer(httpServer);
    // Final drain of accumulated counters/histograms/gauges + finished spans
    // before the process exits — without this, ~5–15s of post-last-tick data
    // is lost on every graceful restart / deploy. No-op when telemetryMode != "on".
    await flushMetrics();
    await flushTraces();
    await logger.flush();
    process.exit(0);
  });
}
