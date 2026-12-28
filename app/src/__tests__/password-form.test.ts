import { describe, expect, it } from "bun:test";
import { passwordForm } from "../islands/password-form.js";

type Sent = { id: string; password: string; answer: (taken: boolean) => void; fail: () => void };

function setup() {
  const calls: string[] = [];
  const sent: Sent[] = [];
  let lost = 0;
  const on = {
    toggle: () => {},
    submit: () => {},
    key: (_: { key: string; repeat: boolean; isComposing: boolean }) => {},
  };
  const shown = () => ({ style: { display: "none" } });
  const input = {
    value: "",
    type: "password",
    disabled: false,
    focus: () => void calls.push("focus"),
    select: () => void calls.push("select"),
    addEventListener: (_: "keydown", f: typeof on.key) => {
      on.key = f;
    },
  };
  const el = {
    section: shown(),
    input,
    submit: {
      disabled: false,
      addEventListener: (_: "click", f: () => void) => {
        on.submit = f;
      },
    },
    toggle: {
      textContent: "Show" as string | null,
      dataset: { show: "Show", hide: "Hide" } as DOMStringMap,
      addEventListener: (_: "click", f: () => void) => {
        on.toggle = f;
      },
    },
    hint: shown(),
    hintText: { textContent: "" as string | null },
  };
  const form = passwordForm(el, {
    send: (id, password) =>
      new Promise((resolve, reject) => {
        sent.push({ id, password, answer: resolve, fail: () => reject(new Error("offline")) });
      }),
    onLost: () => {
      lost++;
    },
  });
  const enter = (e: Partial<{ key: string; repeat: boolean; isComposing: boolean }> = {}) =>
    on.key({ key: "Enter", repeat: false, isComposing: false, ...e });
  const type = (value: string) => {
    input.value = value;
  };
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { ...el, on, calls, sent, form, enter, type, settle, lost: () => lost };
}

describe("the cloud-password prompt", () => {
  it("shows and hides what is typed, and keeps the text", () => {
    const f = setup();
    f.type("пароль");
    f.on.toggle();
    expect([f.input.type, f.toggle.textContent, f.input.value]).toEqual(["text", "Hide", "пароль"]);
    f.on.toggle();
    expect([f.input.type, f.toggle.textContent, f.input.value]).toEqual(["password", "Show", "пароль"]);
  });

  it("shows the hint only when Telegram has sent one", () => {
    const f = setup();
    f.form.prompt("a", "  первая машина ");
    expect([f.hint.style.display, f.hintText.textContent]).toEqual(["block", "первая машина"]);
    for (const none of ["", "  ", undefined]) {
      f.form.prompt("a", none);
      expect([f.hint.style.display, f.hintText.textContent]).toEqual(["none", ""]);
    }
  });

  it("keeps a wrong password, selected, so that it can be looked at or typed over", () => {
    const f = setup();
    f.form.prompt("a", "");
    expect(f.section.style.display).toBe("block");
    f.type("wrong");
    f.on.toggle();
    f.on.submit();
    expect(f.sent.map((s) => [s.id, s.password])).toEqual([["a", "wrong"]]);
    expect([f.input.disabled, f.submit.disabled]).toEqual([true, true]);
    f.calls.length = 0;
    f.form.prompt("a", "");
    expect([f.input.value, f.input.type, f.input.disabled, f.submit.disabled]).toEqual(["wrong", "text", false, false]);
    expect(f.calls).toEqual(["focus", "select"]);
  });

  it("leaves nothing of the password on the page when the attempt is over", () => {
    const f = setup();
    f.form.prompt("a", "hint");
    f.type("secret");
    f.on.toggle();
    f.form.close();
    expect([f.input.value, f.input.type, f.toggle.textContent, f.section.style.display]).toEqual([
      "",
      "password",
      "Show",
      "none",
    ]);
    expect([f.hint.style.display, f.hintText.textContent]).toEqual(["none", ""]);
    // Nothing goes out without a login that waits for it.
    f.type("secret");
    f.enter();
    expect(f.sent).toHaveLength(0);
  });

  it("sends once per press: not again while sending, when Enter is held, or inside an input method", () => {
    const f = setup();
    f.form.prompt("a", "");
    f.enter();
    f.type("x");
    f.enter({ key: "a" });
    f.enter({ isComposing: true });
    expect(f.sent).toHaveLength(0);
    f.enter();
    f.enter();
    f.on.submit();
    expect(f.sent).toHaveLength(1);
    f.form.prompt("a", "");
    f.enter({ repeat: true });
    expect(f.sent).toHaveLength(1);
    f.enter();
    expect(f.sent).toHaveLength(2);
  });

  it("lets the user retry after a network error, and says so when the login is gone", async () => {
    const f = setup();
    f.form.prompt("a", "");
    f.type("x");
    f.enter();
    f.sent[0]?.fail();
    await f.settle();
    expect([f.input.disabled, f.lost()]).toEqual([false, 0]);
    f.enter();
    f.sent[1]?.answer(false);
    await f.settle();
    expect([f.input.disabled, f.lost()]).toEqual([false, 1]);
    f.enter();
    f.sent[2]?.answer(true);
    await f.settle();
    // Taken: wait for what Telegram says.
    expect([f.input.disabled, f.lost()]).toEqual([true, 1]);
  });

  it("ignores the late answer to an earlier send", async () => {
    for (const late of ["fail", "refuse"] as const) {
      const f = setup();
      f.form.prompt("a", "");
      f.type("one");
      f.enter();
      f.form.prompt("a", "");
      f.type("two");
      f.enter();
      if (late === "fail") f.sent[0]?.fail();
      else f.sent[0]?.answer(false);
      await f.settle();
      expect([f.input.disabled, f.lost(), f.sent.length]).toEqual([true, 0, 2]);
      f.form.close();
      f.sent[1]?.fail();
      await f.settle();
      expect(f.input.disabled).toBe(true);
    }
  });
});
