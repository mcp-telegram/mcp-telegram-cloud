import { expect, mock, test } from "bun:test";

// The system resolver ignores abort signals: a name whose DNS server stays silent used to
// hold the request far past its timeout.
mock.module("node:dns/promises", () => ({
  lookup: () => new Promise((_, reject) => setTimeout(() => reject(new Error("SERVFAIL")), 300)),
}));
const { fetchUrlSafely, pendingLookupCount } = await import("../url-fetcher.js");

test("the timeout covers the DNS lookup, and its late failure goes nowhere", async () => {
  const unhandled: unknown[] = [];
  const note = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", note);
  const started = performance.now();
  const res = await fetchUrlSafely("https://silent.example/a", { maxBytes: 1024, timeoutMs: 30 });
  expect(!res.ok && res.reason).toBe("timeout");
  expect(performance.now() - started).toBeLessThan(200);
  // The lookup itself is still running and must stay visible to whoever limits them.
  expect(pendingLookupCount()).toBe(1);
  await Bun.sleep(400);
  expect(pendingLookupCount()).toBe(0);
  process.off("unhandledRejection", note);
  expect(unhandled).toEqual([]);
});
