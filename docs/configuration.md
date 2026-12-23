# Configuration Reference

All configuration is via environment variables, most of them read through
[`src/config.ts`](../src/config.ts). There is no runtime reload: to change a
value, set the env and restart.

This document covers **what each variable does and how to choose a value**.
For a copy-pasteable starter, see [`.env.example`](../.env.example).

For the deployment-side hardening checklist (TLS, backups, filesystem
permissions), see [`docs/self-hosting.md`](./self-hosting.md).

## Quick reference

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `TELEGRAM_API_ID` | ✅ | — | MTProto numeric ID from my.telegram.org |
| `TELEGRAM_API_HASH` | ✅ | — | MTProto hex hash |
| `ISSUER` | ✅ | — | Public origin (no trailing slash) |
| `ADMIN_TOKEN` | ⚠️ | empty | Bearer for `/api/*`. Empty → admin endpoints return 401 |
| `PORT` | | `3000` | HTTP listen port |
| `BRAND_NAME` | | `Chatroost` | Display name on pages and in Telegram's device list |
| `CONTACT_EMAIL` | | empty | Shown on landing/privacy/terms |
| `CONTACT_TELEGRAM` | | empty | Same, Telegram handle (no `@`) |
| `SOURCE_REPO_URL` | | upstream cloud repo | Used in landing/privacy/terms "Open source" links |
| `ISSUES_URL` | | `${SOURCE_REPO_URL}/issues` | Used in privacy/terms "Contact" link |
| `ISSUES_LABEL` | | `GitHub Issues` | Visible text for the issues link |
| `OPENAI_APPS_CHALLENGE` | | empty | ChatGPT Apps Directory challenge token |
| `MCP_TELEGRAM_TELEMETRY` | | `local-only` | Master kill-switch: `local-only` (default, zero outbound) / `on` / `off` |
| `SIGNOZ_ENDPOINT` | | empty | OTLP HTTP endpoint for remote logs + metrics |
| `SIGNOZ_AUTH` | | empty | Optional HTTP Basic auth for OTLP endpoint, format `user:password`. Empty = no Authorization header |
| `LOG_SERVICE_NAME` | | `mcp-telegram-cloud` | Service name in OTLP attributes and `name` in MCP server metadata |
| `LOG_USER_IDS` | | `false` | Default hashes user IDs in logs; set `true` only for local debugging |
| `LOG_HASH_SALT` | recommended | built-in value | Key for hashing user IDs in logs. Set your own while `LOG_USER_IDS=false` (the default); otherwise the server starts with a warning |
| `DATABASE_PATH` | | `./data/cloud.db` | SQLite file path |
| `SESSION_ENCRYPTION_KEY` | recommended | empty | Encrypts stored Telegram sessions (AES-256-GCM): 32 bytes as 64 hex characters or 44-character base64. Empty = sessions are stored in plain text. See [`docs/self-hosting.md`](./self-hosting.md) |
| `USAGE_LOG_RETENTION_DAYS` | | `90` | Daily purge of `usage_log`. `0` = keep forever |
| `FREE_TIER_LIMIT` | | `100` | Per-user daily tool-call quota. `0` = unlimited |
| `DESTRUCTIVE_DAILY_LIMIT` | | `20` | Per-user daily quota of successful destructive calls, separate from `FREE_TIER_LIMIT`. `0` = unlimited |
| `DESTRUCTIVE_AUDIT_RETENTION_DAYS` | | `90` | How long `/my/audit` history is kept. `0` = keep forever |
| `HEAVY_CALL_LIMIT` | | `200` | Listing tools (`read-messages`, `search-messages`, `list-chats`, `get-contacts`, `get-chat-members` and similar) with a larger `limit` run one at a time per user; later ones wait. `0` disables |
| `HEAVY_CALL_WAIT_MS` | | `120000` | How long such a call waits for the user's previous one before it is refused without reaching Telegram. A listing that never finishes gives up its turn after twice `TOOL_TIMEOUT_MS` (10 minutes when that is `0`) |
| `MESSAGES_PER_CALL_MAX` | | `500` | Most messages one call of `read-messages`, `search-messages`, `search-global`, `read-topic-messages` or `get-replies` returns. A larger `limit` is lowered, and when that cuts the list short the answer says how to get older ones. `0` removes the cap. `search-global` lists at most 100 matches of one second, whatever the cap |
| `MCP_RATE_LIMIT` | | `240` | HTTP requests per issued Bearer token (IP otherwise) per window on `/mcp`. `0` disables |
| `MCP_RATE_WINDOW_MS` | | `60000` | Window duration in milliseconds |
| `OAUTH_RATE_LIMIT` | | `30` | Requests per IP per window on `/oauth/*`. `0` disables |
| `OAUTH_RATE_WINDOW_MS` | | `60000` | Window duration in milliseconds |
| `UPLOAD_RATE_LIMIT` | | `20` | Uploads per issued Bearer token (IP otherwise) per window on `/my/upload`. `0` disables |
| `UPLOAD_RATE_WINDOW_MS` | | `60000` | Window duration in milliseconds |
| `QR_LOGIN_RATE_LIMIT` | | `20` | QR sign-ins per IP per window on `/login/qr` and `/oauth/authorize/qr`. `0` disables |
| `QR_LOGIN_RATE_WINDOW_MS` | | `600000` | Window duration in milliseconds |
| `QR_LOGIN_MAX_CONCURRENT` | | `50` | QR sign-ins running at once across all IPs. `0` disables |
| `TRANSFER_LINK_RATE_LIMIT` | | `60` | Requests per IP per window on the one-time `/d/<token>` and `/u/<token>` links. `0` disables |
| `TRANSFER_LINK_RATE_WINDOW_MS` | | `60000` | Window duration in milliseconds |
| `REVIEW_RATE_LIMIT` | | `10` | Review code and review link attempts per IP per window. `0` disables |
| `REVIEW_RATE_WINDOW_MS` | | `900000` | Window duration in milliseconds |
| `UPLOAD_FILE_MAX_BYTES` | | `52428800` | Per-file cap for `/my/upload` (50 MB) |
| `UPLOAD_TTL_SECONDS` | | `900` | Lifetime of an unused `uploadId` |

Setting a `*_WINDOW_MS` variable to `0` turns its limit off as well.

### Optional tools

A tool group is registered only when its variable is exactly `1`. The
published Docker image sets the ones marked "on".

| Variable | Docker image | Tools |
| --- | --- | --- |
| `MCP_TELEGRAM_ENABLE_GROUP_CALLS` | on | Voice chat details and participants |
| `MCP_TELEGRAM_ENABLE_QUICK_REPLIES` | on | Quick reply shortcuts and their messages |
| `MCP_TELEGRAM_ENABLE_CONTACT_EDITS` | on | Add, rename and delete contacts |
| `MCP_TELEGRAM_ENABLE_PERSONAL_DATA` | off | Tools that handle phone numbers, birth dates or a precise location |
| `MCP_TELEGRAM_ENABLE_STARS` | off | Telegram Stars balance, gifts and subscriptions |

### Telegram connection

| Variable | Default | Purpose |
| --- | --- | --- |
| `TELEGRAM_PROXY_IP`, `TELEGRAM_PROXY_PORT` | empty | Connect through a proxy; both are needed |
| `TELEGRAM_PROXY_SECRET` | empty | MTProxy secret. Set = MTProxy, empty = SOCKS |
| `TELEGRAM_PROXY_SOCKS_TYPE` | `5` | SOCKS version, `4` or `5` |
| `TELEGRAM_PROXY_USERNAME`, `TELEGRAM_PROXY_PASSWORD` | empty | SOCKS credentials |
| `TELEGRAM_USE_WSS` | `false` | `true` connects over WebSocket instead of TCP (both use port 443). A proxy takes precedence |
| `TELEGRAM_LOG_LEVEL` | `error` | Log level of the Telegram client: `none`, `error`, `warn`, `info` or `debug` |
| `TELEGRAM_CONNECT_TIMEOUT_MS` | `15000` | Deadline for connecting an account. `0` disables |
| `TELEGRAM_SYSTEM_VERSION` | library default | System version shown in Telegram's device list |

Do not set `TELEGRAM_SESSION_PATH` here. It belongs to the single-user
`@overpod/mcp-telegram` package and points at one session file, while this
server keeps every user's session in the database.

### Advanced

Defaults suit most installations.

| Variable | Default | Purpose |
| --- | --- | --- |
| `TOOL_TIMEOUT_MS` | `180000` | Deadline for the work of one tool, not counting the wait of large listings (`HEAVY_CALL_WAIT_MS`) and the connection check. The Telegram request itself is not cancelled. `0` disables |
| `TOOL_TIMEOUT_SLOW_MS` | `900000` | The same for uploads, downloads and transcription. Sending a file also has its own limit: this value minus one minute, but at least one minute, so `0` leaves only one minute for it |
| `MCP_IDLE_REAP_MS` | `600000` | Close MCP sessions idle for this long. `0` disables |
| `MCP_IDLE_REAP_INTERVAL_MS` | `60000` | How often idle sessions are looked for. `0` turns the cleanup off |
| `MCP_DRAIN_HEALTH_DELAY_MS` | `10000` | On shutdown: pause after `/health` starts failing, so the proxy stops sending traffic |
| `MCP_DRAIN_TIMEOUT_MS` | `60000` | On shutdown: how long to wait for calls still running |
| `MCP_DRAIN_POLL_MS` | `500` | On shutdown: how often running calls are counted |
| `REGISTER_RATE_LIMIT` | `5` | OAuth client registrations per IP per window, restored clients included. `0` disables |
| `REGISTER_RATE_WINDOW_MS` | `3600000` | Window duration in milliseconds |
| `MAX_OAUTH_CLIENTS` | `5000` | Ceiling on registered clients that never received a token and have no pending authorization code. `0` disables |
| `UNUSED_CLIENT_TTL_DAYS` | `30` | Clients that never authorized may be deleted this many days after registration. `0` turns off all client cleanup, including the next row |
| `AUTHORIZED_CLIENT_TTL_DAYS` | `365` | Clients that did authorize may be deleted this many days after their last token was issued, if they have no tokens or codes left and are older than `UNUSED_CLIENT_TTL_DAYS`. `0` keeps them |
| `CLIENT_RECOVERY_DELAY_MS` | `600000` | `/oauth/authorize` restores a lost client only this long after start. A value above any uptime turns recovery off |
| `CIMD_ADVERTISED` | `false` | `true` announces in the OAuth metadata that a `client_id` may be the URL of a metadata document. Such ids are accepted either way |
| `CLIENT_DOCUMENT_RATE_LIMIT` | `20` | Metadata documents fetched for one IP per window; documents in memory do not count. `0` disables |
| `CLIENT_DOCUMENT_RATE_WINDOW_MS` | `600000` | Window duration in milliseconds |
| `MAX_JSON_BODY_BYTES` | `1048576` | Largest request body on `/oauth/*` and `/mcp`, in bytes. Values above 4 MiB have no effect: a server-wide limit applies first |

## Required core

### `TELEGRAM_API_ID` / `TELEGRAM_API_HASH`

Obtained from <https://my.telegram.org/apps>. **MTProto credentials**, not
Bot API. One pair is shared across all users — they only authenticate the
client implementation, not individual accounts.

If invalid, `@overpod/mcp-telegram` will fail at first connection attempt
with `AUTH_KEY_UNREGISTERED`.

### `ISSUER`

Public origin — scheme + host, **no trailing slash**, **no path**.
Examples:

- `https://mcp-telegram.com` ✅
- `https://your-domain.example.com` ✅
- `https://example.com/mcp` ❌ (path not supported)
- `https://example.com/` ❌ (trailing slash — would break OAuth metadata)

**Used for:**

- OAuth issuer in `/.well-known/oauth-authorization-server`
- Redirect URIs allowed during OAuth flow
- Canonical URLs in landing/privacy/terms (SEO `<link rel="canonical">`)
- MCP server icon URL

**Changing `ISSUER` after launch invalidates:**

- All issued OAuth access + refresh tokens
- All registered OAuth clients (RFC 7591 dynamic registration)
- Every connected Claude.ai / ChatGPT user has to reconnect

Pick once.

### `ADMIN_TOKEN` (recommended)

Bearer token for the admin endpoints — `/api/stats` and
`/api/import-session`. Used with `Authorization: Bearer <token>`.

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

When unset/empty, the admin endpoints return `401`. They are gated by
`isAdminAuthorized()` which uses `crypto.timingSafeEqual()`.

> Even with the timing-safe compare, do not expose `/api/*` to the open
> internet. Restrict at the proxy layer (allow-list LAN, VPN, or your
> office IP).

## Server

### `PORT`

Plain integer. The container listens on this port internally; map it from
your reverse proxy. Default `3000`.

### `BRAND_NAME`

Plain string shown on the server's pages, in `<title>`, and as the device
name in Telegram's list of active sessions. Default `Chatroost`. Override for
forks (`MyTeam Telegram Connector`).

## Public-facing contact

### `CONTACT_EMAIL`, `CONTACT_TELEGRAM`

Optional. When set, render in the landing footer, privacy policy, and
terms-of-service pages. When empty, the contact blocks are simply not
rendered — the page is still valid, but users have no way to reach you.

`CONTACT_TELEGRAM` should be the handle without `@` — it is normalised
once at load.

For self-hosters: at minimum set one. Even an internal contact (`#ops` in
Slack) is better than nothing for users who hit a bug.

### `SOURCE_REPO_URL`, `ISSUES_URL`, `ISSUES_LABEL`

Public links rendered on the landing page, privacy, and terms.

| Variable | Default | Notes |
| --- | --- | --- |
| `SOURCE_REPO_URL` | `https://github.com/mcp-telegram/mcp-telegram-cloud` | Where users go to read the source. Override if you maintain a fork. Trailing slashes are normalised. |
| `ISSUES_URL` | `${SOURCE_REPO_URL}/issues` | Where users file bugs. Override for GitLab, Jira, mailto:, or a status page. |
| `ISSUES_LABEL` | `GitHub Issues` | Visible link text. Change in lockstep with `ISSUES_URL` so non-GitHub trackers don't ship a misleading label. |

Both URL values pass through a strict `http(s)://` allowlist at startup —
anything else (`javascript:`, `data:`, `file:`, malformed strings) makes
the process refuse to boot. This is deliberate: the URLs are rendered as
anchor `href` on public pages, so a misconfigured operator setting
`javascript:alert(1)` would otherwise create an XSS sink for every
visitor.

## Observability

### `MCP_TELEGRAM_TELEMETRY`

Master kill-switch for outbound observability data. Three modes:

- `local-only` *(default)* — SQLite usage_log, console logs, in-memory
  ring buffer (errors), and in-process counters/histograms/gauges all
  populate. **Zero outbound** to SigNoz. The `/api/observability` admin
  page shows everything live.
- `on` — same as `local-only`, plus OTLP HTTP push of logs **and metrics**
  to `SIGNOZ_ENDPOINT` (no-op if endpoint unset).
- `off` — silent: no console, no OTLP, no ring buffer. SQLite usage_log
  still records (used for fair-use limits).

Defaults are privacy-first by design — operators who run their own SigNoz
explicitly opt in via `MCP_TELEGRAM_TELEMETRY=on`.

### `SIGNOZ_ENDPOINT`

OTLP HTTP endpoint, **no trailing slash**. Example:
`https://your-signoz.example.com:4318`. The same endpoint receives both
`/v1/logs` and `/v1/metrics` (logs flushed every 5s, metrics every 15s).

When empty (or `MCP_TELEGRAM_TELEMETRY` is not `on`), the OTLP exporter is
a no-op — `console.log/info/warn/error` output still appears in container
stdout for `docker logs` / journald. Set this only if you want structured
aggregation across replicas, alert rules, or a dashboard.

### `SIGNOZ_AUTH`

Optional HTTP Basic auth credentials for the OTLP ingest endpoint. Format:
`"user:password"` (single string, colon-separated). When set, the exporter
adds `Authorization: Basic <base64(user:password)>` to every OTLP POST.
Empty = no Authorization header sent (backward-compatible with
unauthenticated SigNoz instances).

Use this when SigNoz is exposed publicly behind a reverse proxy (Traefik /
nginx) that enforces Basic auth on the ingest path. The credentials never
leave the OTLP HTTP request — they aren't logged, persisted, or echoed.

### Metrics surfaced

Every metric is gated by `MCP_TELEGRAM_TELEMETRY` and exported to SigNoz
with `service.name=$LOG_SERVICE_NAME`:

| Metric | Type | Labels | Notes |
| --- | --- | --- | --- |
| `http.requests` | counter | `route`, `method`, `status_class`, `client` | `route` is template-collapsed — `/my/uploads/<id>` → `/my/uploads/:id` |
| `http.duration` | histogram (ms) | `route`, `method`, `status_class` | Buckets `5/10/25/50/100/250/500/1000/2500/5000/10000` |
| `mcp.tool.calls` | counter | `tool`, `outcome` | `outcome` ∈ `{ok, error}` |
| `mcp.tool.duration` | histogram (ms) | `tool`, `outcome` | Buckets `50/100/250/500/1000/2500/5000/10000/30000` |
| `oauth.flow` | counter | `step`, `outcome` | `step` ∈ `{register, authorize, token, refresh, revoke}` |
| `rate_limit.hits` | counter | `tier`, `tool` | `tier` ∈ `{free, destructive}` |
| `mcp.sessions.active` | gauge | — | Live MTProto session count in pool |
| `uploads.pending.bytes` | gauge | — | Sum of unexpired pending upload bytes (all users) |
| `telemetry.export.errors` | counter | `signal`, `reason` | `signal` ∈ `{logs, metrics}`, `reason` ∈ `{auth_failed, server_error, client_error, network, unknown}`. Surfaces silent OTLP fetch failures in `/api/observability` so operators don't need to grep CI logs. |

### `LOG_SERVICE_NAME`

Service name attached as the `service.name` resource attribute in OTLP.
Default `mcp-telegram-cloud`. Override only if you run multiple instances
behind one SigNoz and need to distinguish them.

### `LOG_USER_IDS` / `LOG_HASH_SALT`

Telegram user IDs are short numeric values — direct logging makes them
trivially correlatable across log epochs.

- `LOG_USER_IDS=false` *(default)* — log only `u:` + the first 10 hex
  chars of `HMAC-SHA256(salt, userId)`. The cloud-public deployment uses
  this.
- `LOG_USER_IDS=true` — log raw numeric IDs. Acceptable only for
  short-lived local debugging; the daemon **logs a startup warning** when
  this is set in production.

When `LOG_USER_IDS=false` and `LOG_HASH_SALT` is empty (or set to the
sentinel default `mcp-telegram-default-salt-rotate-me`), the
hash provides no protection — anyone with the source can rebuild
the mapping. The application **logs a startup warning** in this case;
treat it as a configuration error.

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Rotating the salt breaks correlation across log epochs. Rotate during
incident response, not as routine.

## Storage

### `DATABASE_PATH`

SQLite file path. The directory must exist and be writable by the
container user. The published image runs as the non-root user `bun`
(UID and GID 1000), which needs read and write access to a mounted host
directory, for example `chown -R 1000:1000 <data dir>`. Defaults to `./data/cloud.db` — if you mount a host volume at
`/app/data`, the default path is correct.

The DB stores:

- Telegram session strings (encrypted when `SESSION_ENCRYPTION_KEY` is set, plaintext otherwise - see [self-hosting threat model](./self-hosting.md#threat-model--read-this-first))
- OAuth clients, access codes, tokens, refresh tokens
- Per-user usage counters

Single-writer (`bun:sqlite`). Not horizontally shardable.

### `USAGE_LOG_RETENTION_DAYS`

Daily background purge of rows older than this in `usage_log`. Default
`90` days. Set `0` to disable purge (rows accumulate forever — useful
for offline analytics, dangerous for live deploys).

## Rate limiting

### `FREE_TIER_LIMIT`

Per-user daily quota of MCP tool calls. Default `100`. Set `0` for
unlimited (recommended for self-hosted instances with a closed user
list).

When exceeded, the MCP response returns a structured error with a
self-host CTA pointing at `SOURCE_REPO_URL` — there is no paid tier;
unlimited usage means running the server yourself.

### `OAUTH_RATE_LIMIT` / `OAUTH_RATE_WINDOW_MS`

Per-IP token-bucket rate limit on `/oauth/*` (register, authorize, token,
revoke). Default `30 / 60_000` = 30 requests per 60 seconds per IP.

- Tighten for private deploys: `OAUTH_RATE_LIMIT=10`.
- Disable: `OAUTH_RATE_LIMIT=0` — only safe behind another rate limiter
  (Cloudflare, nginx, gateway).

The IP is detected from `X-Real-IP` then `X-Forwarded-For` last hop;
ensure your reverse proxy sets one of these.

### `UPLOAD_RATE_LIMIT` / `UPLOAD_RATE_WINDOW_MS`

Limit on `POST /my/upload`, keyed by the Bearer token when the server issued
it and by IP otherwise (a made-up token gets no bucket of its own, so random
tokens cannot dodge the limit). Default `20 / 60_000` = 20 uploads per minute.
`/mcp` uses the same rule with `MCP_RATE_LIMIT`.

The pending limit below caps how many uploads wait at once, not how much
traffic the endpoint will accept: consuming an `uploadId` frees its slot
immediately, so without a rate limit a scripted client could stream
`UPLOAD_FILE_MAX_BYTES` into Telegram in a loop indefinitely. The dashboard never
reaches this limit (a person picks files one at a time); it exists because
the endpoint also accepts OAuth tokens from MCP clients.

### `UPLOAD_FILE_MAX_BYTES` / `UPLOAD_TTL_SECONDS`

Per-file cap for `/my/upload` (default 50 MB) and how long an unused
`uploadId` survives (default 900 s). Apply identically to browser and token
uploads. Since v2.67.0 the bytes stream into Telegram and are not written to
disk. When 20 uploads (including unused upload links) are already pending
for an account, `/my/upload` returns `429` and new upload links are refused.
The check runs when an upload starts, so parallel uploads can exceed it;
the extra uploads stay pending until they are used or expire. The uploads
page shows this count. `UPLOAD_QUOTA_BYTES` was removed: with nothing stored
on the server, a byte quota protected nothing.

A body larger than `UPLOAD_FILE_MAX_BYTES` plus 1 MiB of multipart slack is
rejected with `413` before the multipart parser runs; a file within that slack
but over the cap is rejected with `413` after parsing. One-time upload links
from `telegram-create-upload-link` are not
bound by `UPLOAD_FILE_MAX_BYTES`: they accept up to 2000 MiB, Telegram's
upload limit for a regular account.

### `QR_LOGIN_RATE_LIMIT` / `QR_LOGIN_RATE_WINDOW_MS` / `QR_LOGIN_MAX_CONCURRENT`

Every QR sign-in (`/login/qr`, `/oauth/authorize/qr`) opens an MTProto
connection under the shared `TELEGRAM_API_ID` and holds it for minutes, so an
unlimited flood could get the API ID throttled by Telegram for every user.
Per IP: default `20 / 600_000` = 20 sign-ins per 10 minutes. Across all IPs at
most `QR_LOGIN_MAX_CONCURRENT` (default 50) run at once; the next one is told
to retry in a minute.

### `REVIEW_RATE_LIMIT` / `REVIEW_RATE_WINDOW_MS`

Per-IP limit on `/review`, the endpoint that redeems a review-access link.
Default `10 / 900_000` = 10 requests per 15 minutes per IP.

Deliberately much stricter than the OAuth limiter: a genuine visitor opens
such a link once or twice, so anything beyond that is a probe. The token
itself is 192 bits, so this is not what stops a guess — it stops the log
volume and database reads a scripted probe would otherwise generate against a
public endpoint in an open-source server.

## Review access links (optional)

A review link lets someone reach a **prepared demo account** without Telegram's
device-link QR code — built for directory reviewers, who have no phone signed
into the account and whose submission rules forbid requiring one.

The token is the credential: anyone holding the link gets that account's full
MCP access until it expires or is revoked. Point it at a throwaway account and
nothing else.

```sh
# issue (admin only) — returns the URL
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"userId":"demo_account","note":"directory review","ttlDays":365}' \
  https://<host>/api/review-token

# list state (ids, uses, expiry — never the token)
curl -H "Authorization: Bearer $ADMIN_TOKEN" https://<host>/api/review-tokens

# revoke by id from the listing, or by the token itself
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"id":1}' https://<host>/api/review-token/revoke
```

Only a SHA-256 hash is stored, so a leaked database or backup cannot be
replayed. Opening the link starts the same `tg_sid` browser session a QR scan
starts, valid for a year, and the ordinary OAuth flow takes over from there —
no separate authentication path exists. Access is granted to that **browser**:
a private window or a different browser will show the QR page instead.

Without `ADMIN_TOKEN` set, links cannot be issued at all.

## ChatGPT Apps Directory (optional)

### `OPENAI_APPS_CHALLENGE`

Domain verification token returned at
`/.well-known/openai-apps-challenge`. Obtained when registering the
service in the ChatGPT Apps Directory submission flow.

When empty, the endpoint returns `404` silently. Self-hosters not
submitting to the directory should leave it empty.

## Deprecated / removed

`UPLOAD_QUOTA_BYTES` was removed and is safe to delete from old stack files.
