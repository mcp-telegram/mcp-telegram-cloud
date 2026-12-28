import type { MessageKey, Messages, Translate } from "../i18n/index.js";
import { en } from "../i18n/messages/en.js";

export type QrSectionProps = {
  /** Localized "Loading QR code…" status text. */
  loadingText: string;
  /** Localized strings for the 2FA cloud-password step (revealed by the island
   *  when Telegram requires a password). */
  twoFactor: {
    title: string;
    description: string;
    passwordLabel: string;
    showPassword: string;
    hidePassword: string;
    /** Label before the hint the user has set in Telegram. */
    hint: string;
    submit: string;
  };
};

/**
 * The QR display block shared by Login, Add-Account, and OAuth Authorize.
 * Hidden until the qr-flow island reveals it. DOM ids match the island's
 * contract (#qr-section, #qr-container, #status, #result, and the 2FA block
 * #password-section / #tfa-password / #tfa-toggle / #tfa-hint / #tfa-submit).
 */
export function QrSection({ loadingText, twoFactor }: QrSectionProps) {
  return (
    <>
      <div id="qr-section" style={{ display: "none", textAlign: "center" }}>
        <div
          id="qr-container"
          style={{ display: "flex", justifyContent: "center", minHeight: 200, alignItems: "center" }}
        >
          <div className="spinner" />
        </div>
        <div id="status" role="status" className="muted" style={{ marginTop: 12 }}>
          {loadingText}
        </div>

        {/* 2FA cloud-password step — hidden until the island receives a
            `password_needed` event, then revealed below the status line. */}
        <div id="password-section" style={{ display: "none", marginTop: 16, textAlign: "start" }}>
          <h2 style={{ fontSize: 18, marginBottom: 6 }}>{twoFactor.title}</h2>
          <p className="muted" style={{ marginBottom: 12 }}>
            {twoFactor.description}
          </p>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 12 }}>
            <label id="tfa-label" htmlFor="tfa-password" style={{ fontSize: 14, fontWeight: 600 }}>
              {twoFactor.passwordLabel}
            </label>
            <button
              type="button"
              id="tfa-toggle"
              aria-controls="tfa-password"
              aria-labelledby="tfa-toggle tfa-label"
              data-show={twoFactor.showPassword}
              data-hide={twoFactor.hidePassword}
              className="text-button"
            >
              {twoFactor.showPassword}
            </button>
          </div>
          <input
            id="tfa-password"
            type="password"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            aria-describedby="tfa-hint-text"
            style={{ display: "block", width: "100%", margin: "8px 0 12px" }}
          />
          <p id="tfa-hint" className="muted" style={{ display: "none", margin: "0 0 12px", overflowWrap: "anywhere" }}>
            {twoFactor.hint} <bdi id="tfa-hint-text" />
          </p>
          <button type="button" id="tfa-submit">
            {twoFactor.submit}
          </button>
        </div>
      </div>
      <div id="result" style={{ display: "none" }} />
    </>
  );
}

/**
 * data-msg-status-* and data-msg-error-* attributes for the qr-flow island
 * (see islands/qr-status.ts): localized texts for the SSE status and error codes. English pages (and unknown locales,
 * which resolve to the English catalog) get NONE, so the island keeps showing the
 * server's English `message` verbatim - the OAuth page directory reviewers use
 * stays exactly as before. The 2FA line is empty on purpose: the password section
 * below already shows its title and description.
 */
export function qrIslandAttrs(messages: Messages, t: Translate, scanKey: MessageKey): Record<string, string> {
  if (messages === en) return {};
  return {
    "data-msg-status-starting": t("common.qrLoading"),
    "data-msg-status-scan": t(scanKey),
    "data-msg-status-password": "",
    "data-msg-status-password-rejected": t("twoFactor.wrongPassword"),
    "data-msg-error-busy": t("qrError.busy"),
    "data-msg-error-timed-out": t("qrError.timedOut"),
    "data-msg-error-password-attempts": t("qrError.passwordAttempts"),
    "data-msg-error-account-check": t("qrError.accountCheck"),
    "data-msg-error-already-primary": t("qrError.alreadyPrimary"),
  };
}

/** Spinner keyframes + class — append to a page's CSS. */
export const qrCss = `
.spinner { width: 32px; height: 32px; border: 3px solid rgba(0,0,0,.1); border-top-color: #007AFF; border-radius: 50%; animation: spin 0.8s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
#qr-container img { width: 220px; height: 220px; }
.step { padding: 8px 0; font-size: 14px; }
`;
