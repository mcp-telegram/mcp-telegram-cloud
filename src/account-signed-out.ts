/** What names an account to its owner. */
export interface NamedAccount {
  accountId: number;
  telegramUserId: string;
  label: string | null;
}

export const SESSION_REVOKED_MSG =
  "Telegram session was revoked or expired. Please reconnect: Disconnect → Connect again in your app settings.";

/** Telegram signed an account out, so the call was not made. The message is for the user. */
export class SignedOutError extends Error {}

/**
 * The primary session is over, and the whole connection ends with it. A call to a secondary
 * account fails too: ending that session in Telegram is how a user cuts off a lost device.
 */
export class PrimarySignedOutError extends SignedOutError {
  constructor() {
    super(SESSION_REVOKED_MSG);
    this.name = "PrimarySignedOutError";
  }
}

/**
 * Telegram signed a SECONDARY account out (the user ended the session, or the account is gone).
 * The primary account and the connector itself are fine, so the advice is to add this account
 * again, not to reconnect the connector. The account stays attached and active: falling back to
 * another one by itself could send a message from the wrong account.
 */
export class AccountSignedOutError extends SignedOutError {
  constructor(readonly account: NamedAccount) {
    const name = `@${account.telegramUserId}${account.label ? ` (${account.label})` : ""}`.replace(/\s+/g, " ");
    super(
      `Telegram signed this account out: [${account.accountId}] ${name}. Your other accounts are not affected, and none of them was used instead. ` +
        "To use it again, run telegram-accounts-add and scan the QR code with this very account. " +
        "To work from another account, ask the user which one, then run telegram-accounts-switch.",
    );
    this.name = "AccountSignedOutError";
  }
}
