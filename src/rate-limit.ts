import type { Context, MiddlewareHandler } from "hono";
import { callerLogFields } from "./caller-log-fields.js";
import { config } from "./config.js";
import { hashToken } from "./crypto.js";
import { logger } from "./logger.js";
import { templatePath } from "./telemetry/route-template.js";

type Bucket = { count: number; resetAt: number };

const buckets = new Map<string, Bucket>();

export function getClientIp(c: Context): string {
  // Prefer X-Real-IP: Traefik sets it to the actual remote address and does
  // not forward attacker-supplied values. X-Forwarded-For is appended-to,
  // so its *first* entry is attacker-controlled if a client sends a spoofed
  // header. Fall back to the LAST XFF entry (most recent trusted hop).
  const xri = c.req.header("x-real-ip");
  if (xri) return xri.trim();
  const xff = c.req.header("x-forwarded-for");
  if (xff) {
    const parts = xff.split(",");
    return parts[parts.length - 1]?.trim() || "unknown";
  }
  return "unknown";
}

function sweep(now: number): void {
  for (const [key, b] of buckets) {
    if (b.resetAt <= now) buckets.delete(key);
  }
}

setInterval(() => sweep(Date.now()), 60_000).unref?.();

export interface RateLimitOptions {
  /** Requests per window per IP. 0 disables the limiter. */
  limit: number;
  /** Window size in milliseconds. */
  windowMs: number;
  /** Label used in log events and bucket keys. */
  scope: string;
  /**
   * Bucket of the request's issued token together with its owner. Null means the client IP.
   * Lets /mcp limit by token, so one abusive token can't hammer Telegram MTProto regardless of
   * source IP. Resolved once per request, so a token expiring midway keeps its owner in the log.
   */
  tokenOf?: (c: Context) => IssuedToken | null;
}

/** Owner of an issued Bearer token. */
type TokenIdentity = { userId: string; clientName: string };
type IdentifyToken = (token: string) => TokenIdentity | null;
type IssuedToken = { key: string; owner: TokenIdentity };

export function rateLimit(opts: RateLimitOptions): MiddlewareHandler {
  const { limit, windowMs, scope, tokenOf } = opts;
  return async (c, next) => {
    if (limit <= 0 || windowMs <= 0) return next();

    const issued = tokenOf?.(c) ?? null;
    const discriminator = issued?.key || getClientIp(c);
    const now = Date.now();
    const key = `${scope}:${discriminator}`;
    const existing = buckets.get(key);

    if (!existing || existing.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }

    existing.count += 1;
    if (existing.count > limit) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      logger.warn(`rate-limit exceeded for ${scope}`, {
        component: "rate-limit",
        event: "rate_limit.exceeded",
        scope,
        // Templated: some paths carry capability tokens (/d/<token>, /u/<token>).
        path: templatePath(c.req.path),
        count: existing.count,
        limit,
        ...callerLogFields(issued?.owner ?? null),
      });
      c.header("Retry-After", String(retryAfterSec));
      return c.json({ error: "rate_limit_exceeded", retryAfter: retryAfterSec }, 429);
    }

    return next();
  };
}

export const oauthRateLimit = rateLimit({
  limit: config.oauthRateLimit,
  windowMs: config.oauthRateWindowMs,
  scope: "oauth",
});

/**
 * Stricter limiter for unauthenticated dynamic client registration (RFC 7591).
 * Real clients register once; a low cap blunts the client-table flooding that
 * produced 145 rows for 19 users in prod (audit H2).
 */
export const registerRateLimit = rateLimit({
  limit: config.registerRateLimit,
  windowMs: config.registerRateWindowMs,
  scope: "oauth_register",
});

/** Outbound fetches of client metadata documents, caused by whoever opens /oauth/authorize. */
export const clientDocumentRateLimit = rateLimit({
  limit: config.clientDocumentRateLimit,
  windowMs: config.clientDocumentRateWindowMs,
  scope: "client_document",
});

/**
 * Bucket key for a Bearer token the server actually issued (hashed, so raw tokens never sit
 * in the bucket map), with the token's owner for the log. Anything else, including a missing or
 * made-up token, falls back to the client IP: keying on an unverified token gave every random
 * string a fresh bucket, so a flood with fake tokens was never limited and the map grew without
 * bound.
 */
export function issuedBearer(identify: IdentifyToken): (c: Context) => IssuedToken | null {
  return (c) => {
    const auth = c.req.header("authorization");
    if (!auth?.startsWith("Bearer ")) return null;
    const token = auth.slice(7);
    const owner = token ? identify(token) : null;
    return owner && { key: `t:${hashToken(token)}`, owner };
  };
}

/**
 * Per-token limiter for /mcp. Keys by the issued Bearer token (IP otherwise) so one token
 * can't flood the backend / downstream Telegram MTProto and trigger FLOOD_WAIT bans, while
 * many users behind one client IP (ChatGPT, Claude) keep separate buckets.
 */
export function makeMcpRateLimit(identify: IdentifyToken): MiddlewareHandler {
  return rateLimit({
    limit: config.mcpRateLimit,
    windowMs: config.mcpRateWindowMs,
    scope: "mcp",
    tokenOf: issuedBearer(identify),
  });
}

/**
 * Limiter for `POST /my/upload`. Keyed by Bearer token when the caller is an
 * agent and by IP for the browser dashboard. Needed because the pending limit
 * (MAX_PENDING_UPLOADS_PER_USER) only counts uploads not yet sent: consuming an
 * uploadId frees its slot immediately, so a script can stream
 * `uploadFileMaxBytes` into Telegram in a loop without ever tripping it. This caps request rate instead.
 *
 * A factory rather than a module-level const (unlike the limiters above) so
 * the limits are read when the route is built, not when this module is first
 * imported — that keeps it configurable from a test without depending on
 * module import order.
 */
export function makeUploadRateLimit(identify: IdentifyToken): MiddlewareHandler {
  return rateLimit({
    limit: config.uploadRateLimit,
    windowMs: config.uploadRateWindowMs,
    scope: "upload",
    tokenOf: issuedBearer(identify),
  });
}

/**
 * Review-link access limiter. Very strict: real reviewers visit once or twice,
 * a brute-forcer would flood the endpoint. 10 requests per 15 minutes per IP
 * is more than enough for legitimate use and makes brute-force implausible
 * even at 2^192 entropy (which is already implausible).
 */
export const reviewRateLimit = rateLimit({
  limit: config.reviewRateLimit,
  windowMs: config.reviewRateWindowMs,
  scope: "review",
});

/** QR sign-in limiter, shared by /login/qr and /oauth/authorize/qr (one bucket per IP). */
export const qrLoginRateLimit = rateLimit({
  limit: config.qrLoginRateLimit,
  windowMs: config.qrLoginRateWindowMs,
  scope: "qr_login",
});
