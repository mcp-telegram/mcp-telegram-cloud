import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  ClientDocuments,
  type DocumentClient,
  type DocumentFailure,
  documentHost,
  isDocumentClientId,
} from "../client-metadata.js";
import { config } from "../config.js";
import {
  buildBrowserSessionCookie,
  CLEAR_LEGACY_TG_USER_COOKIE,
  decideSessionHandoff,
  REVIEW_HINT_MAX_AGE_SECONDS,
  readBrowserSessionToken,
} from "../cookie-handler.js";
import { logger, logUser } from "../logger.js";
import { refuseHead } from "../middleware/refuse-head.js";
import { contentSecurityPolicy, formActionSource } from "../middleware/security-headers.js";
import { type OAuthProvider, parsedUris, RECOVERABLE_CLIENT_ID } from "../oauth.js";
import { AppDocumentPage } from "../pages/AppDocumentPage.js";
import { AuthorizePage } from "../pages/AuthorizePage.js";
import { ConsentPage } from "../pages/ConsentPage.js";
import { UnknownClientPage } from "../pages/UnknownClientPage.js";
import { handleOAuthQrLogin } from "../qr-login.js";
import {
  clientDocumentRateLimit,
  oauthRateLimit,
  qrLoginRateLimit,
  registerRateLimit,
  reviewRateLimit,
} from "../rate-limit.js";
import { detectRequestLocale, islandScripts, reactPagesAvailable, renderReactPage } from "../react-pages.js";
import { grantKey, isLoopbackRedirect, redirectOrigin } from "../redirect-origin.js";
import { isAllowedRedirectUri, matchRedirectUri } from "../redirect-uri-matcher.js";
import type { SessionManager } from "../session-manager.js";
import { incr, OAUTH_FLOW } from "../telemetry/metrics.js";
import { extractReviewToken, reviewPage } from "./review.js";

export interface OAuthRoutesDeps {
  oauth: OAuthProvider;
  sessions: SessionManager;
  /** Overridden in tests; by default documents are fetched from the apps' own sites. */
  documents?: ClientDocuments;
}

/** What /authorize and its follow-ups need to know about the app, however it identified itself. */
interface KnownClient {
  name: string;
  redirectUris: string[];
  /** Set for an app known from its metadata document; goes into createAuthCode. */
  document?: DocumentClient;
}

/**
 * The user this browser proved to be, from the server-side session behind `tg_sid`.
 *
 * Never from a client-supplied name: until 2.61 this read a `tg_user` cookie that
 * held the plain username, so anyone could claim any account with one header.
 */
function sessionUser(c: Context, oauth: OAuthProvider): string | undefined {
  return oauth.getBrowserSessionUser(readBrowserSessionToken(c.req.header("cookie"))) ?? undefined;
}

/** Start a browser session and drop the legacy username cookie in the same response. */
function setBrowserSession(c: Context, oauth: OAuthProvider, userId: string, maxAgeSeconds?: number): void {
  const token = oauth.createBrowserSession(userId, maxAgeSeconds ?? 60 * 60 * 24 * 30);
  c.header("Set-Cookie", buildBrowserSessionCookie(token, maxAgeSeconds), { append: true });
  c.header("Set-Cookie", CLEAR_LEGACY_TG_USER_COOKIE, { append: true });
}

/**
 * Let this page's forms (review code, consent approve) follow their 302 to the
 * client: browsers enforce form-action on that redirect, and bare 'self' makes
 * Chrome drop it silently (reviewer stuck on "Continue", 2026-10-13). Call only
 * with a redirect_uri already matched against the registered client.
 */
function allowFormRedirectTo(c: Context, redirectUri: string): void {
  const source = formActionSource(redirectUri);
  if (source) c.header("Content-Security-Policy", contentSecurityPolicy([source]));
}

/** 400 for a client_id we do not have: a page telling the human to re-add the connector. */
function unknownClient(c: Context): Response | Promise<Response> {
  return c.html(<UnknownClientPage locale={detectRequestLocale(c)} />, 400);
}

/** 400 or 503 for an app whose metadata document could not be used. Never redirects (draft §6.1). */
function documentRefused(c: Context, failure: DocumentFailure): Response | Promise<Response> {
  return c.html(<AppDocumentPage locale={detectRequestLocale(c)} />, failure.transient ? 503 : 400);
}

/**
 * Spend one request of a limiter outside its usual place in front of a route. Its own 429
 * answer is dropped (the caller shows a page of its own) along with Retry-After, which does
 * not belong on that page.
 */
async function withinLimit(c: Context, limiter: MiddlewareHandler): Promise<boolean> {
  if (!(await limiter(c, async () => {}))) return true;
  c.header("Retry-After", undefined);
  return false;
}

async function parseTokenParams(c: Context): Promise<Record<string, string>> {
  const contentType = c.req.header("content-type") ?? "";
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const form = await c.req.formData();
    return Object.fromEntries(form.entries()) as Record<string, string>;
  }
  return c.req.json();
}

/**
 * RFC 9728 protected-resource metadata document.
 *
 * `resource` must be the canonical identifier of the resource the client is
 * actually calling. For the MCP transport that is `<issuer>/mcp`, not the bare
 * issuer — a client that validates the document against the endpoint it is
 * talking to rejects a mismatched identifier.
 */
export function protectedResourceMetadata(resource: string) {
  return {
    resource,
    authorization_servers: [config.issuer],
    scopes_supported: ["mcp:read"],
    bearer_methods_supported: ["header"],
  };
}

/** Path where a client discovers metadata for the `/mcp` resource (RFC 9728 §3.1). */
export const MCP_RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource/mcp";

/**
 * Absolute URL for a path this server mounts at its ROOT, derived from `issuer`.
 *
 * Deliberately resolves against the issuer's *origin*, discarding any path
 * component. ISSUER is only validated as an http(s) URL, so `https://host/base`
 * is accepted — and naive concatenation would then advertise
 * `https://host/base/.well-known/...`, which nothing serves, because every route
 * here is mounted at `/`. Resolving through `URL` also normalises the result, so
 * a stray quote in the configured value cannot escape the quoted
 * `resource_metadata="..."` parameter of a WWW-Authenticate header.
 *
 * Returns `origin + path`, dropping any userinfo the issuer might carry so it
 * cannot be republished as discovery metadata. No try/catch fallback on
 * purpose: `config.issuerUrl` validates ISSUER at boot, so an unparseable value
 * can never reach here — and a silent concatenating fallback would quietly
 * reintroduce exactly the malformed URL this function exists to prevent.
 */
export function rootUrl(issuer: string, path: string): string {
  const url = new URL(path, issuer);
  return `${url.origin}${url.pathname}`;
}

/**
 * Well-known OAuth metadata (RFC 8414 + RFC 9728). Mounted at root `/`,
 * not `/oauth/*`, because discovery clients fetch these at fixed paths.
 *
 * Three protected-resource paths are served on purpose:
 *  - `/.well-known/oauth-protected-resource` — the original bare path. Kept so
 *    clients that already discover us here do not regress; its `resource` stays
 *    the issuer it has always advertised.
 *  - `/.well-known/oauth-protected-resource/mcp` — RFC 9728 path-insertion for
 *    resource `<issuer>/mcp`. This is what the MCP spec tells clients to fetch
 *    and what our 401 now points at.
 *  - `/mcp/.well-known/oauth-protected-resource` — the pre-RFC layout some
 *    clients still try first.
 *
 * Before this existed both spec-shaped paths 404'd, and production logs showed
 * ~280 failed discovery attempts a day split across the two.
 */
export function createOAuthWellKnownRoutes(oauth: OAuthProvider): Hono {
  const app = new Hono();

  app.get("/.well-known/oauth-authorization-server", (c) => c.json(oauth.getMetadata()));

  app.get("/.well-known/oauth-protected-resource", (c) => c.json(protectedResourceMetadata(config.issuer)));

  const mcpResource = rootUrl(config.issuer, "/mcp");
  app.get(MCP_RESOURCE_METADATA_PATH, (c) => c.json(protectedResourceMetadata(mcpResource)));
  app.get("/mcp/.well-known/oauth-protected-resource", (c) => c.json(protectedResourceMetadata(mcpResource)));

  return app;
}

export function createOAuthRoutes({
  oauth,
  sessions,
  documents = new ClientDocuments({ issuer: config.issuer }),
}: OAuthRoutesDeps): Hono {
  const app = new Hono();

  app.use("/*", oauthRateLimit);
  // Small JSON/form bodies only — token/register/revoke payloads are KBs.
  // Caps the parser allocation on these unauthenticated endpoints (audit M1).
  app.use("/*", bodyLimit({ maxSize: config.maxJsonBodyBytes }));

  // RFC 7591 — Dynamic Client Registration. Unauthenticated, so it carries a
  // stricter per-IP limit than the rest of /oauth/* and a ceiling on clients
  // that never authorized (audit H2, cloud#43).
  app.post("/register", registerRateLimit, async (c) => {
    if (oauth.pendingClientCount() >= config.maxOauthClients && config.maxOauthClients > 0) {
      incr(OAUTH_FLOW, { step: "register", outcome: "capacity" });
      return c.json({ error: "registration temporarily unavailable" }, 503);
    }
    // A body that is not a JSON object used to throw out of c.req.json() and
    // answer 500 (~26 a week on prod); RFC 7591 §3.2.2 wants a 400.
    const body: unknown = await c.req.json().catch(() => null);
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      incr(OAUTH_FLOW, { step: "register", outcome: "error" });
      return c.json({ error: "invalid_client_metadata", error_description: "body must be a JSON object" }, 400);
    }
    const { redirect_uris, client_name } = body as { redirect_uris?: unknown; client_name?: unknown };
    if (!Array.isArray(redirect_uris) || redirect_uris.length === 0) {
      incr(OAUTH_FLOW, { step: "register", outcome: "error" });
      return c.json({ error: "redirect_uris required" }, 400);
    }
    if (redirect_uris.length > 10) {
      incr(OAUTH_FLOW, { step: "register", outcome: "error" });
      return c.json({ error: "too many redirect_uris" }, 400);
    }
    // A non-string entry was stored as-is and could never match at /authorize.
    if (!redirect_uris.every((u) => typeof u === "string" && u.length > 0)) {
      incr(OAUTH_FLOW, { step: "register", outcome: "error" });
      return c.json({ error: "invalid_redirect_uri", error_description: "redirect_uris must be strings" }, 400);
    }
    if (!redirect_uris.every((u) => isAllowedRedirectUri(u as string))) {
      incr(OAUTH_FLOW, { step: "register", outcome: "error" });
      return c.json(
        {
          error: "invalid_redirect_uri",
          error_description: "redirect_uris must be https, http on localhost, or an app scheme",
        },
        400,
      );
    }
    const client = oauth.registerClient({
      redirect_uris,
      client_name: typeof client_name === "string" ? client_name : undefined,
    });
    incr(OAUTH_FLOW, { step: "register", outcome: "ok" });
    return c.json(client, 201);
  });

  /**
   * An app arriving with a client_id we lost (see OAuthProvider.recoverClient). Recovered
   * only for a request that could have registered: a redirect URI registration accepts, PKCE
   * S256, room under the client ceiling, and the same per-IP budget as POST /register. Not in
   * the first CLIENT_RECOVERY_DELAY_MS of the process (see config).
   */
  async function recoverClient(
    c: Context,
    clientId: string,
    redirectUri: string,
    codeChallenge: string,
    codeChallengeMethod: string,
  ): Promise<ReturnType<OAuthProvider["getClient"]>> {
    if (!RECOVERABLE_CLIENT_ID.test(clientId) || !isAllowedRedirectUri(redirectUri)) return undefined;
    if (!codeChallenge || codeChallengeMethod !== "S256") return undefined;
    if (process.uptime() * 1000 < config.clientRecoveryDelayMs) return undefined;
    if (!(await withinLimit(c, registerRateLimit))) return undefined;
    if (config.maxOauthClients > 0 && oauth.pendingClientCount() >= config.maxOauthClients) return undefined;
    try {
      return oauth.recoverClient(clientId, redirectUri);
    } catch (err) {
      // Another container holds the write lock: no recovery this time, the plain page instead
      // of a 500. The app retries on the user's next attempt.
      if (String((err as { code?: string }).code ?? "").startsWith("SQLITE_BUSY")) return undefined;
      throw err;
    }
  }

  /**
   * The app behind `client_id`, or the page to answer with. A document URL is always resolved
   * through its document, never through the row an earlier sign-in left: the row may be old.
   */
  async function findClient(c: Context, clientId: string, step: string): Promise<KnownClient | Response> {
    if (isDocumentClientId(clientId)) {
      const result = await documents.resolve(clientId, () => withinLimit(c, clientDocumentRateLimit));
      if (result.ok) {
        const { client } = result;
        return { name: client.client_name, redirectUris: parsedUris(client.redirect_uris), document: client };
      }
      incr(OAUTH_FLOW, { step, outcome: result.transient ? "document_unreachable" : "document_rejected" });
      return documentRefused(c, result);
    }
    const row = oauth.getClient(clientId);
    if (row) return { name: row.client_name, redirectUris: parsedUris(row.redirect_uris) };
    incr(OAUTH_FLOW, { step, outcome: "unknown_client" });
    return unknownClient(c);
  }

  app.get("/authorize", async (c) => {
    const clientId = c.req.query("client_id") ?? "";
    const redirectUri = c.req.query("redirect_uri") ?? "";
    const state = c.req.query("state") ?? "";
    const codeChallenge = c.req.query("code_challenge") ?? "";
    const codeChallengeMethod = c.req.query("code_challenge_method") ?? "S256";

    if (
      !oauth.getClient(clientId) &&
      (await recoverClient(c, clientId, redirectUri, codeChallenge, codeChallengeMethod))
    ) {
      incr(OAUTH_FLOW, { step: "authorize", outcome: "client_recovered" });
    }
    const client = await findClient(c, clientId, "authorize");
    if (client instanceof Response) return client;

    if (!matchRedirectUri(client.redirectUris, redirectUri)) {
      incr(OAUTH_FLOW, { step: "authorize", outcome: "bad_redirect" });
      return c.text("Invalid redirect_uri", 400);
    }

    // PKCE is mandatory and S256-only (matches advertised metadata). Reject a
    // missing or `plain` challenge here, before any code is minted — `plain`
    // gives no protection if the auth code leaks.
    if (!codeChallenge || codeChallengeMethod !== "S256") {
      incr(OAUTH_FLOW, { step: "authorize", outcome: "bad_pkce" });
      return c.text("PKCE required: code_challenge with code_challenge_method=S256", 400);
    }

    // Fast path: if we have a cookie hint and session is valid, skip QR entirely (HTTP 302).
    //
    // GATED: the silent path runs only for a destination this account has
    // already connected. The cookie is ambient authority — it rides along on an
    // ordinary link click (SameSite=Lax) — so ungated, a stranger who registered
    // a client through open RFC 7591 registration could turn one click into a
    // full authorization code for the victim's Telegram (verified against prod
    // before this fix). Unknown destination ⇒ ask the human first. Returning
    // users see no change: hasGrant() also counts tokens they already hold.
    const userIdHint = sessionUser(c, oauth);
    const approvalKey = grantKey(clientId, redirectUri);
    const app = {
      clientId,
      clientName: client.name,
      // The part of the app's identity it cannot choose: whose site its document is on.
      appDomain: client.document && documentHost(clientId),
      redirectUri,
      // Where the code will actually be delivered. Shown on the page because scanning the
      // QR IS the consent action, and `client_name` is chosen by whoever registered the client.
      redirectOriginKey: redirectOrigin(redirectUri) ?? redirectUri,
      localApp: isLoopbackRedirect(redirectUri),
      state,
      codeChallenge,
      codeChallengeMethod,
    };

    if (userIdHint) {
      const telegram = await sessions.tryReconnectSession(userIdHint);
      if (telegram && !(approvalKey && oauth.hasGrant(userIdHint, approvalKey))) {
        incr(OAUTH_FLOW, { step: "authorize", outcome: "consent_required" });
        logger.info(`Consent required for ${logUser(userIdHint)}`, {
          component: "oauth",
          event: "oauth.consent.required",
          userId: logUser(userIdHint),
        });
        allowFormRedirectTo(c, redirectUri);
        return c.html(<ConsentPage {...app} />);
      }
      if (telegram) {
        const code = oauth.createAuthCode({
          clientId,
          userId: userIdHint,
          redirectUri,
          codeChallenge,
          codeChallengeMethod,
          documentClient: client.document,
        });
        const target = oauth.codeRedirect(redirectUri, code, state);
        if (!target) return c.text("Invalid redirect_uri", 400);

        logger.info(`Fast OAuth redirect for ${logUser(userIdHint)} (302)`, {
          component: "oauth",
          event: "oauth.fast_redirect",
          userId: logUser(userIdHint),
        });

        incr(OAUTH_FLOW, { step: "authorize", outcome: "fast_redirect" });
        return c.redirect(target, 302);
      }
    }

    incr(OAUTH_FLOW, { step: "authorize", outcome: "qr_page" });
    allowFormRedirectTo(c, redirectUri);

    if (reactPagesAvailable()) {
      const locale = detectRequestLocale(c);
      const html = await renderReactPage("authorize", {
        ...app,
        locale,
        scripts: islandScripts("language-switcher", "qr-flow"),
      });
      return c.html(html);
    }

    return c.html(<AuthorizePage {...app} />);
  });

  app.get("/authorize/qr", refuseHead, qrLoginRateLimit, async (c) => {
    const clientId = c.req.query("client_id") ?? "";
    const redirectUri = c.req.query("redirect_uri") ?? "";
    const state = c.req.query("state") ?? "";
    const codeChallenge = c.req.query("code_challenge") ?? "";
    const codeChallengeMethod = c.req.query("code_challenge_method") ?? "S256";

    const client = await findClient(c, clientId, "authorize_qr");
    if (client instanceof Response) return client;

    if (!matchRedirectUri(client.redirectUris, redirectUri)) {
      incr(OAUTH_FLOW, { step: "authorize_qr", outcome: "bad_redirect" });
      return c.text("Invalid redirect_uri", 400);
    }

    // PKCE is mandatory and S256-only (see /authorize). Reject before the QR
    // stream so a code is never minted for a no-PKCE / plain flow.
    if (!codeChallenge || codeChallengeMethod !== "S256") {
      incr(OAUTH_FLOW, { step: "authorize_qr", outcome: "bad_pkce" });
      return c.text("PKCE required: code_challenge with code_challenge_method=S256", 400);
    }

    // Same gate as GET /authorize, closing the side door: this stream's
    // session-reuse branch also mints a code from the cookie alone. An
    // ungranted destination drops the hint, so the visitor must actually scan
    // the QR — a deliberate act — instead of the code appearing by itself.
    const rawHint = sessionUser(c, oauth);
    const approvalKey = grantKey(clientId, redirectUri);
    const userIdHint = rawHint && approvalKey && oauth.hasGrant(rawHint, approvalKey) ? rawHint : undefined;

    const stream = await handleOAuthQrLogin(
      sessions,
      oauth,
      { clientId, redirectUri, state, codeChallenge, codeChallengeMethod, documentClient: client.document },
      userIdHint,
      c.req.raw.signal,
    );

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  });

  /**
   * Explicit approval of a not-yet-connected destination (the ConsentPage form).
   *
   * Every precondition of GET /authorize is re-checked here rather than trusted
   * from the form: the hidden fields are client-side data, and a user who was
   * shown a page for client A must not be able to submit it for client B.
   *
   * CSRF, three independent layers:
   *   1. POST-only — no <img>/<link> can trigger it.
   *   2. Origin must equal the issuer — a cross-site form post is rejected.
   *   3. The tg_sid session cookie is SameSite=Lax, so it is not even attached
   *      to a cross-site POST; without it there is no session to authorize.
   * Identity comes only from that server-side session, never from a header the
   * caller can type (Origin can be forged outside a browser; the session cannot).
   */
  app.post("/authorize/approve", async (c) => {
    if (c.req.header("origin") !== config.issuer) {
      incr(OAUTH_FLOW, { step: "approve", outcome: "bad_origin" });
      return c.text("Forbidden", 403);
    }

    const form = await c.req.parseBody().catch(() => null);
    const field = (name: string): string => {
      const v = form?.[name];
      return typeof v === "string" ? v : "";
    };
    const clientId = field("client_id");
    const redirectUri = field("redirect_uri");
    const state = field("state");
    const codeChallenge = field("code_challenge");
    const codeChallengeMethod = field("code_challenge_method") || "S256";

    const client = await findClient(c, clientId, "approve");
    if (client instanceof Response) return client;
    if (!matchRedirectUri(client.redirectUris, redirectUri)) {
      incr(OAUTH_FLOW, { step: "approve", outcome: "bad_redirect" });
      return c.text("Invalid redirect_uri", 400);
    }
    if (!codeChallenge || codeChallengeMethod !== "S256") {
      incr(OAUTH_FLOW, { step: "approve", outcome: "bad_pkce" });
      return c.text("PKCE required: code_challenge with code_challenge_method=S256", 400);
    }

    const userId = sessionUser(c, oauth);
    if (!userId) {
      incr(OAUTH_FLOW, { step: "approve", outcome: "no_session" });
      return c.text("No active session — start again from your client", 403);
    }
    // Prove the session is real, exactly like the fast path does. A cookie
    // value alone is a claim, not a credential.
    const telegram = await sessions.tryReconnectSession(userId);
    if (!telegram) {
      incr(OAUTH_FLOW, { step: "approve", outcome: "session_invalid" });
      return c.text("Session expired — start again from your client", 403);
    }

    const approvalKey = grantKey(clientId, redirectUri);
    if (!approvalKey) {
      incr(OAUTH_FLOW, { step: "approve", outcome: "bad_redirect" });
      return c.text("Invalid redirect_uri", 400);
    }
    oauth.recordGrant(userId, approvalKey);

    const code = oauth.createAuthCode({
      clientId,
      userId,
      redirectUri,
      codeChallenge,
      codeChallengeMethod,
      documentClient: client.document,
    });
    const target = oauth.codeRedirect(redirectUri, code, state);
    if (!target) return c.text("Invalid redirect_uri", 400);

    logger.info(`Connection approved by ${logUser(userId)}`, {
      component: "oauth",
      event: "oauth.consent.approved",
      userId: logUser(userId),
      clientId,
    });
    incr(OAUTH_FLOW, { step: "approve", outcome: "ok" });
    return c.redirect(target, 302);
  });

  /**
   * Review code entered on the QR page itself.
   *
   * Directory reviewers cannot scan the QR: they have no phone signed into the
   * demo account. The review LINK (GET /review) covers them only if they open it
   * first, in the same browser that later handles the authorization — and on
   * 2026-09-18 two reviewers started from ChatGPT instead, waited on the QR page
   * four times and rejected the app as "cannot connect to your MCP server". This
   * route puts the way in where they actually get stuck.
   *
   * Entering the code is a deliberate act by the person at this page, for the
   * destination the page names — the same standing as scanning the QR — so it
   * records the grant and returns the code directly instead of detouring through
   * the consent screen.
   *
   * No new authority: the token only selects the one demo session it was issued
   * for, which GET /review already hands to anyone holding it. Every OAuth
   * precondition is re-checked from the form, CSRF is closed by the Origin check
   * (plus SameSite on everything we set), and the review limiter bounds guessing.
   */
  app.post("/authorize/review", reviewRateLimit, async (c) => {
    if (c.req.header("origin") !== config.issuer) {
      incr(OAUTH_FLOW, { step: "review_code", outcome: "bad_origin" });
      return c.text("Forbidden", 403);
    }
    c.header("Cache-Control", "no-store");

    const form = await c.req.parseBody().catch(() => null);
    const field = (name: string): string => {
      const v = form?.[name];
      return typeof v === "string" ? v : "";
    };
    const clientId = field("client_id");
    const redirectUri = field("redirect_uri");
    const state = field("state");
    const codeChallenge = field("code_challenge");
    const codeChallengeMethod = field("code_challenge_method") || "S256";

    const client = await findClient(c, clientId, "review_code");
    if (client instanceof Response) return client;
    if (!matchRedirectUri(client.redirectUris, redirectUri)) {
      incr(OAUTH_FLOW, { step: "review_code", outcome: "bad_redirect" });
      return c.text("Invalid redirect_uri", 400);
    }
    if (!codeChallenge || codeChallengeMethod !== "S256") {
      incr(OAUTH_FLOW, { step: "review_code", outcome: "bad_pkce" });
      return c.text("PKCE required: code_challenge with code_challenge_method=S256", 400);
    }
    const approvalKey = grantKey(clientId, redirectUri);
    if (!approvalKey) {
      incr(OAUTH_FLOW, { step: "review_code", outcome: "bad_redirect" });
      return c.text("Invalid redirect_uri", 400);
    }

    const token = extractReviewToken(field("review_code"));
    const resolved = token ? sessions.resolveReviewToken(token) : null;
    if (!resolved) {
      // Same answer for malformed, unknown, revoked and expired (see GET /review).
      incr(OAUTH_FLOW, { step: "review_code", outcome: "rejected" });
      logger.warn("Review code rejected", { component: "review", event: "review.code.rejected" });
      return c.html(
        reviewPage(
          "This review code is not valid",
          "The code is unknown, expired or has been revoked. Go back, check the code from the test instructions and try again.",
        ),
        403,
      );
    }

    const telegram = await sessions.tryReconnectSession(resolved.userId);
    if (!telegram) {
      incr(OAUTH_FLOW, { step: "review_code", outcome: "session_unavailable" });
      logger.error("Review code resolved but its session is not connected", {
        component: "review",
        event: "review.session.unavailable",
        userId: logUser(resolved.userId),
        reviewNote: resolved.note ?? "",
      });
      return c.html(
        reviewPage(
          "The demo account is temporarily offline",
          "The code is valid, but its Telegram session needs to be restored. Please contact us and we will restore it.",
        ),
        503,
      );
    }

    oauth.recordGrant(resolved.userId, approvalKey);
    const code = oauth.createAuthCode({
      clientId,
      userId: resolved.userId,
      redirectUri,
      codeChallenge,
      codeChallengeMethod,
      documentClient: client.document,
    });
    const target = oauth.codeRedirect(redirectUri, code, state);
    if (!target) return c.text("Invalid redirect_uri", 400);

    logger.info("Review code used", {
      component: "review",
      event: "review.code.used",
      userId: logUser(resolved.userId),
      uses: resolved.uses,
      reviewNote: resolved.note ?? "",
      clientId,
    });
    incr(OAUTH_FLOW, { step: "review_code", outcome: "ok" });
    // Same session GET /review starts, so a client that re-authorizes later (token
    // lost, connector re-added) passes through the fast path instead of landing
    // on the QR page again. The review token is the proof of identity here.
    setBrowserSession(c, oauth, resolved.userId, REVIEW_HINT_MAX_AGE_SECONDS);
    return c.redirect(target, 302);
  });

  // Trades the one-time ticket from a finished QR login (SSE `redirect` event)
  // for the HttpOnly browser session cookie. The ticket decides whose session it
  // is; the page's own claims are ignored. Origin check: same-origin only.
  app.post("/authorize/qr/cookie", async (c) => {
    const result = decideSessionHandoff({
      origin: c.req.header("origin"),
      issuer: config.issuer,
      body: await c.req.json().catch(() => null),
      redeem: (ticket) => oauth.redeemBrowserHandoff(ticket),
    });
    if (result.status === 204) {
      setBrowserSession(c, oauth, result.userId);
      return c.body(null, 204);
    }
    return c.text(result.body, result.status);
  });

  app.post("/token", async (c) => {
    const params = await parseTokenParams(c);

    if (params.grant_type === "authorization_code") {
      const result = oauth.exchangeCode({
        code: params.code ?? "",
        clientId: params.client_id ?? "",
        codeVerifier: params.code_verifier ?? "",
        redirectUri: params.redirect_uri ?? "",
      });

      if (!result) {
        incr(OAUTH_FLOW, { step: "token", outcome: "invalid_grant" });
        return c.json({ error: "invalid_grant" }, 400);
      }

      incr(OAUTH_FLOW, { step: "token", outcome: "ok" });
      return c.json(result);
    }

    if (params.grant_type === "refresh_token") {
      const result = oauth.refreshAccessToken({
        refreshToken: params.refresh_token ?? "",
        clientId: params.client_id ?? "",
      });

      if (!result) {
        incr(OAUTH_FLOW, { step: "refresh", outcome: "invalid_grant" });
        return c.json({ error: "invalid_grant" }, 400);
      }

      incr(OAUTH_FLOW, { step: "refresh", outcome: "ok" });
      return c.json(result);
    }

    incr(OAUTH_FLOW, { step: "token", outcome: "unsupported_grant" });
    return c.json({ error: "unsupported_grant_type" }, 400);
  });

  // RFC 7009 — Token Revocation
  app.post("/revoke", async (c) => {
    const params = await parseTokenParams(c);
    const token = params.token;
    logger.info(`Revocation request received`, { component: "oauth", event: "oauth.revoke.start" });

    if (!token) {
      logger.info(`No token provided, returning 200 per RFC 7009`, {
        component: "oauth",
        event: "oauth.revoke.empty",
      });
      return c.json({});
    }

    const userId = oauth.revokeToken(token);

    if (userId && sessions.isReviewAccount(userId)) {
      // Shared demo account behind a review link: revoking THIS token is all a reviewer's
      // "Disconnect" may do. Logging the account out of Telegram (and killing every other
      // reviewer's token) left the review code dead for everyone — which is exactly what
      // one revoke did on 2026-09-25, in the middle of an OpenAI directory review.
      logger.info("Revoke on a review-link account: token revoked, Telegram session kept", {
        component: "oauth",
        userId: logUser(userId),
        event: "oauth.revoke.review_account_kept",
      });
      incr(OAUTH_FLOW, { step: "revoke", outcome: "review_kept" });
    } else if (userId) {
      const uid = logUser(userId);
      logger.info(`Destroying Telegram session for ${uid}`, {
        component: "oauth",
        userId: logUser(userId),
        event: "oauth.revoke.cleanup",
      });
      const { loggedOut, skipped } = await sessions.destroyUserSession(userId, () => oauth.revokeAllUserTokens(userId));
      const done = skipped
        ? `Only the token revoked for ${uid}: signed in again meanwhile`
        : `Full cleanup done for ${uid} (loggedOut=${loggedOut})`;
      logger.info(done, {
        component: "oauth",
        userId: logUser(userId),
        event: skipped ? "oauth.revoke.skipped" : "oauth.revoke.done",
      });
      incr(OAUTH_FLOW, { step: "revoke", outcome: skipped ? "skipped" : "ok" });
    } else {
      logger.info(`Token not found or already expired`, { component: "oauth", event: "oauth.revoke.notfound" });
      incr(OAUTH_FLOW, { step: "revoke", outcome: "notfound" });
    }

    // RFC 7009: always return 200, even if token was invalid
    return c.json({});
  });

  return app;
}
