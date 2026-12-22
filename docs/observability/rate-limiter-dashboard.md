# Rate-limiter dashboard & alerts (Phase 0.2)

This doc captures the SigNoz queries and alert conditions for monitoring the rate-limiter event stream (`flood_wait`, `network_retry`, `temporary_retry`) emitted by `@overpod/mcp-telegram` >= 1.35.0 and forwarded by `src/rate-limiter-events.ts`.

The MCP server's SigNoz tool surface lets us query/aggregate logs and create dashboards programmatically. Creating or editing **alerts** needs an account that may list notification channels; otherwise configure them in the UI (or via SigNoz' file-based rules).

## Common log shape

Every captured event is a `WARN` log with these structured attributes:

| Attribute     | Type   | Values                                              |
|---------------|--------|-----------------------------------------------------|
| `component`   | string | always `rate-limiter`                               |
| `event`       | string | `flood_wait` \| `network_retry` \| `temporary_retry` |
| `context`     | string | SDK operation name (e.g. `list-chats`, truncated to 200 chars) |
| `attempt`     | number | retry attempt (1-indexed)                           |
| `maxRetries`  | number | total retries allowed                               |
| `seconds`     | number | optional, only for `flood_wait` (Telegram-mandated wait) |
| `delayMs`     | number | optional, only for `network_retry` / `temporary_retry` (our backoff) |
| `error`       | string | optional, last error message (truncated to 200 chars) |

The types are those of the emitted event; the OTLP exporter sends every value as a string.

Body format: `rate-limiter <event>` (e.g. `rate-limiter flood_wait`).

## Dashboard widgets

Add to your SigNoz dashboard for the cloud service. Self-hosters: create a dashboard, replace UUIDs in API calls below with your own.

### W1 — Events per hour (time-series, stacked by `event`)

```
Source:    Logs
Filter:    service.name = "mcp-telegram-cloud" AND component = "rate-limiter"
Aggregate: count()
Group by:  event
Time agg:  rate per hour
Panel:     Time-series, stacked area
```

### W2 — Top 10 contexts (table)

```
Source:    Logs
Filter:    service.name = "mcp-telegram-cloud" AND component = "rate-limiter"
Aggregate: count()
Group by:  context, event
Order by:  count() desc
Limit:     10
Panel:     Table
```

Tells which SDK operations trigger the most retries — first signal that a method needs Layer 5 (per-method) protection.

### W3 — FLOOD_WAIT distribution by `seconds` (histogram)

```
Source:    Logs
Filter:    service.name = "mcp-telegram-cloud" AND component = "rate-limiter" AND event = "flood_wait"
Aggregate: count()
Group by:  seconds
Panel:     Histogram or bar chart
```

Waits of up to 60 seconds that the client library sleeps through on its own do not appear here: an event is written only when the core's rate limiter catches the error and retries. The histogram therefore shows the waits that reached the core, not all flood waits.

### W4 — Recent events (list)

```
Source:    Logs
Filter:    service.name = "mcp-telegram-cloud" AND component = "rate-limiter"
Order by:  timestamp desc
Limit:     50
Panel:     Logs / list
Columns:   timestamp, event, context, seconds, delayMs, attempt, error
```

Free-text scrollable feed for quick inspection.

## Alerts

All alerts use **Logs** as the data source.

### A1 — flood_wait surge (WARN)

```
Condition:  count() of logs WHERE service.name = "mcp-telegram-cloud"
                              AND component = "rate-limiter"
                              AND event = "flood_wait"
            > 10 in the last 1 hour
Severity:   warning
Window:     1h, evaluate every 5 min
Channel:    email
```

Rationale: > 10 flood_wait/hour means we're hitting Telegram quotas regularly — reactive backoff still working but worth investigating which `context` is the culprit (drill down via W2).

### A2 — flood_wait spike (CRITICAL)

```
Condition:  count() of logs WHERE service.name = "mcp-telegram-cloud"
                              AND component = "rate-limiter"
                              AND event = "flood_wait"
            > 50 in the last 1 hour
Severity:   critical
Window:     1h, evaluate every 5 min
Channel:    email
```

Rationale: 50/hour is severe — likely a single user is scripting against our endpoint. The per-token `/mcp` throttle (`MCP_RATE_LIMIT`) is already in place, so look at which user and `context` get past it, then lower the limit or block them.

### A3 — AUTH_KEY_DUPLICATED returns (CRITICAL)

```
Condition:  count() of logs WHERE service.name = "mcp-telegram-cloud"
                              AND body CONTAINS "AUTH_KEY_DUPLICATED"
            > 1 in the last 24 hours
Severity:   critical
Window:     24h, evaluate every 30 min
Channel:    email
```

Rationale: Telegram saw one auth key used by two connections at once. The hosted service has no IPC daemon; `SessionManager` keeps one client per account and waits up to 15 seconds by default for a replaced client to close. A new case means two clients shared a key: look for the `still closing; connecting anyway` warning and for two containers running during a rollout.

### A4 — temporary_retry burst (WARN)

```
Condition:  count() of logs WHERE service.name = "mcp-telegram-cloud"
                              AND component = "rate-limiter"
                              AND event = "temporary_retry"
            > 20 in the last 1 hour
Severity:   warning
Window:     1h, evaluate every 5 min
Channel:    email
```

Rationale: retries of temporary Telegram server errors are surging, usually a Telegram-side incident. Network errors are counted separately as `network_retry`.

## Sanity-check queries (for setup verification)

After adding widgets/alerts, run these via the SigNoz log explorer to confirm filters compile:

```
service.name = "mcp-telegram-cloud" AND component = "rate-limiter"
service.name = "mcp-telegram-cloud" AND component = "rate-limiter" AND event = "flood_wait"
service.name = "mcp-telegram-cloud" AND body CONTAINS "AUTH_KEY_DUPLICATED"
```

The first two should return 0 rows in the 24h baseline (no flood events yet on a low-traffic deploy). They're "armed" filters — empty result is correct, the alert fires when count > threshold.

## End-to-end verification

A first end-to-end check was run in production on 2026-04-26: synthetic `flood_wait` / `network_retry` / `temporary_retry` lines were emitted from inside the cloud container, and three matching WARN records (with `component=rate-limiter`, `event=…`, `service.name=mcp-telegram-cloud`) appeared in SigNoz.

### Scope of this check

This procedure validates the **cloud-side** half of the pipeline only:

```
console.error → cloud parser → logger.warn → OTLP → SigNoz
```

It does **not** exercise the real `@overpod/mcp-telegram` rate-limiter, so it does not prove the upstream `mcp-telegram → console.error` hop. That hop is covered by unit tests in `mcp-telegram` plus the contract documented in [Common log shape](#common-log-shape); a real flood event in production will be the first true end-to-end signal.

### Reproduction command

The container must run with `MCP_TELEGRAM_TELEMETRY=on` and a `SIGNOZ_ENDPOINT`; otherwise the command exits with code 0 and sends nothing. Export errors do not fail it either, so only the records in SigNoz confirm the result.

Pick exactly one replica (the service is currently single-replica; running this against multiple replicas multiplies the synthetic-event count in shared SigNoz queries and dashboards):

```sh
CID=$(docker ps --filter name=mcp-telegram_cloud --format '{{.ID}}' | head -n 1)
docker exec "$CID" bun -e '
  (async () => {
    const m = await import("/app/src/rate-limiter-events.ts");
    const { logger } = await import("/app/src/logger.ts");
    m.installRateLimiterEventListener();
    console.error("[rate-limiter] event " + JSON.stringify({event:"flood_wait",context:"e2e_verification",attempt:1,maxRetries:3,seconds:5}));
    console.error("[rate-limiter] event " + JSON.stringify({event:"network_retry",context:"e2e_verification",attempt:1,maxRetries:3,delayMs:1000,error:"ECONNRESET"}));
    console.error("[rate-limiter] event " + JSON.stringify({event:"temporary_retry",context:"e2e_verification",attempt:2,maxRetries:3,delayMs:500}));
    await logger.flush();
    process.exit(0);
  })().catch((err) => { console.error(err); process.exit(1); });'
```

`logger.flush()` is awaited explicitly, so the process exits only after the OTLP POST completes — no batch-interval timing assumptions. The matching SigNoz query is `component = 'rate-limiter' AND context = 'e2e_verification'`.

### Expected result

Three WARN records within a few seconds, all carrying `service.name=mcp-telegram-cloud`, `component=rate-limiter`, `severity_text=WARN`, and the expected `event` value. Filter `context=e2e_verification` out of production analytics or run the check during a low-traffic window. Re-run whenever the parser, logger, or OTLP plumbing changes.

## Threshold rationale

Conservative starting thresholds; revise after observing 4-6 weeks of real traffic at 50+ DAU.
