import { resolveClientInfo } from "@overpod/mcp-telegram/service";
import QRCode from "qrcode";
import { MTProxyTransport, SocksTransport, TelegramClient, type Transport, WebSocketTransport } from "teleproto";
import { Logger, LogLevel } from "teleproto/extensions/Logger.js";
import { StringSession } from "teleproto/sessions/index.js";
import { CLOUD_CLIENT_INFO } from "./cloud-client-info.js";
import { config } from "./config.js";

/**
 * QR + 2FA login, implemented directly on GramJS.
 *
 * WHY THIS EXISTS — the `@overpod/mcp-telegram` `TelegramService.startQrLogin`
 * bails out the moment Telegram answers `SESSION_PASSWORD_NEEDED`: it
 * disconnects and returns `{ success: false, message: "2FA enabled …" }`,
 * leaving no way to submit the cloud password. GramJS's own
 * `signInUserWithQrCode({ qrCode, password, onError })` handles the whole flow
 * — including the SRP password check — natively, so we drive it here and hand
 * the resulting session string back to `TelegramService.setSessionString()` +
 * `connect()` (see qr-login.ts), keeping the rest of the pipeline unchanged.
 *
 * The Telegram cloud password is NEVER logged or persisted — it lives only as a
 * local variable for the duration of the SRP check inside GramJS.
 */

/** Max wrong-password retries before we give up and abort the login. Telegram
 *  also flood-limits CheckPassword server-side; this is a client-side safety
 *  cap so a leaked loginId can't drive an unbounded brute-force loop. */
const MAX_PASSWORD_ATTEMPTS = 3;

/** Overall deadline for a single QR login attempt. GramJS's QR loop has no
 *  built-in timeout (it waits for the scan forever), so we impose one and tear
 *  the client down if the user never finishes. Matches the 5-minute window the
 *  upstream manual implementation used. */
const QR_LOGIN_DEADLINE_MS = 5 * 60 * 1000;

/**
 * Stable machine code for a QR-login progress line. The English `message`
 * stays as before; the browser island maps the code to the page locale's text
 * (data-msg-status-* attributes) and falls back to `message` for unknown codes.
 * Additive only: older clients keep reading `message`.
 */
export type QrStatusCode = "starting" | "scan" | "password_required" | "password_rejected";

/** Stable code for the failures the page can explain in the user's language;
 * other failures carry only the English `message`. Additive, like QrStatusCode. */
export type QrErrorCode = "busy" | "timed_out" | "password_attempts";

export interface QrLoginHooks {
  /** Emit a fresh QR image (data URL) for the user to scan. */
  onQr: (dataUrl: string) => void;
  /** Optional human-readable progress line (English) plus its stable `code`;
   *  the browser shows the localized text for the code, else the message. */
  onStatus?: (message: string, code?: QrStatusCode) => void;
  /** Telegram requires the 2FA cloud password. Resolve with the password the
   *  user supplied. Reject/throw to abort the login (e.g. on timeout/cancel).
   *  `signal` fires when the overall QR-login attempt is torn down (external
   *  abort OR the 5-minute deadline) — the implementation MUST stop waiting and
   *  reject when it fires, otherwise the deadline can't unwind a password wait. */
  requestPassword: (hint: string | undefined, signal: AbortSignal) => Promise<string>;
  /** A submitted password was rejected by Telegram; another `requestPassword`
   *  is about to be issued so the UI can show a "try again" hint. */
  onPasswordRejected?: () => void;
}

export interface QrLoginOutcome {
  ok: boolean;
  /** Telegram StringSession string — present iff `ok`. */
  sessionString?: string;
  /** Failure/abort reason — present iff `!ok`. */
  message?: string;
  /** Stable code of a known failure, for the localized page text. */
  code?: QrErrorCode;
}

/**
 * Minimal slice of teleproto's `TelegramClient` we depend on. Declared as an
 * interface so tests can inject a fake that drives the `qrCode`/`password`
 * callbacks without touching the network.
 */
export interface QrSignInParams {
  qrCode: (qr: { token: Buffer; expires: number }) => Promise<void>;
  password?: (hint?: string) => Promise<string>;
  onError: (err: Error) => Promise<boolean>;
  /** Ends teleproto's QR loop at once; destroy() alone waits for its next token refresh (up to 30 s). */
  abortSignal?: AbortSignal;
}
export interface QrTelegramClient {
  connect(): Promise<boolean>;
  signInUserWithQrCode(creds: { apiId: number; apiHash: string }, params: QrSignInParams): Promise<unknown>;
  /** Serialize the authenticated session to a StringSession string. */
  saveSession(): string;
  destroy(): Promise<void>;
}
export type QrClientFactory = () => QrTelegramClient;

/** Mirror of the transport resolution in `@overpod/mcp-telegram` so self-hosters who run
 *  behind TELEGRAM_PROXY_* keep working when we drive teleproto ourselves. Built from this
 *  package's own teleproto: the core's copy may be a different module instance. */
function resolveTransport(): Transport | undefined {
  const ip = process.env.TELEGRAM_PROXY_IP;
  const port = process.env.TELEGRAM_PROXY_PORT;
  if (ip && port) {
    const secret = process.env.TELEGRAM_PROXY_SECRET;
    if (secret) return new MTProxyTransport({ host: ip, port: Number(port), secret });
    return new SocksTransport({
      host: ip,
      port: Number(port),
      version: Number(process.env.TELEGRAM_PROXY_SOCKS_TYPE || "5") as 4 | 5,
      ...(process.env.TELEGRAM_PROXY_USERNAME && { username: process.env.TELEGRAM_PROXY_USERNAME }),
      ...(process.env.TELEGRAM_PROXY_PASSWORD && { password: process.env.TELEGRAM_PROXY_PASSWORD }),
    });
  }
  // TCP already uses port 443; TELEGRAM_USE_WSS=true switches to WebSocket. A proxy wins.
  return process.env.TELEGRAM_USE_WSS === "true" ? new WebSocketTransport() : undefined;
}

function resolveBaseLogger(): Logger {
  const raw = (process.env.TELEGRAM_LOG_LEVEL || "error").toLowerCase();
  const level =
    raw === "none"
      ? LogLevel.NONE
      : raw === "warn"
        ? LogLevel.WARN
        : raw === "info"
          ? LogLevel.INFO
          : raw === "debug"
            ? LogLevel.DEBUG
            : LogLevel.ERROR;
  return new Logger(level);
}

/** The teleproto client a QR login runs on. Exported so tests can check what it sends in InitConnection. */
export function buildQrTelegramClient(): TelegramClient {
  return new TelegramClient(new StringSession(""), config.telegramApiId, config.telegramApiHash, {
    connectionRetries: 5,
    reconnectRetries: 5,
    transport: resolveTransport(),
    // Cap the client's INFO-level reconnect logging so a flaky DC path can't flood
    // stdout during QR polling. Override via TELEGRAM_LOG_LEVEL when debugging.
    baseLogger: resolveBaseLogger(),
    // The QR login creates the Telegram authorization, so this is the name users see first.
    ...resolveClientInfo(CLOUD_CLIENT_INFO),
  });
}

const defaultClientFactory: QrClientFactory = () => {
  const client = buildQrTelegramClient();
  return {
    connect: () => client.connect(),
    signInUserWithQrCode: (creds, params) => client.signInUserWithQrCode(creds, params),
    saveSession: () => client.session.save() as unknown as string,
    destroy: () => client.destroy(),
  };
};

/** Counts QR sign-ins holding an MTProto connection and refuses new ones past `cap()`. */
export class QrLoginGate {
  private active = 0;
  constructor(private readonly cap: () => number) {}
  tryEnter(): boolean {
    const cap = this.cap();
    if (cap > 0 && this.active >= cap) return false;
    this.active++;
    return true;
  }
  leave(): void {
    this.active--;
  }
}

/** Process-wide gate (see config.qrLoginMaxConcurrent). */
const defaultQrLoginGate = new QrLoginGate(() => config.qrLoginMaxConcurrent);

export const QR_LOGIN_BUSY = "Too many sign-ins are in progress right now. Please try again in a minute.";

/**
 * Run one QR login attempt, transparently handling the 2FA cloud-password step.
 *
 * Resolves with `{ ok: true, sessionString }` on success or `{ ok: false,
 * message }` on failure/abort — it never throws for an expected Telegram
 * outcome. `signal` cancels the attempt (the SSE request abort signal); the
 * GramJS client is destroyed on abort, timeout, and on every exit path.
 */
export async function runQrLogin(
  hooks: QrLoginHooks,
  signal: AbortSignal,
  clientFactory: QrClientFactory = defaultClientFactory,
  gate: QrLoginGate = defaultQrLoginGate,
): Promise<QrLoginOutcome> {
  if (signal.aborted) return { ok: false, message: "QR login aborted" };
  if (!gate.tryEnter()) return { ok: false, message: QR_LOGIN_BUSY, code: "busy" };
  try {
    return await runQrLoginAttempt(hooks, signal, clientFactory);
  } finally {
    gate.leave();
  }
}

async function runQrLoginAttempt(
  hooks: QrLoginHooks,
  signal: AbortSignal,
  clientFactory: QrClientFactory,
): Promise<QrLoginOutcome> {
  const creds = { apiId: config.telegramApiId, apiHash: config.telegramApiHash };
  let client: QrTelegramClient;
  try {
    client = clientFactory();
  } catch (err) {
    // teleproto validates TELEGRAM_PROXY_* while building the client, before any network.
    return { ok: false, message: (err as Error)?.message ?? String(err) };
  }

  // Captured failure reason — set on the deadline and by onError for
  // non-retryable cases, so we surface a precise message instead of GramJS's
  // generic AUTH_USER_CANCEL / opaque disconnect error.
  let captured: string | undefined;
  // Code of the failure we set ourselves (deadline, password attempts); a reason
  // captured from Telegram has none.
  let capturedCode: QrErrorCode | undefined;
  let attempts = 0;
  let lastQrUrl = "";

  // Single source of "this attempt is over" — fires on external abort OR the
  // deadline. We hand its signal to the password hook so a password wait unwinds
  // too: destroying the GramJS client only rejects in-flight network invokes,
  // NOT a pending requestPassword() promise (which lives on the SSE side), so
  // without this the deadline would tear down the client yet leave the flow
  // blocked on the password until PASSWORD_ENTRY_TIMEOUT_MS — see the password
  // hook below.
  const attempt = new AbortController();
  const onAbort = () => {
    if (!attempt.signal.aborted) attempt.abort();
    client.destroy().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const deadline = setTimeout(() => {
    captured = "QR login timed out";
    capturedCode = "timed_out";
    onAbort();
  }, QR_LOGIN_DEADLINE_MS);

  // The code travels only with the exact text we set; any other reason stays uncoded.
  const failure = (message: string): QrLoginOutcome =>
    capturedCode && message === captured ? { ok: false, message, code: capturedCode } : { ok: false, message };

  const cleanup = () => {
    clearTimeout(deadline);
    signal.removeEventListener("abort", onAbort);
  };

  try {
    await client.connect();
    if (signal.aborted) {
      cleanup();
      await client.destroy().catch(() => {});
      return { ok: false, message: "QR login aborted" };
    }

    await client.signInUserWithQrCode(creds, {
      // A closed page frees its QR slot right away instead of after the next token refresh.
      abortSignal: attempt.signal,
      qrCode: async ({ token }) => {
        const url = `tg://login?token=${Buffer.from(token).toString("base64url")}`;
        // GramJS may re-emit the same token; only redraw on change.
        if (url === lastQrUrl) return;
        lastQrUrl = url;
        const dataUrl = await QRCode.toDataURL(url, { width: 256, margin: 2 });
        hooks.onQr(dataUrl);
        hooks.onStatus?.("Scan the QR code in Telegram app", "scan");
      },
      password: async (hint) => {
        attempts += 1;
        if (attempts > MAX_PASSWORD_ATTEMPTS) {
          captured = "Too many incorrect password attempts";
          capturedCode = "password_attempts";
          throw new Error(captured);
        }
        hooks.onStatus?.("Two-factor authentication enabled — enter your cloud password", "password_required");
        return hooks.requestPassword(hint, attempt.signal);
      },
      onError: async (err) => {
        const msg = (err as { errorMessage?: string }).errorMessage ?? err.message ?? "";
        // Wrong cloud password — let GramJS loop back to `password` for a retry.
        if (msg === "PASSWORD_HASH_INVALID") {
          hooks.onPasswordRejected?.();
          return false;
        }
        // Anything else is terminal; remember why and stop the flow.
        captured ??= msg;
        return true;
      },
    });

    const sessionString = client.saveSession();
    cleanup();
    await client.destroy().catch(() => {});
    if (signal.aborted) return { ok: false, message: "QR login aborted" };
    if (!sessionString) return failure(captured ?? "QR login produced no session");
    return { ok: true, sessionString };
  } catch (err) {
    cleanup();
    await client.destroy().catch(() => {});
    if (signal.aborted) return { ok: false, message: "QR login aborted" };
    const raw =
      captured ?? (err as { errorMessage?: string }).errorMessage ?? (err as Error).message ?? "QR login failed";
    // GramJS's generic cancel marker is meaningless to the user — map it.
    const message = raw === "AUTH_USER_CANCEL" ? (captured ?? "QR login cancelled") : raw;
    return failure(message);
  }
}
