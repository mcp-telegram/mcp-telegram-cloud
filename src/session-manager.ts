import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { TelegramService } from "@overpod/mcp-telegram/service";
import { StringSession } from "teleproto/sessions/index.js";
import { AccountSignedOutError, PrimarySignedOutError } from "./account-signed-out.js";
import { isAuthErrorMessage, isTelegramAuthError } from "./auth-errors.js";
import { CLOUD_CLIENT_INFO } from "./cloud-client-info.js";
import { config } from "./config.js";
import { decryptSecret, encryptionEnabled, encryptSecret, hashToken, isEncrypted, isHashedToken } from "./crypto.js";
import { relaxedWrite } from "./db-durability.js";
import { isDeadlineError, withDeadline } from "./deadline.js";
import { logger, logUser } from "./logger.js";
import { watchSlowQueries } from "./slow-queries.js";
import { incr, SESSION_DEAD } from "./telemetry/metrics.js";
import { logUsernameLookup } from "./username-lookup-log.js";

interface UserSession {
  telegram: TelegramService;
  connectedAt: Date;
  lastActivity: Date;
  /** Fingerprint of the session string this client was built from. */
  sessionFp?: string;
  /** Background disconnect started by an idle disconnect, for a later replacement to await. */
  closing?: Promise<void>;
  /** Reconnects abandoned at their deadline that may still finish (issue #19); each leaves once settled. */
  connecting?: Set<Promise<void>>;
}

/** Stable, non-reversible identity of a session string — fences dead-session cleanup (cloud#42). */
function sessionFingerprint(sessionString: string): string {
  return createHash("sha256").update(sessionString).digest("hex");
}

/**
 * Identity of the Telegram auth key inside a session string. Two strings can differ (server
 * address, port) and still carry one key, and one key may only have one live client. A
 * GramJS StringSession is "1" + base64(dc id, address, port, 256-byte key); anything else
 * falls back to the whole string.
 */
function authKeyId(sessionString: string): string {
  if (sessionString.startsWith("1")) {
    const raw = Buffer.from(sessionString.slice(1), "base64");
    if (raw.length > 256)
      return createHash("sha256")
        .update(raw.subarray(raw.length - 256))
        .digest("hex");
  }
  return sessionFingerprint(sessionString);
}

/**
 * Whether `sessionString` is a GramJS StringSession carrying a full auth key. An import
 * takes the live client out of the pool at once, so a truncated or foreign string would
 * leave the user with no working session until someone imports again. Only the canonical
 * GramJS form is taken (it must encode back to itself): the parser also reads 352-character
 * strings as Telethon sessions, so damaged input of that length would pass as a session
 * with a made-up server address.
 */
export async function isImportableSessionString(sessionString: string): Promise<boolean> {
  try {
    const session = new StringSession(sessionString);
    await session.load();
    return session.authKey?.getKey()?.length === 256 && session.save() === sessionString;
  } catch {
    return false;
  }
}

/** An import that would undo a login: the stored session changed while it waited, or this one was ended. */
export class ImportConflictError extends Error {
  constructor(message = "The stored session changed while the import was waiting; import again") {
    super(message);
  }
}

export interface TelegramAccount {
  accountId: number;
  ownerUserId: string;
  telegramUserId: string;
  label: string | null;
  addedAt: string;
  lastUsedAt: string;
}

export interface AccountSummary {
  /** 0 = primary (lives in user_sessions); >0 = secondary (in telegram_accounts). */
  accountId: number;
  /** Telegram username or numeric id — same shape that the primary user_id uses. */
  telegramUserId: string;
  label: string | null;
  isPrimary: boolean;
  isActive: boolean;
  addedAt: string | null;
  lastUsedAt: string | null;
  /** Telegram refused the stored session: the account has to be added again. Never set for the primary. */
  signedOut?: boolean;
}

/** Whose a stored secondary session is, or why that is not known (see identifyAccount). */
type AccountOwner = { id: string; username?: string } | "dead" | "unusable" | "silent";

interface SecondaryRow {
  account_id: number;
  telegram_user_id: string;
  label: string | null;
  telegram_id: string | null;
  session_string: string;
  last_used_at: string;
}

/** With what is known of its account: `id` as stored or as its session said. */
type KnownRow = SecondaryRow & { id: string | null; username?: string; answer?: AccountOwner };

/** An account that was removed when its owner's connection ended. */
interface RemovedAccount {
  /** Of the pool and of the lock. */
  key: string;
  session: string | undefined;
  client?: TelegramService | undefined;
  /** Telegram has refused the session already: there is nothing to end. */
  signedOut: boolean;
}

/**
 * How long calls to a secondary account go on without asking Telegram about the primary one.
 * Ending the primary session in Telegram → Settings → Devices is how a user cuts off a lost
 * device, and nothing else would notice it while a secondary account is in use.
 */
const PRIMARY_CHECK_INTERVAL_MS = 10 * 60_000;
/** After a check without an answer. */
const PRIMARY_CHECK_RETRY_MS = 60_000;
/** The check delays a tool call, so it gives up early; no answer does not block the call. */
const PRIMARY_CHECK_TIMEOUT_MS = 5_000;

/** Several accounts go by the name that was given: which one is meant is up to the user. */
export class AmbiguousAccountError extends Error {
  constructor(identifier: string, accounts: AccountSummary[]) {
    const list = accounts.map((a) => (a.isPrimary ? "primary" : String(a.accountId))).join(", ");
    super(`Several accounts match "${identifier}". Use one of these instead: ${list}. See telegram-accounts-list.`);
  }
}

/** Pool key for non-primary accounts. Two accounts of the same owner must NOT collide
 *  with each other or with the primary slot (which keys by raw `ownerUserId`). */
const secondaryKey = (ownerUserId: string, accountId: number | ""): string => `${ownerUserId}#${accountId}`;

/**
 * Before a sign-out: parallel callers share one connection attempt, and one that hangs would use
 * up the whole deadline, leaving the key alive on Telegram's side with nobody to revoke it.
 */
function reconnectAfresh(telegram: TelegramService): void {
  if (!telegram.isConnected()) telegram.markUnhealthy("signing out");
}

export class SessionManager {
  private sessions = new Map<string, UserSession>();
  /**
   * Per-userId async mutex. Every public method that mutates `sessions` for a userId
   * (create / replace / delete) — and every read that depends on the result of such a
   * mutation — is queued through `withLock(userId, ...)` so concurrent calls for the SAME
   * userId run strictly in series. Different userIds remain fully parallel.
   *
   * Closes three race windows:
   *   1. Cold-start: 3 MCP clients (Claude.ai + ChatGPT + Cursor) issuing the first tool call
   *      simultaneously after a container restart would each see `sessions.get(userId) === undefined`
   *      and each spin up a fresh `TelegramService` against the same `session_string` →
   *      `AUTH_KEY_DUPLICATED` from Telegram, all clients lose auth.
   *   2. Destroy/adopt vs pending create: a `getOrCreateSession` connect that resolves AFTER a
   *      concurrent `destroyUserSession` would leave a live, unreferenced TelegramService.
   *   3. Adopt vs concurrent tool dispatch: `getSession` is called on every MCP tool dispatch
   *      and must NOT hand out a TelegramService that is mid-logOut. `completeLogin` therefore
   *      installs the new entry FIRST and tears down the old instance fire-and-forget after.
   *
   * `disconnectUser` is also wrapped, but its actual `disconnect()` call is fire-and-forget
   * inside the lock so a stuck network teardown does not block the queue head for that userId.
   *
   * Stored value is the tail Promise of the per-user queue; resolved Promises are evicted in
   * `withLock`'s finally block so the Map does not grow unboundedly.
   */
  private locks = new Map<string, Promise<void>>();
  private db: Database;

  /** When the primary session `fp` of an owner is to be asked about next (see {@link isPrimaryRevoked}). */
  private primaryCheckDue = new Map<string, { fp: string; at: number }>();
  private primaryChecks = new Map<string, { fp: string; result: Promise<boolean> }>();
  /** cloud#42 — wired by the server: drop the session and revoke OAuth. See {@link reportDeadSession}. */
  private onSessionDead: ((userId: string, sessionFp: string) => Promise<void>) | null = null;
  /** Teardowns of clients that left the pool (an import), by auth key (see authKeyId). */
  private closingKeys = new Map<string, Promise<void>>();

  /** Users whose dead-session handler is in flight, so a burst of requests fires it once. */
  private deadPending = new Set<string>();

  private readonly apiId = config.telegramApiId;
  private readonly apiHash = config.telegramApiHash;

  constructor(
    dbPath = config.databasePath,
    /**
     * Optional factory for `TelegramService` instances. Defaults to the real constructor.
     * Tests inject a stub here to observe mutex behaviour without touching the network or
     * GramJS internals — this is the ONLY supported way to substitute the Telegram client.
     */
    private readonly telegramFactory: (apiId: number, apiHash: string) => TelegramService = (apiId, apiHash) =>
      new TelegramService(apiId, apiHash, { clientInfo: CLOUD_CLIENT_INFO }),
  ) {
    this.db = new Database(dbPath);
    watchSlowQueries(this.db);
    this.db.exec("PRAGMA journal_mode = WAL");
    // FULL on purpose (also SQLite's default): revocations and deletions must survive a
    // host power loss. Frequent bookkeeping writes opt out through relaxedWrite.
    this.db.exec("PRAGMA synchronous = FULL");
    // Zero freed pages: without this, a session string replaced by its encrypted form (or
    // a deleted row) stays readable in the file's free pages, i.e. in any disk snapshot.
    this.db.exec("PRAGMA secure_delete = ON");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS user_sessions (
        user_id TEXT PRIMARY KEY,
        session_string TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      )
    `);

    // A primary slot is always accountId=0, so a second-resolution timestamp
    // cannot distinguish removal + reattachment within one second. A fresh
    // random attachment ID on INSERT prevents old private snapshots reviving.
    const columns = this.db.prepare("PRAGMA table_info(user_sessions)").all() as { name: string }[];
    if (!columns.some((c) => c.name === "attachment_id")) {
      this.db.exec("ALTER TABLE user_sessions ADD COLUMN attachment_id TEXT NOT NULL DEFAULT ''");
    }
    this.db.exec("UPDATE user_sessions SET attachment_id = lower(hex(randomblob(16))) WHERE attachment_id = ''");

    // The row key is the public username, which Telegram lets its owner give up and
    // anyone else claim. `telegram_id` pins a row to the account that created it, so a
    // later holder of the same username never inherits it (see resolveAccountKey).
    // NULL = legacy row, verified lazily on the next QR login.
    if (!columns.some((c) => c.name === "telegram_id")) {
      this.db.exec("ALTER TABLE user_sessions ADD COLUMN telegram_id TEXT");
    }
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_user_sessions_telegram_id ON user_sessions(telegram_id) WHERE telegram_id IS NOT NULL",
    );

    // v2.32.0 multi-account: secondary Telegram accounts attached to a primary
    // owner_user_id. owner_user_id is the original `user_sessions.user_id` —
    // i.e. the Telegram identity that completed the OAuth flow. Primary account
    // is implicit (lives in user_sessions); secondary accounts live here.
    //
    // active_account.account_id = 0  ⇒  primary (default, backward-compatible)
    // active_account.account_id > 0  ⇒  telegram_accounts.account_id
    //
    // add_tokens are short-lived capabilities issued by `accounts-add` so the
    // owner can finish QR login on a different device. The token is the auth —
    // anyone who opens the URL adds a Telegram account to this owner_user_id.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS telegram_accounts (
        account_id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_user_id TEXT NOT NULL,
        telegram_user_id TEXT NOT NULL,
        session_string TEXT NOT NULL,
        label TEXT,
        added_at TEXT DEFAULT (datetime('now')),
        last_used_at TEXT DEFAULT (datetime('now')),
        UNIQUE(owner_user_id, telegram_user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_telegram_accounts_owner ON telegram_accounts(owner_user_id);

      CREATE TABLE IF NOT EXISTS active_account (
        owner_user_id TEXT PRIMARY KEY,
        account_id INTEGER NOT NULL DEFAULT 0,
        switched_at TEXT DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS add_account_tokens (
        token TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        label TEXT,
        expires_at INTEGER NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_add_account_tokens_expires ON add_account_tokens(expires_at);

      -- Review-access tokens: let a directory reviewer reach a prepared demo
      -- session without scanning a QR code, which they cannot do (no phone).
      --
      -- Deliberately NOT single-use, unlike add_account_tokens: the submission
      -- form states the credentials are reused for ongoing quality and safety
      -- testing, and more than one reviewer may open them over months. A
      -- one-time token would fail on the second visit and read as 'we could not
      -- connect'. Containment comes from the revoked flag plus a bounded
      -- expires_at, and every use is counted so an unexpected access is visible.
      CREATE TABLE IF NOT EXISTS review_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token_hash TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL,
        note TEXT,
        expires_at INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        uses INTEGER NOT NULL DEFAULT 0,
        last_used_at TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_review_tokens_expires ON review_tokens(expires_at);
    `);

    // The same pin as in user_sessions: `telegram_user_id` is the username, only a name to
    // show. NULL = legacy row, verified the next time its owner adds an account. The id counts
    // only for the session it was read from (`telegram_id_session`): the version before this one,
    // after a rollback or during a rolling update, replaces the session and leaves the id as it is.
    const accountColumns = this.db.prepare("PRAGMA table_info(telegram_accounts)").all() as { name: string }[];
    // `signed_out_session`: the session Telegram refused, by fingerprint. Any login, of any version
    // of this service, stores another session and so clears the mark by itself.
    for (const column of ["telegram_id", "telegram_id_session", "signed_out_session"]) {
      if (accountColumns.some((c) => c.name === column)) continue;
      try {
        this.db.exec(`ALTER TABLE telegram_accounts ADD COLUMN ${column} TEXT`);
      } catch (err) {
        // Another container of the same version has added it since the check above.
        if (!/duplicate column/i.test(String(err))) throw err;
      }
    }
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_telegram_accounts_telegram_id ON telegram_accounts(owner_user_id, telegram_id) WHERE telegram_id IS NOT NULL",
    );

    // Auth keys (hashed) this service has decided to sign out: an import must not bring one back.
    // In the database, because another container may be the one that imports, and for good,
    // because a sign-out that was not confirmed in time may still go through.
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS ended_sessions (key_id TEXT PRIMARY KEY, ended_at TEXT NOT NULL DEFAULT (datetime('now')))",
    );

    this.migrateReviewTokensToHashes();
  }

  /**
   * Run `fn` after any in-flight operation for the same userId completes, then evict the
   * lock entry if no further work is queued behind us.
   *
   * The slot stored in `this.locks` is a never-rejecting view of the chain head — that is
   * what isolates a thrown `fn` from blocking the next caller, NOT the `prev.then` arity.
   * Concretely: caller B reads slotA from the Map, slotA always fulfils (it's `runA.then(noop, noop)`),
   * so `slotA.then(fnB)` always invokes fnB. No `.then(fn, fn)` rejection-arm trickery needed.
   *
   * The await-then-finally cleanup is microtask-tight: `this.locks.set(userId, slot)` is
   * synchronous and reference-equal at finally time, so eviction never racially-deletes a
   * successor's freshly-installed slot.
   */
  private async withLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(userId) ?? Promise.resolve();
    const run = prev.then(fn);
    // Non-rejecting view of the chain head: future callers chain off this without inheriting
    // a rejection, and we keep reference equality for the cleanup check below.
    const slot: Promise<void> = run.then(
      () => {},
      () => {},
    );
    this.locks.set(userId, slot);
    try {
      return await run;
    } finally {
      // Only evict if nobody chained behind us in the meantime
      if (this.locks.get(userId) === slot) {
        this.locks.delete(userId);
      }
    }
  }

  /** cloud#42 — what to do once Telegram has rejected a user's stored session. */
  setOnSessionDead(handler: (userId: string, sessionFp: string) => Promise<void>): void {
    this.onSessionDead = handler;
  }

  /**
   * Telegram rejected `client` with a revocation reason. The owner's session goes down only
   * when `client` is the pooled PRIMARY client of `userId`. A secondary account is marked as
   * signed out and nothing else; a client a concurrent QR login already replaced is ignored.
   */
  reportDeadSession(userId: string, client: TelegramService): void {
    const entry = this.sessions.get(userId);
    if (entry?.telegram === client) {
      if (entry.sessionFp) this.reportDeadFingerprint(userId, entry.sessionFp);
      return;
    }
    const prefix = secondaryKey(userId, "");
    for (const [key, { telegram, sessionFp }] of this.sessions) {
      if (telegram !== client || !key.startsWith(prefix)) continue;
      if (sessionFp) this.markSignedOut(userId, Number(key.slice(prefix.length)), sessionFp);
      return;
    }
  }

  /**
   * Telegram refused the session `sessionFp` of a secondary account: remember it, so that nobody
   * connects with it again, and let its client go. Nothing happens when another session is stored by now
   * (the account signed in anew) or the account was removed.
   */
  private markSignedOut(ownerUserId: string, accountId: number, sessionFp: string): void {
    const row = this.db
      .prepare(
        "SELECT session_string, signed_out_session FROM telegram_accounts WHERE owner_user_id = ? AND account_id = ?",
      )
      .get(ownerUserId, accountId) as { session_string: string; signed_out_session: string | null } | null;
    if (!row || this.fingerprintOf(row.session_string) !== sessionFp) return;
    if (row.signed_out_session !== sessionFp) {
      // By the very session that was read: another container may be storing a login right now.
      const marked = this.db
        .prepare("UPDATE telegram_accounts SET signed_out_session = ? WHERE account_id = ? AND session_string = ?")
        .run(sessionFp, accountId, row.session_string);
      if (marked.changes === 0) return;
      incr(SESSION_DEAD, { outcome: "secondary" });
      logger.warn("Telegram signed a secondary account out", {
        component: "cloud",
        userId: logUser(ownerUserId),
        event: "account.signed_out",
      });
    }
    const key = secondaryKey(ownerUserId, accountId);
    const pooled = this.sessions.get(key);
    if (pooled?.sessionFp === sessionFp) {
      this.sessions.delete(key);
      this.closeReplacedClient(key, pooled);
    }
  }

  /** The error that says a secondary account is signed out, or null while its session is good. */
  signedOutError(ownerUserId: string, accountId: number | undefined): AccountSignedOutError | null {
    if (!accountId) return null;
    const account = this.listAccounts(ownerUserId).find((a) => a.accountId === accountId);
    return account?.signedOut ? new AccountSignedOutError(account) : null;
  }

  /**
   * Telegram has positively rejected the session whose fingerprint is `sessionFp`.
   * Hands the user to the server's handler, which drops the session and revokes OAuth so
   * the client asks the user to reconnect instead of retrying a connect that cannot succeed.
   *
   * Never for the demo account behind a live review link (review rule 4): revoking its
   * OAuth tokens would cut every reviewer off for good, while keeping them lets the owner
   * re-login the account by QR and the reviewer's existing connection works again.
   *
   * Runs the handler outside the caller's per-user lock: the handler takes that lock itself
   * ({@link destroyDeadSession}), so awaiting it from inside would deadlock.
   */
  private reportDeadFingerprint(userId: string, sessionFp: string): void {
    if (this.isReviewAccount(userId)) {
      incr(SESSION_DEAD, { outcome: "review_kept" });
      console.warn(`[sessions] Telegram rejected the review account ${logUser(userId)} — kept, re-login it by QR`);
      return;
    }
    const handler = this.onSessionDead;
    if (!handler || this.deadPending.has(userId)) return;
    this.deadPending.add(userId);
    incr(SESSION_DEAD, { outcome: "revoked" });
    queueMicrotask(() => {
      handler(userId, sessionFp)
        .catch((err) => console.error(`[sessions] dead-session cleanup failed for ${logUser(userId)}:`, err))
        .finally(() => this.deadPending.delete(userId));
    });
  }

  /**
   * For a use of a secondary account: is the owner's primary session over? Telegram is asked at
   * most once per {@link PRIMARY_CHECK_INTERVAL_MS}. True hands the owner to the dead-session
   * cleanup, which takes the secondary accounts and the OAuth tokens with it. No answer is not a
   * sign-out, and the demo account behind a live review link is left alone (review rule 4).
   */
  async isPrimaryRevoked(ownerUserId: string): Promise<boolean> {
    if (this.isReviewAccount(ownerUserId)) return false;
    if (!this.db.prepare("SELECT 1 FROM user_sessions WHERE user_id = ?").get(ownerUserId)) {
      // Nobody is signed in as this owner: secondary accounts do not outlive the primary one.
      this.reportDeadFingerprint(ownerUserId, this.sessions.get(ownerUserId)?.sessionFp ?? "");
      return true;
    }
    const fp = this.storedFingerprint("user_sessions", ownerUserId);
    if (!fp) return false; // Unreadable here, which says nothing about Telegram.
    const running = this.primaryChecks.get(ownerUserId);
    if (running?.fp === fp) return running.result;
    const due = this.primaryCheckDue.get(ownerUserId);
    if (due?.fp === fp && Date.now() < due.at) return false;
    const connectMs = config.telegramConnectTimeoutMs;
    const budget = connectMs > 0 ? Math.min(PRIMARY_CHECK_TIMEOUT_MS, connectMs) : PRIMARY_CHECK_TIMEOUT_MS;
    const check = { fp, result: Promise.resolve(false) };
    check.result = withDeadline("primary:check", budget, () => this.askPrimary(ownerUserId, fp))
      .catch(() => null)
      .then((revoked) => {
        if (this.primaryChecks.get(ownerUserId) === check) this.primaryChecks.delete(ownerUserId);
        if (revoked) this.primaryCheckDue.delete(ownerUserId);
        else if (this.storedFingerprint("user_sessions", ownerUserId) === fp) {
          const wait = revoked === null ? PRIMARY_CHECK_RETRY_MS : PRIMARY_CHECK_INTERVAL_MS;
          this.primaryCheckDue.set(ownerUserId, { fp, at: Date.now() + wait });
        }
        return revoked === true;
      });
    this.primaryChecks.set(ownerUserId, check);
    return check.result;
  }

  /** Has Telegram ended the session `fp`? Null: it did not say, or another session is stored by now. */
  private async askPrimary(ownerUserId: string, fp: string): Promise<boolean | null> {
    const { telegram, isVerified } = await this.withLock(ownerUserId, async () => {
      // Even a connected one: a login or an import elsewhere has stored another session.
      this.dropOutdatedClient(ownerUserId, () => this.storedFingerprint("user_sessions", ownerUserId));
      const wasConnected = this.sessions.get(ownerUserId)?.telegram.isConnected() === true;
      // Imported for another owner as well, who is at work: a second connection would disturb them.
      if (!wasConnected && this.isKeyInUse(this.primaryKey(ownerUserId) ?? "")) return {};
      const telegram = await this.getOrCreateSessionImpl(ownerUserId);
      // Core asks Telegram who it is before it calls itself connected.
      return { telegram, isVerified: !wasConnected && telegram.isConnected() };
    });
    if (!telegram) return null;
    let revoked = false;
    if (!telegram.isConnected()) {
      // getOrCreateSession has reported it.
      if (!isAuthErrorMessage(telegram.lastError)) return null;
      revoked = true;
    } else if (!isVerified) {
      try {
        await telegram.getMe();
      } catch (err) {
        if (!isTelegramAuthError(err)) return null;
        this.reportDeadSession(ownerUserId, telegram);
        revoked = true;
      }
    }
    // The owner may have signed in anew while Telegram was asked about the previous session.
    const stored = this.storedFingerprint("user_sessions", ownerUserId);
    return stored === fp || (revoked && stored === undefined) ? revoked : null;
  }

  async getOrCreateSession(userId: string): Promise<TelegramService> {
    return this.withLock(userId, () => this.getOrCreateSessionImpl(userId));
  }

  private async getOrCreateSessionImpl(userId: string): Promise<TelegramService> {
    // It is the same account, so only when the client has to connect anew: the login has ended its
    // session, and it would fail for good.
    if (!this.sessions.get(userId)?.telegram.isConnected()) {
      this.dropOutdatedClient(userId, () => this.storedFingerprint("user_sessions", userId));
    }
    const existing = this.sessions.get(userId);
    if (existing) {
      existing.lastActivity = new Date();
      // Try to reconnect if disconnected
      if (!existing.telegram.isConnected()) {
        // issue #19: this await runs INSIDE the per-user lock. Unbounded, a half-open
        // socket pinned the lock chain forever and every later call for this user queued
        // behind a promise that never settled.
        let attempt: Promise<boolean> | undefined;
        try {
          const ok = await withDeadline("ensureConnected", config.telegramConnectTimeoutMs, () => {
            attempt = existing.telegram.ensureConnected();
            return attempt;
          });
          // cloud#42: a pooled client whose reconnect Telegram refused, for any caller —
          // including tools that skip requireConnection (telegram-status).
          if (!ok && existing.sessionFp && isAuthErrorMessage(existing.telegram.lastError)) {
            this.reportDeadFingerprint(userId, existing.sessionFp);
          }
        } catch (e) {
          if (!isDeadlineError(e)) throw e;
          // Recover IN PLACE rather than building a second TelegramService (review
          // finding): a replacement would race the old, still-unreferenced client for the
          // same auth key, and Telegram answers that with AUTH_KEY_DUPLICATED — trading a
          // wedge for a different way to be unusable. Upstream's `markUnhealthy` clears the
          // sticky connected flag so the NEXT `ensureConnected()` runs `dropDeadClient()`
          // (destroy the dead sender) and rebuilds from the same session string, one client
          // throughout. That next attempt is itself bounded by the caller's deadline.
          existing.telegram.markUnhealthy(`ensureConnected exceeded ${e.timeoutMs}ms`);
          // The abandoned attempt may still connect later; a replacement must wait for it.
          // Kept with any earlier abandoned attempt that is still pending.
          if (attempt) {
            const pending = existing.connecting ?? new Set<Promise<void>>();
            existing.connecting = pending;
            const settled: Promise<void> = attempt.then(
              () => {
                pending.delete(settled);
              },
              () => {
                pending.delete(settled);
              },
            );
            pending.add(settled);
          }
          console.error(
            `[sessions] ensureConnected timed out for ${logUser(userId)} — client marked unhealthy, next call rebuilds it`,
          );
        }
      }
      return existing.telegram;
    }

    const telegram = this.telegramFactory(this.apiId, this.apiHash);

    // Try to load saved session from SQLite
    const row = this.db.prepare("SELECT session_string FROM user_sessions WHERE user_id = ?").get(userId) as
      | { session_string: string }
      | undefined;

    const stored = row?.session_string ? decryptSecret(row.session_string) : undefined;
    if (stored) telegram.setSessionString(stored);
    const sessionFp = stored ? sessionFingerprint(stored) : undefined;
    if (stored) await this.waitForClosingKey(userId, stored);

    const outcome = await this.connectBounded(telegram, userId);

    // Only add to pool if connection succeeded — don't cache broken sessions
    if (outcome === "connected") {
      this.addToPool(userId, userId, {
        telegram,
        connectedAt: new Date(),
        lastActivity: new Date(),
        ...(sessionFp && { sessionFp }),
      });
    } else {
      console.log(`[sessions] getOrCreateSession: connect failed for ${logUser(userId)}, not adding to pool`);
      // cloud#42: Telegram named a revocation reason, so every later request would redo
      // the same doomed connect (one user produced 137 of them in 6 hours on prod).
      if (outcome === "rejected" && sessionFp && isAuthErrorMessage(telegram.lastError)) {
        this.reportDeadFingerprint(userId, sessionFp);
      }
    }

    return telegram;
  }

  /** Let a pooled client go when another session is stored by now: another container took a login. */
  private dropOutdatedClient(key: string, storedFp: () => string | undefined): void {
    const entry = this.sessions.get(key);
    if (!entry?.sessionFp) return;
    const stored = storedFp();
    if (!stored || stored === entry.sessionFp) return;
    this.sessions.delete(key);
    this.closeReplacedClient(key, entry);
    console.log("[sessions] A pooled client gave way to a session stored since");
  }

  /** Fingerprint of a stored session, or undefined when there is none or it cannot be read. */
  private storedFingerprint(table: "user_sessions" | "telegram_accounts", id: string | number): string | undefined {
    const column = table === "user_sessions" ? "user_id" : "account_id";
    const row = this.db.prepare(`SELECT session_string FROM ${table} WHERE ${column} = ?`).get(id) as {
      session_string: string;
    } | null;
    return row ? this.fingerprintOf(row.session_string) : undefined;
  }

  private fingerprintOf(encrypted: string): string | undefined {
    try {
      return sessionFingerprint(decryptSecret(encrypted));
    } catch {
      return undefined;
    }
  }

  /**
   * `telegram.connect()` under a deadline.
   *
   * Tri-state on purpose (review finding, issue #19). "Telegram answered and rejected the
   * session" and "Telegram did not answer in time" look identical through a boolean, and
   * one caller — `tryReconnectSessionImpl` — DELETES the persisted `session_string` on the
   * first. Collapsing a transient network stall into that branch would log the user out for
   * good, which is a far worse bug than the one being fixed.
   */
  private async connectBounded(
    telegram: TelegramService,
    userId: string,
  ): Promise<"connected" | "rejected" | "timeout"> {
    // The in-flight promise is captured INSIDE the deadline wrapper, not before it, so the
    // "every wire call sits inside withDeadline" guard stays true by construction rather
    // than by exception. It is held because a connect that finishes AFTER the deadline must
    // still be torn down — otherwise it becomes a live client nobody references, holding a
    // second connection on the same auth key (review finding).
    let work: Promise<boolean> | undefined;
    try {
      const ok = await withDeadline("connect", config.telegramConnectTimeoutMs, () => {
        work = telegram.connect();
        return work;
      });
      return ok ? "connected" : "rejected";
    } catch (e) {
      if (!isDeadlineError(e)) throw e;
      console.error(`[sessions] connect timed out for ${logUser(userId)} after ${e.timeoutMs}ms`);
      void work?.then(
        () => telegram.disconnect().catch(() => {}),
        () => {},
      );
      telegram.disconnect().catch(() => {});
      return "timeout";
    }
  }

  /**
   * issue #19 — mark a user's live Telegram client as unusable after a tool-call deadline
   * breach. Non-destructive by contract (see {@link discardPooled}): memory only.
   *
   * Routed through the active-account key so a user on a secondary account gets the
   * account they are actually using rebuilt, not their primary.
   *
   * Deliberately fire-and-forget and lock-free: it is called from the error path of a call
   * that just timed out, and must not itself block or throw.
   *
   * FENCING (review finding, issue #19): a deadline fires on the CALLER's clock, so a
   * timeout report can arrive long after the session was already rebuilt — or after the
   * user switched accounts. Dropping whatever is pooled "now" would then throw away a
   * healthy client and, under a retrying agent, could do so repeatedly. `expected` pins the
   * decision to the exact instance that timed out: if the pool has moved on, this is a
   * no-op. Callers that genuinely cannot name the instance (connect-stage timeouts, where
   * the hang happened before we ever got a handle) may omit it and accept the wider scope.
   */
  markUnhealthy(ownerUserId: string, target: { expected?: TelegramService; accountId?: number } = {}): void {
    // The pool ENTRY always stays (review finding): evicting it made the next call construct
    // a second TelegramService while the timed-out one was potentially still alive on the
    // same auth key, which Telegram answers with AUTH_KEY_DUPLICATED — a different way to be
    // unusable. Marking the existing client keeps exactly one client per user and lets
    // upstream destroy its dead sender before reconnecting from the same session string.
    const mark = (session: UserSession) => {
      session.telegram.markUnhealthy("tool call exceeded its deadline");
      console.log(
        `[sessions] Marked ${logUser(ownerUserId)} unhealthy after tool timeout — next call revalidates the connection`,
      );
    };

    if (target.expected) {
      // Resolve BY IDENTITY, not by "whichever account is active now" (review finding):
      // a user can switch accounts while a doomed call is still in flight, and keying off
      // the current account would mark the wrong connection while leaving the broken one
      // untouched. Scanning the owner's own pool slots finds the timed-out client wherever
      // it lives, and finds nothing once it has been replaced — which is the stale case.
      for (const [key, session] of this.sessions) {
        if (key !== ownerUserId && !key.startsWith(`${ownerUserId}#`)) continue;
        if (session.telegram !== target.expected) continue;
        mark(session);
        return;
      }
      console.log(`[sessions] Ignoring stale timeout for ${logUser(ownerUserId)} — that client is no longer pooled`);
      return;
    }

    // No handle (connect-stage timeout): the caller passes the account that was active when
    // the attempt STARTED, so a switch mid-flight cannot redirect the mark.
    const accountId = target.accountId ?? this.getActiveAccountId(ownerUserId);
    const key = accountId > 0 ? secondaryKey(ownerUserId, accountId) : ownerUserId;
    const pooled = this.sessions.get(key);
    if (!pooled) return;
    mark(pooled);
  }

  /**
   * Save a user's session string to SQLite for persistence across restarts.
   * Encrypted at rest via {@link encryptSecret} (passthrough when no key is set).
   *
   * `telegramId`: the numeric id of the account this session belongs to.
   * - omitted: keep whatever the row already records (re-saving the same account's session);
   * - a value: record it (QR login, after {@link resolveAccountKey} chose this row);
   * - null: the owner is unknown (imported session), so the next QR login verifies it.
   */
  saveSessionString(userId: string, sessionString: string, telegramId?: string | null): void {
    const keep = telegramId === undefined;
    this.db
      .prepare(
        `INSERT INTO user_sessions (user_id, session_string, updated_at, attachment_id, telegram_id)
       VALUES (?, ?, datetime('now'), ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET session_string = excluded.session_string, updated_at = datetime('now'),
         telegram_id = ${keep ? "user_sessions.telegram_id" : "excluded.telegram_id"}`,
      )
      .run(userId, encryptSecret(sessionString), randomBytes(16).toString("hex"), keep ? null : telegramId);
  }

  /**
   * True when something that grants access still hangs off `userId` although its
   * `user_sessions` row is gone (a dead review account skips cleanup, a revoked legacy row
   * is deleted on reconnect). Reusing such a key would hand that access to whoever now
   * holds the username. Settings and history (grants, prefs, usage) do not count.
   * Tables owned by other components may be absent (unit tests), so only existing ones
   * are checked.
   */
  private keyHasLiveAccess(userId: string): boolean {
    const now = Math.floor(Date.now() / 1000);
    const checks: Array<[table: string, sql: string, args: Array<string | number>]> = [
      ["telegram_accounts", "SELECT 1 FROM telegram_accounts WHERE owner_user_id = ?", [userId]],
      [
        "add_account_tokens",
        "SELECT 1 FROM add_account_tokens WHERE owner_user_id = ? AND used = 0 AND expires_at > ?",
        [userId, now],
      ],
      [
        "review_tokens",
        "SELECT 1 FROM review_tokens WHERE user_id = ? AND revoked = 0 AND expires_at > ?",
        [userId, now],
      ],
      ["oauth_tokens", "SELECT 1 FROM oauth_tokens WHERE user_id = ? AND expires_at >= ?", [userId, now]],
      [
        "oauth_refresh_tokens",
        "SELECT 1 FROM oauth_refresh_tokens WHERE user_id = ? AND revoked = 0 AND (expires_at = 0 OR expires_at >= ?)",
        [userId, now],
      ],
      ["oauth_codes", "SELECT 1 FROM oauth_codes WHERE user_id = ? AND expires_at >= ?", [userId, now]],
      ["browser_sessions", "SELECT 1 FROM browser_sessions WHERE user_id = ? AND expires_at >= ?", [userId, now]],
      ["browser_handoffs", "SELECT 1 FROM browser_handoffs WHERE user_id = ? AND expires_at >= ?", [userId, now]],
    ];
    const tableExists = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
    return checks.some(
      ([table, sql, args]) => tableExists.get(table) !== null && this.db.prepare(sql).get(...args) !== null,
    );
  }

  /** Numeric Telegram id recorded for a primary row, or null for a legacy/unknown row. */
  getPrimaryTelegramId(userId: string): string | null {
    const row = this.db.prepare("SELECT telegram_id FROM user_sessions WHERE user_id = ?").get(userId) as
      | { telegram_id: string | null }
      | undefined;
    return row?.telegram_id ?? null;
  }

  /**
   * Row key for a Telegram account that just proved itself with a QR scan, or null when
   * that cannot be decided right now (the caller asks the user to retry).
   *
   * Keys are usernames, and a username can change hands. Without this check the new
   * holder of a released username signed in as the previous owner (and, through the
   * OAuth QR flow, overwrote that owner's session so the owner's tokens drove the new
   * account). Order:
   * 1. a row already pinned to this telegram id keeps its key, even after a rename;
   * 2. a free username (or the account's own numeric id) becomes the key, unless access
   *    (tokens, review links, secondary accounts) still hangs off it without a row;
   * 3. a username row pinned to someone else is left alone, the account gets its
   *    numeric id as the key (Telegram usernames cannot start with a digit);
   * 4. a legacy row without an id is verified by connecting its stored session; if
   *    Telegram refused that session, its owner stays unknown and the numeric id is used.
   */
  async resolveAccountKey(me: { username?: string | null; id: unknown }): Promise<string | null> {
    const telegramId = String(me.id);
    const pinned = this.db.prepare("SELECT user_id FROM user_sessions WHERE telegram_id = ?").get(telegramId) as
      | { user_id: string }
      | undefined;
    if (pinned) return pinned.user_id;

    const candidate = me.username ?? telegramId;
    if (candidate === telegramId) return candidate;
    const row = this.db
      .prepare("SELECT telegram_id, session_string FROM user_sessions WHERE user_id = ?")
      .get(candidate) as { telegram_id: string | null; session_string: string } | undefined;
    if (!row) return this.keyHasLiveAccess(candidate) ? telegramId : candidate;
    if (row.telegram_id !== null) return row.telegram_id === telegramId ? candidate : telegramId;

    // Legacy row: ask the stored session who it is.
    const stored = await this.tryReconnectSession(candidate);
    if (!stored) {
      // Unverifiable. If the row survived, Telegram did not answer: retry later. If Telegram
      // refused the session the row is gone, but its owner is still unknown, and tokens,
      // review links or secondary accounts may hang off this key; handing the key to
      // whoever now holds the username would hand those over too. Use the numeric id.
      const still = this.db.prepare("SELECT 1 FROM user_sessions WHERE user_id = ?").get(candidate);
      return still ? null : telegramId;
    }
    let ownerId: string;
    try {
      const owner = await withDeadline("getMe", config.telegramConnectTimeoutMs, () => stored.getMe());
      ownerId = String(owner.id);
    } catch {
      return null;
    }
    // Only for the session that was asked: an import may have stored another one meanwhile.
    this.db
      .prepare(
        "UPDATE OR IGNORE user_sessions SET telegram_id = ? WHERE user_id = ? AND telegram_id IS NULL AND session_string = ?",
      )
      .run(ownerId, candidate, row.session_string);
    if (ownerId === telegramId && this.getPrimaryTelegramId(candidate) !== telegramId) return null;
    return ownerId === telegramId ? candidate : telegramId;
  }

  getSession(userId: string, accountId?: number): TelegramService | undefined {
    // v2.32.0 multi-account: if owner has a non-primary active account, route reads/writes
    // through that account's TelegramService instead of the primary. Pool key for secondary
    // accounts is `${ownerUserId}#${accountId}` so two accounts of the same owner never
    // share a `UserSession` slot.
    const activeId = accountId ?? this.getActiveAccountId(userId);
    if (activeId > 0) {
      const session = this.sessions.get(secondaryKey(userId, activeId));
      if (session) {
        session.lastActivity = new Date();
      }
      return session?.telegram;
    }
    const session = this.sessions.get(userId);
    if (session) {
      session.lastActivity = new Date();
    }
    return session?.telegram;
  }

  /**
   * Disconnect Telegram client (stop update loop) but keep session in pool + SQLite.
   * Used on MCP session close — no TIMEOUT spam, reconnect will reuse same auth key.
   *
   * Intentionally NOT serialized through `withLock`: synchronous fire-and-forget that does
   * not mutate the pool Map (the entry stays so subsequent getOrCreateSession reuses the
   * same auth key). Wrapping it would require making the public method async and awaiting
   * `disconnect()`, which on a stuck connection would block all other ops on this userId.
   */
  /**
   * Disconnect Telegram client (stop update loop) but keep session in pool + SQLite.
   * Used on MCP session close — no TIMEOUT spam, reconnect will reuse same auth key.
   *
   * Public API stays sync (fire-and-forget) — callers in `mcp-handler.ts` do not await it.
   * The lock-protected portion only saves the session_string; the actual `disconnect()` is
   * launched inside the lock but not awaited, so a stuck network teardown does NOT block
   * subsequent ops on this userId. Compared to wrapping the whole thing, this gives us
   * Map-read serialisation against `destroyUserSession` / `completeLogin` without trading
   * latency for safety.
   */
  disconnectUser(userId: string): void {
    // Fire-and-forget the lock acquisition itself. We never await the result of
    // disconnectUser at any callsite, and any internal logging is on the inner promise.
    this.withLock(userId, async () => {
      const session = this.sessions.get(userId);
      if (!session) return;
      // Save session string before disconnecting (in case it wasn't saved yet)
      const ss = session.telegram.getSessionString();
      if (ss) this.persistPooledSession(userId, session, ss);
      // NOT awaited: a stuck network teardown should not pin the userId queue. Kept on the
      // entry: if an import replaces this client, the real teardown is this one.
      // Chained, not replaced: a second idle disconnect may return before the first one ends.
      const closing = session.telegram.disconnect().catch((err: unknown) => {
        console.error(`[sessions] disconnect failed for ${logUser(userId)}:`, err);
      });
      session.closing = session.closing ? Promise.all([session.closing, closing]).then(() => undefined) : closing;
      // Keep in pool! So completeLogin can logOut, and getOrCreateSession can reuse same auth key
      console.log(`[sessions] Disconnected ${logUser(userId)} (kept in pool, session string preserved in SQLite)`);
    }).catch((err: unknown) => {
      console.error(`[sessions] disconnectUser lock-handler failed for ${logUser(userId)}:`, err);
    });
  }

  /**
   * Store a pooled client's session string on idle disconnect, unless the row moved on.
   *
   * Another container sharing the database during a rolling update may have stored a new login,
   * so a disconnect here can still see the old client.
   * Writing its string back would replace the new login with the old key, which completeLogin
   * then revokes: on the next restart the stored session is dead and the user is signed out.
   * The pool entry remembers the stored string its client was built from (`sessionFp`), so
   * the row is replaced only while it still holds that string. A client with no known origin
   * never replaces anything, and a missing row (logout, dead-session cleanup) is not restored.
   */
  private persistPooledSession(userId: string, entry: UserSession, ss: string): void {
    const row = this.db.prepare("SELECT session_string FROM user_sessions WHERE user_id = ?").get(userId) as
      | { session_string: string }
      | undefined;
    if (!row) {
      console.log(`[sessions] disconnect save skipped for ${logUser(userId)}: no stored session`);
      return;
    }
    const raw = row.session_string;
    let stored: string | undefined;
    try {
      stored = decryptSecret(raw);
    } catch {
      // Unreadable here (e.g. an old container without the key during a rolling update):
      // its origin cannot be checked, so it is left alone below.
    }
    if (stored === ss) {
      entry.sessionFp = sessionFingerprint(ss);
      // Usually nothing changed, so only the last-used time moves and that write may skip
      // the fsync (see relaxedWrite). A legacy plaintext row falls through to be re-encrypted.
      if (isEncrypted(raw) === encryptionEnabled()) {
        relaxedWrite(this.db, () =>
          this.db
            .prepare("UPDATE user_sessions SET updated_at = datetime('now') WHERE user_id = ? AND session_string = ?")
            .run(userId, raw),
        );
        return;
      }
    }
    const builtFromRow =
      entry.sessionFp !== undefined && stored !== undefined && sessionFingerprint(stored) === entry.sessionFp;
    if (!builtFromRow) {
      console.log(`[sessions] disconnect save skipped for ${logUser(userId)}: newer credentials are stored`);
      return;
    }
    // Defensive: the core keeps a client's string fixed today, but if it ever changes (e.g. a
    // DC migration written back) it is new credentials: durable write, and only over the
    // value just read, because another container sharing the database during a rolling
    // update may store a new login between the read and this write.
    const changed = this.db
      .prepare(
        "UPDATE user_sessions SET session_string = ?, updated_at = datetime('now') WHERE user_id = ? AND session_string = ?",
      )
      .run(encryptSecret(ss), userId, raw).changes;
    if (changed === 0) {
      console.log(`[sessions] disconnect save skipped for ${logUser(userId)}: the stored session changed meanwhile`);
      return;
    }
    // The row now holds this client's string: later disconnects and the dead-session fence
    // compare against it.
    entry.sessionFp = sessionFingerprint(ss);
  }

  /**
   * Full session destruction: logout from Telegram, remove from memory and SQLite.
   * Used when user disconnects the connector (OAuth revoke).
   */
  /**
   * cloud#42 — destroy the session Telegram rejected, but only if it is still the one stored.
   *
   * The rejection is acted on later, outside the lock that saw it; in between a QR login can
   * save fresh credentials and adopt a new client. Comparing fingerprints makes the cleanup a
   * no-op then, instead of deleting the session the user just created.
   *
   * A QR login in another container does not know this lock, so nothing may be awaited between the check
   * and the local teardown: the row is deleted and `onDestroyed` (OAuth revocation) runs in the
   * same synchronous stretch. The DELETE is also fenced by the row value, for another container
   * sharing the database during a rolling update. No `logOut`: Telegram already rejected the
   * key, and the network teardown of the dead client runs in the background, bounded.
   */
  async destroyDeadSession(userId: string, sessionFp: string, onDestroyed: () => void): Promise<boolean> {
    return this.withLock(userId, async () => {
      const pooled = this.sessions.get(userId);
      // A pooled client built from other credentials means a QR login was adopted since the
      // rejection — the user is signed in again, whatever the row says right now.
      if (pooled && pooled.sessionFp !== sessionFp) {
        console.log(`[sessions] dead-session cleanup skipped for ${logUser(userId)}: a new login is active`);
        return false;
      }
      // One IMMEDIATE transaction: during a rolling update another container shares the
      // database, and its QR save must not land between the check and the revocation.
      const removed = this.db
        .transaction(() => {
          const row = this.db.prepare("SELECT session_string FROM user_sessions WHERE user_id = ?").get(userId) as {
            session_string: string;
          } | null;
          // No row: the dead session is already gone (e.g. tryReconnect removed it first),
          // and the OAuth tokens still have to go — otherwise the client never sees a 401. A
          // row with a different fingerprint is a fresh login and is left alone.
          if (row) {
            if (sessionFingerprint(decryptSecret(row.session_string)) !== sessionFp) return null;
            this.db.prepare("DELETE FROM user_sessions WHERE user_id = ?").run(userId);
          }
          const accounts = this.deleteSecondariesForOwner(userId);
          onDestroyed();
          return accounts;
        })
        .immediate();
      if (!removed) {
        console.log(`[sessions] dead-session cleanup skipped for ${logUser(userId)}: credentials changed since`);
        if (pooled) {
          // Stored by another container: the next request connects with it.
          this.sessions.delete(userId);
          void this.disconnectBounded(pooled.telegram);
        }
        return false;
      }

      if (pooled) {
        this.sessions.delete(userId);
        void withDeadline("disconnect", config.telegramConnectTimeoutMs, () => pooled.telegram.disconnect()).catch(
          () => {},
        );
      }
      this.primaryCheckDue.delete(userId);
      this.endRemovedAccounts(userId, this.withClients(removed));
      console.log(`[sessions] Destroyed dead session for ${logUser(userId)}`);
      return true;
    });
  }

  /**
   * Admin import: store `sessionString` for `userId` and have the next request use it.
   *
   * The pooled client was built from the previous string. Left in place it kept serving the
   * old session until a restart, and a dead one was never cleaned up, because the row no
   * longer matched it. So it leaves the pool and is disconnected; the next request builds a
   * client from the imported row (getOrCreateSession waits for a client on the same key to
   * finish closing first). Its key is not logged out: an import never touched Telegram-side
   * state. The import itself opens no Telegram connection. Runs under the per-user lock, so
   * a queued disconnect or adoption runs before or after it, never in between.
   */
  async importSession(userId: string, sessionString: string): Promise<void> {
    // `owner#id` is how secondary accounts are keyed in the pool: importing under such a
    // key would replace someone's secondary client with an unrelated session.
    if (userId.includes("#")) throw new Error("A primary account id cannot contain '#'");
    // The row as it was when the import arrived. The write used to land right away; under
    // the lock it may run after a QR login stored in the meantime, which must not lose to
    // an import that came first.
    const rawAt = () =>
      (
        this.db.prepare("SELECT session_string FROM user_sessions WHERE user_id = ?").get(userId) as {
          session_string: string;
        } | null
      )?.session_string ?? null;
    const arrived = rawAt();
    return this.withLock(userId, async () => {
      // IMMEDIATE: another container sharing the database during a rolling update must not
      // store a session (and hand out links for it) between this read and the write.
      this.db
        .transaction(() => {
          const row = this.db.prepare("SELECT session_string FROM user_sessions WHERE user_id = ?").get(userId) as {
            session_string: string;
          } | null;
          if ((row?.session_string ?? null) !== arrived) throw new ImportConflictError();
          if (this.db.prepare("SELECT 1 FROM ended_sessions WHERE key_id = ?").get(authKeyId(sessionString))) {
            throw new ImportConflictError("This session was signed out when its account signed in anew");
          }
          let previous: string | undefined;
          try {
            previous = row ? decryptSecret(row.session_string) : undefined;
          } catch {
            // Unreadable: treated as a different session below.
          }
          // Whose session this is is unknown until the next QR login verifies it.
          this.saveSessionString(userId, sessionString, null);
          // A different session may be another Telegram account: a new attachment ID voids
          // every media ticket and upload bound to the previous one (see accountBinding).
          if (row && previous !== sessionString) {
            this.db
              .prepare("UPDATE user_sessions SET attachment_id = lower(hex(randomblob(16))) WHERE user_id = ?")
              .run(userId);
          }
        })
        .immediate();
      const pooled = this.sessions.get(userId);
      // Re-importing the string the live client uses: that client already is the import.
      if (
        !pooled ||
        pooled.sessionFp === sessionFingerprint(sessionString) ||
        pooled.telegram.getSessionString() === sessionString
      ) {
        console.log(`[sessions] Imported session for ${logUser(userId)}`);
        return;
      }
      this.sessions.delete(userId);
      this.closeReplacedClient(userId, pooled);
      console.log(`[sessions] Imported session for ${logUser(userId)}: the previous client left the pool`);
    });
  }

  /**
   * Disconnect a client that left the pool, and remember its key until the teardown really
   * ends: a new client on the same key while this one still runs or closes is what Telegram
   * answers with AUTH_KEY_DUPLICATED (see waitForClosingKey).
   */
  private closeReplacedClient(userId: string, entry: UserSession): void {
    const fp = authKeyId(entry.telegram.getSessionString() ?? "");
    // A second disconnect() may return before a teardown already under way (idle disconnect)
    // ends, and a reconnect abandoned at its deadline may still finish and connect after it,
    // so all of them are awaited, and each late reconnect is disconnected again as it lands.
    const disconnect = () =>
      entry.telegram.disconnect().catch((err: unknown) => {
        console.error(`[sessions] disconnect of a replaced client for ${logUser(userId)}:`, err);
      });
    const teardown = Promise.all([
      entry.closing,
      disconnect(),
      ...[...(entry.connecting ?? [])].map((p) => p.then(disconnect)),
    ])
      .then(() => undefined)
      .finally(() => this.forgetClosingKey(fp, teardown));
    this.closingKeys.set(fp, teardown);
    // A teardown that never ends is a dead socket: stop holding new clients back after the
    // deadline, whether or not anyone waited on it. No deadline configured (0): wait for it.
    const deadline = config.telegramConnectTimeoutMs;
    if (Number.isFinite(deadline) && deadline > 0) {
      const cap = setTimeout(() => this.forgetClosingKey(fp, teardown), deadline);
      cap.unref?.();
    }
  }

  private forgetClosingKey(fp: string, teardown: Promise<void>): void {
    if (this.closingKeys.get(fp) === teardown) this.closingKeys.delete(fp);
  }

  /**
   * Before a client is built on the key of `sessionString`, wait for a replaced client on
   * that key to finish closing. Bounded: a teardown that hangs past the connect deadline is
   * a dead socket by then, and the user is not kept waiting longer.
   */
  private async waitForClosingKey(userId: string, sessionString: string): Promise<void> {
    const fp = authKeyId(sessionString);
    const teardown = this.closingKeys.get(fp);
    if (!teardown) return;
    try {
      await withDeadline("closing", config.telegramConnectTimeoutMs, () => teardown);
    } catch {
      this.forgetClosingKey(fp, teardown);
      console.warn(`[sessions] a replaced client of ${logUser(userId)} is still closing; connecting anyway`);
    }
  }

  /**
   * The user disconnects: forget all of the owner's accounts, then end their sessions in Telegram.
   * In this order, and by what was removed: while Telegram is slow to answer, the user may sign in
   * again, here or in another container, and that new connection must be left alone.
   *
   * It is about the connection there was when the user asked: a login stored since, while this
   * waited for its turn, stays as it is, and has ended the session it replaced by itself.
   *
   * `onRemoved` runs in the transaction that removes the accounts, to revoke the access with them.
   * `loggedOut`: whether the primary session was ended. The others are ended in the background.
   * `skipped`: nothing was removed, as such a login is stored.
   */
  async destroyUserSession(userId: string, onRemoved?: () => void): Promise<{ loggedOut: boolean; skipped?: boolean }> {
    const asked = this.primaryKey(userId);
    const taken = await this.withLock(userId, async () => {
      const removed = this.db
        .transaction(() => {
          if (this.primaryKey(userId) !== asked) return null;
          const row = this.db.prepare("SELECT session_string FROM user_sessions WHERE user_id = ?").get(userId) as {
            session_string: string;
          } | null;
          this.db.prepare("DELETE FROM user_sessions WHERE user_id = ?").run(userId);
          const accounts = this.deleteSecondariesForOwner(userId);
          onRemoved?.();
          return { session: row?.session_string, accounts };
        })
        .immediate();
      if (!removed) return null;
      const client = this.takeFromPool(userId);
      return {
        primary: { key: userId, session: removed.session, client, signedOut: false },
        others: this.withClients(removed.accounts),
      };
    });
    if (!taken) {
      console.log(`[sessions] disconnect of ${logUser(userId)} skipped: a new login is stored since`);
      return { loggedOut: false, skipped: true };
    }
    this.endRemovedAccounts(userId, taken.others);
    const loggedOut = await this.holdKey(taken.primary.session, this.endRemoved(userId, taken.primary));
    console.log(`[sessions] Destroyed session for ${logUser(userId)} (loggedOut=${loggedOut})`);
    return { loggedOut };
  }

  /** What tells the owner's stored primary session from another one; null when there is none. */
  private primaryKey(userId: string): string | null {
    const row = this.db.prepare("SELECT session_string FROM user_sessions WHERE user_id = ?").get(userId) as {
      session_string: string;
    } | null;
    if (!row) return null;
    try {
      return authKeyId(decryptSecret(row.session_string));
    } catch {
      return row.session_string;
    }
  }

  private takeFromPool(key: string): TelegramService | undefined {
    this.primaryCheckDue.delete(key);
    const client = this.sessions.get(key)?.telegram;
    this.sessions.delete(key);
    return client;
  }

  /** After the commit only: had the transaction failed, the accounts would still need their clients. */
  private withClients(removed: RemovedAccount[]): RemovedAccount[] {
    return removed.map((account) => ({ ...account, client: this.takeFromPool(account.key) }));
  }

  /** The only way into the pool, so that every client in it reports its username lookups. */
  private addToPool(key: string, ownerUserId: string, entry: UserSession): void {
    entry.telegram.onUsernameLookup = (outcome) => logUsernameLookup(ownerUserId, outcome);
    this.sessions.set(key, entry);
  }

  /** Create a standalone TelegramService (not tracked in the pool) for temporary use like QR login */
  createTempTelegram(): TelegramService {
    return this.telegramFactory(this.apiId, this.apiHash);
  }

  /**
   * A QR login of the primary account: store its session and put its client to work in one
   * step under the user's lock, so an import or another login runs before it or after it. Apart,
   * an import in between left one session in the database and another one in use.
   *
   * The session this replaces is ended in Telegram, or it would stay among the devices with
   * access to the chats. Only one of the same account: a row whose owner is not known is just
   * overwritten. False if the row was taken by another account meanwhile; nothing is stored then.
   */
  async completeLogin(
    userId: string,
    telegramId: string,
    sessionString: string,
    telegram: TelegramService,
  ): Promise<boolean> {
    return this.withLock(userId, async () => {
      // IMMEDIATE: during a rolling update another container shares the database.
      const previous = this.db
        .transaction(() => {
          const row = this.db
            .prepare("SELECT session_string, telegram_id FROM user_sessions WHERE user_id = ?")
            .get(userId) as { session_string: string; telegram_id: string | null } | null;
          if (row?.telegram_id && row.telegram_id !== telegramId) return false;
          this.saveSessionString(userId, sessionString, telegramId);
          return row?.telegram_id ? row.session_string : null;
        })
        .immediate();
      if (previous === false) return false;
      // The new entry goes in FIRST, so that `getSession` (called on every tool dispatch) never
      // returns a client that is being signed out. The rest runs in the background, bounded.
      const pooled = this.sessions.get(userId)?.telegram;
      this.addToPool(userId, userId, {
        telegram,
        connectedAt: new Date(),
        lastActivity: new Date(),
        sessionFp: sessionFingerprint(sessionString),
      });
      if (pooled && pooled !== telegram) {
        if (previous) this.replaceClient(userId, telegramId, pooled, telegram);
        else void this.disconnectBounded(pooled);
      }
      if (previous) this.endStoredSession(userId, telegramId, previous, [telegram, pooled]);
      console.log(`[sessions] Stored a login of ${logUser(userId)}`);
      return true;
    });
  }

  /** {@link endStored} in the background. */
  private endStoredSession(...args: Parameters<SessionManager["endStored"]>): void {
    void this.endStored(...args).catch((err: unknown) => {
      console.error(`[sessions] could not end a stored session of ${logUser(args[0])}:`, err);
    });
  }

  /**
   * End the sessions of accounts removed with their owner's connection. In the background, and
   * under each account's own lock: a call may still be connecting with the same key.
   */
  private endRemovedAccounts(ownerUserId: string, removed: RemovedAccount[]): void {
    for (const account of removed) {
      const work = this.withLock(account.key, () => this.endRemoved(ownerUserId, account));
      void this.holdKey(account.session, work).catch((err: unknown) => {
        console.error(`[sessions] could not end a removed account's session of ${logUser(ownerUserId)}:`, err);
      });
    }
  }

  /** Until `work` is over, a new client on the key of `session` waits (see waitForClosingKey). */
  private holdKey<T>(session: string | undefined, work: Promise<T>): Promise<T> {
    let key: string;
    try {
      key = authKeyId(decryptSecret(session ?? ""));
    } catch {
      return work;
    }
    const held: Promise<void> = Promise.allSettled([this.closingKeys.get(key), work]).then(() =>
      this.forgetClosingKey(key, held),
    );
    this.closingKeys.set(key, held);
    return work;
  }

  /** Whether a client in the pool, of whichever owner, runs on this key. */
  private isKeyInUse(key: string): boolean {
    return [...this.sessions.values()].some(
      ({ telegram }) => telegram.isConnected() && authKeyId(telegram.getSessionString() ?? "") === key,
    );
  }

  /**
   * End the session an account was removed with, on its client when that runs on the same key. A
   * client of another key is left from before a login elsewhere, and its session is ended as well.
   * True if the removed session was ended.
   */
  private async endRemoved(ownerUserId: string, { session, client, signedOut }: RemovedAccount): Promise<boolean> {
    let key: string | undefined;
    try {
      key = session && authKeyId(decryptSecret(session));
    } catch {
      // Unreadable: nobody can use it from here either.
    }
    const isSameKey = client !== undefined && authKeyId(client.getSessionString() ?? "") === key;
    if (client && isSameKey && signedOut) await this.disconnectBounded(client);
    if (client && !(isSameKey && signedOut)) {
      const ended = await this.endSession(ownerUserId, null, client);
      if (isSameKey || !key) return ended;
    }
    return session && key && !signedOut && !isSameKey ? this.endStored(ownerUserId, null, session, []) : false;
  }

  /**
   * End a session that is no longer stored, unless one of `clients` runs on its key.
   * `telegramId`: only if it is this account's; null when it is to end whoever it belongs to.
   */
  private async endStored(
    userId: string,
    telegramId: string | null,
    encrypted: string,
    clients: Array<TelegramService | undefined>,
  ): Promise<boolean> {
    let sessionString: string;
    try {
      sessionString = decryptSecret(encrypted);
    } catch {
      return false; // Unreadable: nobody can use it from here either.
    }
    const key = authKeyId(sessionString);
    if (clients.some((c) => c && authKeyId(c.getSessionString() ?? "") === key)) return false;
    if (this.isKeyStored(key)) return false; // see endSession
    const telegram = this.createTempTelegram();
    telegram.setSessionString(sessionString);
    if ((await this.connectBounded(telegram, userId)) !== "connected") return false;
    return this.endSession(userId, telegramId, telegram);
  }

  /** Let go of a client that left the pool: sign it out, unless `next` runs on the same key. */
  private replaceClient(userId: string, telegramId: string, old: TelegramService, next: TelegramService): void {
    const isSameKey = authKeyId(old.getSessionString() ?? "") === authKeyId(next.getSessionString() ?? "");
    void (isSameKey ? this.disconnectBounded(old) : this.endSession(userId, telegramId, old));
  }

  /**
   * Sign a client out of Telegram, if its session is not stored again (an import has brought it
   * back meanwhile). With `telegramId`, only if it is really the account that signed in anew.
   */
  private async endSession(userId: string, telegramId: string | null, telegram: TelegramService): Promise<boolean> {
    const key = authKeyId(telegram.getSessionString() ?? "");
    let ended = false;
    // Before connecting too: whoever is stored with this key may be connected on it.
    if (this.isKeyStored(key)) {
      await this.disconnectBounded(telegram);
      return false;
    }
    try {
      const isMine = await withDeadline("getMe", config.telegramConnectTimeoutMs, async () => {
        reconnectAfresh(telegram);
        if (!(await telegram.ensureConnected())) return false;
        return telegramId === null || String((await telegram.getMe()).id) === telegramId;
      });
      if (isMine && this.claimForSignOut(key)) {
        ended = await withDeadline("logOut", config.telegramConnectTimeoutMs, () => telegram.logOut());
      }
    } catch (err) {
      console.error(`[sessions] logOut of a session no longer stored failed for ${logUser(userId)}:`, err);
    }
    console.log(`[sessions] Session no longer stored of ${logUser(userId)} ended: ${ended}`);
    if (!ended) await this.disconnectBounded(telegram);
    return ended;
  }

  /**
   * Whether some account is stored with this auth key, whoever owns it. A row that cannot be read
   * may hold it as well, so it counts: a session left in the list of devices does less harm than
   * a live one that is ended.
   */
  private isKeyStored(key: string): boolean {
    const rows = this.db
      .prepare("SELECT session_string FROM user_sessions UNION ALL SELECT session_string FROM telegram_accounts")
      .all() as Array<{ session_string: string }>;
    return rows.some((row) => {
      try {
        return authKeyId(decryptSecret(row.session_string)) === key;
      } catch {
        logger.warn("A stored session cannot be read, so none is ended in Telegram", {
          component: "cloud",
          event: "session.unreadable",
        });
        return true;
      }
    });
  }

  /**
   * Mark an auth key as signed out, unless some account is stored with it, whoever owns it. In one
   * transaction, as an import checks the mark in its own: only one of the two gets the key.
   */
  private claimForSignOut(key: string): boolean {
    return this.db
      .transaction(() => {
        if (this.isKeyStored(key)) return false;
        // Long dead by then; an import of such a session just fails to connect.
        this.db.prepare("DELETE FROM ended_sessions WHERE ended_at < datetime('now', '-30 days')").run();
        this.db.prepare("INSERT OR IGNORE INTO ended_sessions (key_id) VALUES (?)").run(key);
        return true;
      })
      .immediate();
  }

  private async disconnectBounded(telegram: TelegramService): Promise<void> {
    await withDeadline("disconnect", config.telegramConnectTimeoutMs, () => telegram.disconnect()).catch(() => {});
  }

  getActiveCount(): number {
    return this.sessions.size;
  }

  /** Get all saved user IDs from SQLite (for session reuse during OAuth) */
  getSavedUserIds(): string[] {
    const rows = this.db.prepare("SELECT user_id FROM user_sessions").all() as { user_id: string }[];
    return rows.map((r) => r.user_id);
  }

  /**
   * Try to reconnect a SPECIFIC user's session (pool or SQLite).
   * Used when we know the userId from a cookie hint.
   * Returns the TelegramService if successful, null if session is invalid/missing.
   */
  async tryReconnectSession(userId: string): Promise<TelegramService | null> {
    return this.withLock(userId, () => this.tryReconnectSessionImpl(userId));
  }

  private async tryReconnectSessionImpl(userId: string): Promise<TelegramService | null> {
    // Fast path: already connected in pool
    const pooled = this.sessions.get(userId);
    if (pooled) {
      try {
        if (
          pooled.telegram.isConnected() &&
          (await withDeadline("ensureConnected", config.telegramConnectTimeoutMs, () =>
            pooled.telegram.ensureConnected(),
          ))
        ) {
          console.log(`[sessions] tryReconnect: ${logUser(userId)} — pool hit (already connected)`);
          return pooled.telegram;
        }
      } catch (poolError) {
        // A dead pooled client is expected (revoked session, network drop); we
        // fall through and rebuild from SQLite below. Logged because a burst of
        // these is the first sign Telegram is rejecting our auth keys.
        console.error(`[sessions] pooled client unusable for ${logUser(userId)}, rebuilding:`, poolError);
      }
    }

    // Try to reconnect from SQLite session_string with a fresh TelegramService
    const row = this.db.prepare("SELECT session_string FROM user_sessions WHERE user_id = ?").get(userId) as
      | { session_string: string }
      | undefined;

    if (!row?.session_string) {
      console.log(`[sessions] tryReconnect: ${logUser(userId)} — no session_string in SQLite`);
      return null;
    }

    try {
      const telegram = this.telegramFactory(this.apiId, this.apiHash);
      const stored = decryptSecret(row.session_string);
      telegram.setSessionString(stored);
      await this.waitForClosingKey(userId, stored);
      const outcome = await this.connectBounded(telegram, userId);

      if (telegram.isConnected()) {
        // Success — replace stale pool entry
        if (pooled) {
          pooled.telegram.disconnect().catch(() => {});
        }
        this.addToPool(userId, userId, {
          telegram,
          connectedAt: new Date(),
          lastActivity: new Date(),
          sessionFp: sessionFingerprint(stored),
        });
        console.log(`[sessions] tryReconnect: ${logUser(userId)} — reconnected from SQLite`);
        return telegram;
      }

      if (outcome === "timeout") {
        // Telegram never answered — that says nothing about whether the session is still
        // valid. Keep the row; the next call retries with the same auth key.
        console.error(`[sessions] tryReconnect: ${logUser(userId)} — connect timed out, keeping session_string`);
        return null;
      }

      // `connect()` returning false is NOT proof the session is dead (review finding):
      // upstream returns false for network failures, duplicate auth keys and unknown
      // errors too. Deleting on that turns a transient outage into a forced re-login, so
      // the row is destroyed only when Telegram named a revocation reason.
      if (!isAuthErrorMessage(telegram.lastError)) {
        console.error(
          `[sessions] tryReconnect: ${logUser(userId)} — connect failed without a revocation reason, keeping session_string`,
        );
        return null;
      }

      // Session invalid — Telegram answered and refused it. Only now is deleting safe.
      console.log(`[sessions] tryReconnect: ${logUser(userId)} — session_string invalid, removing`);
      // Fenced by value: a QR login may have saved fresh credentials while this connect waited.
      this.db
        .prepare("DELETE FROM user_sessions WHERE user_id = ? AND session_string = ?")
        .run(userId, row.session_string);
      if (this.sessions.get(userId) === pooled) this.sessions.delete(userId);
      // cloud#42: the row alone is not enough — revoke OAuth too, or the client keeps a token
      // for a user with no session and never learns to reconnect.
      this.reportDeadFingerprint(userId, sessionFingerprint(stored));
    } catch (err) {
      console.error(`[sessions] tryReconnect: ${logUser(userId)} — error:`, err);
    }

    return null;
  }

  /** Expose the database for shared use (e.g. OAuth tables) */
  // ──────────────────────────────────────────────────────────────────────────
  // v2.32.0 multi-account API.
  //
  // Concept: every OAuth-authenticated `ownerUserId` has one *primary* Telegram
  // account (the one that completed the OAuth QR flow, lives in `user_sessions`)
  // plus zero or more *secondary* accounts (live in `telegram_accounts`). At any
  // moment exactly one is "active" — that's the one `getSession(ownerUserId)`
  // returns. Switching is a row update in `active_account`; existing tool
  // dispatch needs no changes because it always goes through `getSession`.
  // ──────────────────────────────────────────────────────────────────────────

  /** 0 = primary active (default for owners with no row in `active_account`). */
  /** Non-secret identity of this attachment, not a date or reusable slot ID.
   * Secondary IDs are AUTOINCREMENT; binding to the primary attachment also
   * invalidates them if the owner is removed and later reconnects. */
  getAccountAttachmentId(ownerUserId: string, accountId: number): string | null {
    // Runs on every chunk of a stream and every ticket check: a plain read in the usual case.
    const select = this.db.prepare("SELECT attachment_id FROM user_sessions WHERE user_id = ?");
    let primary = select.get(ownerUserId) as { attachment_id: string } | undefined;
    if (primary && !primary.attachment_id) {
      // Old tasks in a start-first rolling update can still insert rows with the
      // empty default after our startup migration. Lazily fill only those rows;
      // compare-and-set keeps the generation stable across concurrent readers.
      this.db
        .prepare(
          "UPDATE user_sessions SET attachment_id = lower(hex(randomblob(16))) WHERE user_id = ? AND attachment_id = ''",
        )
        .run(ownerUserId);
      primary = select.get(ownerUserId) as { attachment_id: string } | undefined;
    }
    if (!primary?.attachment_id) return null;
    if (accountId === 0) return primary.attachment_id;
    const attached = this.db
      .prepare("SELECT account_id FROM telegram_accounts WHERE owner_user_id = ? AND account_id = ?")
      .get(ownerUserId, accountId);
    return attached ? `${primary.attachment_id}:${accountId}` : null;
  }

  getActiveAccountId(ownerUserId: string): number {
    const row = this.db.prepare("SELECT account_id FROM active_account WHERE owner_user_id = ?").get(ownerUserId) as
      | { account_id: number }
      | undefined;
    return row?.account_id ?? 0;
  }

  /** List primary + secondaries for one owner with `isActive` indicator. */
  listAccounts(ownerUserId: string): AccountSummary[] {
    const activeId = this.getActiveAccountId(ownerUserId);
    const result: AccountSummary[] = [];

    // Primary: the OAuth-authenticated identity itself.
    const primary = this.db
      .prepare("SELECT user_id, created_at, updated_at FROM user_sessions WHERE user_id = ?")
      .get(ownerUserId) as { user_id: string; created_at: string; updated_at: string } | undefined;
    if (primary) {
      result.push({
        accountId: 0,
        telegramUserId: primary.user_id,
        label: null,
        isPrimary: true,
        isActive: activeId === 0,
        addedAt: primary.created_at,
        lastUsedAt: primary.updated_at,
      });
    }

    const rows = this.db
      .prepare(
        `SELECT account_id, telegram_user_id, label, added_at, last_used_at, session_string, signed_out_session
         FROM telegram_accounts WHERE owner_user_id = ? ORDER BY account_id`,
      )
      .all(ownerUserId) as Array<{
      account_id: number;
      telegram_user_id: string;
      label: string | null;
      added_at: string;
      last_used_at: string;
      session_string: string;
      signed_out_session: string | null;
    }>;
    for (const r of rows) {
      result.push({
        accountId: r.account_id,
        telegramUserId: r.telegram_user_id,
        label: r.label,
        isPrimary: false,
        isActive: activeId === r.account_id,
        addedAt: r.added_at,
        lastUsedAt: r.last_used_at,
        ...(r.signed_out_session !== null &&
          r.signed_out_session === this.fingerprintOf(r.session_string) && { signedOut: true }),
      });
    }

    return result;
  }

  /**
   * Resolve a user-supplied identifier (label, telegram username with/without `@`,
   * numeric account_id, or the literal "primary") to an account row this owner can
   * switch to. Returns `null` if no match. Match is case-insensitive on label and
   * username. Numeric must be exact; with an `@` it is the name of an account without a username.
   * Throws {@link AmbiguousAccountError} when several accounts match: the first one is a guess,
   * and messages would go out from the wrong account.
   */
  resolveAccount(ownerUserId: string, identifier: string): AccountSummary | null {
    const accounts = this.listAccounts(ownerUserId);
    const norm = identifier.trim().replace(/^@/, "").toLowerCase();
    if (norm === "primary" || norm === "0") return accounts.find((a) => a.isPrimary) ?? null;
    const byId = accounts.find((a) => String(a.accountId) === identifier.trim());
    if (byId) return byId;
    const matches = accounts.filter(
      (a) => (a.label !== null && a.label.toLowerCase() === norm) || a.telegramUserId.toLowerCase() === norm,
    );
    if (matches.length > 1) throw new AmbiguousAccountError(identifier, matches);
    return matches[0] ?? null;
  }

  /**
   * Switch the owner's active account. account_id=0 means "back to primary".
   * Every commit here waits for the disk on the event loop, so choosing the account that is
   * already active writes nothing, and a switch is a single commit.
   */
  setActiveAccount(ownerUserId: string, accountId: number): void {
    if (accountId !== 0) {
      const exists = this.db
        .prepare("SELECT 1 FROM telegram_accounts WHERE owner_user_id = ? AND account_id = ?")
        .get(ownerUserId, accountId);
      if (!exists) throw new Error(`Account ${accountId} not found for owner ${logUser(ownerUserId)}`);
    }
    if (this.getActiveAccountId(ownerUserId) === accountId) return;
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO active_account (owner_user_id, account_id, switched_at)
           VALUES (?, ?, datetime('now'))
           ON CONFLICT(owner_user_id) DO UPDATE SET account_id = excluded.account_id, switched_at = excluded.switched_at`,
        )
        .run(ownerUserId, accountId);
      if (accountId > 0) {
        this.db
          .prepare("UPDATE telegram_accounts SET last_used_at = datetime('now') WHERE account_id = ?")
          .run(accountId);
      }
    })();
  }

  /**
   * Account behind a stored secondary session. "dead": Telegram refused it. "unusable": it cannot
   * be used, but may be valid. "silent": no answer, so ask again later.
   */
  private async identifyAccount(ownerUserId: string, accountId: number): Promise<AccountOwner> {
    // An RPC code is an answer ("Connection error: AUTH_KEY_DUPLICATED"), the rest is the network.
    const isAnswer = (text: string) => /\b[A-Z]+_[A-Z_]+/.test(text) && !/FLOOD|TIMEOUT/i.test(text);
    try {
      const telegram = await this.connectSecondary(ownerUserId, accountId, false);
      if (!telegram.isConnected()) {
        if (isAuthErrorMessage(telegram.lastError)) return "dead";
        return telegram.lastError.startsWith("Connection error:") && isAnswer(telegram.lastError)
          ? "unusable"
          : "silent";
      }
      const me = await withDeadline("getMe", config.telegramConnectTimeoutMs, () => telegram.getMe()).catch((err) => {
        if (isTelegramAuthError(err)) this.reportDeadSession(ownerUserId, telegram);
        throw err;
      });
      return { id: String(me.id), username: me.username ?? undefined };
    } catch (err) {
      if (err instanceof AccountSignedOutError || isTelegramAuthError(err)) return "dead";
      return isAnswer(String((err as { errorMessage?: unknown }).errorMessage ?? "")) ? "unusable" : "silent";
    }
  }

  /** The owner's secondary accounts. An id that was read from another session than the stored one is left out. */
  private secondaryRows(ownerUserId: string): SecondaryRow[] {
    const rows = this.db
      .prepare(
        `SELECT account_id, telegram_user_id, label, telegram_id, telegram_id_session, session_string, last_used_at
         FROM telegram_accounts WHERE owner_user_id = ? ORDER BY account_id`,
      )
      .all(ownerUserId) as Array<SecondaryRow & { telegram_id_session: string | null }>;
    return rows.map(({ telegram_id_session, ...row }) => ({
      ...row,
      telegram_id:
        telegram_id_session && telegram_id_session === this.fingerprintOf(row.session_string) ? row.telegram_id : null,
    }));
  }

  /**
   * A QR login of a secondary account: attach it to the owner, make it the active one and put its
   * client to work. Returns its account_id, or why nothing was stored:
   * - "already_primary": it is the owner's primary account;
   * - "unclear": a stored account did not say whose it is, or the owner disconnected or changed
   *   the primary account meanwhile. The user is asked to try again.
   *
   * The account is known by its Telegram id. By username, a new holder of the name took over the
   * row of the previous one, and, while that one was connected, messages meant for the new
   * account went out from the old one. An account that signs in again keeps its row under its
   * present name, and the session it had is ended in Telegram.
   *
   * `ownerAttachment`: getAccountAttachmentId(owner, 0) from before the scan. The owner's key may
   * belong to another person by the time this login has its turn.
   */
  async attachAccount(
    ownerUserId: string,
    me: { username?: string | null; id: unknown },
    sessionString: string,
    telegram: TelegramService,
    label: string | null,
    ownerAttachment: string | null,
  ): Promise<number | "already_primary" | "unclear"> {
    const telegramId = String(me.id);
    const name = me.username ?? telegramId;
    // By id when it is known: the owner's key is a username, and its holder may be another account.
    const isPrimary = () => {
      const primaryId = this.getPrimaryTelegramId(ownerUserId);
      return primaryId === null ? name === ownerUserId : primaryId === telegramId;
    };
    // One at a time for an owner: each looks at all of the owner's accounts.
    return this.withLock(`${ownerUserId}#accounts`, async () => {
      // Legacy rows do not say whose they are: ask their sessions.
      const answers = new Map<string, AccountOwner>();
      await Promise.all(
        this.secondaryRows(ownerUserId)
          .filter((row) => row.telegram_id === null)
          .map(async (row) => answers.set(row.session_string, await this.identifyAccount(ownerUserId, row.account_id))),
      );

      // Under the owner's lock: no import, login or disconnect in the middle.
      return this.withLock(ownerUserId, async () => {
        const stored = this.db
          .transaction(() => {
            if (!ownerAttachment || this.getAccountAttachmentId(ownerUserId, 0) !== ownerAttachment) return "unclear";
            if (isPrimary()) return "already_primary";
            const rows = this.secondaryRows(ownerUserId).map((row): KnownRow => {
              const answer = answers.get(row.session_string);
              const known = typeof answer === "object" ? answer : undefined;
              return { ...row, id: row.telegram_id ?? known?.id ?? null, username: known?.username, answer };
            });
            // No answer from a row that is still there, or a row stored while the others were asked.
            if (rows.some((row) => row.id === null && (!row.answer || row.answer === "silent"))) return "unclear";
            return this.storeAttached(ownerUserId, { telegramId, name, sessionString, label }, rows);
          })
          .immediate();
        if (typeof stored === "string") return stored;

        // No await since the write: a call sees either the old session with its client or the new one.
        const replaced = stored.replaced.map((row) => {
          const key = secondaryKey(ownerUserId, row.account_id);
          const client = this.sessions.get(key)?.telegram;
          this.sessions.delete(key);
          return { row, client };
        });
        this.addToPool(secondaryKey(ownerUserId, stored.accountId), ownerUserId, {
          telegram,
          connectedAt: new Date(),
          lastActivity: new Date(),
          sessionFp: sessionFingerprint(sessionString),
        });
        for (const { row, client } of replaced) {
          if (client && client !== telegram) this.replaceClient(ownerUserId, telegramId, client, telegram);
          this.endStoredSession(ownerUserId, telegramId, row.session_string, [telegram, client]);
        }
        return stored.accountId;
      });
    });
  }

  /** The database part of {@link attachAccount}, in its transaction. `replaced`: rows whose session is of no use now. */
  private storeAttached(
    ownerUserId: string,
    login: { telegramId: string; name: string; sessionString: string; label: string | null },
    rows: KnownRow[],
  ): { accountId: number; replaced: KnownRow[] } {
    const lower = login.name.toLowerCase();
    // One row for the account that signs in: its new session works for sure. Two rows of another
    // account stay until it signs in itself, as it is not known which of their sessions is the
    // last one that works, and either does for that account.
    const mine = rows.filter((row) => row.id === login.telegramId);
    const [kept] = mine;
    // Of a refused session, the name belongs to somebody who can prove it.
    const isRefused = (row: KnownRow) =>
      row.id === null && row.answer === "dead" && row.telegram_user_id.toLowerCase() === lower;
    const useless = rows.filter((row) => (mine.includes(row) && row !== kept) || isRefused(row));
    for (const row of useless) {
      this.db.prepare("DELETE FROM telegram_accounts WHERE account_id = ?").run(row.account_id);
    }

    // Names and ids are set anew, as accounts may have swapped them: free them all first.
    this.db
      .prepare(
        "UPDATE telegram_accounts SET telegram_id = NULL, telegram_user_id = '#' || account_id WHERE owner_user_id = ?",
      )
      .run(ownerUserId);
    const others = rows.filter((row) => row !== kept && !useless.includes(row));
    const taken = new Set([lower, ...others.map((row) => row.telegram_user_id.toLowerCase())]);
    for (const row of others) {
      let shown = row.telegram_user_id;
      if (shown.toLowerCase() === lower) {
        // Another account, which had this name before.
        const id = row.id ?? `account-${row.account_id}`;
        const names = [row.username, id, `${id}-${row.account_id}`];
        shown = names.find((n) => n && !taken.has(n.toLowerCase())) as string;
        taken.add(shown.toLowerCase());
      }
      const isFirst = others.find((other) => other.id === row.id) === row;
      const id = isFirst ? row.id : null;
      this.db
        .prepare(
          "UPDATE telegram_accounts SET telegram_user_id = ?, telegram_id = ?, telegram_id_session = ? WHERE account_id = ?",
        )
        .run(shown, id, id && (this.fingerprintOf(row.session_string) ?? null), row.account_id);
    }

    const labelled = mine
      .filter((row) => row.label !== null)
      .sort((a, b) => (a.last_used_at < b.last_used_at ? 1 : -1));
    const label = login.label ?? labelled[0]?.label ?? null;
    const accountId = kept?.account_id ?? this.addAccount(ownerUserId, login.name, login.sessionString, label);
    this.db
      .prepare(
        `UPDATE telegram_accounts SET telegram_user_id = ?, telegram_id = ?, telegram_id_session = ?, session_string = ?,
           label = ?, last_used_at = datetime('now') WHERE account_id = ?`,
      )
      .run(
        login.name,
        login.telegramId,
        sessionFingerprint(login.sessionString),
        encryptSecret(login.sessionString),
        label,
        accountId,
      );
    this.setActiveAccount(ownerUserId, accountId);
    return { accountId, replaced: kept ? [...useless, kept] : useless };
  }

  /**
   * Store a secondary account under its name; a row with that very name is overwritten. The QR
   * login goes through {@link attachAccount}, which first sorts out whose name it is.
   */
  addAccount(ownerUserId: string, telegramUserId: string, sessionString: string, label: string | null): number {
    const existing = this.db
      .prepare("SELECT account_id FROM telegram_accounts WHERE owner_user_id = ? AND telegram_user_id = ?")
      .get(ownerUserId, telegramUserId) as { account_id: number } | undefined;

    const encrypted = encryptSecret(sessionString);
    if (existing) {
      this.db
        .prepare(
          "UPDATE telegram_accounts SET session_string = ?, label = ?, last_used_at = datetime('now') WHERE account_id = ?",
        )
        .run(encrypted, label, existing.account_id);
      return existing.account_id;
    }

    const result = this.db
      .prepare(
        "INSERT INTO telegram_accounts (owner_user_id, telegram_user_id, session_string, label) VALUES (?, ?, ?, ?)",
      )
      .run(ownerUserId, telegramUserId, encrypted, label);
    return Number(result.lastInsertRowid);
  }

  /**
   * Remove a secondary account. If it was active, fall back to primary (0).
   * The primary account is NOT removable here — `destroyUserSession` is the
   * only path that revokes the OAuth identity itself.
   */
  removeAccount(ownerUserId: string, accountId: number): boolean {
    if (accountId === 0) throw new Error("Cannot remove primary account via removeAccount — use destroyUserSession");
    const result = this.db
      .prepare("DELETE FROM telegram_accounts WHERE owner_user_id = ? AND account_id = ?")
      .run(ownerUserId, accountId);
    if (result.changes === 0) return false;
    // Drop the live session from pool (fire-and-forget disconnect).
    const key = secondaryKey(ownerUserId, accountId);
    const pooled = this.sessions.get(key);
    if (pooled) {
      this.sessions.delete(key);
      pooled.telegram.disconnect().catch(() => {});
    }
    // Demote active if this was the active one.
    if (this.getActiveAccountId(ownerUserId) === accountId) {
      this.setActiveAccount(ownerUserId, 0);
    }
    return true;
  }

  /**
   * Ensure the live session for the owner's currently-active account is in the
   * pool. Primary path delegates to `getOrCreateSession(ownerUserId)` (which
   * looks at `user_sessions`); secondary path looks up the account row, creates
   * a fresh `TelegramService`, sets the session string and connects.
   *
   * Pool key for secondary is `secondaryKey(ownerUserId, accountId)`.
   *
   * Throws {@link AccountSignedOutError} for a secondary account whose session Telegram refused, and
   * {@link PrimarySignedOutError} for any secondary account once the primary session is over.
   */
  async ensureActiveSession(ownerUserId: string, expected?: number): Promise<TelegramService> {
    // `expected`: the account the caller saw as active, connected even if the user has switched since.
    return this.connectAccount(ownerUserId, expected ?? this.getActiveAccountId(ownerUserId), true);
  }

  /**
   * Live session for one specific account, active or not. Used by download and upload
   * links, which stay bound to the account they were created for after a switch.
   * Throws when the account no longer exists.
   */
  async ensureAccountSession(ownerUserId: string, accountId: number): Promise<TelegramService> {
    return this.connectAccount(ownerUserId, accountId, false);
  }

  /**
   * Throws when the account's stored session was refused, here or in another container: it would
   * be refused again, on every call. Its client leaves the pool.
   */
  private throwIfSignedOut(ownerUserId: string, accountId: number): void {
    const error = this.signedOutError(ownerUserId, accountId);
    if (!error) return;
    const key = secondaryKey(ownerUserId, accountId);
    const pooled = this.sessions.get(key);
    if (pooled) {
      this.sessions.delete(key);
      this.closeReplacedClient(key, pooled);
    }
    throw error;
  }

  private async connectAccount(ownerUserId: string, accountId: number, orActive: boolean): Promise<TelegramService> {
    if (accountId === 0) return this.getOrCreateSession(ownerUserId);
    const primaryRevoked = this.isPrimaryRevoked(ownerUserId).catch(() => false);
    let telegram: TelegramService;
    try {
      telegram = await this.connectSecondary(ownerUserId, accountId, orActive);
    } catch (err) {
      // When both are signed out, adding this account again would not help.
      if (await primaryRevoked) throw new PrimarySignedOutError();
      throw err;
    }
    if (await primaryRevoked) throw new PrimarySignedOutError();
    // Another container may have marked the account during that wait.
    this.throwIfSignedOut(ownerUserId, accountId);
    return telegram;
  }

  private async connectSecondary(ownerUserId: string, accountId: number, orActive: boolean): Promise<TelegramService> {
    const key = secondaryKey(ownerUserId, accountId);
    const connected = await this.withLock(key, async () => {
      // Even a connected one: the version before this one gave the row to another account.
      this.dropOutdatedClient(key, () => this.storedFingerprint("telegram_accounts", accountId));
      this.throwIfSignedOut(ownerUserId, accountId);
      const pooled = this.sessions.get(key);
      if (pooled) {
        pooled.lastActivity = new Date();
        if (!pooled.telegram.isConnected()) {
          // Same lock-pinning hazard as the primary path (issue #19), same bound, same
          // in-place recovery so one account never ends up with two live clients.
          try {
            const ok = await withDeadline("ensureConnected", config.telegramConnectTimeoutMs, () =>
              pooled.telegram.ensureConnected(),
            );
            if (!ok && pooled.sessionFp && isAuthErrorMessage(pooled.telegram.lastError)) {
              this.markSignedOut(ownerUserId, accountId, pooled.sessionFp);
            }
          } catch (e) {
            if (!isDeadlineError(e)) throw e;
            pooled.telegram.markUnhealthy(`ensureConnected exceeded ${e.timeoutMs}ms`);
            console.error(
              `[sessions] ensureConnected timed out for secondary account of ${logUser(ownerUserId)} — marked unhealthy`,
            );
          }
        }
        // A login may have replaced it meanwhile, here or in another container.
        this.dropOutdatedClient(key, () => this.storedFingerprint("telegram_accounts", accountId));
        this.throwIfSignedOut(ownerUserId, accountId);
        return this.sessions.get(key) === pooled ? pooled.telegram : "changed";
      }
      const row = this.db
        .prepare("SELECT session_string FROM telegram_accounts WHERE owner_user_id = ? AND account_id = ?")
        .get(ownerUserId, accountId) as { session_string: string } | undefined;
      if (!row?.session_string) {
        if (!orActive) throw new Error(`Account ${accountId} is no longer attached`);
        // Account disappeared from under us — demote to primary so we don't wedge tool
        // dispatch. Only while it is still the active one: the user may have switched to
        // another account while this call waited for the lock.
        this.db
          .prepare(
            "UPDATE active_account SET account_id = 0, switched_at = datetime('now') WHERE owner_user_id = ? AND account_id = ?",
          )
          .run(ownerUserId, accountId);
        return null;
      }
      const sessionString = decryptSecret(row.session_string);
      const sessionFp = sessionFingerprint(sessionString);
      const telegram = this.telegramFactory(this.apiId, this.apiHash);
      telegram.setSessionString(sessionString);
      const outcome = await this.connectBounded(telegram, ownerUserId);
      const connected = outcome === "connected";
      if (outcome === "rejected" && isAuthErrorMessage(telegram.lastError)) {
        this.markSignedOut(ownerUserId, accountId, sessionFp);
      }
      try {
        this.throwIfSignedOut(ownerUserId, accountId);
      } catch (e) {
        void this.disconnectBounded(telegram);
        throw e;
      }
      // While this connect waited, the owner's accounts may have been wiped (dead-session cleanup
      // runs under the owner's lock, not this one), or the account may have signed in anew: a
      // removed account does not come back, and a session replaced by then does not either.
      const storedFp = this.storedFingerprint("telegram_accounts", accountId);
      if (connected && storedFp === sessionFp) {
        this.addToPool(key, ownerUserId, { telegram, connectedAt: new Date(), lastActivity: new Date(), sessionFp });
      } else if (connected) {
        // Awaited, as the cleanup of a removed account waits for this lock to connect on its key.
        await this.disconnectBounded(telegram);
      }
      return storedFp && storedFp !== sessionFp ? "changed" : telegram;
    });
    // Outside the lock: whatever is active now may need this very lock.
    if (connected === "changed") return this.connectAccount(ownerUserId, accountId, orActive);
    return connected ?? this.ensureActiveSession(ownerUserId);
  }

  // ── add-account capability tokens ────────────────────────────────────────

  /** Create a one-time short-lived URL token allowing QR-login that attaches a new
   *  Telegram identity to `ownerUserId`. The token IS the auth — keep TTL short. */
  createAddAccountToken(ownerUserId: string, label: string | null, ttlSeconds: number): string {
    const token = randomBytes(24).toString("hex");
    const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
    // Stored hashed like every other credential here: a database copy must not carry
    // live links that attach an attacker's account to the owner.
    this.db
      .prepare("INSERT INTO add_account_tokens (token, owner_user_id, label, expires_at) VALUES (?, ?, ?, ?)")
      .run(hashToken(token), ownerUserId, label, expiresAt);
    return token;
  }

  /** Validate an add-account token without consuming it (for GET page render). */
  peekAddAccountToken(token: string): { ownerUserId: string; label: string | null } | null {
    if (isHashedToken(token)) return null; // a stored hash is not a link
    // Rows written before hashing (they expire within minutes) still match by plaintext.
    const row = this.db
      .prepare("SELECT owner_user_id, label, expires_at, used FROM add_account_tokens WHERE token = ? OR token = ?")
      .get(hashToken(token), token) as
      | { owner_user_id: string; label: string | null; expires_at: number; used: number }
      | undefined;
    if (!row) return null;
    if (row.used === 1) return null;
    if (row.expires_at < Math.floor(Date.now() / 1000)) return null;
    return { ownerUserId: row.owner_user_id, label: row.label };
  }

  /** Consume an add-account token (single-use). Returns the owner/label on success. */
  consumeAddAccountToken(token: string): { ownerUserId: string; label: string | null } | null {
    const peeked = this.peekAddAccountToken(token);
    if (!peeked) return null;
    const result = this.db
      .prepare("UPDATE add_account_tokens SET used = 1 WHERE (token = ? OR token = ?) AND used = 0")
      .run(hashToken(token), token);
    if (result.changes === 0) return null;
    return peeked;
  }

  // ── review-access tokens ─────────────────────────────────────────────────

  /**
   * v2.55.2: review tokens were briefly stored in plaintext, unlike every other
   * credential in this database. A stolen backup would have handed over working
   * access, so existing rows are re-keyed to `hashToken` and the plaintext
   * column is dropped. Links issued before the migration keep working — the
   * hash of the same token still matches.
   */
  private migrateReviewTokensToHashes(): void {
    const columns = this.db.prepare("PRAGMA table_info(review_tokens)").all() as Array<{ name: string }>;
    if (!columns.some((c) => c.name === "token")) return;

    const legacy = this.db
      .prepare("SELECT token, user_id, note, expires_at, revoked, uses, last_used_at, created_at FROM review_tokens")
      .all() as Array<{
      token: string;
      user_id: string;
      note: string | null;
      expires_at: number;
      revoked: number;
      uses: number;
      last_used_at: string | null;
      created_at: string;
    }>;

    this.db.exec("DROP TABLE review_tokens");
    this.db.exec(`
      CREATE TABLE review_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token_hash TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL,
        note TEXT,
        expires_at INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        uses INTEGER NOT NULL DEFAULT 0,
        last_used_at TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_review_tokens_expires ON review_tokens(expires_at);
    `);

    const insert = this.db.prepare(
      "INSERT INTO review_tokens (token_hash, user_id, note, expires_at, revoked, uses, last_used_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const row of legacy) {
      insert.run(
        hashToken(row.token),
        row.user_id,
        row.note,
        row.expires_at,
        row.revoked,
        row.uses,
        row.last_used_at,
        row.created_at,
      );
    }
    console.log(`[sessions] review_tokens migrated to hashed storage (${legacy.length} row(s))`);
  }

  /** Issue a review token pointing at an existing session. The token IS the
   *  auth: anyone holding it gets that account's full MCP access until it
   *  expires or is revoked, so only ever point it at a demo account. */
  createReviewToken(userId: string, note: string | null, ttlSeconds: number): string {
    // 24 random bytes = 192 bits. The server is open source, so the endpoint and
    // its shape are public by design; all of the protection has to live in this
    // secret, and none of it in obscurity.
    const token = randomBytes(24).toString("hex");
    const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
    this.db
      .prepare("INSERT INTO review_tokens (token_hash, user_id, note, expires_at) VALUES (?, ?, ?, ?)")
      .run(hashToken(token), userId, note, expiresAt);
    return token;
  }

  /** Resolve a review token and count the visit. Returns null when the token is
   *  unknown, revoked or expired. */
  resolveReviewToken(token: string): { userId: string; uses: number; note: string | null } | null {
    const hash = hashToken(token);
    const row = this.db
      .prepare("SELECT user_id, note, expires_at, revoked, uses FROM review_tokens WHERE token_hash = ?")
      .get(hash) as
      | { user_id: string; note: string | null; expires_at: number; revoked: number; uses: number }
      | undefined;
    if (!row) return null;
    if (row.revoked === 1) return null;
    if (row.expires_at < Math.floor(Date.now() / 1000)) return null;
    relaxedWrite(this.db, () =>
      this.db
        .prepare("UPDATE review_tokens SET uses = uses + 1, last_used_at = datetime('now') WHERE token_hash = ?")
        .run(hash),
    );
    return { userId: row.user_id, uses: row.uses + 1, note: row.note };
  }

  /**
   * True when `userId` is the demo account behind a live (unrevoked, unexpired) review
   * link. Unlike {@link resolveReviewToken} it does NOT count as a visit.
   *
   * Such an account is shared by every directory reviewer, so a single reviewer pressing
   * "Disconnect" must not log it out of Telegram for everyone else (found 2026-09-29: one
   * OAuth revoke on 2026-09-25 logged the demo account out and left the review code dead
   * for the whole of an OpenAI review).
   */
  isReviewAccount(userId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM review_tokens WHERE user_id = ? AND revoked = 0 AND expires_at > ? LIMIT 1")
      .get(userId, Math.floor(Date.now() / 1000));
    return row != null;
  }

  /** True while any review link is live — i.e. a directory review may be in progress. */
  hasLiveReviewToken(): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM review_tokens WHERE revoked = 0 AND expires_at > ? LIMIT 1")
      .get(Math.floor(Date.now() / 1000));
    return row != null;
  }

  /** Revoke a review token, by the token itself or by the id from
   *  {@link listReviewTokens}. Returns false when nothing matched. */
  revokeReviewToken(tokenOrId: string | number): boolean {
    if (typeof tokenOrId === "number") {
      return this.db.prepare("UPDATE review_tokens SET revoked = 1 WHERE id = ?").run(tokenOrId).changes > 0;
    }
    return (
      this.db.prepare("UPDATE review_tokens SET revoked = 1 WHERE token_hash = ?").run(hashToken(tokenOrId)).changes > 0
    );
  }

  /** Operator view: every issued token with its state. Only the hash is stored,
   *  so a listing physically cannot hand out working access; use `id` to revoke. */
  listReviewTokens(): Array<{
    id: number;
    userId: string;
    note: string | null;
    expiresAt: number;
    revoked: boolean;
    uses: number;
    lastUsedAt: string | null;
  }> {
    const rows = this.db
      .prepare(
        "SELECT id, user_id, note, expires_at, revoked, uses, last_used_at FROM review_tokens ORDER BY created_at DESC",
      )
      .all() as Array<{
      id: number;
      user_id: string;
      note: string | null;
      expires_at: number;
      revoked: number;
      uses: number;
      last_used_at: string | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      note: r.note,
      expiresAt: r.expires_at,
      revoked: r.revoked === 1,
      uses: r.uses,
      lastUsedAt: r.last_used_at,
    }));
  }

  /** Periodic cleanup — drop expired / used add-account tokens older than a day. */
  pruneAddAccountTokens(): number {
    const now = Math.floor(Date.now() / 1000);
    const result = this.db.prepare("DELETE FROM add_account_tokens WHERE expires_at < ? OR used = 1").run(now);
    return result.changes;
  }

  /**
   * On destroyUserSession, also delete this owner's secondary accounts. Caller
   * runs inside the per-user lock so this is safe to perform inline.
   */
  /** The database part only, for a transaction: the clients leave the pool after it. */
  private deleteSecondariesForOwner(ownerUserId: string): RemovedAccount[] {
    const rows = this.db
      .prepare("SELECT account_id, session_string, signed_out_session FROM telegram_accounts WHERE owner_user_id = ?")
      .all(ownerUserId) as Array<{ account_id: number; session_string: string; signed_out_session: string | null }>;
    const removed = rows.map(({ account_id, session_string, signed_out_session }) => ({
      key: secondaryKey(ownerUserId, account_id),
      session: session_string,
      signedOut: signed_out_session !== null && signed_out_session === this.fingerprintOf(session_string),
    }));
    this.db.prepare("DELETE FROM telegram_accounts WHERE owner_user_id = ?").run(ownerUserId);
    this.db.prepare("DELETE FROM active_account WHERE owner_user_id = ?").run(ownerUserId);
    this.db.prepare("DELETE FROM add_account_tokens WHERE owner_user_id = ?").run(ownerUserId);
    return removed;
  }

  /**
   * Rewrite the database file once per `marker` (VACUUM + WAL truncate), so pages freed
   * before `secure_delete` was on stop carrying old plaintext. Runs at most once: the
   * marker is recorded in `maintenance_runs`. Returns true when it ran now.
   */
  compactOnce(marker: string): boolean {
    this.db.exec("CREATE TABLE IF NOT EXISTS maintenance_runs (name TEXT PRIMARY KEY, done_at TEXT NOT NULL)");
    if (this.db.prepare("SELECT 1 FROM maintenance_runs WHERE name = ?").get(marker)) return false;
    this.db.exec("VACUUM");
    // A reader elsewhere (the draining old container) can keep the checkpoint from
    // finishing; SQLite reports that as busy=1 instead of throwing. Do not record the
    // marker then, so the next attempt runs it again.
    const cp = this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number } | null;
    if (cp?.busy) throw new Error("WAL checkpoint busy, compaction will be retried");
    this.db.prepare("INSERT INTO maintenance_runs (name, done_at) VALUES (?, datetime('now'))").run(marker);
    return true;
  }

  getDb(): Database {
    return this.db;
  }

  /**
   * One-time backfill: re-encrypt any legacy plaintext `session_string` rows in place.
   *
   * Lazy re-encryption already happens on every write (saveSessionString / addAccount run
   * the value through {@link encryptSecret}), so an active user migrates on their next
   * disconnect/reconnect. This sweep finishes the long tail of dormant rows.
   *
   * TIMING (why this is NOT called from the constructor): during a `start-first` rolling
   * update the OLD container — which has no decrypt path — keeps serving from the SAME
   * volume for up to its 90s drain. If we re-encrypted on boot, the old container would
   * read a `v1:` envelope, feed it verbatim to GramJS, and break live sessions. Callers
   * MUST defer this until the old task is gone (server.tsx schedules it ~2 min post-boot).
   * No-op in passthrough mode (no key) — nothing to upgrade to.
   *
   * @returns count of rows re-encrypted across both tables.
   */
  migratePlaintextSessions(): number {
    if (!encryptionEnabled()) return 0;
    let migrated = 0;

    const userRows = this.db.prepare("SELECT user_id, session_string FROM user_sessions").all() as Array<{
      user_id: string;
      session_string: string;
    }>;
    const upUser = this.db.prepare("UPDATE user_sessions SET session_string = ? WHERE user_id = ?");
    for (const r of userRows) {
      if (isEncrypted(r.session_string)) continue;
      upUser.run(encryptSecret(r.session_string), r.user_id);
      migrated++;
    }

    const acctRows = this.db.prepare("SELECT account_id, session_string FROM telegram_accounts").all() as Array<{
      account_id: number;
      session_string: string;
    }>;
    const upAcct = this.db.prepare("UPDATE telegram_accounts SET session_string = ? WHERE account_id = ?");
    for (const r of acctRows) {
      if (isEncrypted(r.session_string)) continue;
      upAcct.run(encryptSecret(r.session_string), r.account_id);
      migrated++;
    }

    // Caller (server.tsx) emits the structured logger.info — no console.log here to avoid
    // a duplicate line in the log stream.
    return migrated;
  }

  /**
   * Test-only helper: number of pending lock entries (should be 0 when no operations are
   * in flight). Underscore prefix + `@internal` keep this off public API surface.
   * @internal
   */
  _getPendingLockCount(): number {
    return this.locks.size;
  }

  close(): void {
    this.db.close();
  }
}
