import { describe, expect, it } from "bun:test";
import { ru } from "../i18n/messages/ru.js";
import { render } from "../pages/settings.js";

const base = { username: "overpod", enabled: false, todayCount: 3, dailyLimit: 0 };

describe("settings page render (SSR)", () => {
  it("emits a full HTML document", () => {
    const html = render({ ...base, locale: "en" });
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain("<title>");
  });

  it("renders English copy with lang=en dir=ltr", () => {
    const html = render({ ...base, locale: "en" });
    expect(html).toContain('lang="en"');
    expect(html).toContain('dir="ltr"');
    expect(html).toContain("Settings");
  });

  it("renders Russian copy with lang=ru", () => {
    const html = render({ ...base, locale: "ru" });
    expect(html).toContain('lang="ru"');
    expect(html).toContain("Настройки");
  });

  it("sets dir=rtl for Arabic (copy falls back to English until translated)", () => {
    const html = render({ ...base, locale: "ar" });
    expect(html).toContain('dir="rtl"');
  });

  it("always bakes in noindex (functional-only host)", () => {
    expect(render({ ...base, locale: "en" })).toContain('content="noindex, nofollow"');
  });

  it("shows the account username", () => {
    expect(render({ ...base, locale: "en", username: "alice" })).toContain("@alice");
  });

  it("English keeps the old wording for the irreversible-actions row", () => {
    const html = render({ ...base, locale: "en", enabled: true });
    expect(html).toContain("Destructive tools");
    expect(html).toContain("Enabled");
    expect(render({ ...base, locale: "en" })).toContain("Disabled");
  });

  it("translates the irreversible-actions row and its state", () => {
    const on = render({ ...base, locale: "ru", enabled: true });
    expect(on).toContain(ru.settings.destructiveTools);
    expect(on).toContain(ru.settings.enabled);
    expect(on).not.toContain("Destructive tools");
    expect(render({ ...base, locale: "ru" })).toContain(ru.settings.disabled);
  });

  it("shows the toggle result localized, preferring notice over the English flash", () => {
    const html = render({ ...base, locale: "ru", notice: "on", flash: "Destructive tools enabled." });
    expect(html).toContain(ru.settings.turnedOn);
    expect(html).not.toContain("Destructive tools enabled.");
    expect(render({ ...base, locale: "ru", notice: "off" })).toContain(ru.settings.turnedOff);
    expect(render({ ...base, locale: "en", flash: "Saved elsewhere" })).toContain("Saved elsewhere");
  });

  it("the switch-off button says what it does (not Disconnect), localized", () => {
    const en = render({ ...base, locale: "en", enabled: true });
    expect(en).toContain("Turn off");
    expect(en).not.toContain("Disconnect");
    expect(render({ ...base, locale: "ru", enabled: true })).toContain(ru.settings.turnOff);
  });

  it("the switch-on button says Turn on (not Save), localized", () => {
    const en = render({ ...base, locale: "en", enabled: false });
    expect(en).toContain("Turn on");
    expect(en).not.toContain(">Save<");
    expect(render({ ...base, locale: "ru", enabled: false })).toContain(ru.settings.turnOn);
  });
});
