process.env.ISSUER ??= "https://tool-registry-shared-schemas-test.invalid";
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "stub";

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { TelegramService } from "@overpod/mcp-telegram/service";

const { registerAllTools } = await import("../tool-registry.js");
const { readValidationError } = await import("../tool-call-interceptor.js");
const { TOOLS } = await import("../tools.js");

const DEPS = { getTelegram: () => ({}) as TelegramService, requireConnection: async () => null };
const NAMES = TOOLS.map((tool) => tool.name).sort();
/** Copied before any registration, so that code changing a definition cannot change what it is compared with. */
const SHAPES = new Map(TOOLS.map((tool) => [tool.name, tool.inputSchema && { ...tool.inputSchema }]));

type Register = McpServer["registerTool"];

/** One session's server; `wrap` sees every registration on its way to the SDK. */
function session(wrap: (register: Register) => Register = (register) => register): McpServer {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  server.registerTool = wrap(server.registerTool.bind(server) as Register);
  registerAllTools(server, TOOLS, DEPS);
  return server;
}

/** The schema object the SDK keeps for each tool of one session. */
function storedSchemas(): Map<string, unknown> {
  const stored = new Map<string, unknown>();
  session(
    (register) =>
      ((name: string, config: object, handler: unknown) => {
        // biome-ignore lint/suspicious/noExplicitAny: relaying SDK call as-is
        const tool = register(name, config as any, handler as any);
        stored.set(name, tool.inputSchema);
        return tool;
      }) as Register,
  );
  return stored;
}

/** The same tools given to the SDK as raw shapes straight from their definitions. */
function sessionFromRawShapes(): McpServer {
  return session(
    (register) =>
      ((name: string, config: { inputSchema?: unknown }, handler: unknown) => {
        const { inputSchema: _built, ...rest } = config;
        const shape = SHAPES.get(name);
        // biome-ignore lint/suspicious/noExplicitAny: relaying SDK call as-is
        return register(name, { ...rest, ...(shape && { inputSchema: shape }) } as any, handler as any);
      }) as Register,
  );
}

/** Asks the server directly: a client would parse the answer and hide a changed key order. */
async function ask(server: McpServer): Promise<(method: string, params?: object) => Promise<unknown>> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const waiting = new Map<number, (result: unknown) => void>();
  clientSide.onmessage = (message: JSONRPCMessage) => {
    if ("id" in message) waiting.get(Number(message.id))?.("result" in message ? message.result : message);
  };
  await Promise.all([server.connect(serverSide), clientSide.start()]);
  let id = 0;
  return (method, params = {}) =>
    new Promise((resolve) => {
      waiting.set(++id, resolve);
      void clientSide.send({ jsonrpc: "2.0", id, method, params } as JSONRPCMessage);
    });
}

describe("tool schemas are shared between MCP sessions", () => {
  // Every opt-in tool is registered too, so the comparison covers the whole catalogue.
  const flags = new Set(TOOLS.flatMap((tool) => tool.requiresEnv ?? []));
  const saved = new Map<string, string | undefined>();
  before(() => {
    for (const flag of flags) {
      saved.set(flag, process.env[flag]);
      process.env[flag] = "1";
    }
  });
  after(() => {
    for (const [flag, value] of saved) {
      if (value === undefined) delete process.env[flag];
      else process.env[flag] = value;
    }
  });

  it("two sessions hold the same schema object for every tool", () => {
    const first = storedSchemas();
    const second = storedSchemas();
    assert.deepEqual([...first.keys()].sort(), NAMES);
    assert.deepEqual([...second.keys()].sort(), NAMES);
    const copied = [...first].filter(([name, schema]) => second.get(name) !== schema).map(([name]) => name);
    assert.deepEqual(copied, []);
  });

  it("clients get the same bytes as with schemas built from the raw shapes", async () => {
    const shared = await ask(session());
    const raw = await ask(sessionFromRawShapes());

    const list = (await shared("tools/list")) as { tools: { name: string }[] };
    assert.deepEqual(list.tools.map((tool) => tool.name).sort(), NAMES);
    assert.equal(JSON.stringify(list), JSON.stringify(await raw("tools/list")));

    // `null` in every declared field: each tool with a required or typed field refuses the call.
    let refused = 0;
    for (const [name, shape] of SHAPES) {
      const fields = Object.keys(shape ?? {});
      if (fields.length === 0) continue;
      const call = { name, arguments: Object.fromEntries(fields.map((field) => [field, null])) };
      const answer = await shared("tools/call", call);
      assert.ok(readValidationError(answer, name), `${name} accepted null in every field`);
      assert.equal(JSON.stringify(answer), JSON.stringify(await raw("tools/call", call)), name);
      refused++;
    }
    assert.ok(refused > 0);
  });
});
