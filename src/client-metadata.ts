import { logger } from "./logger.js";
import { isAllowedRedirectUri } from "./redirect-uri-matcher.js";
import {
  type FetchDenied,
  type FetchOptions,
  type FetchSuccess,
  fetchUrlSafely,
  pendingLookupCount,
} from "./url-fetcher.js";

/**
 * OAuth Client ID Metadata Documents (CIMD, draft-ietf-oauth-client-id-metadata-document):
 * the client_id is an https URL and the document behind it names the app and its redirect
 * URIs. Only the owner of the domain can publish it, unlike a registration anyone can make.
 *
 * Documents are kept in memory only. The database gets a row when a code is issued (see
 * OAuthProvider.createAuthCode), so an anonymous visitor cannot fill the client table.
 */

const DOCUMENT_ID_PREFIX = "https://";
const MAX_CLIENT_ID_LENGTH = 512;
const MAX_CLIENT_NAME_LENGTH = 60;
/** Read limit recommended by the draft (§10.11); real documents are under 1 KB. */
const MAX_DOCUMENT_BYTES = 5 * 1024;
const FETCH_TIMEOUT_MS = 5_000;
const MAX_CONCURRENT_FETCHES = 32;
/**
 * A lookup of a name whose DNS server stays silent goes on after our timeout and holds up the
 * lookups of the whole process, so new documents wait while this many are unanswered.
 */
const MAX_PENDING_LOOKUPS = 8;
const MAX_CACHED_DOCUMENTS = 500;
const MIN_TTL_MS = 5 * 60_000;
const MAX_TTL_MS = 24 * 60 * 60_000;
/** How long after its fetch a document may stand in while the app's site is unreachable. */
const MAX_STALE_MS = 24 * 60 * 60_000;

export interface DocumentClient {
  client_id: string;
  client_name: string;
  /** JSON array, the same form as the oauth_clients column. */
  redirect_uris: string;
}

/** `transient`: the site did not answer, worth retrying. Otherwise the id or the document is wrong. */
export type DocumentFailure = { ok: false; transient: boolean; reason: string };
export type DocumentResult = { ok: true; client: DocumentClient } | DocumentFailure;

/** Ids this server issues are hex, so the scheme alone tells the two kinds apart. */
export function isDocumentClientId(clientId: string): boolean {
  return clientId.startsWith(DOCUMENT_ID_PREFIX);
}

/** Host that vouches for the app, for display. Call only with an id that passed validation. */
export function documentHost(clientId: string): string {
  return new URL(clientId).host;
}

function rejected(reason: string): DocumentFailure {
  return { ok: false, transient: false, reason };
}

/**
 * Draft §3. The id is compared as a string everywhere, so only the form the URL parser
 * itself produces is accepted: that rules out dot segments, uppercase hosts and the like.
 */
export function validateDocumentUrl(clientId: string, issuer: string): DocumentFailure | null {
  if (clientId.length > MAX_CLIENT_ID_LENGTH) return rejected("url_too_long");
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return rejected("bad_url");
  }
  if (url.protocol !== "https:" || url.href !== clientId || clientId.includes("#")) return rejected("bad_url");
  if (url.username || url.password || url.pathname === "/") return rejected("bad_url");
  if (bareHostname(url) === bareHostname(new URL(issuer))) return rejected("own_issuer");
  return null;
}

/** `host.` with the trailing dot is the same host. */
function bareHostname(url: URL): string {
  return url.hostname.replace(/\.$/, "");
}

function strings(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((v) => typeof v === "string") ? value : null;
}

/** Characters that look empty without being spaces: Hangul fillers and the blank Braille cell. */
const BLANK_LOOKALIKES = /[\u115F\u1160\u2800\u3164\uFFA0]/g;

/**
 * The name is shown next to the app's domain, so it must not be able to push text onto a line
 * of its own: control and direction-changing characters go, every run of blanks is one space.
 */
function displayName(value: unknown, fallback: string): string {
  const name =
    typeof value === "string"
      ? value
          .replace(/[\p{Z}\t\n\r]/gu, " ")
          .replace(BLANK_LOOKALIKES, " ")
          .replace(/\p{C}/gu, "")
          .replace(/ +/g, " ")
          .trim()
      : "";
  const shown = [...name].slice(0, MAX_CLIENT_NAME_LENGTH).join("");
  // Some characters are only instructions to the renderer (emoji selectors): alone they show nothing.
  return /[^\p{Default_Ignorable_Code_Point} ]/u.test(shown) ? shown : fallback;
}

/** Draft §4-§5: turn the document's bytes into a client, or say why it is not acceptable. */
export function parseDocument(clientId: string, bytes: Uint8Array): DocumentResult {
  let doc: unknown;
  try {
    doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return rejected("bad_json");
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return rejected("bad_json");
  const d = doc as Record<string, unknown>;

  if (d.client_id !== clientId) return rejected("client_id_mismatch");
  if (d.client_secret !== undefined || d.client_secret_expires_at !== undefined) return rejected("has_secret");

  // The plural list wins over the older single value; neither means a public client.
  const methods =
    d.token_endpoint_auth_methods_supported !== undefined
      ? strings(d.token_endpoint_auth_methods_supported)
      : d.token_endpoint_auth_method !== undefined
        ? strings([d.token_endpoint_auth_method])
        : ["none"];
  if (!methods || methods.some((m) => m.startsWith("client_secret_"))) return rejected("bad_auth_method");
  if (!methods.includes("none")) return rejected("unsupported_auth_method");

  if (d.grant_types !== undefined && !strings(d.grant_types)?.includes("authorization_code")) {
    return rejected("unsupported_grant_type");
  }
  if (d.response_types !== undefined && !strings(d.response_types)?.includes("code")) {
    return rejected("unsupported_response_type");
  }

  // One entry we would not send a code to must not lock the app out: it is dropped instead.
  const redirectUris = strings(d.redirect_uris)?.filter(isAllowedRedirectUri) ?? [];
  if (redirectUris.length === 0) return rejected("no_redirect_uris");

  return {
    ok: true,
    client: {
      client_id: clientId,
      client_name: displayName(d.client_name, documentHost(clientId)),
      redirect_uris: JSON.stringify(redirectUris),
    },
  };
}

/** Cache lifetime from the response headers, within our own bounds. */
export function documentTtlMs(cacheControl: string | null): number {
  const directives = (cacheControl ?? "").toLowerCase();
  if (/\bno-(store|cache)\b/.test(directives)) return MIN_TTL_MS;
  const maxAge = /(?:^|[\s,])max-age="?(\d+)/.exec(directives);
  return maxAge ? Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, Number(maxAge[1]) * 1000)) : MIN_TTL_MS;
}

/** 403 counts as an outage: that is how a site's protection turns away our address, not the app. */
function isTransient(denied: FetchDenied): boolean {
  if (denied.reason === "non_2xx") return [403, 408, 429].includes(denied.status ?? 0) || (denied.status ?? 0) >= 500;
  return denied.reason === "timeout" || denied.reason === "dns_failure" || denied.reason === "fetch_failed";
}

type FetchDocument = (url: string, opts: FetchOptions) => Promise<FetchSuccess | FetchDenied>;
type CachedDocument = { client: DocumentClient; fetchedAt: number; expiresAt: number };

export interface ClientDocumentsOptions {
  issuer: string;
  /** Overridden in tests. */
  fetchDocument?: FetchDocument;
  pendingLookups?: () => number;
  now?: () => number;
}

export class ClientDocuments {
  private readonly cache = new Map<string, CachedDocument>();
  private readonly inFlight = new Map<string, Promise<DocumentResult>>();
  private readonly issuer: string;
  private readonly fetchDocument: FetchDocument;
  private readonly pendingLookups: () => number;
  private readonly now: () => number;

  constructor(options: ClientDocumentsOptions) {
    this.issuer = options.issuer;
    this.fetchDocument = options.fetchDocument ?? fetchUrlSafely;
    this.pendingLookups = options.pendingLookups ?? pendingLookupCount;
    this.now = options.now ?? Date.now;
  }

  /**
   * The client behind a document URL. `mayFetch` is asked only when a request has to go out,
   * so visits answered from memory do not spend the caller's fetch budget.
   */
  async resolve(clientId: string, mayFetch: () => Promise<boolean>): Promise<DocumentResult> {
    const invalid = validateDocumentUrl(clientId, this.issuer);
    if (invalid) return invalid;

    const cached = this.cache.get(clientId);
    if (cached && cached.expiresAt > this.now()) {
      this.markUsed(clientId, cached);
      return { ok: true, client: cached.client };
    }

    const running = this.inFlight.get(clientId);
    if (running) return running;
    if (this.isBusy()) return this.staleOr(clientId, "busy");
    if (!(await mayFetch())) return this.staleOr(clientId, "rate_limited");
    // Asking took a turn of the event loop: another visitor may have started the same fetch.
    const started = this.inFlight.get(clientId);
    if (started) return started;
    if (this.isBusy()) return this.staleOr(clientId, "busy");

    const fetching = this.load(clientId).finally(() => this.inFlight.delete(clientId));
    this.inFlight.set(clientId, fetching);
    return fetching;
  }

  private isBusy(): boolean {
    return this.inFlight.size >= MAX_CONCURRENT_FETCHES || this.pendingLookups() >= MAX_PENDING_LOOKUPS;
  }

  /** Map order is order of use, so a flood of one-off documents pushes out only each other. */
  private markUsed(clientId: string, cached: CachedDocument): void {
    this.cache.delete(clientId);
    this.cache.set(clientId, cached);
  }

  private async load(clientId: string): Promise<DocumentResult> {
    const response = await this.fetchDocument(clientId, {
      maxBytes: MAX_DOCUMENT_BYTES,
      timeoutMs: FETCH_TIMEOUT_MS,
      maxRedirects: 0,
      headers: { Accept: "application/json" },
      reuseConnection: false,
    });
    let result: DocumentResult;
    if (!response.ok) {
      if (isTransient(response)) return this.staleOr(clientId, response.reason);
      result = rejected(response.reason);
    } else {
      result = response.status === 200 ? parseDocument(clientId, response.bytes) : rejected("not_200");
    }

    this.cache.delete(clientId);
    if (!result.ok) {
      this.logFailure(clientId, result, false);
      return result;
    }
    if (response.ok) this.remember(result.client, documentTtlMs(response.headers.get("cache-control")));
    return result;
  }

  private remember(client: DocumentClient, ttlMs: number): void {
    // The one unused for longest leaves first, see markUsed().
    const oldest = this.cache.keys().next();
    if (this.cache.size >= MAX_CACHED_DOCUMENTS && !oldest.done) this.cache.delete(oldest.value);
    const fetchedAt = this.now();
    this.cache.set(client.client_id, { client, fetchedAt, expiresAt: fetchedAt + ttlMs });
  }

  private staleOr(clientId: string, reason: string): DocumentResult {
    const failure: DocumentFailure = { ok: false, transient: true, reason };
    const cached = this.cache.get(clientId);
    const usable = cached !== undefined && this.now() - cached.fetchedAt < MAX_STALE_MS;
    if (usable) this.markUsed(clientId, cached);
    this.logFailure(clientId, failure, usable);
    return usable ? { ok: true, client: cached.client } : failure;
  }

  private logFailure(clientId: string, failure: DocumentFailure, servedStale: boolean): void {
    logger.warn("OAuth client document not accepted", {
      component: "oauth",
      event: "oauth.client_document.failed",
      // Host only: anyone can send an id with arbitrary text in its path or query.
      clientId: documentHost(clientId),
      reason: failure.reason,
      outcome: servedStale ? "stale" : failure.transient ? "unreachable" : "rejected",
    });
  }
}
