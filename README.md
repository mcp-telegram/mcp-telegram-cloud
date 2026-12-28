# MCP Telegram Cloud

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Hosted](https://img.shields.io/badge/hosted-mcp--telegram.com-2AABEE)](https://mcp-telegram.com)

**Chatroost** is a free, open-source Telegram MCP server for ChatGPT and Claude.
Search your existing Telegram messages, check which deadline you confirmed,
or draft a reply. Connect your personal account by QR code without creating a bot.

**[Install Chatroost in ChatGPT](https://chatgpt.com/plugins/plugin_asdk_app_6ac8a2e1dc6c8191b02371ae59537f48)** · [ChatGPT guide](https://mcp-telegram.com/docs/quickstart/chatgpt?utm_source=github&utm_medium=readme&utm_campaign=find_deadline&utm_content=cloud_chatgpt) · [Claude setup](https://mcp-telegram.com/docs/quickstart/claude?utm_source=github&utm_medium=readme&utm_campaign=find_deadline&utm_content=cloud_claude) · [Manual setup on Windows](https://www.youtube.com/watch?v=IAyP2NJ9Jp8&t=183s)

For your own deployment, [self-host this multi-user server](#quick-start-self-hosted)
or [run the single-user CLI locally](https://github.com/mcp-telegram/mcp-telegram#quick-start).

## What it does

- Exposes a Telegram account to an MCP-aware client (Claude.ai, ChatGPT
  Apps, custom MCP hosts) over Streamable HTTP.
- Read, write and destructive tools. Destructive ones (delete, ban,
  leave) are off by default and enabled per user at `/my/settings`;
  write actions are shown to the user for confirmation by the client.
- OAuth 2.0 with PKCE (RFC 8414 + 7636). Clients register dynamically
  (RFC 7591) or identify themselves with a client ID metadata document.
  QR login is embedded in the OAuth authorize page — connect once; the
  client keeps its token and refreshes it silently.

## Quick start (hosted)

1. In ChatGPT, open [Chatroost](https://chatgpt.com/plugins/plugin_asdk_app_6ac8a2e1dc6c8191b02371ae59537f48) and select **Install plugin** if shown.
   In Claude or a custom MCP client, add `https://mcp.mcp-telegram.com/mcp` with OAuth.
2. Review [how Chatroost accesses Telegram](https://mcp-telegram.com/docs/access-model). The connection can read and send messages across your account, even if your request mentions just one chat.
3. Select **Connect**. On your phone, open **Telegram → Settings → Devices → Link Desktop Device**
   and scan the QR code on the Chatroost sign-in page.
4. Select Chatroost in ChatGPT and ask “Check my Telegram connection without opening any chats.”

Try this with a project name from your own notes, or [browse 12 example prompts](https://mcp-telegram.com/examples).

> Search my Telegram Saved Messages for “Lighthouse”. Which deadline did I confirm?
> Quote the note and show its timestamp. List tentative dates separately. Don't send anything.

To disconnect, end the Chatroost session under **Telegram → Settings → Devices**.

## Quick start (self-hosted)

```bash
git clone https://github.com/mcp-telegram/mcp-telegram-cloud.git
cd mcp-telegram-cloud
cp .env.example .env
# fill in TELEGRAM_API_ID + TELEGRAM_API_HASH (from https://my.telegram.org/apps)
# and ISSUER (your public HTTPS URL). ADMIN_TOKEN is optional but
# recommended — without it admin-only operations on /api/* (stats,
# operator-side session import) return 401.
docker compose -f docker-compose.example.yml up -d --build
```

The example compose file binds to `127.0.0.1:3000` and **does not include
TLS termination**. OAuth clients require HTTPS, so put a reverse proxy
in front (Traefik, nginx + certbot, Caddy, managed LB). See
[`docs/self-hosting.md`](./docs/self-hosting.md) for the threat model,
hardening checklist, and incident response.

> ⚠️ The session database stores live MTProto session strings. Set
> `SESSION_ENCRYPTION_KEY` (32 bytes, hex or base64) to encrypt them at
> rest with AES-256-GCM; without it they are stored in plaintext. The
> hosted service always sets it. Read [`docs/self-hosting.md`](./docs/self-hosting.md)
> §Threat model before running this in production.

## MCP tools exposed

The hosted service exposes almost the whole upstream catalogue (about 175
tools; `bun check-parity` lists the exact set), in four tiers:

- **Read** (`readOnlyHint: true`): chats, messages, search, topics,
  members, profiles, contacts, reactions, stories, stats, stickers, media
  previews. Run without a confirmation in clients that honour hints.
- **Write**: media download, send, forward, react, polls, pin, drafts, group and profile
  edits, media uploads (see below). Clients show the outgoing action for
  confirmation.
- **Hard to undo** (`destructiveHint: true`, not gated): editing a sent
  message, group info, a folder or business hours. Clients ask for a
  confirmation; the tools work without the opt-in below.
- **Destructive** (`destructiveHint: true`, e.g.
  `telegram-delete-message`, `telegram-ban-user`, `telegram-leave-group`):
  **off by default**. Each user turns them on at
  [`/my/settings`](https://mcp.mcp-telegram.com/my/settings) (sign in with
  a QR scan) and sees their history at `/my/audit`; a separate daily limit
  applies.

Four upstream tools are never exposed. `telegram-login`, `telegram-logout` and
`telegram-terminate-session` conflict with the OAuth/QR session model, and
`telegram-export-chat` writes to the disk of the server it runs on. Stars tools
are opt-in for self-hosters (`MCP_TELEGRAM_ENABLE_STARS=1`).

## Downloading a voice note or file

Call `telegram-download-media` with `chatId`, `messageId`, and `file: true`.
The result is a ticket, not the bytes: `downloadId`, names, size, an
owner-authenticated `url`, and a `oneTimeUrl` that works once without sign-in
for up to 5 minutes (the ticket itself lives 15 minutes). The server reads the file
from Telegram while it is being downloaded and keeps no copy, so files up to
Telegram's own limit work. Agents can also pull 64 KiB chunks through the same
MCP tool with `downloadId` and `offset`, without extracting an OAuth token.
See [the full flow, recovery cases and security model](docs/downloads.md).

## Sending a local file

The media tools (`telegram-send-file`, `telegram-send-album`,
`telegram-send-voice`, `telegram-send-video-note`, `telegram-send-story`,
`telegram-set-profile-photo`) never take a filesystem path: the server runs
somewhere else, and MCP has no way to carry bytes in a tool call that would
not first drag them through the model's context. They take a `source` that is
either an `uploadId` or a public `https://` URL.

The simplest path for an agent is `telegram-create-upload-link`: give it the
file name and exact size (optionally its SHA-256), and it returns an `uploadId`
and a one-time URL. `curl -T ./file '<url>'` within 5 minutes, then pass the
`uploadId` to a send tool. No token is needed, files can be up to 2000 MiB,
and the server streams the bytes into Telegram without storing them.

Bytes can also travel over plain HTTP to `POST /my/upload`, which accepts
**the same OAuth access token your client uses for `/mcp`**:

```sh
# 1. upload the bytes -> uploadId (valid ~15 min, single use, bound to you)
curl -s --http1.1 -X POST https://mcp.mcp-telegram.com/my/upload \
  -H "authorization: Bearer $TOKEN" \
  -F "file=@./screenshot.png;type=image/png"
# {"id":"upl_…","expiresAt":"…","size":12345,"mime":"image/png"}

# 2. hand that id to a tool
#    telegram-send-file { chatId: "me",
#                         source: { kind: "upload", uploadId: "upl_…" },
#                         caption: "…" }
```

`$TOKEN` is the access token your MCP client obtained during the OAuth flow;
where it is stored depends on the client (credential store, config file,
keychain). Any token that can call `/mcp` can call `/my/upload` — there is no
separate grant to request.

Notes:

- The `uploadId` is bound to the token's account, single-use, and expires
  (`UPLOAD_TTL_SECONDS`, 15 min by default). Upload immediately before the
  tool call, not in advance.
- The **filename you upload with is what the recipient sees**, and it also
  decides the MIME type Telegram reports, so send `report.md`, not `blob`. The
  name is sanitized server-side (leaf name only, control/bidi characters
  stripped, 255-byte cap); if nothing usable survives, the document is sent
  unnamed rather than under a guessed name. For the `https://` URL source the
  name comes from the last path segment of the URL.
- `/my/upload` caps a file at 50 MB by default, refuses a new upload when 20
  are already pending for the account, and is rate-limited per token (see
  [configuration](docs/configuration.md)). Larger files go through the upload
  link. Neither path writes the file to the server's disk.
- Clients that cannot make arbitrary HTTP requests (no shell, no fetch tool)
  cannot use this path. For them the only option is a public `https://` URL,
  which the server fetches behind an SSRF guard.
- Browser uploads at `/my/uploads` still work exactly as before and remain
  CSRF-protected; the token path is for programmatic clients.

## Architecture

- **Transport**: Streamable HTTP (`/mcp`)
- **Auth**: OAuth 2.0 (RFC 8414 + 7591 + 7636/PKCE S256)
- **Login**: QR via MTProto, embedded in OAuth authorize page
- **Storage**: SQLite (sessions, OAuth tokens, usage log)
- **Telegram client**: [`@overpod/mcp-telegram`](https://github.com/mcp-telegram/mcp-telegram)
  in the same process: one client per connected Telegram account, kept in a
  session pool
- **Pages**: React SSR for OAuth and account pages (`app/`), with Hono JSX
  fallbacks; the public website is a separate Next.js app (`web/`)
- **Observability**: structured logs to OTLP HTTP (SigNoz, Grafana
  Cloud, etc.), or stderr if `SIGNOZ_ENDPOINT` is empty
- **Deploy**: Docker. Production runs Docker Swarm + Traefik.

See [`docs/architecture.md`](./docs/architecture.md) for the component
map, request lifecycles, and storage layout.

## Configuration

All runtime config is environment variables. Required:
`TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `ISSUER`. `ADMIN_TOKEN` is
recommended — admin-only operations on `/api/*` (stats, operator-side
session import) return `401` without it.

Full reference with required-vs-optional flags and change-impact
warnings: [`docs/configuration.md`](./docs/configuration.md).

## Changes

User-visible changes to the hosted service — including the ones that alter how
often your AI client asks for confirmation, and which actions now need an
opt-in — are in [`CHANGELOG.md`](./CHANGELOG.md).

## Development

```bash
bun install
cp .env.example .env
bun run dev       # bun --hot
bun run test      # unit tests (bun test)
bun run typecheck # tsc --noEmit
bun run lint      # biome
bun run app:build # React pages for OAuth and /my/*
bun run web:build # public website (Next.js)
```

The pre-commit hook (`husky` + `biome check --staged`) runs Biome on
staged files and `gitleaks protect --staged` if Gitleaks is installed locally
(`brew install gitleaks`). The same scan plus TruffleHog runs in CI on
every PR.

## Contributing

PRs welcome. Please read [`CONTRIBUTING.md`](./CONTRIBUTING.md) first —
it covers the cloud-vs-upstream scope split, dev setup, and the
"won't merge" list. By contributing you agree to the
[Code of Conduct](./CODE_OF_CONDUCT.md). See [`ROADMAP.md`](./ROADMAP.md)
for what's planned, what's deferred, and what's explicitly out of scope.

Tool-level features (new `telegram-*` MCP tools, MTProto coverage)
belong in the upstream
[`mcp-telegram`](https://github.com/mcp-telegram/mcp-telegram) repo.
This repo handles hosting concerns: OAuth, multi-user session storage,
rate limiting, landing pages, ops.

## Maintenance

Maintained by **one person** in spare time. Expected response time on
issues and PRs: ~2-3 days. No SLA, no paid support tier — but the
hosted service is best-effort kept up.

Release notes are in [`CHANGELOG.md`](./CHANGELOG.md) and
[GitHub Releases](https://github.com/mcp-telegram/mcp-telegram-cloud/releases).

## Security

Vulnerability disclosure: see [`SECURITY.md`](./SECURITY.md). Please
**do not** open public issues for security problems.

## License

[MIT](./LICENSE) © overpod, 2025-2026.
