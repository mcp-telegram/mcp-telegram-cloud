import assert from "node:assert/strict";
import { describe, it } from "node:test";

const { scanText, BLACKLIST } = await import("../telemetry/check-telemetry-core.js");

describe("check-telemetry scanText", () => {
  it("flags raw userId in logger.warn attrs", () => {
    const findings = scanText(`logger.warn("revoke", { component: "x", userId, event: "y" });`, "f.ts");
    assert.equal(findings.length, 1);
    assert.equal(findings[0].key, "userId");
  });

  it("ignores logUser(...)-wrapped values on the same line", () => {
    const findings = scanText(`logger.info("issued", { userId: logUser(uid), event: "ok" });`, "f.ts");
    assert.equal(findings.length, 0);
  });

  it("respects // telemetry-allow", () => {
    const findings = scanText(
      `logger.info("mount", { username: publicHandle }); // telemetry-allow: public operator handle`,
      "f.ts",
    );
    assert.equal(findings.length, 0);
  });

  it("flags multiple PII keys in a single call", () => {
    const findings = scanText(`logger.error("oops", { userId, peer, messageText });`, "f.ts");
    const keys = findings.map((f) => f.key).sort();
    assert.deepEqual(keys, ["messageText", "peer", "userId"]);
  });

  it("flags PII inside recordError() too (not just logger.*)", () => {
    const findings = scanText(`recordError("boom", { authKey: "x" });`, "f.ts");
    assert.equal(findings.length, 1);
    assert.equal(findings[0].key, "authKey");
  });

  it("does not flag non-logger calls (false-positive guard)", () => {
    const findings = scanText(`const r = someOtherFn("x", { userId, peer });`, "f.ts");
    assert.equal(findings.length, 0);
  });

  it("scans across multi-line attrs object (up to 20 lines)", () => {
    const text = `
logger.warn("multi", {
  component: "x",
  event: "y",
  peer: "secret-peer-id",
});
`;
    const findings = scanText(text, "f.ts");
    assert.equal(findings.length, 1);
    assert.equal(findings[0].key, "peer");
  });

  it("BLACKLIST contains expected categories", () => {
    // Sanity that we did not accidentally drop a category in a refactor.
    for (const expected of ["userId", "peer", "messageText", "phone", "authKey", "accessToken", "code", "state"]) {
      assert.ok((BLACKLIST as readonly string[]).includes(expected), `BLACKLIST missing required key: ${expected}`);
    }
  });

  it("does not match similarly-named non-blacklisted keys (e.g. userIdHash, peerCount)", () => {
    const findings = scanText(`logger.info("ok", { userIdHash: "x", peerCount: 5 });`, "f.ts");
    assert.equal(findings.length, 0);
  });

  it("flags PII inside dynamic logger[level](...) bracket form", () => {
    // src/middleware/access-log.ts uses `logger[level](...)`; without bracket
    // support the grep gate is silent on that single callsite.
    const findings = scanText(`logger[level]("req", { component: "http", userId });`, "f.ts");
    assert.equal(findings.length, 1);
    assert.equal(findings[0].key, "userId");
  });

  it("does not match obj.logger[x](...) — only the bare logger identifier", () => {
    // The negative lookbehind ensures we don't scan `deps.logger[level](...)`
    // or `something.logger[x](...)` — the codebase always imports `logger`
    // as a bare top-level binding.
    const findings = scanText(`deps.logger[level]("msg", { userId });`, "f.ts");
    assert.equal(findings.length, 0);
  });

  it("flags PII in span.setAttributes(...) — Phase C tracer guard", () => {
    // The span.setAttributes(attrs) bulk-set form takes an object literal,
    // mirroring logger.<level>(msg, attrs). Without grep coverage the runtime
    // guard would only catch logger callsites.
    const findings = scanText(`span.setAttributes({ component: "http", userId: "raw" });`, "f.ts");
    assert.equal(findings.length, 1);
    assert.equal(findings[0].key, "userId");
  });

  it("looks past placeholders of a template message to the attrs object", () => {
    const text = `logger.warn(\`Tool \${name} failed: \${fn({ a: 1 })}\`, {
  component: "x",
  peer,
});`;
    const findings = scanText(text, "f.ts");
    assert.deepEqual(
      findings.map((f) => [f.key, f.line, f.kind]),
      [["peer", 3, "raw"]],
    );
  });

  it("requires userId and client on every caller event (cloud#40)", () => {
    // Spelled out: a name dropped from CALLER_EVENTS must fail here.
    for (const event of [
      "tool.call",
      "tool.duration",
      "tool.error",
      "tool.auth_error",
      "tool.not_connected",
      "rate_limit.exceeded",
    ]) {
      const missing = scanText(`logger.warn("x", { event: "${event}", count: 1 });`, "f.ts");
      assert.deepEqual(
        missing.map((f) => [f.key, f.kind]),
        [
          ["userId", "missing"],
          ["client", "missing"],
        ],
        event,
      );
    }
    const half = scanText(`logger.warn("x", { event: "tool.error", userId: logUser(uid) });`, "f.ts");
    assert.deepEqual(
      half.map((f) => f.key),
      ["client"],
    );
  });

  it("does not count commented-out fields and reads any quotes around the event name", () => {
    for (const attrs of [
      `event: "tool.error",\n  // ...caller,\n`,
      `event: "tool.error", /* ...callerLogFields(owner) */`,
      `event: "tool.call",\n  // userId: logUser(uid),\n  //client: name,\n`,
      `event: 'tool.error'`,
      `event: "tool.error", ...callerLogFields`,
    ]) {
      const findings = scanText(`logger.warn("x", { ${attrs} });`, "f.ts");
      assert.deepEqual(
        findings.filter((f) => f.kind === "missing").map((f) => f.key),
        ["userId", "client"],
        attrs,
      );
    }
    assert.deepEqual(scanText(`logger.warn("x", { event: "tool.error", path: "https://a", ...caller });`, "f.ts"), []);
  });

  it("a commented-out hashed id does not hide a raw one below it (review finding)", () => {
    const text = `logger.info("x", {
  // userId: logUser(userId),
  userId,
});`;
    assert.deepEqual(
      scanText(text, "f.ts").map((f) => [f.key, f.line, f.kind]),
      [["userId", 3, "raw"]],
    );
  });

  it("accepts a caller spread or both keys, and leaves other events alone", () => {
    for (const attrs of [
      `event: "tool.error", ...caller`,
      `event: "rate_limit.exceeded", ...callerLogFields(owner)`,
      `event: "tool.call", userId: logUser(uid), client: name`,
      `event: "server.start"`,
    ]) {
      assert.deepEqual(scanText(`logger.info("x", { ${attrs} });`, "f.ts"), [], attrs);
    }
  });
});
