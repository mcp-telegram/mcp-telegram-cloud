/**
 * The cloud-password prompt of the qr-flow island: the field, its show/hide toggle, the hint the user
 * once set in Telegram, and the POST that delivers the password to the waiting login. Works on the few
 * DOM members it needs, so it is tested without a browser.
 */
type Shown = { style: { display: string } };
type KeyDown = { key: string; repeat: boolean; isComposing: boolean };
type Field = {
  value: string;
  type: string;
  disabled: boolean;
  focus(): void;
  select(): void;
  addEventListener(type: "keydown", f: (e: KeyDown) => void): void;
};
type Button = { disabled: boolean; addEventListener(type: "click", f: () => void): void };
type Toggle = Omit<Button, "disabled"> & { textContent: string | null; dataset: DOMStringMap };

export interface PasswordFormElements {
  section: Shown | null;
  input: Field | null;
  submit: Button | null;
  toggle: Toggle | null;
  hint: Shown | null;
  hintText: { textContent: string | null } | null;
}

export interface PasswordFormOptions {
  /** Deliver the password; resolves with whether the server took it, rejects on a network error. */
  send(loginId: string, password: string): Promise<boolean>;
  /** The server no longer waits for this password. */
  onLost(): void;
}

export function passwordForm(
  { section, input, submit, toggle, hint, hintText }: PasswordFormElements,
  { send, onLost }: PasswordFormOptions,
) {
  let loginId = "";
  // Set while the form waits for the user; every prompt, send and close starts a new turn, and the
  // answer to a POST of an earlier turn changes nothing.
  let waiting = false;
  let turn = 0;

  const setVisible = (visible: boolean) => {
    if (input) input.type = visible ? "text" : "password";
    if (toggle) toggle.textContent = (visible ? toggle.dataset.hide : toggle.dataset.show) ?? "";
  };
  const setWaiting = (on: boolean) => {
    waiting = on;
    if (input) input.disabled = !on;
    if (submit) submit.disabled = !on;
  };
  const setHint = (text: string) => {
    if (hintText) hintText.textContent = text;
    if (hint) hint.style.display = text ? "block" : "none";
  };

  const deliver = () => {
    const value = input?.value ?? "";
    if (!waiting || !value || !loginId) return;
    setWaiting(false);
    const mine = ++turn;
    send(loginId, value).then(
      (taken) => {
        if (taken || mine !== turn) return;
        setWaiting(true);
        onLost();
      },
      // A network hiccup: the server has not seen the password, let the user retry.
      () => {
        if (mine === turn) setWaiting(true);
      },
    );
  };
  submit?.addEventListener("click", deliver);
  // Holding Enter must not spend the next attempt on the same password.
  input?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.repeat && !e.isComposing) deliver();
  });
  toggle?.addEventListener("click", () => {
    setVisible(input?.type === "password");
    input?.focus();
  });

  return {
    /** Ask for the password. After a wrong one it stays, selected: it can be looked at, or typed over. */
    prompt(id: string, hintFromTelegram: string | undefined) {
      loginId = id;
      turn++;
      setHint(hintFromTelegram?.trim() ?? "");
      if (section) section.style.display = "block";
      setWaiting(true);
      input?.focus();
      input?.select();
    },
    /** The attempt is over, whatever its outcome: nothing of the password stays on the page. */
    close() {
      loginId = "";
      turn++;
      setWaiting(false);
      if (input) input.value = "";
      setVisible(false);
      setHint("");
      if (section) section.style.display = "none";
    },
  };
}
