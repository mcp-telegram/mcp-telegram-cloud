import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { type DocumentClient, isDocumentClientId } from "./client-metadata.js";
import { config } from "./config.js";
import { hashToken, isHashedToken } from "./crypto.js";
import { logger, logUser } from "./logger.js";
import { grantKey, redirectOrigin } from "./redirect-origin.js";
import { matchRedirectUri } from "./redirect-uri-matcher.js";

/** OAuth 2.0 Authorization Server for MCP (RFC 8414, RFC 7591, RFC 7636) */

// 10 years — effectively "no expiry" so MCP clients (Claude Code, ChatGPT) never get a "Needs
// Auth" prompt purely because the access token expired. Some clients don't persist refresh_token
// reliably (observed: Claude Code keychain schema lacks the field), so a short access TTL turns
// into "user re-authenticates every hour" instead of "client transparently refreshes". Refresh
// flow is kept as a safety net; revoke via /oauth/revoke remains the off-switch.
const ACCESS_TOKEN_TTL_SECONDS = 10 * 365 * 24 * 3600;
const AUTH_CODE_TTL_SECONDS = 600; // 10 min — single-use, exchanged immediately by clients
// Window during which a "replay" of a freshly rotated token is treated as a network retry
// (e.g. client received our 200 then network dropped before persisting it). Real attacks land
// hours/days/weeks later; legitimate retries land in milliseconds.
const CONCURRENT_REFRESH_WINDOW_SECONDS = 10;
// A QR login hands the page a one-time ticket that the page trades for the session cookie
// right away; two minutes covers a slow phone without leaving a long-lived secret around.
const BROWSER_HANDOFF_TTL_SECONDS = 120;

/**
 * Run a write that must not fail on a lock held by another process sharing the database
 * (start-first rollout). No busy_timeout is set on this connection, so SQLITE_BUSY comes
 * back at once; retry for a few seconds. Startup only: it blocks the thread while waiting.
 */
function withWriteRetry(write: () => void): void {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      write();
      return;
    } catch (err) {
      const code = (err as { code?: string }).code ?? "";
      if (!code.startsWith("SQLITE_BUSY") || Date.now() > deadline) throw err;
      Bun.sleepSync(50);
    }
  }
}

// Short, irreversible identifier suitable for log correlation across replay events without
// leaking the secret. SHA-256 truncated to 16 hex chars = 64 bits. Birthday collision
// probability is ~50% at √(2^64) ≈ 4B tokens — overkill for our forensics audit window
// (≤90 days; current rate ≪ 100K tokens/day) and irreversible regardless of length.
function fingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

/**
 * Registered redirect URIs for a client. The column is written by our own
 * registration code as a JSON array, but a hand-edited or half-migrated row
 * must not turn /authorize into a 500. Unparsable becomes an empty list, which
 * fails CLOSED at matchRedirectUri ("Invalid redirect_uri"), never open.
 */
export function parsedUris(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((u): u is string => typeof u === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Callback origins of the directory apps under review (ChatGPT, Claude). Clients
 * pointing only here are kept from pruning while a review link is live — see
 * `pruneUnusedClients`.
 */
export const REVIEW_REDIRECT_ORIGINS: ReadonlySet<string> = new Set([
  "https://chatgpt.com",
  "https://chat.openai.com",
  "https://claude.ai",
  "https://claude.com",
]);

/**
 * At most this many kept-for-review clients survive a prune (newest first). Registration
 * is anonymous, so anyone can point a client at chatgpt.com; without a cap such rows would
 * pile up for the whole review and fill the registration ceiling. A directory app needs a
 * handful; prod held ~200 genuine ones on 2026-10-27.
 */
export const REVIEW_KEEP_MAX = 500;

/** A client_id as {@link OAuthProvider.registerClient} issues it: 16 random bytes, hex. */
export const RECOVERABLE_CLIENT_ID = /^[0-9a-f]{32}$/;

export interface OAuthConfig {
  issuer: string; // public base URL (e.g. "https://your-host.example")
  db: Database;
}

interface RegisteredClient {
  client_id: string;
  client_secret: string | null;
  redirect_uris: string;
  client_name: string;
  /** Last time the client received a token pair; NULL if it never did. */
  authorized_at: string | null;
}

interface AuthCode {
  code: string;
  client_id: string;
  user_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: string;
  expires_at: number;
}

interface AccessToken {
  access_token: string;
  client_id: string;
  user_id: string;
  expires_at: number;
}

export class OAuthProvider {
  private db: Database;
  private issuer: string;

  constructor(config: OAuthConfig) {
    this.db = config.db;
    this.issuer = config.issuer;
    this.initTables();
  }

  private initTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id TEXT PRIMARY KEY,
        client_secret TEXT,
        redirect_uris TEXT NOT NULL,
        client_name TEXT NOT NULL DEFAULT '',
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS oauth_codes (
        code TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        code_challenge_method TEXT NOT NULL DEFAULT 'S256',
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_tokens (
        access_token TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
        refresh_token TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_oauth_tokens_user_id ON oauth_tokens(user_id);
      CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_user_id ON oauth_refresh_tokens(user_id);
      CREATE INDEX IF NOT EXISTS idx_oauth_codes_expires_at ON oauth_codes(expires_at);
      CREATE INDEX IF NOT EXISTS idx_oauth_tokens_expires_at ON oauth_tokens(expires_at);
      CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_expires_at ON oauth_refresh_tokens(expires_at);
      -- "Has this client ever authorized?" probes (client prune and the registration ceiling, cloud#43).
      CREATE INDEX IF NOT EXISTS idx_oauth_tokens_client_id ON oauth_tokens(client_id);
      CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_client_id ON oauth_refresh_tokens(client_id);
      CREATE INDEX IF NOT EXISTS idx_oauth_codes_client_id ON oauth_codes(client_id);
      -- Which callback destinations a user has knowingly connected. Gates the
      -- silent /oauth/authorize fast path: without a grant the user is asked to
      -- confirm, so a link to a stranger's freshly registered client can no
      -- longer mint a code out of an ambient cookie. Keyed by redirect ORIGIN,
      -- not client_id -- see src/redirect-origin.ts for why.
      CREATE TABLE IF NOT EXISTS oauth_grants (
        user_id TEXT NOT NULL,
        redirect_origin TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (user_id, redirect_origin)
      );

      -- Browser sessions (the tg_sid cookie). Before these existed the browser
      -- identified itself with a tg_user cookie holding the plain username, so
      -- anyone could claim any account by sending that cookie. A session is only
      -- minted after the server itself saw the proof: a finished QR login (via a
      -- one-time handoff) or a valid review token. Both tables store hashes only.
      CREATE TABLE IF NOT EXISTS browser_sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_browser_sessions_user ON browser_sessions(user_id);
      CREATE TABLE IF NOT EXISTS browser_handoffs (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);

    // Idempotent migration: refresh-token rotation + replay detection (v2.23.0).
    // expires_at = 0 marks "never expires" for tokens issued under the new scheme;
    // pre-migration tokens keep their original expires_at and auto-upgrade on next refresh.
    // SQLite ALTER TABLE ADD COLUMN is itself transactional and back-fills NOT NULL DEFAULTs
    // safely on populated tables, but wrapping all DDL in one transaction keeps the schema
    // shape consistent across crashes mid-migration.
    //
    // Forward-only by design. Rolling back the deployment to v2.22 leaves the new columns in
    // the DB (harmless — old code does column-list INSERTs and SELECT *), BUT v2.22's
    // cleanup() deletes any row with `expires_at < now`, including v2.23's `expires_at = 0`
    // sentinels. A rollback therefore wipes every never-expiring refresh token at the next
    // cleanup tick. Document operationally: rollbacks require a DB snapshot restore.
    this.db.transaction(() => {
      const cols = this.db.prepare("PRAGMA table_info(oauth_refresh_tokens)").all() as Array<{ name: string }>;
      const have = new Set(cols.map((c) => c.name));
      if (!have.has("chain_id")) {
        this.db.exec("ALTER TABLE oauth_refresh_tokens ADD COLUMN chain_id TEXT NOT NULL DEFAULT ''");
      }
      if (!have.has("revoked")) {
        this.db.exec("ALTER TABLE oauth_refresh_tokens ADD COLUMN revoked INTEGER NOT NULL DEFAULT 0");
      }
      if (!have.has("replaced_by")) {
        this.db.exec("ALTER TABLE oauth_refresh_tokens ADD COLUMN replaced_by TEXT");
      }
      if (!have.has("revoked_at")) {
        this.db.exec("ALTER TABLE oauth_refresh_tokens ADD COLUMN revoked_at INTEGER NOT NULL DEFAULT 0");
      }
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_chain_id ON oauth_refresh_tokens(chain_id)");
    })();

    // `authorized_at`: when this client last received a token pair. A client that once
    // authorized is a real user's app, not a registration flood, and it keeps its
    // client_id after its tokens are gone (a dead Telegram session revokes them all).
    // Pruning it then strands the app: it retries /oauth/authorize with the old id,
    // gets "Unknown client" and does not register again.
    //
    // Set by a trigger, not by our INSERT: during a start-first rollout (or after a
    // rollback) an older container shares this database and issues tokens without knowing
    // the column. The backfill runs on every start for the same reason: it marks clients
    // that got tokens while the column was unknown to the writer. Clients that lost their
    // tokens before the column existed cannot be recognised. An older container's hourly
    // prune still ignores the column while it runs; that is the behaviour being replaced,
    // for the minutes the versions overlap.
    withWriteRetry(() =>
      this.db
        .transaction(() => {
          const cols = this.db.prepare("PRAGMA table_info(oauth_clients)").all() as Array<{ name: string }>;
          if (!cols.some((c) => c.name === "authorized_at")) {
            this.db.exec("ALTER TABLE oauth_clients ADD COLUMN authorized_at TEXT");
          }
          // Chain of the refresh token an access token came with, '' for rows written before the
          // column (or by an older container during a rollout). Two computers may share one
          // client_id, so a replay on one must not take the other's access tokens along.
          const tokenCols = this.db.prepare("PRAGMA table_info(oauth_tokens)").all() as Array<{ name: string }>;
          if (!tokenCols.some((c) => c.name === "chain_id")) {
            this.db.exec("ALTER TABLE oauth_tokens ADD COLUMN chain_id TEXT NOT NULL DEFAULT ''");
          }
          this.db.exec(`
            CREATE TRIGGER IF NOT EXISTS oauth_tokens_mark_client_authorized
            AFTER INSERT ON oauth_tokens
            BEGIN
              UPDATE oauth_clients SET authorized_at = datetime('now') WHERE client_id = NEW.client_id;
            END;
          `);
          this.db.exec(
            `UPDATE oauth_clients SET authorized_at = datetime('now')
              WHERE authorized_at IS NULL
                AND (EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.client_id = oauth_clients.client_id)
                  OR EXISTS (SELECT 1 FROM oauth_refresh_tokens r WHERE r.client_id = oauth_clients.client_id)
                  OR EXISTS (SELECT 1 FROM oauth_codes o WHERE o.client_id = oauth_clients.client_id))`,
          );
        })
        .immediate(),
    );
  }

  /** RFC 8414 — Authorization Server Metadata */
  getMetadata(): Record<string, unknown> {
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/oauth/authorize`,
      token_endpoint: `${this.issuer}/oauth/token`,
      registration_endpoint: `${this.issuer}/oauth/register`,
      revocation_endpoint: `${this.issuer}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["mcp:read"],
      // RFC 9207, see codeRedirect().
      authorization_response_iss_parameter_supported: true,
      ...(config.cimdAdvertised && { client_id_metadata_document_supported: true }),
    };
  }

  /**
   * Build the `redirect_uri?code=…&state=…&iss=…` destination. Returns null when the URI
   * cannot be parsed; callers must then refuse rather than redirect to something
   * half-formed. In practice matchRedirectUri has already accepted it.
   *
   * `iss` (RFC 9207) lets an app that talks to several servers see which one answered.
   */
  codeRedirect(redirectUri: string, code: string, state: string): string | null {
    try {
      const url = new URL(redirectUri);
      url.searchParams.set("code", code);
      if (state) url.searchParams.set("state", state);
      url.searchParams.set("iss", this.issuer);
      return url.toString();
    } catch {
      return null;
    }
  }

  /** RFC 7591 — Dynamic Client Registration */
  registerClient(body: { redirect_uris: string[]; client_name?: string }): Record<string, unknown> {
    const clientId = randomBytes(16).toString("hex");
    const clientSecret = randomBytes(32).toString("hex");

    // Store the hash only. The plaintext secret is returned once to the client below (RFC
    // 7591). Our token endpoint uses PKCE — client_secret is currently never verified — but
    // hashing it keeps a stolen cloud.db free of any reusable secret regardless.
    this.db
      .prepare("INSERT INTO oauth_clients (client_id, client_secret, redirect_uris, client_name) VALUES (?, ?, ?, ?)")
      .run(clientId, hashToken(clientSecret), JSON.stringify(body.redirect_uris), body.client_name ?? "");

    logger.info(`OAuth client registered: ${body.client_name || clientId}`, {
      component: "oauth",
      event: "oauth.register",
      clientId,
      client: body.client_name ?? "",
    });

    return {
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uris: body.redirect_uris,
      client_name: body.client_name ?? "",
      token_endpoint_auth_method: "client_secret_post",
    };
  }

  /** Get registered client */
  getClient(clientId: string): RegisteredClient | undefined {
    return this.db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(clientId) as
      | RegisteredClient
      | undefined;
  }

  /**
   * Re-create a client row that the app still holds but this server lost: before v2.68.17
   * the hourly prune deleted clients whose user's tokens were all revoked, and MCP apps
   * keep their client_id and never register again. Only an id in the shape this server
   * issues ({@link RECOVERABLE_CLIENT_ID}) and only when no such row exists: an existing
   * client is never changed. The row gets the one redirect URI of the request, so it is no
   * more than what open registration (RFC 7591) hands anyone, with an id of their choice.
   * The caller applies the registration limits. Returns the row, or undefined if refused.
   *
   * Refused while any token, refresh token or code still names the id: hasGrant() trusts
   * the redirect URIs of the clients a user holds tokens for, so a row re-created with
   * another URI would inherit that trust. Someone who learns a lost id (it is in the URL
   * the app opens) can claim it first with their own URI; the real app then gets "Invalid
   * redirect_uri" instead of "Unknown client" and nothing else.
   */
  recoverClient(clientId: string, redirectUri: string): RegisteredClient | undefined {
    if (!RECOVERABLE_CLIENT_ID.test(clientId)) return undefined;
    const inserted = this.db
      .prepare(
        `INSERT OR IGNORE INTO oauth_clients (client_id, client_secret, redirect_uris, client_name)
         SELECT ?1, NULL, ?2, ''
          WHERE NOT EXISTS (SELECT 1 FROM oauth_tokens WHERE client_id = ?1)
            AND NOT EXISTS (SELECT 1 FROM oauth_refresh_tokens WHERE client_id = ?1)
            AND NOT EXISTS (SELECT 1 FROM oauth_codes WHERE client_id = ?1)`,
      )
      .run(clientId, JSON.stringify([redirectUri])).changes;
    if (inserted === 0) return undefined;
    logger.info("OAuth client recovered", {
      component: "oauth",
      event: "oauth.client.recovered",
      clientId,
    });
    return this.getClient(clientId);
  }

  /**
   * Remember that `userId` knowingly connected this callback destination
   * (`key` comes from grantKey()).
   * Called from the explicit-approval route and from every token issue, so the
   * table self-populates for active users instead of needing a data migration.
   */
  recordGrant(userId: string, key: string): void {
    if (!userId || !key) return;
    this.db.prepare("INSERT OR IGNORE INTO oauth_grants (user_id, redirect_origin) VALUES (?, ?)").run(userId, key);
  }

  /** Convenience wrapper: derive the key from the client and its full redirect URI. */
  recordGrantForRedirect(userId: string, clientId: string, redirectUri: string): void {
    const key = grantKey(clientId, redirectUri);
    if (key) this.recordGrant(userId, key);
  }

  /**
   * Has this user already connected this callback destination?
   *
   * Two sources, deliberately:
   *  1. `oauth_grants` \u2014 explicit, written on approval and on token issue.
   *  2. Live tokens \u2014 the GRANDFATHER clause. At the moment this ships, nobody
   *     has a row in (1), yet every current user already trusted their client;
   *     asking them all to re-confirm would be a self-inflicted outage. A user
   *     holding an access or refresh token for a client that points at this
   *     origin has demonstrably completed the flow before, so it counts.
   *
   * The grandfather clause stays permanently rather than as a one-off backfill:
   * `cleanup()` deletes expired access tokens, and a user whose grant row was
   * somehow lost but who still holds a working refresh token must not be
   * bounced through a confirmation screen mid-session.
   *
   * Loopback clients may finish on another port than they registered, so (2) also covers
   * the registered port nobody confirmed. Accepted: it is the approved app's own address on
   * the user's machine. Any other new port asks again.
   *
   * Apps with a metadata document are left out of (2): they are newer than the grants table,
   * so each of their approvals is in (1), and the document may list callbacks nobody approved.
   */
  hasGrant(userId: string, key: string): boolean {
    if (!userId || !key) return false;

    const explicit = this.db
      .prepare("SELECT 1 FROM oauth_grants WHERE user_id = ? AND redirect_origin = ? LIMIT 1")
      .get(userId, key);
    if (explicit) return true;

    // Origins live inside a JSON array column, so the comparison happens in JS.
    // Bounded by the number of DISTINCT clients this one user holds tokens for.
    const rows = this.db
      .prepare(
        `SELECT DISTINCT c.client_id AS id, c.redirect_uris AS uris
           FROM oauth_clients c
          WHERE c.client_id IN (SELECT client_id FROM oauth_tokens WHERE user_id = ?)
             OR c.client_id IN (SELECT client_id FROM oauth_refresh_tokens WHERE user_id = ? AND revoked = 0)`,
      )
      .all(userId, userId) as Array<{ id: string; uris: string }>;

    return rows.some(
      (row) => !isDocumentClientId(row.id) && parsedUris(row.uris).some((uri) => redirectOrigin(uri) === key),
    );
  }

  /**
   * Clients that never obtained a code or token — the only rows an anonymous
   * DCR flood can create, so the registration ceiling counts these and nothing
   * else (cloud#43). A client that authorized once (`authorized_at`) and lost its
   * tokens since is a real user's app too, not part of the flood.
   *
   * Counting every row made real usage eat the anti-flood budget: clients
   * re-register on each reconnect and a client with a token is never pruned
   * (access tokens live 10 years), so on prod 2026-10-27 about half of the
   * 5000 ceiling was already authorized clients, growing ~300 a month. Hitting
   * the ceiling answers 503 to every new user.
   */
  pendingClientCount(): number {
    return (
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM oauth_clients
            WHERE client_id NOT IN (SELECT client_id FROM oauth_tokens)
              AND client_id NOT IN (SELECT client_id FROM oauth_refresh_tokens)
              AND client_id NOT IN (SELECT client_id FROM oauth_codes)
              AND authorized_at IS NULL`,
        )
        .get() as { n: number }
    ).n;
  }

  /**
   * Prune clients that registered more than `olderThanDays` ago and never
   * obtained a token (no row in oauth_tokens / oauth_refresh_tokens / oauth_codes
   * references them). Unauthenticated DCR lets bots flood this table — most rows
   * are never used (audit H2). Returns the number deleted.
   *
   * A client with any live or historical token is kept: a user who authorized
   * months ago and still holds a refresh token must keep their client row.
   *
   * A client that authorized once and has no token now (its user's Telegram session
   * died, or they disconnected) is kept for `authorizedOlderThanDays` after its last
   * token: the app still holds that client_id and reconnects with it, and a pruned id
   * leaves it stuck on "Unknown client". 0 keeps such clients for good.
   *
   * `keepOrigins`: clients whose redirect URIs all point at these origins are kept
   * regardless of age, newest first and at most {@link REVIEW_KEEP_MAX}. Used while
   * a directory review is open — a directory app registers its client once and the
   * reviewer may authorize weeks later; a pruned client means the reviewer cannot
   * connect.
   */
  pruneUnusedClients(
    olderThanDays: number,
    keepOrigins: ReadonlySet<string> = new Set(),
    authorizedOlderThanDays = 0,
  ): number {
    if (olderThanDays <= 0) return 0;
    const cutoff = `-${Math.floor(olderThanDays)} days`;
    // Never-authorized clients always qualify; once-authorized ones only past their own,
    // longer window (or never, at 0). Bound as ?2 in both statements below.
    const authorizedCutoff = authorizedOlderThanDays > 0 ? `-${Math.floor(authorizedOlderThanDays)} days` : null;
    const pruneable = "(authorized_at IS NULL OR (?2 IS NOT NULL AND authorized_at < datetime('now', ?2)))";
    const candidates = this.db
      .prepare(
        `SELECT client_id, redirect_uris FROM oauth_clients
         WHERE created_at < datetime('now', ?1)
           AND ${pruneable}
           AND client_id NOT IN (SELECT client_id FROM oauth_tokens)
           AND client_id NOT IN (SELECT client_id FROM oauth_refresh_tokens)
           AND client_id NOT IN (SELECT client_id FROM oauth_codes)
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(cutoff, authorizedCutoff) as Array<{ client_id: string; redirect_uris: string }>;

    // Kept: every redirect URI points at a kept origin (a real directory client registers
    // only its own callback; one chatgpt.com entry among others is not enough), newest
    // first, up to REVIEW_KEEP_MAX.
    let keptBudget = REVIEW_KEEP_MAX;
    const doomed = candidates.filter((c) => {
      if (keepOrigins.size === 0 || keptBudget === 0) return true;
      const uris = parsedUris(c.redirect_uris);
      const keep = uris.length > 0 && uris.every((u) => keepOrigins.has(redirectOrigin(u) ?? ""));
      if (keep) keptBudget--;
      return !keep;
    });
    // Re-checked at delete time: during a start-first rollout another container shares this
    // database and may hand a candidate its first code between the SELECT and here, or
    // delete it and re-create it fresh through recoverClient (hence the age, too).
    // Indexed point probes, not NOT IN: those rebuild the whole token sets per row and took
    // ~33 s for 5000 stale clients, blocking the event loop inside the write transaction.
    const del = this.db.prepare(
      `DELETE FROM oauth_clients
        WHERE client_id = ?1
          AND created_at < datetime('now', ?3)
          AND ${pruneable}
          AND NOT EXISTS (SELECT 1 FROM oauth_tokens WHERE client_id = ?1)
          AND NOT EXISTS (SELECT 1 FROM oauth_refresh_tokens WHERE client_id = ?1)
          AND NOT EXISTS (SELECT 1 FROM oauth_codes WHERE client_id = ?1)`,
    );
    let deleted = 0;
    this.db.transaction(() => {
      for (const c of doomed) deleted += del.run(c.client_id, authorizedCutoff, cutoff).changes;
    })();

    const kept = candidates.length - doomed.length;
    if (deleted > 0 || kept > 0) {
      logger.info(
        `Pruned ${deleted} unused oauth_clients (registered over ${olderThanDays}d ago, no token, ${authorizedOlderThanDays > 0 ? `never authorized or last token over ${authorizedOlderThanDays}d ago` : "never authorized"}), kept ${kept} for open review`,
        {
          component: "oauth",
          event: "oauth.clients.pruned",
          count: deleted,
          keptForReview: kept,
        },
      );
    }
    return deleted;
  }

  /**
   * One-time ticket that turns a server-side QR login into a browser session.
   *
   * The QR login finishes inside an SSE stream whose headers are already sent,
   * so it cannot set a cookie itself. It hands this ticket to the page, and the
   * page trades it for the session cookie. Short-lived and single-use.
   */
  createBrowserHandoff(userId: string): string {
    const token = randomBytes(32).toString("hex");
    const expiresAt = Math.floor(Date.now() / 1000) + BROWSER_HANDOFF_TTL_SECONDS;
    this.db
      .prepare("INSERT INTO browser_handoffs (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
      .run(hashToken(token), userId, expiresAt);
    return token;
  }

  /** Consume a handoff ticket: the user it was minted for, or null. The ticket is gone either way. */
  redeemBrowserHandoff(token: string): string | null {
    if (!/^[0-9a-f]{64}$/.test(token)) return null;
    const hash = hashToken(token);
    const now = Math.floor(Date.now() / 1000);
    return this.db.transaction(() => {
      const row = this.db.prepare("SELECT user_id, expires_at FROM browser_handoffs WHERE token_hash = ?").get(hash) as
        | { user_id: string; expires_at: number }
        | undefined;
      this.db.prepare("DELETE FROM browser_handoffs WHERE token_hash = ?").run(hash);
      if (!row || row.expires_at < now) return null;
      return row.user_id;
    })();
  }

  /** Start a browser session for a user the server has verified. Returns the cookie value. */
  createBrowserSession(userId: string, maxAgeSeconds: number): string {
    const token = randomBytes(32).toString("hex");
    const now = Math.floor(Date.now() / 1000);
    this.db
      .prepare("INSERT INTO browser_sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
      .run(hashToken(token), userId, now + maxAgeSeconds, now);
    return token;
  }

  /** The user behind a browser session cookie value, or null when unknown or expired. */
  getBrowserSessionUser(token: string | undefined): string | null {
    if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
    const row = this.db
      .prepare("SELECT user_id FROM browser_sessions WHERE token_hash = ? AND expires_at >= ?")
      .get(hashToken(token), Math.floor(Date.now() / 1000)) as { user_id: string } | undefined;
    return row?.user_id ?? null;
  }

  /**
   * Create authorization code (after user approves).
   *
   * `documentClient`: the app is known from its metadata document. Its row is written here,
   * with the code, and not earlier: until a person approved it, it is only a URL somebody
   * sent. The row lets /oauth/token and the token owner's name work as for any other client.
   */
  createAuthCode(params: {
    clientId: string;
    userId: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    documentClient?: DocumentClient;
  }): string {
    const code = randomBytes(32).toString("hex");
    const expiresAt = Math.floor(Date.now() / 1000) + AUTH_CODE_TTL_SECONDS;

    // Store the hash; the plaintext code is returned to the client and matched via dual-read
    // on exchange. Codes are single-use and short-lived (10 min) but hashing keeps the
    // at-rest invariant uniform across all OAuth secrets.
    this.db.transaction(() => {
      if (params.documentClient) {
        const { client_id, client_name, redirect_uris } = params.documentClient;
        this.db
          .prepare(
            `INSERT INTO oauth_clients (client_id, client_secret, redirect_uris, client_name) VALUES (?, NULL, ?, ?)
             ON CONFLICT(client_id) DO UPDATE SET redirect_uris = excluded.redirect_uris, client_name = excluded.client_name`,
          )
          .run(client_id, redirect_uris, client_name);
      }
      this.db
        .prepare(
          "INSERT INTO oauth_codes (code, client_id, user_id, redirect_uri, code_challenge, code_challenge_method, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          hashToken(code),
          params.clientId,
          params.userId,
          params.redirectUri,
          params.codeChallenge,
          params.codeChallengeMethod,
          expiresAt,
        );
    })();

    return code;
  }

  /** Exchange authorization code for access token + refresh token */
  exchangeCode(params: {
    code: string;
    clientId: string;
    codeVerifier: string;
    redirectUri: string;
  }): { access_token: string; token_type: string; expires_in: number; refresh_token: string } | null {
    // A value already in stored form is a row copied out of the database, not a code.
    if (isHashedToken(params.code)) return null;
    // An unknown or spent code is answered from a read, without the write lock below: while
    // another container holds that lock it would fail with SQLITE_BUSY instead.
    if (
      !this.db.prepare("SELECT 1 FROM oauth_codes WHERE code = ? OR code = ?").get(hashToken(params.code), params.code)
    ) {
      return null;
    }
    // One write transaction from reading the code to issuing the pair: with the code gone and
    // no token yet, a client without an earlier authorization has nothing that keeps the prune
    // of another container (start-first rollout) from deleting it in between. IMMEDIATE takes
    // the write lock before the read. A refused code is still consumed: the transaction
    // commits whatever the outcome, only a throw rolls it back.
    return this.db
      .transaction(() => {
        // Dual-read: hashed row (current) or legacy plaintext. Client sends the plaintext code.
        const row = this.db
          .prepare("SELECT * FROM oauth_codes WHERE code = ? OR code = ?")
          .get(hashToken(params.code), params.code) as AuthCode | undefined;

        if (!row) return null;

        // Delete used code (one-time use) — by the value actually stored.
        this.db.prepare("DELETE FROM oauth_codes WHERE code = ?").run(row.code);

        // Check expiry
        if (row.expires_at < Math.floor(Date.now() / 1000)) return null;

        // Check client_id
        if (row.client_id !== params.clientId) return null;

        // Check redirect_uri
        if (row.redirect_uri !== params.redirectUri) return null;

        // Verify PKCE
        if (!this.verifyPKCE(params.codeVerifier, row.code_challenge, row.code_challenge_method)) {
          return null;
        }

        // Never mint tokens for a client row that is gone, nor for one that no longer accepts
        // the destination the user approved (a row re-created with another redirect URI).
        const client = this.getClient(row.client_id);
        if (!client || !matchRedirectUri(parsedUris(client.redirect_uris), row.redirect_uri)) return null;

        // The user completed a full authorization for this destination \u2014 record it so
        // the next visit takes the silent fast path instead of a confirmation screen.
        this.recordGrantForRedirect(row.user_id, row.client_id, row.redirect_uri);

        return this.issueTokenPair(row.client_id, row.user_id, randomBytes(16).toString("hex"));
      })
      .immediate();
  }

  /**
   * Refresh an access token using a refresh token.
   *
   * Implements rotation with replay detection (RFC 6749 §10.4 / OAuth 2.1):
   *   - On first use: mark this token as `revoked`, stamp `replaced_by = <new>` and
   *     `revoked_at`, issue a new refresh_token in the same `chain_id`. The new token never
   *     expires. The UPDATE-old + INSERT-new pair runs in a single SQLite transaction so a
   *     crash between them cannot strand the chain.
   *   - On reuse of an already-rotated token within `CONCURRENT_REFRESH_WINDOW_SECONDS`:
   *     treated as a benign network retry (returns `null` without revoking the chain) and
   *     logged as `oauth.token.refresh_concurrent`.
   *   - On reuse of an already-rotated token after that window: the entire chain is suspect
   *     — revoke every refresh_token in the chain and the access tokens issued with it,
   *     return `null`, emit `oauth.token.replay_detected`.
   *
   * Tokens issued before v2.23.0 (no chain_id, finite expires_at) are accepted on first
   * refresh and auto-upgraded into a fresh never-expiring chain. The legacy row is also
   * stamped with the new chain_id so that a later replay of the legacy token is correctly
   * traced back to the upgraded chain.
   */
  refreshAccessToken(params: {
    refreshToken: string;
    clientId: string;
  }): { access_token: string; token_type: string; expires_in: number; refresh_token: string } | null {
    // Two HTTP requests can interleave between any non-transactional SELECT and the rotation
    // write. To avoid issuing two successor tokens in the same chain, we do a SELECT inside
    // the transaction AND use an atomic compare-and-set UPDATE (`WHERE refresh_token = ? AND
    // revoked = 0 RETURNING ...`) so only the first arrival actually claims the rotation —
    // the second arrival's UPDATE matches zero rows and re-reads the row to decide between
    // "concurrent retry" (within window) and "replay" (outside window).
    const now = Math.floor(Date.now() / 1000);
    const tokenFingerprint = fingerprint(params.refreshToken);
    const newRefresh = randomBytes(32).toString("hex");

    type Row = {
      refresh_token: string;
      client_id: string;
      user_id: string;
      expires_at: number;
      chain_id: string;
      revoked: number;
      replaced_by: string | null;
      revoked_at: number;
    };

    type Outcome =
      | { kind: "rotated"; userId: string; clientId: string; chainId: string; accessToken: string }
      | { kind: "replay"; row: Row }
      | { kind: "concurrent"; row: Row; ageSeconds: number }
      | { kind: "reject" }
      | { kind: "not_found" };

    // Stored form (from a database copy) is never a valid refresh token.
    if (isHashedToken(params.refreshToken)) return null;
    const hashedRefresh = hashToken(params.refreshToken);
    const outcome: Outcome = this.db
      .transaction((): Outcome => {
        // Dual-read: hashed row (current) or legacy plaintext. Client sends plaintext.
        const row = this.db
          .prepare("SELECT * FROM oauth_refresh_tokens WHERE refresh_token = ? OR refresh_token = ?")
          .get(hashedRefresh, params.refreshToken) as Row | undefined;
        if (!row) return { kind: "not_found" };
        if (row.client_id !== params.clientId) return { kind: "reject" };

        // Already rotated / explicitly revoked — classify retry vs replay outside the txn.
        if (row.revoked || row.replaced_by) {
          const ageSeconds = row.revoked_at > 0 ? now - row.revoked_at : -1;
          if (ageSeconds >= 0 && ageSeconds <= CONCURRENT_REFRESH_WINDOW_SECONDS) {
            return { kind: "concurrent", row, ageSeconds };
          }
          return { kind: "replay", row };
        }

        // Pre-v2.23 tokens used finite expiry. After migration, expires_at=0 means never expires.
        if (row.expires_at !== 0 && row.expires_at < now) return { kind: "reject" };

        // Legacy rows have no chain_id. Allocate one now so revokeChain() can find every sibling
        // if this chain is later replayed (the UPDATE below stamps the legacy old row too).
        const chainId = row.chain_id || randomBytes(16).toString("hex");

        // Compare-and-set: only the first arrival flips the row from revoked = 0 → 1. A second
        // caller racing on the same refresh_token (Node single-threaded but HTTP handlers are
        // async — two requests can both pass the SELECT before either runs UPDATE) gets zero
        // matched rows because revoked is already 1, and falls into the !claimed branch below.
        // The outer transaction is started with `.immediate()` (BEGIN IMMEDIATE) so all writes
        // serialize at the database level rather than relying on optimistic deferred locking.
        // `replaced_by` is hashed too — it points at the successor refresh_token, which is
        // stored hashed by issueTokenPair, so the pointer matches the column it references.
        // WHERE matches the value actually stored (row.refresh_token from the dual-read above).
        const claimed = this.db
          .prepare(
            "UPDATE oauth_refresh_tokens SET revoked = 1, replaced_by = ?, revoked_at = ?, chain_id = ? WHERE refresh_token = ? AND revoked = 0 RETURNING refresh_token",
          )
          .get(hashToken(newRefresh), now, chainId, row.refresh_token) as { refresh_token: string } | undefined;

        if (!claimed) {
          // Lost the race against another concurrent caller that already rotated this row.
          // Treat as a benign retry — caller will see null and the legitimate first caller
          // already received the new pair.
          return { kind: "concurrent", row, ageSeconds: 0 };
        }

        const issued = this.issueTokenPair(row.client_id, row.user_id, chainId, newRefresh);
        return {
          kind: "rotated",
          userId: row.user_id,
          clientId: row.client_id,
          chainId,
          accessToken: issued.access_token,
        };
      })
      .immediate();

    switch (outcome.kind) {
      case "not_found":
      case "reject":
        return null;

      case "concurrent": {
        logger.info(`OAuth refresh concurrent retry for ${logUser(outcome.row.user_id)}`, {
          component: "oauth",
          event: "oauth.token.refresh_concurrent",
          userId: logUser(outcome.row.user_id),
          clientId: outcome.row.client_id,
          chainId: outcome.row.chain_id,
          ageSeconds: outcome.ageSeconds,
          tokenFingerprint,
        });
        return null;
      }

      case "replay": {
        const ageSeconds = outcome.row.revoked_at > 0 ? now - outcome.row.revoked_at : -1;
        // If this row has no chain_id (truly stranded legacy that was somehow marked revoked
        // without ever being rotated), revokeChain on '' would no-op the chain UPDATE; fall
        // back to revoking THIS specific row plus the user's access tokens for the client.
        this.revokeChain(
          outcome.row.chain_id,
          outcome.row.user_id,
          outcome.row.client_id,
          "replay",
          outcome.row.refresh_token,
        );
        logger.warn(`OAuth refresh token replay detected for ${logUser(outcome.row.user_id)}`, {
          component: "oauth",
          event: "oauth.token.replay_detected",
          userId: logUser(outcome.row.user_id),
          clientId: outcome.row.client_id,
          chainId: outcome.row.chain_id,
          ageSeconds,
          tokenFingerprint,
          wasMidChain: outcome.row.replaced_by ? 1 : 0,
        });
        return null;
      }

      case "rotated": {
        logger.info(`OAuth token refreshed for ${logUser(outcome.userId)}`, {
          component: "oauth",
          event: "oauth.token.refresh",
          userId: logUser(outcome.userId),
          clientId: outcome.clientId,
          chainId: outcome.chainId,
        });
        return {
          access_token: outcome.accessToken,
          token_type: "Bearer",
          expires_in: ACCESS_TOKEN_TTL_SECONDS,
          refresh_token: newRefresh,
        };
      }
    }
  }

  /**
   * Revoke every refresh_token in a chain plus the access tokens issued with it. Access
   * tokens of (user, client) with no chain recorded go too: they may belong to this one.
   * Atomic: if either UPDATE/DELETE fails we don't half-revoke.
   *
   * `fallbackToken` is used when `chainId` is empty (truly stranded legacy row that was
   * marked revoked without ever being rotated, or a manually-injected DB row): we revoke
   * that single refresh-token by primary key so the row can never be reused.
   */
  private revokeChain(chainId: string, userId: string, clientId: string, reason: string, fallbackToken?: string): void {
    let refreshChanges = 0;
    let accessChanges = 0;
    this.db
      .transaction(() => {
        if (chainId) {
          const r = this.db
            .prepare("UPDATE oauth_refresh_tokens SET revoked = 1 WHERE chain_id = ? AND revoked = 0")
            .run(chainId);
          refreshChanges = r.changes;
        } else if (fallbackToken) {
          // Empty chain_id: revoke just this row so the replayed token cannot be reused.
          const r = this.db
            .prepare("UPDATE oauth_refresh_tokens SET revoked = 1 WHERE refresh_token = ? AND revoked = 0")
            .run(fallbackToken);
          refreshChanges = r.changes;
        }
        // Rows without a chain could belong to this one; without a chain id all of them could.
        const a = this.db
          .prepare(
            "DELETE FROM oauth_tokens WHERE user_id = ?1 AND client_id = ?2 AND (?3 = '' OR chain_id IN (?3, ''))",
          )
          .run(userId, clientId, chainId);
        accessChanges = a.changes;
      })
      .immediate();
    logger.info(
      `OAuth chain revoked for ${logUser(userId)}: ${refreshChanges} refresh + ${accessChanges} access cleared`,
      {
        component: "oauth",
        event: "oauth.chain.revoke",
        userId: logUser(userId),
        clientId,
        chainId,
        reason,
        refreshRevoked: refreshChanges,
        accessRevoked: accessChanges,
      },
    );
  }

  /**
   * Issue a new access_token (short-lived) + refresh_token (never expires) bound to a chain.
   * Caller supplies `chainId` (new on auth-code exchange, reused on rotation) and may
   * pre-allocate the refresh-token value when a rotation needs to record `replaced_by`
   * before the new row exists.
   */
  private issueTokenPair(
    clientId: string,
    userId: string,
    chainId: string,
    presetRefreshToken?: string,
  ): { access_token: string; token_type: string; expires_in: number; refresh_token: string } {
    const accessToken = randomBytes(32).toString("hex");
    const refreshToken = presetRefreshToken ?? randomBytes(32).toString("hex");

    // Store only the SHA-256 hash; the plaintext is returned to the client below and never
    // persisted. Lookups hash the incoming token to match (see dual-read helpers).
    this.db
      .prepare(
        "INSERT INTO oauth_tokens (access_token, client_id, user_id, expires_at, chain_id) VALUES (?, ?, ?, ?, ?)",
      )
      .run(hashToken(accessToken), clientId, userId, Math.floor(Date.now() / 1000) + ACCESS_TOKEN_TTL_SECONDS, chainId);

    // expires_at = 0 ⇒ never expires. Lifetime is bounded by rotation, replay revoke, or
    // explicit /oauth/revoke; cleanup() leaves these rows alone.
    this.db
      .prepare(
        "INSERT INTO oauth_refresh_tokens (refresh_token, client_id, user_id, expires_at, chain_id) VALUES (?, ?, ?, 0, ?)",
      )
      .run(hashToken(refreshToken), clientId, userId, chainId);
    // oauth_clients.authorized_at is set by the oauth_tokens trigger (see initTables).

    logger.info(`OAuth token issued for ${logUser(userId)}`, {
      component: "oauth",
      event: "oauth.token.issued",
      userId: logUser(userId),
      clientId,
      chainId,
    });

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
    };
  }

  /** Validate Bearer token, return userId and clientName or null */
  validateToken(token: string): { userId: string; clientName: string } | null {
    // The OR branch below reads legacy plaintext rows. Without this check it also matched a
    // stored hash sent as the token, so a leaked database or backup worked as live tokens.
    if (isHashedToken(token)) return null;
    // Dual-read: match the hashed row (current scheme) OR a not-yet-migrated legacy
    // plaintext row. The client always sends plaintext; we hash to match the stored hash.
    const row = this.db
      .prepare("SELECT * FROM oauth_tokens WHERE access_token = ? OR access_token = ?")
      .get(hashToken(token), token) as AccessToken | undefined;

    if (!row) return null;
    if (row.expires_at < Math.floor(Date.now() / 1000)) {
      this.db.prepare("DELETE FROM oauth_tokens WHERE access_token = ?").run(row.access_token);
      return null;
    }

    const client = this.getClient(row.client_id);
    return { userId: row.user_id, clientName: client?.client_name ?? "" };
  }

  /**
   * Revoke a specific token and return the associated user_id (for session cleanup).
   * RFC 7009 — Token Revocation.
   */
  revokeToken(token: string): string | null {
    if (isHashedToken(token)) return null;
    // Dual-read; delete by the value actually stored (hashed or legacy plaintext).
    const hashed = hashToken(token);
    const row = this.db
      .prepare("SELECT access_token, user_id FROM oauth_tokens WHERE access_token = ? OR access_token = ?")
      .get(hashed, token) as { access_token: string; user_id: string } | undefined;

    if (!row) {
      // RFC 7009 covers refresh tokens too. Ignoring them left a "revoked" client able to
      // mint new access tokens; the caller's full cleanup removes the rest of the chain.
      const refresh = this.db
        .prepare(
          "SELECT refresh_token, user_id FROM oauth_refresh_tokens WHERE (refresh_token = ? OR refresh_token = ?) AND revoked = 0",
        )
        .get(hashed, token) as { refresh_token: string; user_id: string } | undefined;
      if (!refresh) return null;
      this.db.prepare("DELETE FROM oauth_refresh_tokens WHERE refresh_token = ?").run(refresh.refresh_token);
      logger.info(`OAuth refresh token revoked for ${logUser(refresh.user_id)}`, {
        component: "oauth",
        event: "oauth.token.revoke",
        userId: logUser(refresh.user_id),
      });
      return refresh.user_id;
    }

    this.db.prepare("DELETE FROM oauth_tokens WHERE access_token = ?").run(row.access_token);
    logger.info(`OAuth token revoked for ${logUser(row.user_id)}`, {
      component: "oauth",
      event: "oauth.token.revoke",
      userId: logUser(row.user_id),
    });
    return row.user_id;
  }

  /**
   * Revoke ALL tokens for a given user_id.
   *
   * Hard-deletes both tables (rather than marking `revoked = 1` like rotation/replay paths)
   * because there is no chain to preserve here: a deleted refresh_token returns null at the
   * SELECT step in `refreshAccessToken`, which is the desired outcome — no chain revoke,
   * no replay alert, just "this token never existed". Used by `/oauth/revoke` and by
   * server-side session-revoked handlers.
   */
  revokeAllUserTokens(userId: string): number {
    const result = this.db.prepare("DELETE FROM oauth_tokens WHERE user_id = ?").run(userId);
    const refreshResult = this.db.prepare("DELETE FROM oauth_refresh_tokens WHERE user_id = ?").run(userId);
    // Browser sessions are access too: a `tg_sid` left on another computer could approve a
    // new OAuth client (= a fresh token) after the user disconnected and signed in again.
    this.db.prepare("DELETE FROM browser_sessions WHERE user_id = ?").run(userId);
    this.db.prepare("DELETE FROM browser_handoffs WHERE user_id = ?").run(userId);
    // An authorization code issued before the revoke would otherwise still mint a new pair.
    this.db.prepare("DELETE FROM oauth_codes WHERE user_id = ?").run(userId);
    logger.info(
      `All tokens revoked for ${logUser(userId)}: ${result.changes} access + ${refreshResult.changes} refresh`,
      {
        component: "oauth",
        event: "oauth.token.revoke_all",
        userId: logUser(userId),
        count: result.changes + refreshResult.changes,
      },
    );
    return result.changes + refreshResult.changes;
  }

  /** PKCE S256 verification */
  private verifyPKCE(codeVerifier: string, codeChallenge: string, method: string): boolean {
    // S256 only. The `plain` method is deliberately unsupported: with `plain`
    // the challenge equals the verifier, so a leaked authorization code (referer,
    // logs, redirect interception) defeats PKCE entirely. Our metadata advertises
    // only S256 (getMetadata) and /authorize rejects anything else up front; this
    // is the defense-in-depth backstop. An empty challenge/verifier never passes
    // because both must be present and the SHA-256 of "" won't equal "".
    if (method !== "S256") return false;
    if (!codeVerifier || !codeChallenge) return false;
    const hash = createHash("sha256").update(codeVerifier).digest("base64url");
    return hash === codeChallenge;
  }

  /**
   * Cleanup expired codes and tokens.
   *
   * Refresh tokens with `expires_at = 0` (the v2.23.0+ default) are never garbage-collected
   * by time — they live until rotation, replay-revoke, or explicit /oauth/revoke. Pre-v2.23.0
   * tokens still carry a real `expires_at` and are pruned here once stale.
   */
  cleanup(opts: { reviewOpen?: boolean } = {}): void {
    const now = Math.floor(Date.now() / 1000);
    this.db.prepare("DELETE FROM oauth_codes WHERE expires_at < ?").run(now);
    this.db.prepare("DELETE FROM oauth_tokens WHERE expires_at < ?").run(now);
    this.db.prepare("DELETE FROM oauth_refresh_tokens WHERE expires_at != 0 AND expires_at < ?").run(now);
    this.db.prepare("DELETE FROM browser_sessions WHERE expires_at < ?").run(now);
    this.db.prepare("DELETE FROM browser_handoffs WHERE expires_at < ?").run(now);
    // Reap abandoned client registrations (DCR flood). Runs after token cleanup
    // so a client whose only tokens just expired becomes eligible immediately.
    this.pruneUnusedClients(
      config.unusedClientTtlDays,
      opts.reviewOpen ? REVIEW_REDIRECT_ORIGINS : undefined,
      config.authorizedClientTtlDays,
    );
  }

  /**
   * One-time backfill: replace any legacy plaintext OAuth secrets with their `h1:` hashes.
   *
   * Covers access_token, refresh_token (+ its `replaced_by` pointer), auth codes, and
   * client_secret. Transparent to clients: they keep sending the same plaintext token and
   * dual-read hashes it on the way in — so an already-migrated row and a not-yet-migrated row
   * both resolve until this sweep finishes the dormant tail.
   *
   * TIMING (same constraint as session encryption): during a `start-first` rolling update the
   * OLD container looks up tokens by raw plaintext and shares this volume. Hashing a row makes
   * the old container's `WHERE token = <plaintext>` miss → spurious "needs auth" for ~drain
   * window. server.tsx defers this ~2 min post-boot, past the old task's 90s drain. New code's
   * dual-read tolerates either form, so no request fails once the new container serves.
   *
   * @returns count of secrets hashed across all tables.
   */
  migrateTokenHashes(): number {
    let migrated = 0;

    const hashColumn = (table: string, col: string, pk: string): void => {
      const rows = this.db.prepare(`SELECT ${pk} AS pk, ${col} AS val FROM ${table}`).all() as Array<{
        pk: string;
        val: string | null;
      }>;
      const upd = this.db.prepare(`UPDATE ${table} SET ${col} = ? WHERE ${pk} = ?`);
      for (const r of rows) {
        if (!r.val || isHashedToken(r.val)) continue;
        upd.run(hashToken(r.val), r.pk);
        migrated++;
      }
    };

    this.db.transaction(() => {
      hashColumn("oauth_tokens", "access_token", "access_token");
      hashColumn("oauth_refresh_tokens", "refresh_token", "refresh_token");
      hashColumn("oauth_codes", "code", "code");
      hashColumn("oauth_clients", "client_secret", "client_id");
      // `replaced_by` points at a successor refresh_token (now stored hashed). Upgrade any
      // legacy plaintext pointer so chain forensics stays consistent. Keyed by refresh_token
      // (already hashed by the sweep above, so match on the hashed PK).
      const ptrs = this.db
        .prepare(
          "SELECT refresh_token AS pk, replaced_by AS val FROM oauth_refresh_tokens WHERE replaced_by IS NOT NULL",
        )
        .all() as Array<{ pk: string; val: string }>;
      const updPtr = this.db.prepare("UPDATE oauth_refresh_tokens SET replaced_by = ? WHERE refresh_token = ?");
      for (const r of ptrs) {
        if (!r.val || isHashedToken(r.val)) continue;
        updPtr.run(hashToken(r.val), r.pk);
        migrated++;
      }
    })();

    return migrated;
  }
}
