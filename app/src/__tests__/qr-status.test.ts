import { describe, expect, it } from "bun:test";
import { statusText } from "../islands/qr-status.js";

const STARTING = "Загрузка QR-кода…";
const SCAN = "Отсканируйте QR-код в Telegram";
const REJECTED = "Неверный облачный пароль. Попробуйте ещё раз.";
const page = {
  msgStatusStarting: STARTING,
  msgStatusScan: SCAN,
  msgStatusPassword: "",
  msgStatusPasswordRejected: REJECTED,
} as DOMStringMap;

describe("statusText (QR status localization)", () => {
  it("shows the page's localized text for each known code", () => {
    expect(statusText({ message: "Starting QR login...", code: "starting" }, page)).toBe(STARTING);
    expect(statusText({ message: "Scan the QR code with Telegram", code: "scan" }, page)).toBe(SCAN);
    expect(statusText({ message: "Incorrect…", code: "password_rejected" }, page)).toBe(REJECTED);
  });

  it("honours an empty localized text (the page hides the line)", () => {
    expect(statusText({ message: "Two-factor authentication enabled", code: "password_required" }, page)).toBe("");
  });

  it("falls back to the server message without a code, or with an unknown one", () => {
    expect(statusText({ message: "Plain" }, page)).toBe("Plain");
    expect(statusText({ message: "Future", code: "brand_new_code" }, page)).toBe("Future");
  });

  it("falls back when the page lacks the attribute (older markup)", () => {
    expect(statusText({ message: "Scan it", code: "scan" }, {} as DOMStringMap)).toBe("Scan it");
  });

  it("never lets a network code pick arbitrary or prototype keys", () => {
    const ds = { ...page, msgOther: "secret" } as DOMStringMap;
    for (const code of ["__proto__", "constructor", "toString", "msgOther", "msgStatusScan"]) {
      expect(statusText({ message: "fallback", code }, ds)).toBe("fallback");
    }
  });

  it("tolerates junk payloads", () => {
    expect(statusText({ message: 42, code: 7 }, page)).toBe("");
    expect(statusText({}, page)).toBe("");
  });
  it("keeps the localized wrong-password error when Telegram re-asks for the password", () => {
    // Real 2FA order: required -> (wrong password) rejected -> required again
    const required = { message: "Two-factor authentication enabled", code: "password_required" };
    const rejected = { message: "Incorrect cloud password", code: "password_rejected" };
    expect(statusText(required, page, undefined)).toBe("");
    expect(statusText(rejected, page, "password_required")).toBe(REJECTED);
    expect(statusText(required, page, "password_rejected")).toBeNull();
  });

  it("English pages (no attributes) keep the old server lines in the same sequence", () => {
    const en = {} as DOMStringMap;
    const required = { message: "Two-factor authentication enabled", code: "password_required" };
    const rejected = { message: "Incorrect cloud password", code: "password_rejected" };
    expect(statusText(rejected, en, "password_required")).toBe("Incorrect cloud password");
    expect(statusText(required, en, "password_rejected")).toBe("Two-factor authentication enabled");
  });

  it("works where Object.hasOwn is missing (Safari < 15.4)", () => {
    const saved = Object.hasOwn;
    // @ts-expect-error simulating an old browser
    Object.hasOwn = undefined;
    try {
      expect(statusText({ message: "Scan it", code: "scan" }, page)).toBe(SCAN);
      expect(statusText({ message: "Scan it", code: "scan" }, {} as DOMStringMap)).toBe("Scan it");
      expect(statusText({ message: "fallback", code: "__proto__" }, page)).toBe("fallback");
    } finally {
      Object.hasOwn = saved;
    }
  });
});
