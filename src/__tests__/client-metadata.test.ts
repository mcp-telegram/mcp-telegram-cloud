import { describe, expect, test } from "bun:test";
import type { FetchDenied, FetchOptions, FetchSuccess } from "../url-fetcher.js";

process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "test";
process.env.ISSUER ??= "https://test.invalid";

const { ClientDocuments, documentTtlMs, parseDocument, validateDocumentUrl } = await import("../client-metadata.js");

const ISSUER = "https://mcp.example";
const ID = "https://claude.ai/oauth/claude-code-client-metadata";
const MINUTE = 60_000;

/** Documents as published on 2026-12-23. */
const PUBLISHED = {
  claude:
    '{"client_id":"https://claude.ai/oauth/mcp-oauth-client-metadata","client_name":"Claude","client_uri":"https://claude.ai","redirect_uris":["https://claude.ai/api/mcp/auth_callback"],"grant_types":["authorization_code","refresh_token","urn:ietf:params:oauth:grant-type:jwt-bearer"],"response_types":["code"],"token_endpoint_auth_method":"none"}',
  claudeCode:
    '{"client_id":"https://claude.ai/oauth/claude-code-client-metadata","client_name":"Claude Code","client_uri":"https://claude.ai","redirect_uris":["http://localhost/callback","http://127.0.0.1/callback"],"grant_types":["authorization_code","refresh_token"],"response_types":["code"],"application_type":"native","token_endpoint_auth_method":"none"}',
  chatgpt:
    '{"client_id":"https://chatgpt.com/oauth/client.json","client_uri":"https://chatgpt.com/","client_ip_ranges_uri":"https://openai.com/chatgpt-connectors-oauth.json","redirect_uris":["https://chatgpt.com/connector_platform_oauth_redirect"],"client_name":"ChatGPT","logo_uri":"https://persistent.oaistatic.com/sonic/misc/openai-logo.png","token_endpoint_auth_method":"private_key_jwt","token_endpoint_auth_methods_supported":["none","private_key_jwt"],"grant_types":["authorization_code","refresh_token","urn:ietf:params:oauth:grant-type:jwt-bearer"],"response_types":["code"],"token_endpoint_auth_signing_alg":"RS256","jwks_uri":"https://chatgpt.com/oauth/jwks.json"}',
  vscode:
    '{"client_name":"Visual Studio Code","logo_uri":"https://code.visualstudio.com/assets/branding/code-stable.png","grant_types":["authorization_code","refresh_token","urn:ietf:params:oauth:grant-type:device_code"],"response_types":["code"],"token_endpoint_auth_method":"none","application_type":"native","client_id":"https://vscode.dev/oauth/client-metadata.json","client_uri":"https://vscode.dev/product","redirect_uris":["http://127.0.0.1:33418/","https://vscode.dev/redirect"]}',
};

const bytes = (doc: unknown) => new TextEncoder().encode(typeof doc === "string" ? doc : JSON.stringify(doc));
const valid = { client_id: ID, client_name: "Claude Code", redirect_uris: ["http://localhost/callback"] };
const parse = (patch: Record<string, unknown>) => parseDocument(ID, bytes({ ...valid, ...patch }));
const reasonOf = (r: ReturnType<typeof parseDocument>) => (r.ok ? "accepted" : r.reason);

describe("validateDocumentUrl", () => {
  test("accepts the ids real apps use, a port and a query", () => {
    for (const id of [
      ID,
      "https://chatgpt.com/oauth/client.json",
      "https://app.example:8443/client.json",
      "https://app.example/client?v=2",
    ]) {
      expect(validateDocumentUrl(id, ISSUER)).toBeNull();
    }
  });

  test("refuses every other spelling of a URL", () => {
    const bad = [
      "https://app.example",
      "https://app.example/",
      "https://app.example/a#f",
      "https://app.example/a#",
      "https://user@app.example/a",
      "https://user:pw@app.example/a",
      "https://app.example/a/../b",
      "https://app.example/./a",
      "https://app.example/%2e%2e/a",
      "https://APP.example/a",
      "https://app.example:443/a",
      "https://app.example\\a",
      "https:app.example/a",
      "https://app.example/a b",
      "https://app.example/a\n",
      "https://пример.example/a",
      "https://",
    ];
    for (const id of bad) expect([id, validateDocumentUrl(id, ISSUER)?.reason]).toEqual([id, "bad_url"]);
    expect(validateDocumentUrl("http://app.example/a", ISSUER)?.reason).toBe("bad_url");
    expect(validateDocumentUrl(`https://app.example/${"a".repeat(500)}`, ISSUER)?.reason).toBe("url_too_long");
  });

  test("refuses this server's own address", () => {
    for (const id of ["https://mcp.example/oauth/x", "https://mcp.example./x", "https://mcp.example:8443/x"]) {
      expect(validateDocumentUrl(id, ISSUER)?.reason).toBe("own_issuer");
    }
  });
});

describe("parseDocument", () => {
  test("accepts the documents Claude, Claude Code, ChatGPT and VS Code publish", () => {
    for (const [app, raw] of Object.entries(PUBLISHED)) {
      const doc = JSON.parse(raw);
      const result = parseDocument(doc.client_id, bytes(raw));
      if (!result.ok) throw new Error(`${app}: ${result.reason}`);
      expect(result.client.client_name).toBe(doc.client_name);
      expect(JSON.parse(result.client.redirect_uris)).toEqual(doc.redirect_uris);
    }
  });

  test("the id inside must be the address it was loaded from, character for character", () => {
    for (const client_id of [undefined, `${ID}/`, ID.toUpperCase(), "https://evil.example/doc", [ID]]) {
      expect(reasonOf(parse({ client_id }))).toBe("client_id_mismatch");
    }
  });

  test("refuses what is not a JSON object", () => {
    for (const raw of ["", "null", "[]", '"x"', "<html>", "{"]) {
      expect(reasonOf(parseDocument(ID, bytes(raw)))).toBe("bad_json");
    }
    expect(reasonOf(parseDocument(ID, new Uint8Array([0x7b, 0xff, 0x7d])))).toBe("bad_json");
  });

  test("refuses shared secrets and apps that cannot sign in without a key", () => {
    expect(reasonOf(parse({ client_secret: "s" }))).toBe("has_secret");
    expect(reasonOf(parse({ client_secret_expires_at: 0 }))).toBe("has_secret");
    expect(reasonOf(parse({ token_endpoint_auth_method: "client_secret_post" }))).toBe("bad_auth_method");
    expect(reasonOf(parse({ token_endpoint_auth_methods_supported: ["none", "client_secret_basic"] }))).toBe(
      "bad_auth_method",
    );
    expect(reasonOf(parse({ token_endpoint_auth_methods_supported: "none" }))).toBe("bad_auth_method");
    expect(reasonOf(parse({ token_endpoint_auth_method: "private_key_jwt" }))).toBe("unsupported_auth_method");
    expect(reasonOf(parse({ token_endpoint_auth_methods_supported: ["private_key_jwt"] }))).toBe(
      "unsupported_auth_method",
    );
  });

  test("refuses an app that does not use authorization codes", () => {
    expect(reasonOf(parse({ grant_types: ["client_credentials"] }))).toBe("unsupported_grant_type");
    expect(reasonOf(parse({ response_types: ["token"] }))).toBe("unsupported_response_type");
  });

  test("keeps only the redirect URIs a code may be sent to", () => {
    const mixed = parse({ redirect_uris: ["javascript:alert(1)", "http://evil.example/cb", "https://ok.example/cb"] });
    expect(mixed.ok && mixed.client.redirect_uris).toBe('["https://ok.example/cb"]');
    for (const redirect_uris of [undefined, [], "https://ok.example/cb", [1], ["http://evil.example/cb"]]) {
      expect(reasonOf(parse({ redirect_uris }))).toBe("no_redirect_uris");
    }
  });

  test("the name shown to a person is cleaned, cut and never empty", () => {
    const name = (client_name: unknown) => {
      const r = parse({ client_name });
      return r.ok && r.client.client_name;
    };
    expect(name("Cla\u202Eude\u0000\n")).toBe("Claude");
    expect(name("x".repeat(300))).toHaveLength(60);
    for (const blank of ["\u2800", "\u3164", "\u2028", "\u00A0", "\u3000", "\n", " "]) {
      expect(name(`Claude${blank.repeat(40)}App domain`)).toBe("Claude App domain");
    }
    for (const empty of [undefined, "", " \u200B", "\u3164", "\u034F", "\uFE0F", 7])
      expect(name(empty)).toBe("claude.ai");
    expect(name("Notes \u270F\uFE0F")).toBe("Notes \u270F\uFE0F");
  });
});

describe("documentTtlMs", () => {
  test("follows max-age between five minutes and a day", () => {
    expect(documentTtlMs("public, max-age=3600")).toBe(60 * MINUTE);
    expect(documentTtlMs("max-age=1")).toBe(5 * MINUTE);
    expect(documentTtlMs("max-age=99999999999")).toBe(24 * 60 * MINUTE);
    expect(documentTtlMs("s-maxage=3600")).toBe(5 * MINUTE);
    expect(documentTtlMs("no-store,no-cache,max-age=3600")).toBe(5 * MINUTE);
    expect(documentTtlMs(null)).toBe(5 * MINUTE);
  });
});

describe("ClientDocuments", () => {
  type Answer = FetchSuccess | FetchDenied;
  const page = (doc: unknown, cacheControl = "max-age=600", status = 200): Answer => ({
    ok: true,
    bytes: Buffer.from(bytes(doc)),
    mime: "application/json",
    finalUrl: ID,
    status,
    headers: new Headers({ "cache-control": cacheControl }),
  });
  const denied = (reason: FetchDenied["reason"], status?: number): Answer => ({
    ok: false,
    reason,
    message: "",
    status,
  });
  const yes = async () => true;

  function setup(first: Answer) {
    const state = { answer: first, now: 0, fetches: [] as Array<{ url: string; opts: FetchOptions }> };
    const documents = new ClientDocuments({
      issuer: ISSUER,
      now: () => state.now,
      fetchDocument: async (url, opts) => {
        state.fetches.push({ url, opts });
        return state.answer;
      },
    });
    return { state, documents };
  }

  test("loads with no redirects, a small limit and a fresh connection", async () => {
    const { state, documents } = setup(page(valid));
    expect((await documents.resolve(ID, yes)).ok).toBe(true);
    expect(state.fetches[0]?.url).toBe(ID);
    expect(state.fetches[0]?.opts).toMatchObject({
      maxRedirects: 0,
      maxBytes: 5120,
      timeoutMs: 5000,
      reuseConnection: false,
    });
  });

  test("answers from memory until the document expires, without spending the budget", async () => {
    const { state, documents } = setup(page(valid));
    let asked = 0;
    const budget = async () => {
      asked++;
      return true;
    };
    await documents.resolve(ID, budget);
    state.now = 10 * MINUTE - 1;
    await documents.resolve(ID, budget);
    expect([state.fetches.length, asked]).toEqual([1, 1]);

    state.now = 10 * MINUTE;
    state.answer = page({ ...valid, client_name: "Renamed" });
    const fresh = await documents.resolve(ID, budget);
    expect(fresh.ok && fresh.client.client_name).toBe("Renamed");
    expect([state.fetches.length, asked]).toEqual([2, 2]);
  });

  test("an unreachable site leaves the last good document in use for a day", async () => {
    const { state, documents } = setup(page(valid));
    await documents.resolve(ID, yes);
    state.now = 60 * MINUTE;
    for (const outage of [
      denied("timeout"),
      denied("dns_failure"),
      denied("fetch_failed"),
      denied("non_2xx", 503),
      denied("non_2xx", 429),
      denied("non_2xx", 403),
    ]) {
      state.answer = outage;
      expect((await documents.resolve(ID, yes)).ok).toBe(true);
    }
    state.now = 24 * 60 * MINUTE;
    expect(await documents.resolve(ID, yes)).toMatchObject({ ok: false, transient: true });
  });

  test("a withdrawn or broken document takes effect at once", async () => {
    for (const refusal of [
      denied("non_2xx", 404),
      denied("redirect_limit"),
      denied("private_address"),
      denied("too_large"),
      page(valid, "max-age=600", 206),
      page({ ...valid, client_id: "https://other.example/x" }),
    ]) {
      const { state, documents } = setup(page(valid));
      await documents.resolve(ID, yes);
      state.now = 60 * MINUTE;
      state.answer = refusal;
      expect(await documents.resolve(ID, yes)).toMatchObject({ ok: false, transient: false });
      // The old copy is gone: a later outage must not bring it back.
      state.answer = denied("timeout");
      expect(await documents.resolve(ID, yes)).toMatchObject({ ok: false, transient: true });
    }
  });

  test("failures are not remembered", async () => {
    const { state, documents } = setup(denied("non_2xx", 404));
    expect((await documents.resolve(ID, yes)).ok).toBe(false);
    state.answer = page(valid);
    expect((await documents.resolve(ID, yes)).ok).toBe(true);
  });

  test("simultaneous visitors share one request", async () => {
    const { state, documents } = setup(page(valid));
    const all = await Promise.all(Array.from({ length: 20 }, () => documents.resolve(ID, yes)));
    expect(all.every((r) => r.ok)).toBe(true);
    expect(state.fetches).toHaveLength(1);
  });

  test("a spent budget sends nothing out", async () => {
    const { state, documents } = setup(page(valid));
    expect(await documents.resolve(ID, async () => false)).toMatchObject({ transient: true, reason: "rate_limited" });
    expect(await documents.resolve("https://app.example/", yes)).toMatchObject({ transient: false });
    expect(state.fetches).toHaveLength(0);
  });

  test("bounds the requests in flight and the documents kept", async () => {
    const release: Array<() => void> = [];
    let fetches = 0;
    let hanging = true;
    const documents = new ClientDocuments({
      issuer: ISSUER,
      fetchDocument: async (url) => {
        fetches++;
        if (hanging) await new Promise<void>((resolve) => release.push(resolve));
        return page({ ...valid, client_id: url });
      },
    });
    const slow = Array.from({ length: 32 }, (_, i) => documents.resolve(`https://app.example/slow${i}`, yes));
    await Bun.sleep(0);
    expect(await documents.resolve("https://app.example/extra", yes)).toMatchObject({ reason: "busy" });
    hanging = false;
    for (const done of release) done();
    await Promise.all(slow);

    // A document in use survives a flood of others, an unused one does not.
    fetches = 0;
    for (let i = 0; i < 600; i++) {
      await documents.resolve(`https://app.example/${i}`, yes);
      await documents.resolve("https://app.example/slow1", yes);
    }
    expect(fetches).toBe(600);
    fetches = 0;
    await documents.resolve("https://app.example/599", yes);
    await documents.resolve("https://app.example/slow1", yes);
    expect(fetches).toBe(0);
    await documents.resolve("https://app.example/slow0", yes);
    await documents.resolve("https://app.example/99", yes);
    expect(fetches).toBe(2);
  });

  test("starts nothing new while DNS lookups pile up, and does not charge the visitor for it", async () => {
    let pending = 0;
    let asked = 0;
    const time = { now: 0 };
    const documents = new ClientDocuments({
      issuer: ISSUER,
      now: () => time.now,
      pendingLookups: () => pending,
      fetchDocument: async () => page(valid),
    });
    const budget = async () => {
      asked++;
      return true;
    };
    await documents.resolve(ID, budget);
    pending = 8;
    time.now = 60 * MINUTE;
    expect((await documents.resolve(ID, budget)).ok).toBe(true);
    expect(await documents.resolve("https://app.example/new", budget)).toMatchObject({ reason: "busy" });
    expect(asked).toBe(1);
    pending = 7;
    await documents.resolve(ID, budget);
    expect(asked).toBe(2);
  });
});
