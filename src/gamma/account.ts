/**
 * Account, terms and sign-in-link calls (DITTO-3520) behind one interface for
 * both kinds of login:
 *
 * - a hotkey login calls the Router's `/v1/gamma/...` routes, signed with
 *   btauth/1 (the hotkey alone; no API key is read or sent);
 * - an API-key login calls the API host's `/api/v5/...` equivalents.
 *
 * Every route here sits behind the server's `gamma_coldkey_accounts` flag and
 * answers 404 while it is off; callers feature-detect with `isRouteMissing`.
 */
import { ApiError, apiBase, apiFetch } from "../api.js";
import { type SignedClient, GammaHTTPError, accountErrorHint, apiURL, signedFetch } from "./client.js";
import type { BindChallenge } from "./coldkey.js";

/** The public terms document is fetched without a credential; never buffer more than this. */
export const TERMS_MAX_BYTES = 1 << 20;

/** Reads at most `max` bytes of a response body as text; undefined (and the body cancelled) when it is larger. */
export async function readCapped(res: Response, max: number): Promise<string | undefined> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => {}); return undefined; }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** GETs a public terms document with no credential, never buffering more than TERMS_MAX_BYTES. */
async function fetchTermsCapped(url: URL, label: string): Promise<TermsDocument> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    throw new Error(`GET ${url.href} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  let text: string | undefined;
  try { text = await readCapped(res, TERMS_MAX_BYTES); } catch (error) {
    throw new Error(`GET ${url.href} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!res.ok) {
    const code = text === undefined ? undefined : codeFromBody(text);
    throw new AccountHTTPError(`GET ${label}: HTTP ${res.status}${code ? ` ${code}` : ""}.${accountErrorHint(code)}`, res.status, code, true);
  }
  if (text === undefined) throw new AccountHTTPError(`GET ${label}: the response is larger than ${TERMS_MAX_BYTES} bytes`, res.status, undefined, true);
  try { return JSON.parse(text) as TermsDocument; } catch {
    throw new AccountHTTPError(`GET ${label}: the server answered with something other than JSON`, res.status, undefined, true);
  }
}

export interface TermsDocument {
  tosId: string | number;
  tosVersion: string;
  tosUrl?: string;
  tosText?: string;
  aiConsentVersion: string;
  aiConsentUrl?: string;
  aiConsentText?: string;
}

export interface TermsStatus { accepted: boolean; tosVersion?: string | null; aiConsentVersion?: string | null }

export interface AccountHotkey { ss58: string; boundAt?: string | null; lastUsedAt?: string | null }

export interface HotkeyAccount {
  uid: string;
  coldkey: string | null;
  /** How the server knows `coldkey`: it owns the hotkey on chain, or only opened a gamma deposit on it. */
  coldkeyProof?: "owner" | "deposit" | null;
  bound: boolean;
  hotkeys: AccountHotkey[];
  balanceUsd?: string | number | null;
  terms: TermsStatus;
}

export type AcceptMethod = "cli-prompt" | "cli-flag" | "api";

export interface LoginLink { url: string; linkExpiresAt?: string; sessionExpiresAt?: string }
export interface ClaimLink { url: string; expiresAt?: string }
export interface LoginCodeInfo { code: string; createdAt?: string; userAgent?: string; approxLocation?: string | null; expiresAt?: string }

/** A failed account call: HTTP status and the server's error code, with the next step in the message. */
export class AccountHTTPError extends Error {
  /** `credentialless`: the request carried no API key (public or btauth/1-signed). */
  constructor(message: string, readonly status: number, readonly code?: string, readonly credentialless = false) { super(message); }
}

/**
 * The route is not served: the server predates it or its feature flag is
 * off. With the flag off a deployed server answers 404. A server from before
 * DITTO-3520 answers a route it does not know with its generic sign-in
 * refusal, 401 `unauthorized`, whenever the request carries no API key: a
 * btauth/1 refusal always names its own code (bad_signature, stale_request,
 * hotkey_linked, ...), so that generic 401 on a signed or public request
 * means "not here", while with an API key it still means a bad key.
 */
export function isRouteMissing(error: unknown): boolean {
  if (error instanceof GammaHTTPError) return error.status === 404 || error.status === 405 || (error.status === 401 && error.code === "unauthorized");
  if (error instanceof AccountHTTPError) return error.status === 404 || error.status === 405 || (error.credentialless && error.status === 401 && error.code === "unauthorized");
  if (error instanceof ApiError) return error.status === 404 || error.status === 405;
  return false;
}

function codeFromBody(body: string): string | undefined {
  try {
    const j = JSON.parse(body) as { code?: unknown; error?: unknown };
    if (typeof j.code === "string") return j.code;
    if (typeof j.error === "string") return j.error;
    if (j.error && typeof j.error === "object") {
      const e = j.error as { code?: unknown; type?: unknown };
      if (typeof e.code === "string") return e.code;
      if (typeof e.type === "string") return e.type;
    }
  } catch { /* not JSON */ }
  return undefined;
}

/** API-host errors get the same next steps the Router's do. */
async function api<T>(path: string, init: { method?: string; body?: unknown; auth?: boolean } = {}): Promise<T> {
  try {
    return await apiFetch<T>(path, init);
  } catch (error) {
    if (error instanceof ApiError) {
      const code = codeFromBody(error.body);
      const unknownRoute = error.status === 401 && code === "unauthorized" && init.auth !== false
        ? " If your key works for other commands (`heyditto status`), this Ditto server may not offer this feature yet."
        : "";
      throw new AccountHTTPError(`${error.message}${accountErrorHint(code)}${unknownRoute}`, error.status, code, init.auth === false);
    }
    throw error;
  }
}

async function signed<T>(c: SignedClient, method: string, path: string, body?: unknown): Promise<T> {
  const res = await signedFetch(c, method, apiURL(c.discovery, path), body);
  // Every account route answers a JSON object; an empty success is malformed.
  if (!res.text.trim()) throw new Error(`${method} ${path}: the server answered with an empty body`);
  try { return JSON.parse(res.text) as T; } catch { throw new Error(`${method} ${path}: the server answered with something other than JSON`); }
}

/** The account operations a login can perform. */
export interface AccountAPI {
  kind: "hotkey" | "apikey";
  currentTerms(): Promise<TermsDocument>;
  termsStatus(): Promise<TermsStatus>;
  acceptTerms(input: { tosId: string | number; aiConsentVersion: string; method: AcceptMethod }): Promise<{ accepted: boolean; acceptedAt?: string }>;
  createLoginLink(expiresInSeconds?: number): Promise<LoginLink>;
  getLoginCode(code: string): Promise<LoginCodeInfo>;
  approveLoginCode(code: string, expiresInSeconds?: number): Promise<{ approved: boolean; sessionExpiresAt?: string }>;
  revokeAllSessions(): Promise<{ revoked: number }>;
}

const seconds = (n: number | undefined) => (n === undefined ? {} : { expiresInSeconds: n });

/** The Router's btauth/1 account API for a hotkey login. */
export class HotkeyAccountAPI implements AccountAPI {
  readonly kind = "hotkey" as const;
  constructor(readonly client: SignedClient) {}

  account(): Promise<HotkeyAccount> { return signed(this.client, "GET", "/v1/gamma/account"); }
  /** A single-use challenge (10 minutes) the coldkey signs to consent to this hotkey's bind. */
  bindChallenge(coldkey: string): Promise<BindChallenge> { return signed(this.client, "POST", "/v1/gamma/account/bind-challenges", { coldkey }); }
  /** Binds with both consents: this request's hotkey signature and the coldkey's signature over the challenge. */
  bind(input: { challengeId: string; coldkeySignature: string; cryptoType: "sr25519" | "ed25519" }): Promise<HotkeyAccount> {
    return signed(this.client, "POST", "/v1/gamma/account/bind", input);
  }
  createClaimLink(): Promise<ClaimLink> { return signed(this.client, "POST", "/v1/gamma/account/claim-links", {}); }

  currentTerms(): Promise<TermsDocument> {
    // Public: no signature, no credential.
    return fetchTermsCapped(apiURL(this.client.discovery, "/v1/gamma/terms"), "/v1/gamma/terms");
  }


  async termsStatus(): Promise<TermsStatus> { return (await this.account())?.terms; }
  acceptTerms(input: { tosId: string | number; aiConsentVersion: string; method: AcceptMethod }) { return signed<{ accepted: boolean; acceptedAt?: string }>(this.client, "POST", "/v1/gamma/account/terms/accept", input); }
  createLoginLink(expiresInSeconds?: number): Promise<LoginLink> { return signed(this.client, "POST", "/v1/gamma/account/login-links", seconds(expiresInSeconds)); }
  getLoginCode(code: string): Promise<LoginCodeInfo> { return signed(this.client, "GET", `/v1/gamma/account/login-codes/${encodeURIComponent(code)}`); }
  approveLoginCode(code: string, expiresInSeconds?: number) { return signed<{ approved: boolean; sessionExpiresAt?: string }>(this.client, "POST", `/v1/gamma/account/login-codes/${encodeURIComponent(code)}/approve`, seconds(expiresInSeconds)); }
  revokeAllSessions(): Promise<{ revoked: number }> { return signed(this.client, "POST", "/v1/gamma/account/sessions/revoke-all", {}); }
}

/** The API host's equivalents for an API-key (or browser) login. */
export class ApiKeyAccountAPI implements AccountAPI {
  readonly kind = "apikey" as const;
  // Appended to the base like apiFetch does, so a DITTO_API_BASE path prefix is kept.
  currentTerms(): Promise<TermsDocument> { return fetchTermsCapped(new URL(`${apiBase()}/api/v5/terms/current`), "/api/v5/terms/current"); }
  termsStatus(): Promise<TermsStatus> { return api("/api/v5/terms/status"); }
  acceptTerms(input: { tosId: string | number; aiConsentVersion: string; method: AcceptMethod }) { return api<{ accepted: boolean; acceptedAt?: string }>("/api/v5/terms/accept", { method: "POST", body: input }); }
  createLoginLink(expiresInSeconds?: number): Promise<LoginLink> { return api("/api/v5/auth/login-links", { method: "POST", body: seconds(expiresInSeconds) }); }
  getLoginCode(code: string): Promise<LoginCodeInfo> { return api(`/api/v5/auth/login-codes/${encodeURIComponent(code)}`); }
  approveLoginCode(code: string, expiresInSeconds?: number) { return api<{ approved: boolean; sessionExpiresAt?: string }>(`/api/v5/auth/login-codes/${encodeURIComponent(code)}/approve`, { method: "POST", body: seconds(expiresInSeconds) }); }
  revokeAllSessions(): Promise<{ revoked: number }> { return api("/api/v5/auth/login-sessions/revoke-all", { method: "POST", body: {} }); }
}

/** Longest session a link or approved code may carry (7 days). */
export const MAX_SESSION_SECONDS = 604_800;

/** `24h`, `90m`, `7d`, `3600s` or bare seconds, as whole seconds within 1 s to 7 days. */
export function parseExpires(raw: string): number {
  const m = /^\s*(\d+)\s*([smhd]?)\s*$/i.exec(raw);
  if (!m) throw new Error("--expires must be a duration like 30m, 24h or 7d");
  const unit = { "": 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]!.toLowerCase() as "" | "s" | "m" | "h" | "d"];
  const n = Number(m[1]) * unit;
  if (!Number.isSafeInteger(n) || n > MAX_SESSION_SECONDS) throw new Error("--expires can be at most 7d (604800 seconds)");
  if (n < 1) throw new Error("--expires must be at least 1 second");
  return n;
}

/** A browser login code `XXXX-XXXX`, normalized to upper case with the dash. */
export function normalizeLoginCode(raw: string): string {
  const compact = raw.trim().toUpperCase().replace(/[\s-]/g, "");
  if (!/^[A-Z0-9]{8}$/.test(compact)) throw new Error("the login code looks like ABCD-EFGH (8 letters or digits, as the browser shows it)");
  return `${compact.slice(0, 4)}-${compact.slice(4)}`;
}

/**
 * Server-supplied text made safe for a terminal: control characters (escape
 * sequences, carriage returns, bidi overrides) are dropped, newlines and
 * tabs kept. A login code's user agent is chosen by whoever started it.
 */
export function terminalSafe(value: unknown, max = 4000): string {
  if (value === undefined || value === null) return "";
  return String(value)
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .slice(0, max);
}
