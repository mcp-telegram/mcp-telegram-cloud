# Roadmap

Public roadmap for `mcp-telegram-cloud`. This is a **living document** — items move,
priorities shift, dates are not promises. Maintained by one person in spare time
(see [README §Maintenance](README.md#maintenance)).

**Last updated:** 2026-12-24
**Current version:** 2.74.4 (server) / 2.74.0 (website) / [`@overpod/mcp-telegram` 1.54.1](https://github.com/mcp-telegram/mcp-telegram) (upstream)

> **Planned work and its status now live on the public
> [roadmap board](https://github.com/orgs/mcp-telegram/projects/1)** (horizons
> Now / Next / Later, epics as parent issues). This file keeps the goal, what we
> deliberately do not plan, and a history of shipped highlights. The "Now",
> "Next" and "Later" sections below were last reviewed on 2026-10-27 and are kept for context; where
> they differ from the board, the board wins.

---

## Goal

**Full 1:1 parity with upstream `@overpod/mcp-telegram` — achieved.**

As of v2.70.8 the cloud whitelist covers **181 of 185 upstream tools** -
**100% of what is achievable on a shared HTTP server**. The remaining 4 are
permanently `EXPLICIT_EXCLUDED`: 3 auth-lifecycle tools that conflict with cloud's
OAuth/QR flow (`telegram-login`, `telegram-logout`, `telegram-terminate-session`)
and `telegram-export-chat`, which writes to the disk of the server it runs on.
The whitelist also adds **6 cloud-only tools** that have no upstream
equivalent (`telegram-accounts-{list,current,switch,add,remove}` and
`telegram-create-upload-link`), so `bun check-parity` reports
`upstream=185 whitelist=187 excluded=4 pending=0`.
Parity was first reached in v2.15.0 (178 of 181 at the time), when the
Phase X filesystem-upload path shipped: 6 FS-bound media tools
(`telegram-send-file`/`-voice`/`-video-note`/`-album`/`-story` + `telegram-set-profile-photo`)
take files uploaded to `/my/upload` (browser session or Bearer token), sent to a
one-time `/u/:token` link from `telegram-create-upload-link`, or fetched from an
SSRF-protected https:// URL; no filesystem path crosses the LLM tool boundary.

Destructive tools (`delete-message`, `clear-drafts` etc.) shipped in v2.14.0
behind a per-user opt-in toggle (server-default OFF) at `/my/settings`, with an
`/my/audit` history view and a separate `DESTRUCTIVE_DAILY_LIMIT` quota
independent of `FREE_TIER_LIMIT`. Since v2.55.0 the toggle also covers
`kick-user` and `ban-user`.
Stars parity is complete in opt-in form (`MCP_TELEGRAM_ENABLE_STARS=1`).
Tracked in [`scripts/parity-baseline.json`](scripts/parity-baseline.json) —
`pending` is now `[]` — and gated in CI by `bun check-parity`.

## Now (in flight)

Things actively being worked on or about to ship.

- Nothing actively in flight. Parity is closed, observability is shipped,
  and remaining work is signal-driven (see **Next** / **Later** below).
  The observability arc closed in v2.32.1 (counter-based SigNoz alerts) —
  alert delivery is via email; the earlier Telegram bridge-bot was removed
  in v2.33.0.

## Next (planned, not started)

Ordered by current intent. Subject to change as decisions are locked.

- ~~**Per-user burst rate limit** (Layer 3) —
  trigger: ≥10 daily active users sustained 7 days.~~ Shipped in v2.43.0 as
  the per-token `/mcp` throttle (`MCP_RATE_LIMIT`, default 240 req/min);
  noted 2026-10-27. Layer 1 (per-IP HTTP rate-limit on `/oauth/*`) and
  Layer 2 (per-user daily quota via `FREE_TIER_LIMIT`, default 100
  calls/day for self-hosters) are live too; Layer 5 (per-method soft
  limits) only if real flood statistics demand it.

## Later (likely, no commitment)

Direction is set, but timing depends on usage signals or external events.

- ~~**`MCP_TELEGRAM_ENABLE_STARS=0` in default cloud image**.~~ Already the
  case: Stars tools register only when the env flag is set, and the hosted
  service does not set it (noted 2026-10-27). Stars remains opt-in for
  self-hosters.
- **Proxy pool** — currently single-IP. Activation is investigation-led,
  not automatic.
  Signals to investigate: SigNoz alerts A1 (`flood_wait > 10/hour`) or A2
  (`> 50/hour`), or repeated user reports of unexplained session drops.
  ~~10+ DAU sustained 7 consecutive days~~ — long passed (2026-10-27), so
  the alerts decide. `AUTH_KEY_DUPLICATED` is treated
  first as a client-lifecycle bug (one key opened twice), not as a proxy-pool trigger.
  Shortlisted infrastructure: datacenter VPS pool (~$20-40/mo, 5 IPs across
  3 regions) → residential proxies (~$50-200/mo) only on escalation.
- **Per-method adaptive rate limiter** — only if real flood statistics
  show it's needed. Reactive strategy is currently sufficient
  (FLOOD_WAIT auto-retry).
- ~~**Session encryption at rest**~~ — shipped in v2.40.0: AES-GCM with an
  env-supplied `SESSION_ENCRYPTION_KEY` (noted 2026-10-27). Threat model in
  [`SECURITY.md`](SECURITY.md) and [`docs/self-hosting.md`](docs/self-hosting.md).
- **Status page** at `mcp-telegram.com/status` — current service health
  (ok / maintenance / incident) with in-response banner middleware for
  active incidents.
- **Tier 3 locale translation** - 51 locales currently fall back to EN
  content (noindex) — Tier 2's 18 are fully translated as of v2.27.0.
  Tier 3 retranslate is mechanical (same inline-subagent pipeline) but
  requires removing `noindex` per locale once content lands and verifying
  duplicate-content risk per language.
- **`<StepCard image>` real screenshots** for `/docs/quickstart/{claude,chatgpt}`
  — UX win for 100% of users; component already accepts optional image
  prop.

## Not planned (out of scope)

Explicitly **not** on the roadmap. If this changes, it'll be noted in the
"Done" section below.

- **Donate / paid tiers** — currently not accepted; revisit conditional on
  legal/banking changes that allow individual contributors to receive
  funds. The hosted service is best-effort free; self-hosting is always
  available as the primary path. See Phase 0.4 in the working plan.
- **Bot API support** — this server is MTProto-only. Bots have their
  own much simpler ecosystem; no value to duplicate it here.
- **Web UI for chat / messaging** — out of scope; this is an MCP server,
  not a Telegram client. Use the official clients for that.
- **`telegram-terminate-session` will not be exposed**. Permanently in
  `EXPLICIT_EXCLUDED`. The upstream tool is dual-mode — terminate one
  specific session by hash, or `terminateAllOther=true` to revoke every
  session except the caller's. The "all other" path is the concern: a
  prompt-injected LLM call could revoke the user's official Telegram
  clients on phone/desktop while the cloud session keeps working,
  leaving the user locked out of their own UI. The risk-vs-utility
  asymmetry is unfavorable. To revoke a Telegram session, use the
  official Telegram clients.

## Done (recent highlights)

- **2026-12-23** - **Apps can sign in without registering** (v2.74.0): a
  `client_id` may be the address of a metadata document on the app's own
  website, and the sign-in page names that domain. Dynamic registration keeps
  working.
- **2026-12-21** - **Chats are found by numeric ID beyond the first 100
  dialogs** (v2.70.0). Tools print channel and group IDs in the marked form
  (`-100...` / `-...`), which keeps them apart from user IDs.
- **2026-12-21** - **New Telegram client library** (v2.69.0): teleproto, a
  maintained fork, replaces the archived GramJS. Existing connections keep
  working without a new sign-in.
- **2026-12-21** - **Privacy policy covers every log** (website v2.68.27-28).
  Proxy request logs keep only the client's network (/24 or /48) and a
  daily keyed identifier instead of the IP address; the raw proxy log is
  cleared every day; service logs carry a pseudonymous user ID. Both are
  kept 15 days, and the policy says so in all 20 site languages.
- **2026-12-16** - **Published in the ChatGPT app directory** as
  "Chatroost: Unofficial Telegram" (1.0.8), with install guides in 20
  languages (website v2.68.21-22).
- **2026-12-14** - **Reconnecting AI clients no longer get stuck on
  "Unknown client"** (v2.68.17-18). A client that was ever authorized keeps
  its registration for a year after its last token, and a lost registration
  is restored when the client connects again; the remaining error page
  explains the fix in 20 languages.
- **2026-12-14** - **One large listing per user at a time** (v2.68.16):
  big `read-messages`, `search-messages`, `list-chats` and similar calls
  queue instead of piling up, which stopped the server restarts caused by
  bursts of 1000-5000-message reads.
- **2026-11-18** - **Media without a server copy** (v2.67.0): downloads are
  streamed from Telegram through a one-time link; the server keeps no copy
  of the file.

- **2026-10-27** — **Revoked Telegram sessions stop retrying; client
  registry hygiene** (cloud v2.64.1, cloud#42, cloud#43). When Telegram
  rejects a stored session at connect time, the server now logs it out and
  revokes its OAuth tokens, so the client asks the user to reconnect instead
  of retrying every few minutes. The dynamic-registration ceiling counts only
  clients that never authorized, so real users can no longer exhaust it;
  malformed `/oauth/register` bodies get a 400 instead of a 500.
- **2026-09-30** — **Browser sessions are server-issued** (cloud v2.61.0,
  v2.61.1). The `/my/*` pages and the OAuth fast path identify the browser by
  an opaque `tg_sid` session created only after a QR scan or a review token,
  replacing the `tg_user=<username>` cookie the server used to trust. Same
  release fixes #21: form posts were rejected because `Referrer-Policy:
  no-referrer` made browsers send `Origin: null`.
- **2026-09-30** — **Directory review guard** (cloud#51): CI pins the tool
  contract under review in the ChatGPT directory.
- **v2.32.0** — **Multi-account per user** (`telegram-accounts-*` tools),
  previously listed here as not planned.

- **2026-05-20** — **`/docs/oauth` developer reference page** (cloud v2.31.0).
  New top-level docs route at `/docs/oauth` for MCP client implementers.
  Covers: standards we implement (RFC 6749/7591/7636/8252/8414/9728),
  endpoint reference (with copy-to-clipboard URLs), authorization code +
  PKCE flow as 5 numbered steps, redirect_uri matching rules with
  explicit loopback (port-flex) vs HTTPS (exact-match) vs localhost (NOT
  aliased) sections, PKCE requirements, token lifetime (10-year access
  TTL rationale), troubleshooting for the 3 most common errors (Invalid
  redirect_uri / Unknown client / Needs Auth loop), and a "Tested
  clients" list (Claude.ai, ChatGPT, Hermes Agent, Cursor MCP). EN + RU
  hand-translated (62 leaves each); 18 Tier 2 locales translated via
  6 parallel subagents (same inline pipeline as v2.27.0). Sitemap
  bumped from 7 to 8 paths × 20 indexable locales = 160 entries.
  Quickstart overview gains a callout link to `/docs/oauth` for users
  building custom clients. Web build now generates 573 prerendered
  pages (502 prior + 71 oauth × full locale routing universe).

- **2026-05-20** — **RFC 8252 loopback redirect_uri support + close `/authorize/qr` open redirect** (cloud v2.30.0).
  Reported by an external MCP client implementer (Hermes Agent) — native
  CLI MCP clients bind an ephemeral OS-assigned port for their loopback
  callback (`http://127.0.0.1:<port>/callback`) and that port may change
  between `POST /oauth/register` and `GET /oauth/authorize`. RFC 8252
  §7.3 + §8.4 require the authorization server to **MUST** allow the port
  to vary for loopback IP redirect URIs while still enforcing exact match
  on scheme + host + path + query. The pre-fix code used
  `allowedUris.includes(redirectUri)` (full-string equality), which was
  RFC 6749-compliant for confidential clients but broke every native MCP
  client whose port wasn't stable across requests. New
  `src/redirect-uri-matcher.ts` does byte-equal fast path then loopback
  port-flexible match for `127.0.0.1` and `[::1]`; `localhost` is
  intentionally NOT aliased (per RFC 8252 §8.3 preference for IP literals).
  Secondary fix: `/oauth/authorize/qr` previously did not validate
  `redirect_uri` at all — a known-good `client_id` could be paired with
  any URI and the SSE handler would mint an auth code redirect there.
  Now `/authorize/qr` runs the same matcher. 19 new unit tests covering
  exact match, loopback port flex, IPv6 `[::1]`, path/query difference,
  scheme rejection (https loopback gets no port flex), `localhost`
  rejection, malformed URI safety, and multi-URI lists. 498/498 backend
  tests green (479 prior + 19 new), parity 178/3, validate-translations
  19 locales, web build 502/502 prerender unchanged.
  Changed 2026-12-23 (v2.73.0): `localhost` now has the same port flexibility.

- **2026-05-20** — **Dependency refresh wave** (cloud v2.29.2, OSS dev-deps).
  Patch-level bumps following v2.29.1. Cloud root: `hono` 4.12.19 → 4.12.21.
  Web workspace: `@types/node` 22.10.5 → 25.9.1 (aligned with cloud root /
  OSS — devDep, no runtime impact), `@types/react` 19.2.14 → 19.2.15.
  OSS dev-deps: `@types/node` 25.9.0 → 25.9.1, `tsx` 4.22.2 → 4.22.3 (no
  OSS release — npm tarball already at 1.36.3). 479/479 cloud tests green,
  505/505 OSS tests green, parity 178/3 green, validate-translations 19 locales
  green, web build 502/502 prerender unchanged.

- **2026-05-19** — **Dependency refresh wave** (cloud v2.29.1, OSS dev-deps).
  Routine patch/minor bumps across all three repos. Cloud root: bun runtime
  1.3.13 → 1.3.14 (engine + Dockerfile × 2 + CI workflow), `@types/bun`
  1.3.13 → 1.3.14, `hono` 4.12.18 → 4.12.19, `undici` 8.2.0 → 8.3.0,
  `@overpod/mcp-telegram` 1.36.2 → 1.36.3. Web workspace: `next-intl`
  4.11.1 → 4.12.0, `react` + `react-dom` 19.2.0 → 19.2.6. OSS dev-deps:
  `@types/node` 25.6.0 → 25.9.0, `tsx` 4.21.0 → 4.22.2 (no OSS release —
  cloud bumps the dep to 1.36.3 already published). No major bumps; zero
  code changes. 479/479 cloud tests green, 505/505 OSS tests green,
  parity check (178/3) green, validate-translations green, web build
  502/502 prerender unchanged.

- **2026-05-16** — **10-year access token TTL — stop "Needs Auth" prompts** (cloud v2.29.0).
  Bumped `ACCESS_TOKEN_TTL_SECONDS` from 3600 (1 hour) to `10 * 365 * 24 * 3600`
  (10 years). Root cause: some MCP clients (observed: Claude Code keychain) do
  not persist `refresh_token` reliably — schema has `accessToken`/`expiresAt`
  but no `refreshToken` field, so when the 1h access token expired the client
  had nothing to refresh with and surfaced "Needs Auth". The refresh-rotation
  pipeline on the server (v2.23.0 eternal refresh tokens with chain rotation)
  worked correctly per SigNoz forensics (52+ successful `POST /oauth/token 200`
  over 3 days from `clientClass=script`), but a flow that depends on every
  client implementing refresh perfectly is fragile. A long-lived access token
  bypasses that dependency entirely: clients hold the bearer until either the
  user explicitly disconnects or `/oauth/revoke` is called. Refresh flow is
  retained as a safety net. Security trade-off: stolen tokens live longer; the
  off-switch is `/oauth/revoke` per RFC 7009, which already revokes the chain
  + destroys the Telegram session. Acceptable for read-mostly + safe-write
  MCP usage; mirrors the GitHub PAT / OpenAI key model. 479/479 tests green.

- **2026-05-10** — **Landing fact-check + drop self-host marketing references** (cloud v2.28.0).
  Three-way audit: (a) all "self-host" mentions removed from the marketing site
  content — `nav.choice`, `hero.ctaSecondary`, the entire `choice` landing
  section (Hosted vs Self-host card grid + 12 keys), and the
  `faq.openSourceA*` self-host pitch. Self-hosters discover the project via
  GitHub README; the landing now focuses on the hosted experience.
  (b) Four landing claims falsely advertised "strictly read-only" while the
  cloud backend actually exposes three permission tiers (read-only +
  default-on write tools for send/react/draft + opt-in destructive with
  daily quota and audit log). All four rewritten honestly:
  `features.subheading`, `features.secureTitle/Desc` (swapped for a
  `writeTitle/Desc` card), `faq.safeA`, and `footer.tagline`.
  (c) 20 locale files synced: en + ru hand-curated, 18 Tier 2 retranslated
  via 3 parallel subagents (Edit-based delta on 9 changed strings per
  locale). `_meta.sourceSha` bumped to `3817d448db82af6c`, retranslatedAt
  timestamps added. -799 / +257 LOC (more deleted than added — hygiene win).
  502/502 prerendered pages, sitemap unchanged at 140 × 21 hreflang.

- **2026-05-10** — **Drop TranslationBanner** (cloud v2.27.1).
  After v2.27.0 shipped real Tier 2 translations via Claude inline (not raw
  machine translation), the "Machine-translated — improve this translation"
  banner read as undeserved self-deprecation. Both banner variants (Tier 2
  disclaimer + Tier 3 fallback "Help translate") removed end-to-end:
  deleted `components/TranslationBanner.tsx` + import in
  `app/[locale]/layout.tsx`, dropped 4 unused i18n keys from all 20
  messages files (`common.translationOutdated`, `common.machineTranslated`,
  `common.fallbackToEnglish`, `language.helpTranslate` — `common.*`
  block now empty and dropped entirely). 35 files lint-clean (was 36),
  502/502 prerendered.

- **2026-05-10** — **Tier 2 batch translation** (cloud v2.27.0).
  Closes Phase 5 of `workflow_content_expansion_i18n.md` — the last open
  item from the v2.26.0 i18n workflow. 18 Tier 2 locales (es, de, fr,
  pt-BR, it, pl, tr, nl, uk, ja, ko, zh-CN, zh-TW, ar, hi, id, vi, th)
  now serve fully translated content (217 leaves per locale + `_meta`
  with sourceSha + autoTranslated flag). Original plan was Anthropic SDK
  ~$2-5; actually shipped at **$0 cost** via 6 parallel `general-purpose`
  subagents (3 locales each), Edit-based against ru.json as style reference
  + locale-specific register/vocab rules + brand-preservation list.
  Ukrainian verified non-Russian (пошук/налаштування/повідомлення).
  Telegram menu strings matched to official Telegram localizations per
  locale. `bun scripts/validate-translations.ts` ✓ All 19 match keyspace;
  build went from 140 to 502 prerendered pages.

- **2026-05-10** — **Next.js content site PART C — i18n + Quickstart + Examples**
  (cloud v2.26.0 + v2.26.1).
  All 9 phases of `workflow_content_expansion_i18n.md` shipped end-to-end.
  next-intl 4.11 + `localePrefix: 'as-needed'` for 70 Telegram-supported
  locales (Tier 1 EN/RU manual, Tier 2 18 indexable, Tier 3 49 EN-fallback
  with noindex). New routes: `/docs/quickstart{,/claude,/chatgpt}` (HowTo
  JSON-LD) + `/examples` (12 prompts × 6 categories) + LangSwitcher.
  3 client islands total; everything else RSC. Sitemap: 140 entries × 21
  hreflang langs (zh-CN→zh-Hans, zh-TW→zh-Hant, x-default→en).
  Phase 1.5 NO-GO for `@telegram-apps/telegram-ui` — AppRoot mandatory
  client wrapper would kill RSC + ~150KB CSS busts +60KB budget.
  v2.26.1 hotfix repaired 4 design-review bugs Playwright caught on the
  live site: HIGH light-theme tokens replacing hardcoded dark hex on
  `/docs/*` + `/examples` (every page rendered ~invisible white-on-white
  before fix); HIGH RTL `left:-9999px` overflow extending scrollWidth to
  ~11400px on `/ar /he /fa /ur` (replaced with `clip:rect(0,0,0,0)`);
  MEDIUM mobile nav overflow @ 390px viewport; MEDIUM CSP `unsafe-eval`
  blocking React dev. Bonus: Next 16.2.2 → 16.2.6 closing dependabot #9.

- **2026-05-10** — **Next.js content site PART B — `mcp-telegram-web` container + Traefik split**
  (cloud v2.25.0).
  Monorepo Bun workspace `web/` + Next.js 16.2.2 RSC ports of landing /
  privacy / terms with CSS Modules + `tg-*` design tokens via CSS custom
  properties. Two containers now: `mcp-telegram-cloud` (Hono backend on
  Bun 1.3.13) for `/mcp /oauth /authorize /login /health /api /my /bot
  /admin /.well-known` (priority=100 prefix-list router); `mcp-telegram-web`
  (Next.js standalone on Bun 1.3.13, 144MB image) for everything else
  (priority=1 catchall). Hono pages cleanup -945 LOC. 11 phases across
  4 PRs + infra Traefik route-split (`infra@3e3c433`) + healthcheck
  IPv6 fix (`infra@83c3633` — Bun-alpine busybox `localhost` prefers
  IPv6 ::1 but Next.js binds IPv4 only; use `127.0.0.1` literal).

- **2026-05-10** — **Bun migration PART A** (cloud v2.24.0 → v2.23.2 deps wave).
  Node 22 + pnpm + tsx + better-sqlite3 + @hono/node-server → **Bun 1.3.13**
  + bun:sqlite + Bun.serve. Single runtime now. GramJS MTProto round-trip
  validated post-deploy via `/login/qr` SSE smoke (real QR PNG from
  Telegram). 479/479 tests green. Same session also shipped v2.23.2
  patch wave (biome 2.4.15, hono/node-server, lint-staged → native
  `biome check --staged` since biome 2.4 has built-in `--staged`).

- **2026-05-10** — **Eternal refresh_token + rotation with replay detection**
  (cloud v2.23.0 + v2.23.1).
  Eliminates "reconnect required" UX after 30+ days idle. Refresh_token
  now sliding-by-use (`expires_at = 0` sentinel) instead of fixed 30-day
  TTL. New columns `chain_id` / `revoked` / `replaced_by` / `revoked_at`
  on `oauth_refresh_tokens`; rotation rewritten as atomic
  `BEGIN IMMEDIATE` + `UPDATE … WHERE refresh_token=? AND revoked=0 RETURNING …`
  (CAS). Replay beyond a 10-second window revokes the entire chain and
  emits `oauth.token.replay_detected` with forensics fields (chainId,
  tokenFingerprint sha256-16, ageSeconds, wasMidChain). Legacy v2.22
  tokens auto-upgrade on first refresh. Public OAuthProvider API
  unchanged. 6 dependabot patch closures (v2.23.1): HIGH fast-uri × 2,
  MEDIUM ip-address, MEDIUM/LOW hono × 3 — via pnpm `overrides` for
  transitives, direct semver bumps for hono.

- **2026-05-06** — **Idle reaper no longer logs out the Telegram session**
  (cloud v2.22.0).
  SigNoz forensic on a personal QR re-login surfaced the bug: idle MCP
  reaper closed last session → 5-min timer → `telegram.logOut()` +
  `DELETE FROM user_sessions` → next tool call from ANY OTHER client
  sharing the same userId required QR. Cross-client kill confirmed in
  logs (`u:9fcdce580e` cleanup.fired @ 06:13 → 25 min later both Claude
  and ChatGPT got "No Telegram session"). Fix: `teardownSessionImpl`
  now calls only `disconnectUser` (memory release, session_string
  preserved in SQLite). `destroyUserSession` (logOut + DELETE) reserved
  for explicit `/oauth/revoke` and Telegram-side `onSessionRevoked`
  handler. Removed `cleanupTimers` Map + `SESSION_CLEANUP_DELAY_MINUTES`
  env + `cleanup.{scheduled,fired,cancelled}` events. 464/464 tests
  (+2). Lesson: idle eviction ≠ explicit disconnect; the two lifecycle
  contracts must remain orthogonal.

- **2026-05-04** — **Telemetry kill-switch symmetry across logger/metrics/tracer** (cloud v2.21.1).
  Pure refactor surfaced by /sc:analyze: logger.ts read `MCP_TELEGRAM_TELEMETRY` at
  module load (`OTLP_ACTIVE`/`CONSOLE_ACTIVE` constants) while metrics.ts and
  tracer.ts re-read on every flush via `otlpActive()` functions. Inconsistent
  contract — runtime kill-switch toggle would have stopped metrics + tracer
  egress but kept logger emitting. Privacy-correct in production (kill-switch
  via env at boot still works) but not symmetric. v2.21.1 replaces both
  constants with `otlpActive()` / `consoleActive()` functions reading `config`
  dynamically. 4 new tests cover runtime telemetryMode flips: off → no fetch,
  off → no console, local-only → no fetch, on → console emits. Doc drift in
  config.ts TelemetryMode type also fixed (referenced "later phases" for
  metrics/traces — both shipped weeks ago). 462/462 tests, parity 178/3/0
  unchanged. /sc:cleanup NO-OP — extracting `otlpActive()` to shared module
  was the obvious candidate but rejected: 9 LOC saved against weakening
  defense-in-depth on the most security-sensitive predicate in the codebase
  (Phase 0 PII leak history). Three independent gates with cross-reference
  docstrings is the property; folding to one helper would invert it.

- **2026-05-04** — **Idle MCP-session reaper** (cloud v2.21.0).
  Closes the abandoned-session leak documented as KNOWN LIMITATION in v2.20.1.
  SigNoz observation triggered the fix: chatgpt bucket on `mcp.sessions.by_client`
  reached 12 vs 1 real session, claude bucket 5 vs 2 real, drift growing ~1
  every 1.5 min. Fix: track `lastActivity: Map<sid, number>` updated on every
  request reuse + on init; periodic timer (`MCP_IDLE_REAP_INTERVAL_MS`,
  default 60s) sweeps `transports` and reaps entries older than
  `MCP_IDLE_REAP_MS` (default 10min). Reaper drives `teardownSessionImpl`
  directly (covers SDK silent-stream-cancel) AND calls `transport.close()`
  (idempotent via `sessionClient.has(sid)` guard). Module-level
  `teardownSessionImpl` extracted from former closure so the reaper and the
  request-handler share accounting. New 7-test suite drives reaper through
  fresh/stale isolation, threshold=0 disables, sync-throw + async-reject
  survival, idempotent second sweep. /sc:analyze APPROVE-FOR-SHIP with
  2 MEDIUM follow-ups (async-reject test gap + cleanupTimers reset gap),
  both fixed inline. /sc:cleanup NO-OP with per-candidate rationale.
  458/458 tests, parity 178/3/0 unchanged.

- **2026-05-04** — **`client` label on MCP sessions gauge** (cloud v2.20.0).
  New metric `mcp.sessions.by_client` (gauge, label `client` ∈ `{claude, chatgpt, browser, bot, script, empty, other}`)
  exposes per-client MCP transport sessions to SigNoz. Captured at session-init from
  the request UA via `classifyClient()` (now extracted to `src/middleware/classify-client.ts`
  as the single source of truth for the bounded `CLIENT_CLASSES` const). Distinct from
  pre-existing `mcp.sessions.active` which reflects the Telegram pool size; both ship.
  7 gauge providers registered upfront so the legend stays stable across deploys, even
  for quiet buckets. **Known limitation**: SDK fires `_onsessionclosed` only on DELETE /mcp;
  abandoned sessions (network drop, process exit) leak gauge state until container
  restart — symmetric with pre-existing leak on `transports`/`activeSessionCount`. Metric
  honestly described as "initialized-and-not-yet-closed". `transport.onclose` wired for
  future explicit-close paths with idempotent guard. Idle-reaper TTL is the proper fix;
  tracked as follow-up. 451/451 tests, parity 178/3/0 unchanged. Two-pass review (/sc:analyze + Copilot CLI)
  caught and corrected an over-claim in the initial commit before deploy.

- **2026-05-04** — **Phase A.2: compile-time PII whitelist for log attributes** (cloud v2.17.3).
  New `LogFields` type (`src/telemetry/log-fields.ts`) closes the unknown-key gap
  in structured logging: `logger.{error,warn,info,debug}` and `recordError` now
  accept only a closed list of allow-listed attribute keys (e.g. `component`,
  `event`, `userId`, `tool`, `count`, `error`, …). Any new caller passing a
  PII-shaped key (`emailHash`, `ipAddr`, …) fails `pnpm typecheck` — the
  runtime grep guard (`pnpm check-telemetry`) is preserved as the second
  layer (catches blacklisted keys behind `// telemetry-allow` escape hatches).
  Two-layer defence symmetric with the SECURITY.md "Privacy contract" prose.
  Plus: 256-char value cap at the logger boundary (defense-in-depth on
  `error`/`context` strings carrying upstream-encoded payloads), single source
  of truth for `MAX_ATTR_VALUE_LEN`, `clientClass` enum split from raw OAuth
  `client_name` (avoids same-key collision in SigNoz aggregations), and
  `(?<!\.)\blogger` lookbehind on the runtime grep regex closes a latent
  false-positive on `obj.logger[x](...)`. 7 new tests (`log-fields.test.ts`
  for `// @ts-expect-error` regression coverage + truncation cap test +
  bracket-form regex tests). 386/386 tests, two review passes APPROVED.

- **2026-05-04** — **Telemetry export error visibility** (cloud v2.17.2).
  New `telemetry.export.errors` counter with labels `signal` ∈ `{logs, metrics}` ×
  `reason` ∈ `{auth_failed, server_error, client_error, network, unknown}` surfaces
  previously-silent OTLP fetch catches in `/api/observability`. Closes the v2.17.1
  diagnostic gap where prod `/health` returned 200 but zero data reached SigNoz.
  Both `logger.ts:flush()` and `metrics.ts:doFlush()` now check `response.ok` AND
  catch throws; `classifyExportError(Response | unknown)` returns one of the 5
  bounded reason buckets (no raw status codes / error messages → no label
  cardinality blow-up). 8 new tests (5 classifyExportError + 3 metrics flow + 2 logger flow).

- **2026-05-04** — **SigNoz HTTP Basic auth support** (cloud v2.17.1).
  New `SIGNOZ_AUTH="user:password"` env var attaches an `Authorization: Basic`
  header to every OTLP `POST /v1/logs` and `/v1/metrics`, so the exporter can
  ingest into a SigNoz instance fronted by a Traefik/nginx Basic-auth gateway.
  Empty value preserves the previous unauthenticated behaviour
  (`src/config.ts`, `src/logger.ts`, `src/telemetry/metrics.ts`). 4 new tests
  (2 metrics + 2 logger) cover header present/absent. No behaviour change
  for self-hosters whose SigNoz collector accepts unauthenticated OTLP.

- **2026-05-03** — **Phase B observability metrics shipped** (cloud v2.17.0).
  Custom zero-dep metrics layer (`src/telemetry/metrics.ts`) emitting
  counters, histograms and gauges over OTLP HTTP — same `MCP_TELEGRAM_TELEMETRY`
  kill-switch as logs, default `local-only` (zero outbound). Surface:
  `http.requests` + `http.duration` (route templated via
  `src/telemetry/route-template.ts`, status_class label),
  `mcp.tool.calls` + `mcp.tool.duration` (tool, outcome),
  `oauth.flow` (step × outcome), `rate_limit.hits` (tier × tool),
  gauges `mcp.sessions.active` and `uploads.pending.bytes`.
  `/api/observability` page now renders gauges + counter totals + p50/p95/p99
  histogram quantiles from in-process state — visible without SigNoz at all.
  18 new tests (343 → 358). Pattern intentionally mirrors `logger.ts`
  rather than introducing `@opentelemetry/sdk-node` — keeps transitive deps
  small and the kill-switch contract symmetric across logs/metrics.

- **2026-05-02** — **Phase 2.1 shipped** (cloud v2.14.0). 11 destructive
  tools out of pending into whitelist behind a per-user opt-in gate:
  `delete-message`, `delete-scheduled`, `delete-stories`, `delete-topic`,
  `delete-fact-check`, `clear-drafts`, `revoke-invite-link`,
  `toggle-forum-mode`, `set-chat-permissions`, `set-chat-reactions`,
  `edit-story`. Gating: a single `enable_destructive` toggle per user at
  `/my/settings` (server-default OFF), separate `DESTRUCTIVE_DAILY_LIMIT`
  quota independent of `FREE_TIER_LIMIT` (default 20/day, 0 = unlimited),
  and a `destructive_audit` table feeding `/my/audit`. Every gated
  invocation — including denied attempts — writes one audit row with
  `result ∈ {ok, error, denied_disabled, denied_quota}`. Auth on `/my/*`
  via the `tg_user` cookie + saved-session membership; CSRF on POST via
  exact-origin match. Cloud tightens vs upstream where reasonable
  (`edit-story` rejects `privacy='selected'` without a non-empty
  `allowUserIds`, `set-chat-permissions` requires at least one flag,
  `clear-drafts` rejects ambiguous chatId+confirmAllChats=both).
  `edit-story` ships without the `filePath` upstream field (FS-bound,
  Phase X). Coverage: whitelist 161 → **172 (~95% of 181) = 100%
  achievable**; baseline pending 11 → **0**. The only remaining gap to
  full 1:1 parity is the 9 EXPLICIT_EXCLUDED entries (6 FS-bound +
  3 auth-lifecycle).

- **2026-05-01** — **Phase 2 Wave 2.7 shipped** (cloud v2.13.0). 3
  Stars-write tools — `telegram-save-star-gift` (show/hide a received
  Star Gift on profile), `telegram-convert-star-gift` (non-reversible —
  convert gift back into Stars balance), `telegram-change-stars-subscription`
  (cancel/restore a Stars subscription). All gated by
  `MCP_TELEGRAM_ENABLE_STARS=1` (server-default OFF on the hosted image,
  consistent with Wave 3 RO Stars in v2.12.0). Annotation: WRITE
  (non-destructive) — Telegram tier=write; the convert path is
  non-reversible per Telegram itself but does not delete user data on
  the cloud side, so it shipped under the standard SAFE-write gate
  rather than waiting for Phase 2.1 destructive infrastructure. Each
  tool with two-mode peer addressing (`save`, `convert`) carries a
  `preValidate` enforcing `msgId` XOR `chatId+savedId`. Coverage:
  whitelist 158 → **161 (~89% of 181)**; baseline pending 14 → 11.
  Stars parity is now complete in opt-in form; remaining 11 pending
  are all destructive and gated on Phase 2.1.

- **2026-05-01** — **Phase 2 Wave 3 RO Stars shipped** (cloud v2.12.0).
  6 read-only Stars tools — `get-stars-status`, `get-stars-transactions`,
  `get-stars-subscriptions`, `get-stars-topup-options`,
  `get-available-star-gifts`, `get-saved-star-gifts`. Gated by
  `MCP_TELEGRAM_ENABLE_STARS=1`; server-default OFF on the hosted image
  (zero behavioral change for current users). All 6 promoted out of
  `EXPLICIT_EXCLUDED`. Coverage: whitelist 152 → 158 (~87.3% of 181).

- **2026-04-30** — **Phase 2 Wave 2.5 shipped** (cloud v2.11.0). 22
  SAFE WRITE tools across three domains — groups (`create-group`,
  `edit-group`, `invite-to-group`, `join-chat`, `leave-group`), invite
  links (`create-invite-link`), topics (`create-topic`, `edit-topic`),
  polls (`create-poll`, `close-poll`), messaging (`pin-message`,
  `unpin-message`, `send-scheduled`, `inline-query-send`, `press-button`,
  `transcribe-audio`, `edit-fact-check`), broadcast toggles
  (`toggle-channel-signatures`), and story actions (`toggle-story-pinned`,
  `toggle-story-pinned-to-top`, `read-stories`, `report-story`).
  Coverage: whitelist 130 → 152 (~84% of 181); baseline pending 36 → 14.
  `edit-group.photoPath` deliberately omitted (FS-bound, parity with
  send-file/voice/etc.). Remaining 14 pending tools all upstream-
  DESTRUCTIVE (or Stars-paid) — go to Phase 2.1 / Wave 2.7. Saved-
  Messages alias `"me"`/`"self"` mirrored from upstream's `getMe()`
  pre-resolve in `send-scheduled` (cloud's `resolvePeer` only intercepts
  `"@me"`). 22 cross-field preValidates for poll/group/topic/button/
  schedule sanity. Premium/Business gating via existing `premiumOnlyOnError`
  helper for `transcribe-audio`. typecheck + lint + 157/157 tests +
  parity gate green. /sc:analyze 1 MEDIUM (`send-scheduled` "self" alias
  was unresolved) verified in code BEFORE fix and patched. /sc:cleanup
  verdict = NO-OP (all candidate refactors below the 3+ occurrence bar).
  Copilot CLI APPROVED 1 pass (no findings worth fixing).
- **2026-04-30** — **Phase 2.0.6 — `tools.ts` split refactor** (cloud
  v2.10.0). Pure code-quality cleanup, **mandatory before Wave 2.5**.
  `src/tools.ts` 3354 → 54 lines (barrel) + new `src/tools/` directory
  with 7 domain modules and one helpers module: `helpers.ts` (171 lines,
  shared `sanitize`/render-functions/annotation constants/error mappers;
  renamed from `_helpers.ts` later),
  `read.ts` (39 read-only tools), `messaging.ts` (20 send/edit/forward/
  reactions/drafts), `chats.ts` (20 moderation/folders), `profile.ts`
  (24 profile/business/privacy/emoji writes), `stories.ts` (7),
  `stats.ts` (7 admin-log/boosts/sessions), `misc.ts` (13 stickers/
  polling/inline/quick-replies/group-calls). External API preserved —
  `TOOLS` and `registerAllAllowedTools` still exported from `tools.ts`
  with identical signatures, both consumers (`mcp-handler.ts` +
  `scripts/check-parity.ts`) untouched. Verified zero behavioral diff:
  all 130 tool blocks byte-identical to original via brace-matching
  extraction. typecheck + lint + 157/157 tests + parity gate green.
  /sc:analyze 1 LOW (unnecessary `export` on internal `renderStoryMeta`)
  fixed. /sc:cleanup verdict = no further worthwhile cleanup. Copilot
  CLI APPROVED 1 pass (no findings). Wave 2.5 unblocked.
- **2026-04-30** — **Phase 2 Wave 2.4 shipped** (cloud v2.9.0). Profile,
  folders, and business writes: 26 non-destructive tools — folders
  (`create/edit/delete-folder`, `reorder-folders`, `toggle-folder-tags`),
  global-privacy write (`set-global-privacy-settings`), business profile
  (`create/edit/delete-business-chat-link`, `set-business-hours/location/
  greeting/away/intro`), profile (`set-emoji-status`, `clear-recent-
  emoji-statuses`, `set-profile-color`, `set-birthday`,
  `set-personal-channel`, `delete-profile-photo`, `update-profile`,
  `set-privacy`), and misc state-change (`set-auto-delete`, `add-contact`,
  `approve-join-request`, `activate-stealth-mode`). Premium/Business
  tiers handled via `premiumOnlyOnError` and `businessOnlyOnError`
  helpers — no separate opt-in flag, the daily quota covers abuse.
  `telegram-set-profile-photo` moved from `pending` to
  `EXPLICIT_EXCLUDED` (filesystem-bound, parity with `send-file/voice/
  video-note/album/story`). `telegram-clear-drafts` stays pending —
  upstream-DESTRUCTIVE, lands with Phase 2.1. Coverage: whitelist
  104 → 130 (~72%); baseline pending 63 → 36; `excluded 14 → 15`. 54
  new test cases in `tools-write-wave-2.4.test.ts`; 157/157 tests pass.
- **2026-04-30** — **Phase 2 Wave 2.3 shipped** (cloud v2.8.0). Chat
  admin / moderation: 14 non-destructive write tools — `kick-user`,
  `ban-user`, `unban-user`, `set-admin`, `remove-admin`, `archive-chat`,
  `pin-chat`, `mark-dialog-unread`, `set-slow-mode`, `toggle-anti-spam`,
  `toggle-prehistory-hidden`, `block-user`, `unblock-user`, `report-spam`.
  No opt-in flag — daily quota covers the abuse surface. Coverage:
  whitelist 90 → 104; baseline pending 77 → 63 (~57% of upstream's 181
  tools). `set-chat-permissions` is upstream-DESTRUCTIVE so it stays
  pending and lands with Phase 2.1 alongside the destructive opt-in
  plumbing.
- **2026-04-30** — **Roadmap decision lock-in** (no release tag — policy
  + docs only). Five planning decisions ratified into `ROADMAP.md` (full
  1:1 parity goal, Wave 2.3–2.7 + Phase 2.1 skeleton, Phase X deferred,
  Stars off-by-default in cloud image). `telegram-terminate-session`
  moved from `baseline.pending` to `EXPLICIT_EXCLUDED` as a permanent
  exclusion (security: prompt-injection blast radius across the user's
  *other* sessions — phone, desktop). `pending 78 → 77`,
  `excluded 13 → 14`; CI parity gate green at `90/14/77`.
- **2026-04-30** — **Phase 2 Wave 2.2 shipped** (cloud v2.7.0).
  Messaging core: 12 tools — `send-message`, `edit-message`,
  `forward-message`, `send-typing`, `send-location`, `send-venue`,
  `send-contact`, `send-dice`, `send-sticker`, `translate-message`,
  `get-unread-mentions`, `get-unread-reactions`. 5 filesystem-bound send
  tools (`send-file`, `send-voice`, `send-video-note`, `send-album`,
  `send-story`) moved to `EXPLICIT_EXCLUDED` — they require an absolute
  path on the cloud container filesystem, which the user does not
  control; deferred until a buffered/HTTPS-fetch upload path lands.
  Whitelist 78 → 90, baseline pending 95 → 78. Two tiny helpers added in
  `src/tools.ts`: `safeOpt` (sanitize an optional free-text field while
  preserving `undefined`) and `replyTargetFields` (shared
  `replyTo` + `topicId` zod fields used by the send-* tools — also
  normalized field descriptions across them).
- **2026-04-29** — **Phase 2 Wave 2.1 shipped** (cloud v2.6.0).
  First write batch: 8 tools — `send-reaction`, `set-default-reaction`,
  `send-paid-reaction`, `toggle-paid-reaction-privacy`, `react-to-story`,
  `save-draft`, `vote-poll`, `rate-transcription`. All low-risk (no
  destructive intent, no opt-in env flag). The data-driven array was
  renamed `READ_ONLY_TOOLS` → `TOOLS` and the public registration
  function `registerReadOnlyTools` → `registerAllAllowedTools` to
  reflect the broader catalog. New `WRITE` annotation tier added
  alongside the existing `READ_ONLY` and `SAFE_WRITE` tiers.
  Whitelist 70 → 78; baseline pending 103 → 95.
- **2026-04-29** — **Phase 2 Wave 1.3 shipped** (cloud v2.5.0). 14 new
  read-only tools: polling cursor (`get-state`, `get-updates`,
  `get-channel-updates`), fact-check, global privacy, groups-for-discussion,
  paid-reaction privacy, transcription poll, inline-query, list-emoji-statuses,
  group-calls (2, opt-in), quick-replies (2, opt-in). 6 Stars read-only
  tools intentionally deferred to Wave 3 with documented reason in
  `EXPLICIT_EXCLUDED`. Read-only parity 70/74 = 95% of upstream's RO tier.
  `ToolDefinition` gained a `requiresEnv` field so cloud can honestly gate
  opt-in upstream features (Group-calls, Quick-replies) at registration time.
- **2026-04-28** — **Phase 2.0.5 — `TOOL_REGISTRY` refactor** (cloud
  v2.4.0). 56 inline `server.registerTool()` blocks → data-driven
  `READ_ONLY_TOOLS` array + `registerAllTools` helper that wires
  cross-cutting concerns (rate-limit, connection-check, timing,
  error-mapping) in one place. `tools.ts` 2154 → 1381 lines (−29.5%).
  Each new tool now adds 10–30 lines instead of 30–60. Made Wave 2
  (93 write tools) tractable.
- **2026-04-28** — **Phase 2 Wave 1.1 + 1.2 shipped** (cloud v2.2.0
  + v2.3.0). 30 read-only tools added (15 + 15). Whitelist 26 → 56.
- **2026-04-28** — **Phase 2.0 — parity sync gate** shipped (cloud v2.1.0
  + upstream v1.36.0). Upstream now exports a `getToolManifest()` API
  via `@overpod/mcp-telegram/manifest` that introspects every tool the
  package can register, classifies each by risk tier (read-only / write /
  destructive), and forces opt-in env flags ON during introspection so
  the consumer sees the full catalog. Cloud added `pnpm check-parity`
  (CI-blocking) which compares the cloud whitelist against that catalog
  using `EXPLICIT_EXCLUDED` (intentional non-exposures with reasons) and
  a baseline file (`scripts/parity-baseline.json`) listing tools deferred
  to future expansion waves.
- **2026-04-28** — **Public release v2.0.0 — first public version**
  ([`5479ce0`](https://github.com/mcp-telegram/mcp-telegram-cloud/commit/5479ce0)).
- **2026-04-26** — README rewrite for public OSS, architecture.md OAuth
  refresh, SLA dashboard widgets in SigNoz, M1 (HttpOnly tg_user cookie)
  + M4 (templated public HTML — no upstream brand on self-hosted forks),
  Phase 4.5 SPDX header + npm `license: MIT`.
- **2026-04-25** — `LICENSE` + `CONTRIBUTING.md` + `CODE_OF_CONDUCT.md`
  + issue/PR templates, Phase 1 research (rate limits + proxy pool +
  OSS readiness audit), security-scan CI workflow (Gitleaks + TruffleHog
  on push/PR), broadcast bot live (`@mcp_telegram_cloud_bot`),
  rate-limiter event observability (cloud parser + upstream v1.35.0
  emitter).
- **2026-04-24** — Phase 0.5 fact-check audit closed (4 CRITICAL +
  8 HIGH + 5 MEDIUM resolved across an ENV centralisation wave),
  husky + gitleaks pre-commit hook, timing-safe ADMIN_TOKEN compare,
  PII hashing via `LOG_HASH_SALT`.

## How to contribute / influence the roadmap

- **Feature requests:** open an issue with the
  [`feature_request` template](.github/ISSUE_TEMPLATE/feature_request.yml).
  New MCP tools / MTProto coverage belong in the
  [upstream repo](https://github.com/mcp-telegram/mcp-telegram), not here —
  see [`CONTRIBUTING.md` §Project scope](CONTRIBUTING.md#project-scope).
- **Bug reports:** [`bug_report` template](.github/ISSUE_TEMPLATE/bug_report.yml).
- **Security issues:** see [`SECURITY.md`](SECURITY.md) — please don't
  use public issues.
- **Status / breaking-change notifications:** watch
  [releases](https://github.com/mcp-telegram/mcp-telegram-cloud/releases) or
  read [`CHANGELOG.md`](CHANGELOG.md).
