/**
 * English message catalog — the SOURCE OF TRUTH for the message shape.
 *
 * `satisfies Messages` is intentionally NOT applied here: this object DEFINES
 * the `Messages` type (see ../types.ts), so every other locale is checked
 * against the exact key set and value types declared here. Add a key here and
 * TypeScript immediately flags every locale that lacks it.
 *
 * Backend functional pages only (login, settings, uploads, audit, add-account).
 * Marketing-site copy lives in `web/messages` — a separate domain, not mixed in.
 */
export const en = {
  common: {
    brandName: "Chatroost",
    languageLabel: "Language",
    loading: "Loading…",
    retry: "Refresh to retry.",
    qrLoading: "Loading QR code…",
    connectionLost: "Connection lost. Refresh to retry.",
    redirecting: "Redirecting…",
  },
  login: {
    title: "Connect your Telegram account",
    usernameLabel: "Your username",
    usernamePlaceholder: "your_username",
    startButton: "Start QR Login",
    step1: "Enter your username",
    step2: "Scan the QR code with Telegram",
    step3: "Open Telegram › Settings › Devices › Link Desktop Device",
    connecting: "Connecting…",
    connected: "Connected!",
    sessionSaved: "Session saved. You can close this page.",
    connectionLost: "Connection lost. Refresh to retry.",
    /** Followed by the callback HOST on the authorize page \u2014 the part a
     * registered `client_name` cannot fake. Keep it short: it renders on one
     * line next to the host. */
    codeGoesTo: "Access code will be sent to:",
    /** Followed by the host the app publishes its metadata document on. */
    appDomain: "App domain:",
    /** The callback is on localhost, where nothing proves which program is listening. */
    localApp: "The code goes to a program on this device. Continue only if you started signing in there yourself.",
  },
  twoFactor: {
    title: "Two-factor authentication",
    description: "This account is protected by a Telegram cloud password. Enter it to finish signing in.",
    passwordLabel: "Cloud password",
    showPassword: "Show",
    hidePassword: "Hide",
    hint: "Hint:",
    submit: "Confirm",
    wrongPassword: "Incorrect cloud password. Please try again.",
  },
  qrError: {
    busy: "Too many sign-ins are in progress right now. Please try again in a minute.",
    timedOut: "The sign-in timed out. Refresh the page to get a new QR code.",
    passwordAttempts: "Too many incorrect password attempts. Refresh the page to start over.",
    accountCheck: "Could not confirm which Telegram account this is right now. Please try again in a minute.",
    alreadyPrimary: "This is already your primary account ({account}). Scan a different Telegram account.",
  },
  unknownClient: {
    /** Shown by /oauth/authorize when the app's client_id is not registered (it was
     * pruned or never existed). The app holds the old id and will not register again
     * by itself, so the user has to remove and re-add the connector. */
    title: "Set up the connection again",
    body: "Your app is signing in with a registration this server no longer has. Remove the Telegram connector in your app, add it again and sign in with the QR code.",
    hint: "If this page keeps coming back, clear the saved sign-in for this server in your app, then connect again.",
  },
  appDocument: {
    /** Shown by /oauth/authorize when the app's client_id is a URL and the metadata document
     * behind it could not be fetched or was refused. */
    title: "Could not verify the app",
    body: "The app identifies itself with a description on its own website. We could not load that description, or it did not pass our checks.",
    hint: "Try connecting again in a few minutes. If this page keeps coming back, contact the app's developer.",
  },
  settings: {
    title: "Settings",
    subtitle: "Manage your connection",
    accountSection: "Account",
    save: "Save",
    saved: "Saved",
    disconnect: "Disconnect",
    disconnectConfirm: "This logs you out of Telegram on this server. Continue?",
    destructiveTools: "Destructive tools",
    enabled: "Enabled",
    disabled: "Disabled",
    turnedOn: "Destructive tools enabled.",
    turnedOff: "Destructive tools disabled.",
    turnOff: "Turn off",
    turnOn: "Turn on",
  },
  uploads: {
    title: "Uploads",
    subtitle: "Files staged for sending via AI",
    dropzone: "Drop a file here or click to choose",
    uploading: "Uploading…",
    uploaded: "Uploaded.",
    uploadFailed: "Upload failed",
    networkError: "Network error",
    delete: "Delete",
    empty: "No pending uploads. Drop a file above to begin.",
    quota: "Quota",
    quotaPending: "pending",
    expires: "Expires",
    uploadId: "Upload ID",
    file: "File",
    size: "Size",
    mime: "MIME",
    copy: "copy",
    copied: "copied",
  },
  audit: {
    title: "Activity",
    subtitle: "Recent tool calls on your account",
    empty: "No activity yet.",
    tool: "Tool",
    client: "Client",
    when: "When",
  },
  addAccount: {
    title: "Add Telegram account",
    subtitle: "Attach a second Telegram identity to your AI assistant.",
    scanPrompt: "Scan the QR code with the Telegram account you want to add.",
    step1: "Open Telegram with the account you want to add (any device)",
    step2: "Settings › Devices › Link Desktop Device",
    step3: "Click below and scan the QR",
    startScan: "Start QR scan",
    added: "Account added",
    accountActive: "It is now the active account in your AI client. You can close this tab.",
    errorRetry: "Return to your AI client and run telegram-accounts-add again to get a fresh link.",
  },
  observability: {
    title: "Observability",
    subtitle: "Local observability dashboard",
    telemetryMode: "Telemetry mode",
    signozWarning: "⚠ SIGNOZ_ENDPOINT not set — outbound disabled",
    dailyHeading: "Tool calls (daily)",
    dailyEmpty: "No usage recorded yet.",
    colDate: "Date",
    colCalls: "Calls",
    colActiveUsers: "Active users",
    byClientHeading: "By client",
    byClientEmpty: "No client data.",
    colClient: "Client",
    colUsers: "Users",
    topUsersHeading: "Top users",
    topUsersEmpty: "No users yet.",
    colUserId: "User ID",
    errorsHeading: "Recent errors",
    errorsEmpty: "No errors recorded since process start.",
    colTimeUtc: "Time (UTC)",
    colMessageAttrs: "Message + attrs",
    tracesHeading: "Recent traces",
    tracesNote:
      "Last finished spans (in-memory, lost on restart). Newest at top. Same spans exported to SigNoz when MCP_TELEGRAM_TELEMETRY=on; sampling 100%.",
    tracesEmpty: "No spans recorded yet.",
    colSpan: "Span",
    colTraceId: "Trace ID",
    colDurationMs: "Duration (ms)",
    colStatus: "Status",
    colAttributes: "Attributes",
    metricsHeading: "Process metrics",
    metricsNote: "Cumulative since process start. Same numbers exported to SigNoz when MCP_TELEGRAM_TELEMETRY=on.",
    gaugesHeading: "Gauges",
    countersHeading: "Counters",
    histogramsHeading: "Latency histograms",
    colMetric: "Metric",
    colLabels: "Labels",
    colValue: "Value",
    colTotal: "Total",
    colCount: "Count",
    dataSources:
      "Data sources: SQLite usage_log (daily/clients/users), in-memory ring buffer (errors, lost on restart), in-process counters/histograms/gauges (metrics, lost on restart). See SECURITY.md for the full privacy contract.",
  },
} as const;
