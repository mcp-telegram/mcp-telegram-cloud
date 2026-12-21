// `src/config.ts` validates env at import time; tool-registry pulls it in transitively.
process.env.ISSUER ??= "https://tl-parse-error-fields-test.invalid";
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "stub";

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TypeNotFoundError } from "teleproto/errors/Common.js";

const { tlParseErrorFields, loggableToolError } = await import("../tool-registry.js");

describe("tlParseErrorFields", () => {
  it("logs the unknown constructor and the remaining byte count, never the bytes", () => {
    const e = new TypeNotFoundError(0x5e1a2b3c, Buffer.from("secret message text"));
    // The message keeps the id on its second line, which loggableToolError drops.
    assert.equal(loggableToolError(e.message).includes("5e1a2b3c"), false);
    assert.deepEqual(tlParseErrorFields(e), { tlConstructorId: "0x5e1a2b3c", tlRemainingBytes: 19 });
    assert.equal(JSON.stringify(tlParseErrorFields(e)).includes("secret"), false);
  });

  it("formats a negative (signed) id as unsigned hex", () => {
    const e = new TypeNotFoundError(-1, Buffer.alloc(0));
    assert.deepEqual(tlParseErrorFields(e), { tlConstructorId: "0xffffffff", tlRemainingBytes: 0 });
  });

  it("finds it in a wrapping error's cause, as core media errors keep it", () => {
    const wrapped = Object.assign(new Error("Telegram refused the download"), {
      cause: new TypeNotFoundError(0x1234, Buffer.alloc(8)),
    });
    assert.deepEqual(tlParseErrorFields(wrapped), { tlConstructorId: "0x00001234", tlRemainingBytes: 8 });
  });

  it("adds nothing for other errors", () => {
    assert.deepEqual(tlParseErrorFields(new Error("400: MSG_ID_INVALID")), {});
    assert.deepEqual(tlParseErrorFields("string error"), {});
    assert.deepEqual(tlParseErrorFields({ invalidConstructorId: "x" }), {});
  });
});

describe("media tools log the TL parse fields too", () => {
  it("adds them to the media tool.error event", async () => {
    const { logger } = await import("../logger.js");
    const { mediaToolOnError } = await import("../media-errors.js");
    const original = logger.warn;
    const seen: Record<string, unknown>[] = [];
    logger.warn = ((_msg: string, attrs?: Record<string, unknown>) => {
      seen.push(attrs ?? {});
    }) as typeof logger.warn;
    try {
      mediaToolOnError("telegram-download-media")(new TypeNotFoundError(0xabc, Buffer.alloc(3)));
    } finally {
      logger.warn = original;
    }
    assert.equal(seen.at(-1)?.tlConstructorId, "0x00000abc");
    assert.equal(seen.at(-1)?.tlRemainingBytes, 3);
  });
});
