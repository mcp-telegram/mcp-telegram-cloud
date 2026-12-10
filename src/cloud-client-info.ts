import { readFileSync } from "node:fs";
import type { TelegramClientInfo } from "@overpod/mcp-telegram/service";
import { config } from "./config.js";

/**
 * Cloud release from the root package.json, which every release bumps and the image ships at
 * /app/package.json. Read with fs rather than a JSON import: tsconfig has no resolveJsonModule.
 */
export function cloudVersion(path: URL = new URL("../package.json", import.meta.url)): string {
  try {
    const version = (JSON.parse(readFileSync(path, "utf8")) as { version?: unknown }).version;
    return typeof version === "string" && version ? version : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * How cloud connections introduce themselves to Telegram (Settings > Devices). Without it every
 * user saw an anonymous "Linux 1.0" device next to the app title.
 */
export const CLOUD_CLIENT_INFO: TelegramClientInfo = {
  deviceModel: config.brandName,
  appVersion: cloudVersion(),
};
