process.env.ISSUER ??= "https://test.example.com";
process.env.TELEGRAM_API_ID ??= "12345";
process.env.TELEGRAM_API_HASH ??= "test-hash";

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import type { TelegramService } from "@overpod/mcp-telegram/service";

const { SessionManager } = await import("../session-manager.js");
const { logger, logUser } = await import("../logger.js");

type Stub = { onUsernameLookup?: (outcome: string) => void };

function makeManager(built: Stub[]) {
  return new SessionManager(":memory:", () => {
    let session = "";
    const stub = {
      connect: async () => true,
      isConnected: () => true,
      ensureConnected: async () => true,
      disconnect: async () => {},
      logOut: async () => true,
      setSessionString: (s: string) => {
        session = s;
      },
      getSessionString: () => session,
    };
    built.push(stub as Stub);
    return stub as unknown as TelegramService;
  });
}

describe("username lookups in the log", () => {
  const spy = spyOn(logger, "info");
  afterEach(() => spy.mockClear());

  const lookups = () =>
    spy.mock.calls.map((c) => c[1]).filter((f) => f?.event === "telegram.username_lookup") as Record<string, unknown>[];

  it("reports lookups of every client in the pool under its owner", async () => {
    const built: Stub[] = [];
    const sm = makeManager(built);
    sm.saveSessionString("alice", "s1");
    await sm.getOrCreateSession("alice");
    const accountId = sm.addAccount("alice", "777", "s2", "second");
    sm.setActiveAccount("alice", accountId);
    await sm.ensureActiveSession("alice");
    const imported = sm.createTempTelegram();
    await sm.completeLogin("bob", "9", "s3", imported);

    expect(built).toHaveLength(3);
    for (const stub of built) stub.onUsernameLookup?.("telegram");
    expect(lookups()).toEqual(
      ["alice", "alice", "bob"].map((user) => ({
        component: "telegram",
        event: "telegram.username_lookup",
        outcome: "telegram",
        userId: logUser(user),
      })),
    );
  });
});
