# Roadmap

Planned work lives on the public
[roadmap board](https://github.com/orgs/mcp-telegram/projects/1): what we look
at *Now*, *Next* and *Later*, and what people have asked for. There are no
dates; the project is maintained by one person in spare time (see
[README §Maintenance](README.md#maintenance)).

What has shipped is in the [CHANGELOG](CHANGELOG.md). This file keeps only the
goal and what we deliberately do not plan.

## Goal

Every tool of [`@overpod/mcp-telegram`](https://github.com/mcp-telegram/mcp-telegram)
that makes sense on a shared HTTP server works in the hosted service. CI checks
this with `bun check-parity`. Four tools are left out for good: `telegram-login`,
`telegram-logout` and `telegram-terminate-session` conflict with signing in
through OAuth and QR, and `telegram-export-chat` writes to the disk of the server
it runs on.

## Not planned (out of scope)

Explicitly **not** on the roadmap.

- **Donate / paid tiers** - currently not accepted; revisit conditional on
  legal/banking changes that allow individual contributors to receive
  funds. The hosted service is best-effort free; self-hosting is always
  available as the primary path.
- **Bot API support** - this server is MTProto-only. Bots have their
  own much simpler ecosystem; no value to duplicate it here.
- **Web UI for chat / messaging** - out of scope; this is an MCP server,
  not a Telegram client. Use the official clients for that.
- **`telegram-terminate-session` will not be exposed**. Permanently in
  `EXPLICIT_EXCLUDED`. The upstream tool is dual-mode - terminate one
  specific session by hash, or `terminateAllOther=true` to revoke every
  session except the caller's. The "all other" path is the concern: a
  prompt-injected LLM call could revoke the user's official Telegram
  clients on phone/desktop while the cloud session keeps working,
  leaving the user locked out of their own UI. The risk-vs-utility
  asymmetry is unfavorable. To revoke a Telegram session, use the
  official Telegram clients.

## How to contribute / influence the roadmap

- **Feature requests:** open an issue with the
  [`feature_request` template](.github/ISSUE_TEMPLATE/feature_request.yml).
  New MCP tools / MTProto coverage belong in the
  [upstream repo](https://github.com/mcp-telegram/mcp-telegram), not here —
  see [`CONTRIBUTING.md` §Project scope](CONTRIBUTING.md#project-scope).
- **Bug reports:** [`bug_report` template](.github/ISSUE_TEMPLATE/bug_report.yml).
- **Security issues:** see [`SECURITY.md`](SECURITY.md) - please don't
  use public issues.
- **Status / breaking-change notifications:** watch
  [releases](https://github.com/mcp-telegram/mcp-telegram-cloud/releases) or
  read [`CHANGELOG.md`](CHANGELOG.md).
