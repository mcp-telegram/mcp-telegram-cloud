# Architecture

High-level view of how `mcp-telegram-cloud` is built and where data
flows. For configuration, see [`configuration.md`](./configuration.md);
for hardening, see [`self-hosting.md`](./self-hosting.md).

## What this service is

A multi-user [MCP](https://modelcontextprotocol.io) server that exposes
a Telegram account as tools to LLM clients (Claude.ai, ChatGPT). Each
user authenticates **once via QR scan**; the server keeps an MTProto
session and proxies tool calls.

It is a thin shell around the open-source
[`@overpod/mcp-telegram`](https://github.com/mcp-telegram/mcp-telegram)
core. The cloud project adds:

- **Streamable HTTP transport** — the core ships stdio only.
- **OAuth 2.0** with dynamic client registration so Claude.ai and
  ChatGPT can connect without a manual API key.
- **Multi-user session store** in SQLite.
- **Per-user usage quotas** and per-IP OAuth rate limiting.
- **Landing / privacy / terms pages** for a public-facing deploy.

## Component map

```
┌──────────────────────────────────────────────────────────────────────┐
│                          Claude.ai / ChatGPT                         │
│              (MCP client, OAuth 2.0 + Streamable HTTP)               │
└──────────────────────────────┬───────────────────────────────────────┘
                               │ HTTPS
                               ▼
                    ┌──────────────────────┐
                    │  Reverse proxy / TLS │  (Traefik, nginx, Caddy)
                    └──────────┬───────────┘
                               │ HTTP (private network)
                               ▼
┌──────────────────────────────────────────────────────────────────────┐
│                       mcp-telegram-cloud                             │
│                                                                      │
│  Hono app (src/server.tsx)                                           │
│   ├─ /                       LandingPage.tsx + privacy/terms         │
│   ├─ /.well-known/oauth-*    Discovery (RFC 8414, RFC 9728)          │
│   ├─ /oauth/register         Dynamic client reg (RFC 7591)           │
│   ├─ /oauth/authorize        AuthorizePage with embedded QR,         │
│   │                          or ConsentPage for a new destination    │
│   ├─ /oauth/authorize/qr     QR login SSE stream                     │
│   ├─ /oauth/authorize/approve  Explicit consent (POST, same-origin)  │
│   ├─ /oauth/token            Code & refresh-token exchange           │
│   ├─ /oauth/revoke           Token revocation (RFC 7009)             │
│   ├─ /login                  Standalone QR login page                │
│   ├─ /mcp                    MCP Streamable HTTP transport  ──┐      │
│   └─ /api/{stats,            Admin endpoints                  │      │
│       import-session}                                         │      │
│                                                               │      │
│  ┌────────────────────────────────────────────────────────────▼──┐   │
│  │                       SessionManager                          │   │
│  │  Map<userId → TelegramService>  (in-memory, idle TTL)         │   │
│  └────────────────────────────────┬──────────────────────────────┘   │
│                                   │                                  │
│  ┌────────────────────────────────▼──────────────────────────────┐   │
│  │             @overpod/mcp-telegram (TelegramService)           │   │
│  │  Wraps teleproto. One in-process client per Telegram account. │   │
│  │  Same Bun process as Hono: no worker processes, no IPC.       │   │
│  └────────────────────────────────┬──────────────────────────────┘   │
│                                   │                                  │
│  ┌────────────────────────────────▼──────────────────────────────┐   │
│  │                  bun:sqlite (./data/cloud.db)                 │   │
│  │  user_sessions, oauth_*, usage_log                            │   │
│  └───────────────────────────────────────────────────────────────┘   │
└──────────────────────────────────────────────────────────────────────┘
                                   │
                                   │ MTProto over TCP/443
                                   ▼
                       ┌──────────────────────┐
                       │    Telegram DCs      │
                       └──────────────────────┘
```

## Process model

Single Bun process. Inside it:

- Hono serves HTTP, owns the SQLite handle (`bun:sqlite`) and the
  `SessionManager` map.
- For each connected Telegram account (a user with several accounts has
  several), `SessionManager` keeps a `TelegramService` from
  `@overpod/mcp-telegram` (a teleproto client holding the MTProto socket) in the
  same process. There are no worker processes and no IPC. Large listings run
  one at a time per user (`HEAVY_CALL_LIMIT`, see `src/heavy-call-gate.ts`),
  which limits how much one user can load the shared process; it does not
  isolate users from each other. Two worker threads use the
  same database file: WAL checkpoints (`src/db-checkpoint-worker.ts`) and, only
  while it runs, the read-only admin user report (`src/admin-users-worker.ts`).
- When the MCP-session reaper (`MCP_IDLE_REAP_MS`, default 10 min) closes a
  user's last MCP session, the MTProto socket of the user's primary account
  is disconnected (secondary accounts' clients are not; they stay connected),
  but the client stays in the pool with the same auth key and the
  `session_string` stays in SQLite. The next tool call from any client
  reconnects it via `getOrCreateSession` without a QR re-login. Lowering
  `MCP_IDLE_REAP_MS` closes sockets sooner; it does not shrink the pool. The idle
  reaper never deletes the stored session. A full OAuth revocation, an admin
  disconnect, or cleanup after Telegram rejects the session can delete it.

There is no horizontal scaling story today — see
[Known limitations](./self-hosting.md#known-limitations).

## Media transfers

Files pass through the server without being stored. `telegram-download-media`
with `file: true` issues an owner-private ticket in `DownloadStore` (process RAM,
metadata only, 15 minutes); `/my/download/:id`, the one-time `/d/<token>` link
(up to 5 minutes, single use) and 64 KiB MCP chunk reads all stream the file from
Telegram at request time. Uploads (`/my/upload`, one-time `/u/<token>` links from
`telegram-create-upload-link`, URL sources) stream into Telegram through core
`uploadStream`; `UploadStore` keeps only the resulting Telegram file handle.
Every read checks ownership and the source account's attachment. Nothing is
written to SQLite or disk, and a restart invalidates tickets and pending uploads.
`telegram-view-media` shows a picture or a preview frame inline and never issues
a ticket, so it is read-only.
See [downloads.md](./downloads.md) for the flow, limits, threat model and
recovery.

## Request lifecycles

### First-time connect (Claude.ai)

```
Claude.ai  ──[1] /.well-known/oauth-authorization-server──────▶ cloud
Claude.ai  ──[2] POST /oauth/register (RFC 7591)──────────────▶ cloud  ─▶ oauth_clients
Claude.ai  ──[3] redirect user → /oauth/authorize?…(PKCE)─────▶ browser
browser    ──[4] GET /oauth/authorize  (no tg_sid session)─────▶ cloud
                                            cloud renders AuthorizePage (HTML)
browser    ──[5] EventSource → /oauth/authorize/qr (SSE)──────▶ cloud
                                            cloud  ──[MTProto qrCode]──▶  Telegram
                                            cloud  ◀──────────────────  user_id, session_string
                                            cloud  ─▶ user_sessions
cloud      ──[6] SSE `redirect` event {url, name, username, id, handoff}─▶ browser
browser    ──[7] POST /oauth/authorize/qr/cookie {handoff} ──▶ cloud  (best-effort;
                trades the single-use ticket for the HttpOnly tg_sid session
                cookie; failures ignored — the redirect still happens)
browser    ──[8] window.location.href = url      ──▶ Claude.ai (carrying ?code=… &state=… &iss=…)
Claude.ai  ──[9] POST /oauth/token (code + PKCE verifier)──▶ cloud  ─▶ oauth_tokens
Claude.ai  ──[10] /mcp with Bearer token  (initialize)─────▶ cloud
```

Step 2 is skipped by an app that identifies itself with a **metadata document**: its
`client_id` is an https URL, and the JSON behind it carries the name and the redirect
URIs ([`src/client-metadata.ts`](../src/client-metadata.ts), CIMD). The document is
fetched at step 4 without redirects, up to 5 KB, through the same address checks as media
links, and kept in memory for 5 minutes to a day. The `oauth_clients` row is written only
together with the authorization code. Such ids are always accepted; the metadata of step 1
mentions them only with `CIMD_ADVERTISED=true`. Every authorization response also carries
`iss` (RFC 9207).

After step 10, every tool call is `Authorization: Bearer …` →
`SessionManager.getOrCreateSession(userId)` → MCP request dispatched.

**Reconnect fast path:** if a returning user hits `/oauth/authorize`
with a valid `tg_sid` browser session, the upstream session is still alive, **and
the account has already connected this callback destination**, the cloud
skips QR entirely and 302-redirects straight back to the client with a
fresh code (see `tryReconnectSession()` in
[`src/routes/oauth.tsx`](../src/routes/oauth.tsx)).

That last condition is load-bearing (added v2.60.3). Without it the cookie
alone was enough: registration is open (RFC 7591), so anyone could register a
client pointing at their own `redirect_uri`, and because `tg_user` is
`SameSite=Lax` it rides along on an ordinary top-level link click — one click
handed a stranger a working authorization code for the victim's Telegram. PKCE
does not help there (the attacker picks the verifier) and neither does
`redirect_uri` validation (they registered it). Verified against production
before the fix.

Grants live in `oauth_grants`, keyed by the **origin of the redirect URI**, not
by `client_id`: real clients re-register constantly (one production snapshot
held 727 `Claude` client rows pointing at the same callback), so a per-client
record would expire on every reconnect and put a confirmation screen in front
of every returning user. A destination the user has no grant for renders
`ConsentPage` instead, showing the destination HOST — `client_name` is
attacker-chosen at registration and can say "Claude", the host cannot be
faked. For an app with a metadata document the page also names the document's
domain, and when the callback is on another origin than the document (Claude Code: a
`claude.ai` document, a `localhost` callback) the grant is stored per app and origin
(`grantKey()`), so one document cannot use an approval given to another. Approving POSTs to `/oauth/authorize/approve` (Origin-checked, and the
`SameSite=Lax` cookie is not attached to a cross-site POST at all).

Users who already held a token for a destination are grandfathered by
`OAuthProvider.hasGrant()`, so the change was invisible to everyone connected
at the time it shipped. This covers registered apps only: approvals of apps with a
metadata document are always in `oauth_grants`.

### Subsequent calls (warm client)

```
Claude.ai  ─── /mcp + Bearer ──▶  cloud
                                  │
                                  ├─ check usage quota (UsageTracker)
                                  ├─ resolve userId from token
                                  ├─ hit existing TelegramService in Map
                                  └─ run the tool on it (same process)
                                                      │
                                                      ▼
                                                  Telegram MTProto
```

### Cold client (process restart)

`SessionManager.getOrCreateSession(userId)` falls back to SQLite
`user_sessions.session_string`, decrypts it and builds a new
`TelegramService` from it - Telegram does not re-auth.

## Storage layout

All in one SQLite file at `DATABASE_PATH`, in WAL mode. Every query runs on the event loop, so a
slow disk stops the server while a query waits for it:

- Checkpoints (moving the WAL into the database) run on a worker thread once the WAL holds 8000
  pages (32 MB), see [`src/db-checkpoint.ts`](../src/db-checkpoint.ts). Expect `cloud.db-wal` to
  stay at about that size. If the worker stops, the server logs `db.checkpoint.worker_stopped`
  and goes back to SQLite's own checkpoints. SQLite before 3.51.3 always uses its own.
- A query of 200 ms or longer on the server's connection is logged as `db.slow_write` or
  `db.slow_read` with the statement and the table, never the values. A transaction is logged once,
  as a whole. Worker threads have their own connections and are not measured.
- The number of calls a user made today is counted once at start and then kept in memory, so the
  daily limit does not read `usage_log` on every tool call.

Tables:

| Table | Purpose | Notes |
| --- | --- | --- |
| `user_sessions` | `userId → MTProto session string` | Encrypted at rest with AES-GCM when `SESSION_ENCRYPTION_KEY` is set (since v2.40.0); without the key it is stored as plaintext. See threat model. |
| `oauth_clients` | RFC 7591 dynamic registration entries, and apps known by a metadata document | One row per registration, or one per document URL |
| `oauth_codes` | Short-lived authorization codes | TTL 10 min, indexed on `expires_at` |
| `oauth_tokens` | Access tokens (10 years, revocable) | Indexed on `user_id`, `expires_at`; `chain_id` ties a token to its sign-in, empty for tokens issued before v2.74.0 (a replay of the same app and user revokes those too) |
| `oauth_refresh_tokens` | Refresh tokens (no expiry; end by rotation or revocation) | Indexed on `user_id`, `expires_at` |
| `oauth_grants` | Callback destinations the user has knowingly connected | PK `(user_id, redirect_origin)`; gates the silent authorize fast path |
| `usage_log` | Per-call counter for quotas + analytics | Purged daily by retention |

Cleanup tasks run on `setInterval`:

- OAuth code/token purge — every 1h.
- `usage_log` purge — every 24h, gated by `USAGE_LOG_RETENTION_DAYS > 0`.

## Authentication & authorization

### User auth (per-user MTProto)

QR login over SSE. The user scans on their phone; Telegram returns the
session string straight to the cloud, which stores it under the identity
reported by `getMe()` for the account that actually signed in \u2014 never under an
id supplied by the caller. (`/login/qr?userId=` no longer affects identity at all. Until v2.60.3 it was also used as
the STORAGE key, and since `user_sessions` upserts on conflict, anyone could
pass a victim's handle, scan with their own phone and overwrite that victim's
session row \u2014 after which the victim's still-valid tokens drove the attacker's
account.) The browser only ever sees a
`tg_sid` cookie (HttpOnly + Secure + SameSite=Lax, 30 days; a year when
started by a review link, so it cannot expire mid-review): an opaque
256-bit token that maps to a row in `browser_sessions` (stored as a hash).
The row is created only after proof of identity: a finished QR scan,
handed to the page as a single-use two-minute ticket, or a valid review
token. Until v2.61.0 the cookie was `tg_user=<username>` and the server
trusted it, so anyone who knew a username could act as that user; the old
cookie is now ignored and cleared. `/login/qr` always requires a scan.

### Client auth (LLM ↔ cloud)

Standard OAuth 2.0:

- Dynamic client registration — RFC 7591.
- Client ID metadata documents (draft-ietf-oauth-client-id-metadata-document).
- Issuer in the authorization response — RFC 9207.
- Authorization code + PKCE S256 — RFC 7636.
- Authorization server metadata — RFC 8414.
- Protected-resource metadata — RFC 9728.
- Token revocation — RFC 7009. Takes an access token or a refresh token
  that is not revoked yet. A full revocation clears all the user's tokens
  via `revokeAllUserTokens()`. An unknown or empty token gets the same 200
  (RFC 7009 §2.2), so the status alone does not confirm a revocation.
- Access token TTL is **10 years** (`ACCESS_TOKEN_TTL_SECONDS`), not one
  hour: some MCP clients do not persist the refresh token reliably, and a
  short access TTL turned into "re-authenticate every hour" for them. The
  trade-off is deliberate but real — a leaked access token stays valid until
  it is revoked by hand.

**Revocation is not just a token operation.** `POST /oauth/revoke` also calls
`destroyUserSession()`: the stored sessions of the primary and the additional
accounts are deleted, so the user must scan a new QR code, and *every* client of
theirs loses access, not only the one whose token was revoked. Clients send this
request when the connector is removed, but not every client does. It also means
revoke must never be used as a cleanup step after testing. An account behind a
live review link is an exception: only the token that was sent is revoked. The
same happens if the user signs in again before the accounts are deleted.

Once the accounts are deleted, the server tries to log the removed sessions out of
Telegram, the primary and the additional ones, whether or not their clients are in
the pool. Only the primary one is waited for, the others end in the background. A
session may still appear under Settings → Devices if Telegram does not answer in
time, or if this or any other stored session cannot be read. A session that is
stored for somebody else as well is left alone. `telegram-accounts-remove` never
logs out: it only deletes the account from the server.

Ending the primary session in Telegram has the same effect once the server detects
it, except for an account behind a live review link. There is no background timer.
Calls using an additional account check the primary session via `isPrimaryRevoked()`.
If Telegram confirms that the session is active, the result is cached for ten
minutes. If the check is inconclusive, the call proceeds and the next call after
one minute can trigger another check. Access through an additional account can
therefore last about ten minutes, or longer if Telegram does not answer.

Both OAuth revocation and admin disconnect leave `oauth_grants` intact, so the
server can reuse a saved approval for the same grant key.

The cloud **does not** support implicit grant or password grant.

### Review access links

`/review?token=…` redeems a link that points at a prepared demo account. It
starts the same `tg_sid` browser session a QR scan starts and then steps aside — the
ordinary OAuth fast path issues the code, so there is no second authentication
path to audit. Since v2.60.3 that fast path also requires a grant for the
callback destination: the demo account already holds tokens for
`https://chatgpt.com`, so directory reviewers are grandfathered, but a link
pointing at a brand-new destination shows the consent screen once. Tokens are 192-bit, stored as a SHA-256 hash, reusable (a
reviewer returns more than once), revocable by id, and rate-limited at the
endpoint. Issuing requires `ADMIN_TOKEN`. See
[configuration.md](configuration.md) for the operator commands.

### Tool annotations

Every tool carries MCP hints that clients use to decide what needs a user
confirmation, so they are classified from behaviour rather than from how risky
they feel, following the OpenAI plugin guidelines. `destructiveHint` is false
only for additive writes; being able to undo a change does not make it false.
`openWorldHint` is true when the tool interacts with anything outside this
server, and Telegram counts: it is an independently controlled service and
account (OpenAI review, 2026-11-16). Only the `SERVER_*` classes, which never
call Telegram and touch only this server's list of linked accounts, are false.
Tools that hand out a link (add an account, upload a file) are open world too:
the link is a public URL and its use reaches Telegram. The `LOCAL` /
`PUBLIC` / `OPEN` part of a class name says who sees the effect.

| Class | `readOnly` | `destructive` | `openWorld` | Examples |
| --- | --- | --- | --- | --- |
| `READ_ONLY` | ✔ | ✘ | ✔ | own dialogs and contacts, stats of administered chats |
| `READ_OPEN` | ✔ | ✘ | ✔ | read or search any public chat, public profiles, translate a message |
| `LOCAL_WRITE` | ✘ | ✘ | ✔ | create a folder, add a contact, upload link |
| `OUTBOUND_WRITE` | ✘ | ✘ | ✔ | join a chat, create an invite link, query an inline bot, start a transcription, one-time media link, open a business chat link (may count as a view) |
| `CONFIRMED_WRITE_LOCAL` | ✘ | ✔ | ✔ | drafts, privacy, replace a folder's chats, mute/archive/pin a dialog, rename a contact, switch or add an account (the added one becomes active), rate a transcription |
| `CONFIRMED_WRITE_PUBLIC` | ✘ | ✔ | ✔ | send/forward, reactions, edit a sent message, group info, unban, profile, inline bot result |
| `DESTRUCTIVE_LOCAL` | ✘ | ✔ | ✔ | clear drafts, delete a folder or a contact |
| `DESTRUCTIVE_PUBLIC` | ✘ | ✔ | ✔ | delete message, ban, kick, revoke link, report |
| `SERVER_READ` | ✔ | ✘ | ✘ | list linked accounts, show the active one |
| `SERVER_DESTRUCTIVE` | ✘ | ✔ | ✘ | detach a linked account |

The `DESTRUCTIVE_*` and `SERVER_DESTRUCTIVE` tools (deletions, bans, reports, detaching an account) are gated by
`DestructiveGuard`: off by default, per-user opt-in at `/my/settings`, its own
daily quota, and an audit row for each attempt readable at `/my/audit`.
`CONFIRMED_WRITE_*` tools also carry `destructiveHint: true`, because the old
value is gone after the change, or what was sent cannot be taken back, and the
host should confirm first. They are not behind the opt-in: nothing is deleted.
`isGuardedDestructive()` in `src/tools/helpers.ts` draws that line.

`src/__tests__/tool-annotation-contract.test.ts` pins the class of every tool
and fails when a new one is added without a decision.

### Admin auth

`/api/stats` accepts `Authorization: Bearer $ADMIN_TOKEN` only —
compared with `crypto.timingSafeEqual()`.
`/api/import-session` accepts the admin bearer only and imports for the
`userId` in the request body (until 2026-11 a user OAuth bearer was also
accepted, which let any token holder replace the session behind it). The
imported row is marked as having an unknown Telegram owner, so the next QR
login verifies it. When `ADMIN_TOKEN` is unset, both endpoints answer `401`.
Restrict admin endpoints
at the proxy layer (allow-list IPs, VPN, etc.) — bearer alone is not
sufficient exposure protection.

## Observability

Single logger (`src/logger.ts`) with two sinks:

1. `console.*` - on unless `MCP_TELEGRAM_TELEMETRY=off`, captured by
   `docker logs` / journald.
2. OTLP HTTP exporter - only when `MCP_TELEGRAM_TELEMETRY=on` (the default is
   `local-only`) and `SIGNOZ_ENDPOINT` is set. Batches and
   ships structured logs out-of-band.

User IDs in logs are gated by `LOG_USER_IDS`; when `false`, every
appearance is replaced by `u:` + the first 10 hex chars of
`HMAC-SHA256(LOG_HASH_SALT, userId)` via `logUser()`.

The rate-limiter installer (`installRateLimiterEventListener()`) hooks
`console.error` once at startup and forwards
`[rate-limiter] event {…}` lines emitted by `@overpod/mcp-telegram`
into structured `logger.warn` calls. The original `console.error` is
always called too — composition with other interceptors is preserved.

Telegram limits `@username` lookups per account and day. Each one is logged as
`telegram.username_lookup` with `outcome`: `telegram` (asked), `remembered` (known from the last
24 hours, reading only), `chats` (found in the account's own list during a pause) or `paused`. The
username itself is never logged.

## External dependencies

- **Telegram DCs** — required, this is what the service exists to
  reach.
- **OTLP collector (SigNoz)** — optional. No-op when unset.
- **OAuth identity provider** — none. The cloud is its own OAuth
  authorization server.

## Code map

```
src/
  server.tsx              app bootstrap, route wiring
  config.ts               single source of truth for env
  logger.ts               console + OTLP, logUser() helper
  session-manager.ts      Map<userId, TelegramService>
  oauth.ts                OAuth provider core (8414/7591/7636/7009)
  client-metadata.ts      client_id as a URL: fetch, check and cache the document
  routes/oauth.tsx        OAuth HTTP routes + 9728 well-known
  cookie-handler.ts       tg_sid browser session cookie + QR handoff decision
  qr-login.ts             SSE handler for QR auth
  rate-limit.ts           per-IP token-bucket middleware
  rate-limiter-events*.ts forward upstream stderr events to logger
  usage.ts                quota + retention purge
  mcp-handler.ts          MCP request dispatch, tool filter
  tools.ts                tool whitelist (cloud subset of upstream)
  icon.ts                 inline SVG icon served at /icon.svg
  styles.ts               shared design tokens for landing pages
  auth/admin.ts           bearer-token check for /api/*
  middleware/access-log.ts HTTP request log
  pages/                  Hono JSX components (landing, privacy, ...)
  routes/                 Hono route modules (admin, mcp, …)
```
