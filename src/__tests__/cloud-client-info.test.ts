// `src/config.ts` validates env at import time.
process.env.ISSUER ??= "https://cloud-client-info-test.invalid";
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "stub";

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import type { TelegramService } from "@overpod/mcp-telegram/service";
import type { Api } from "teleproto/tl/index.js";

const { CLOUD_CLIENT_INFO, cloudVersion } = await import("../cloud-client-info.js");
const { config } = await import("../config.js");
const { SessionManager } = await import("../session-manager.js");
const { buildQrTelegramClient } = await import("../qr-login-core.js");
const { TOOLS } = await import("../tools.js");

const rootPackage = JSON.parse(
  (await import("node:fs")).readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as { version: string };

describe("cloud client info", () => {
  it("names the device after the brand and the cloud release", () => {
    assert.equal(CLOUD_CLIENT_INFO.deviceModel, config.brandName);
    assert.equal(CLOUD_CLIENT_INFO.appVersion, rootPackage.version);
  });

  it("falls back to 'unknown' when package.json is missing or has no version", () => {
    const dir = mkdtempSync(join(tmpdir(), "cloud-version-"));
    writeFileSync(join(dir, "package.json"), "{}");
    assert.equal(cloudVersion(pathToFileURL(join(dir, "package.json"))), "unknown");
    assert.equal(cloudVersion(pathToFileURL(join(dir, "missing.json"))), "unknown");
  });

  it("is what the session pool builds every Telegram client with", () => {
    const sessions = new SessionManager(":memory:");
    const telegram = sessions.createTempTelegram() as unknown as { clientInfo: { deviceModel: string } };
    assert.equal(telegram.clientInfo.deviceModel, config.brandName);
    sessions.close();
  });

  it("is what the QR login sends to Telegram, where the authorization is created", () => {
    const client = buildQrTelegramClient() as unknown as { _initRequest: Api.InitConnection };
    assert.equal(client._initRequest.deviceModel, config.brandName);
    assert.equal(client._initRequest.appVersion, rootPackage.version);
  });
});

describe("telegram-create-group output", () => {
  it("lists the users that were not invited next to the created group", async () => {
    const tool = TOOLS.find((t) => t.name === "telegram-create-group");
    assert.ok(tool);
    const telegram = {
      createGroup: async () => ({
        id: "9001",
        title: "Team",
        type: "supergroup",
        notInvited: [{ user: "@somebot", reason: "BOT_GROUPS_BLOCKED" }],
      }),
    } as unknown as TelegramService;
    const result = await tool.handler(
      { title: "Team", users: ["@friend", "@somebot"], supergroup: true, forum: false },
      {
        telegram,
      } as never,
    );
    const text = result.content.map((c) => ("text" in c ? c.text : "")).join("\n");
    assert.ok(!result.isError);
    assert.match(text, /Created supergroup: Team/);
    assert.match(text, /Not invited \(1\): @somebot \(BOT_GROUPS_BLOCKED\)/);
  });
});
