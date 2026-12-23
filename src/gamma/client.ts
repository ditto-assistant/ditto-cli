/**
 * Gamma Integration Standard V1.3 client for Ditto Router: discovery from the
 * SN118 services document, then btauth/1-signed calls to the paid API with
 * the hotkey alone. No Ditto API key, login, cookie or account link is ever
 * read or sent here: every request carries only the headers built below.
 *
 * Discovery: the services document (by default the URL Ditto's SN118
 * `set_service` publishes; `btcli query services --netuid 118` shows it)
 * names the publisher hotkeys (the receivers a request may be signed for), the
 * OpenAPI spec whose `servers` give the inference base URL, the balance URL
 * and the pricing document.
 */
import type { HotkeySigner } from "./btauth.js";

// The polkadot packages take ~200 ms to load, and every CLI command imports
// this module through the account commands, so they load only when a hotkey
// path actually needs them.
async function polkadot() {
  const [{ decodeAddress }, { u8aToHex }] = await Promise.all([import("@polkadot/util-crypto"), import("@polkadot/util")]);
  return { decodeAddress, u8aToHex };
}

export const SN118_NETUID = 118;
/** The services document Ditto's SN118 `set_service` points at. */
export const DEFAULT_SERVICES_URL = "https://api.heyditto.ai/api/v5/chain-gamma/public/services.json";
export const SESSION_HEADER = "X-Ditto-Session-Id";
/** Exit status when the hotkey's balance cannot pay (HTTP 402). */
export const EXIT_INSUFFICIENT_BALANCE = 3;

const SESSION_PATTERN = /^[A-Za-z0-9._:@-]{1,128}$/;
const FETCH_TIMEOUT_MS = 30_000;

export interface Discovery {
  servicesUrl: string;
  netuid: number;
  name?: string;
  publishers: string[];
  /** The publisher hotkey requests are signed for. */
  receiver: string;
  openapiUrl: string;
  apiBase: string;
  balanceUrl: string;
  pricingUrl?: string;
  paths: string[];
  /** The user passed --allow-untrusted-origin: hosts outside heyditto.ai may be signed for. */
  allowUntrustedOrigin: boolean;
}

export class GammaHTTPError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly exitCode = 1) { super(message); }
}

/** HTTP 402: the hotkey's balance is empty or the hotkey has never spent gamma here. */
export class InsufficientBalanceError extends GammaHTTPError {
  constructor(message: string, readonly serverMessage: string) {
    super(message, 402, "insufficient_balance", EXIT_INSUFFICIENT_BALANCE);
  }
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

/** Discovered URLs must be https (plain http only for a loopback test server). */
export function checkedURL(raw: unknown, what: string, base?: string): URL {
  if (typeof raw !== "string" || raw.trim() === "") throw new Error(`the services document has no ${what}`);
  let u: URL;
  try { u = new URL(raw, base); } catch { throw new Error(`the ${what} is not a URL`); }
  if (u.username || u.password) throw new Error(`the ${what} must not carry credentials`);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopback(u.hostname))) {
    throw new Error(`the ${what} must be https (got ${u.protocol}//${u.host})`);
  }
  return u;
}


async function getJSON(url: URL, what: string): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (error) {
    throw new Error(`could not fetch the ${what} at ${url.href}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const text = await res.text();
  if (!res.ok) throw new GammaHTTPError(`the ${what} at ${url.href} answered HTTP ${res.status}`, res.status);
  try { return JSON.parse(text); } catch { throw new Error(`the ${what} at ${url.href} is not JSON`); }
}

export interface DiscoverOptions {
  servicesUrl?: string;
  netuid?: number;
  /** A specific publisher hotkey to sign for; it must be listed. */
  receiver?: string;
  /** Allow signing for (and reading balances from) hosts outside heyditto.ai. */
  allowUntrustedOrigin?: boolean;
}

/** Env var equivalent of --allow-untrusted-origin. */
export const ALLOW_UNTRUSTED_ORIGIN_ENV = "DITTO_GAMMA_ALLOW_UNTRUSTED_ORIGIN";

/** The only origins requests are signed for by default: https heyditto.ai and its subdomains. */
export function isTrustedOrigin(url: URL | string): boolean {
  let u: URL;
  try { u = typeof url === "string" ? new URL(url) : url; } catch { return false; }
  if (u.protocol !== "https:" || u.username || u.password) return false;
  if (u.port !== "" && u.port !== "443") return false;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  return host === "heyditto.ai" || host.endsWith(".heyditto.ai");
}

function envFlag(v: string | undefined): boolean {
  return v !== undefined && /^(1|true|yes|on)$/i.test(v.trim());
}

export class UntrustedOriginError extends Error {}

function untrusted(what: string, url: URL): UntrustedOriginError {
  return new UntrustedOriginError(
    `refusing to use the ${what} ${url.origin}: btauth/1 requests are signed only for https://heyditto.ai and *.heyditto.ai. ` +
    `A signed request sent elsewhere could be replayed to Ditto against your balance. ` +
    `Pass --allow-untrusted-origin (or ${ALLOW_UNTRUSTED_ORIGIN_ENV}=1) only for a host you run yourself.`,
  );
}

/** Fetches and validates the services document and the OpenAPI spec it links. */
export async function discover(o: DiscoverOptions = {}, env: NodeJS.ProcessEnv = process.env): Promise<Discovery> {
  const servicesUrl = checkedURL(o.servicesUrl || env.DITTO_GAMMA_SERVICES_URL || DEFAULT_SERVICES_URL, "services document URL");
  const netuid = o.netuid ?? SN118_NETUID;
  const doc = await getJSON(servicesUrl, "services document") as Record<string, unknown>;
  const { decodeAddress, u8aToHex } = await polkadot();
  const sameKey = (a: string, b: string): boolean => {
    try { return u8aToHex(decodeAddress(a)) === u8aToHex(decodeAddress(b)); } catch { return false; }
  };
  if (!doc || typeof doc !== "object") throw new Error("the services document is not a JSON object");
  const publishers = (Array.isArray(doc.publishers) ? doc.publishers : [])
    .filter((p): p is { netuid: unknown; hotkey: string } => Boolean(p) && typeof (p as { hotkey?: unknown }).hotkey === "string")
    .filter((p) => Number(p.netuid) === netuid)
    .map((p) => p.hotkey)
    .filter((h) => { try { decodeAddress(h); return true; } catch { return false; } });
  if (publishers.length === 0) throw new Error(`the services document lists no publisher hotkey for netuid ${netuid}`);
  const wanted = o.receiver || env.DITTO_GAMMA_RECEIVER;
  let receiver = publishers[0]!;
  if (wanted) {
    const match = publishers.find((p) => sameKey(p, wanted));
    if (!match) {
      throw new Error(`refusing to sign for receiver ${wanted}: it is not a publisher hotkey in ${servicesUrl.href} (listed: ${publishers.join(", ")})`);
    }
    receiver = match;
  }
  const payment = (Array.isArray(doc.payments) ? doc.payments : [])
    .find((p) => p && (p as { type?: unknown }).type === "gamma") as { signature?: unknown; balance?: unknown } | undefined;
  if (!payment) throw new Error("the services document has no gamma payment entry");
  if (payment.signature !== "btauth/1") throw new Error("the services document's gamma payment does not accept btauth/1 signatures");
  const balanceUrl = checkedURL(payment.balance, "balance URL", servicesUrl.href);
  const service = (Array.isArray(doc.services) ? doc.services : [])
    .find((s) => s && (s as { type?: unknown }).type === "openapi") as { endpoint?: unknown } | undefined;
  const openapiUrl = checkedURL(service?.endpoint, "OpenAPI endpoint", servicesUrl.href);
  const pricingUrl = doc.pricing === undefined ? undefined : checkedURL(doc.pricing, "pricing URL", servicesUrl.href).href;
  const spec = await getJSON(openapiUrl, "OpenAPI document") as { servers?: Array<{ url?: unknown }>; paths?: Record<string, unknown> };
  const apiBase = checkedURL(spec?.servers?.[0]?.url, "OpenAPI server URL", openapiUrl.href);
  const allowUntrustedOrigin = Boolean(o.allowUntrustedOrigin) || envFlag(env[ALLOW_UNTRUSTED_ORIGIN_ENV]);
  const foreign = [["API base (OpenAPI servers)", apiBase], ["balance URL", balanceUrl]] as const;
  const warned = new Set<string>();
  for (const [what, url] of foreign) {
    if (isTrustedOrigin(url)) continue;
    if (!allowUntrustedOrigin) throw untrusted(what, url);
    if (!warned.has(url.host)) {
      warned.add(url.host);
      process.stderr.write(`warning: --allow-untrusted-origin: using ${url.host} (${what}), which is not heyditto.ai; requests signed by your hotkey will be sent there\n`);
    }
  }
  return {
    servicesUrl: servicesUrl.href,
    netuid,
    name: typeof doc.name === "string" ? doc.name : undefined,
    publishers,
    receiver,
    openapiUrl: openapiUrl.href,
    apiBase: apiBase.href.replace(/\/+$/, ""),
    balanceUrl: balanceUrl.href,
    pricingUrl,
    paths: Object.keys(spec?.paths ?? {}),
    allowUntrustedOrigin,
  };
}

export interface Balance { hotkey: string; credited_usd: string; used_usd: string; remaining_usd: string }

/** GET <balance>?hotkey=<ss58>. Public; an unknown hotkey answers zeros. */
export async function fetchBalance(d: Discovery, hotkey: string): Promise<Balance> {
  const url = new URL(d.balanceUrl);
  if (!isTrustedOrigin(url) && !d.allowUntrustedOrigin) throw untrusted("balance URL", url);
  url.searchParams.set("hotkey", hotkey);
  const body = await getJSON(url, "balance endpoint") as Partial<Balance>;
  const str = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));
  return { hotkey: str(body.hotkey) || hotkey, credited_usd: str(body.credited_usd), used_usd: str(body.used_usd), remaining_usd: str(body.remaining_usd) };
}

/** The btcli commands that fund a hotkey at Ditto. */
export function fundingHelp(d: Pick<Discovery, "netuid" | "receiver">, hotkeyName: string): string {
  return [
    `  btcli gamma mint --netuid ${d.netuid} --hotkey ${hotkeyName} --amount-tao TAO_AMOUNT`,
    `  btcli gamma spend --netuid ${d.netuid} --service-hotkey ${d.receiver} --amount-gamma GAMMA_AMOUNT -H ${hotkeyName}`,
  ].join("\n");
}

export interface SignedClient {
  discovery: Discovery;
  signer: HotkeySigner;
  /** The btcli hotkey name for hints (falls back to the SS58). */
  hotkeyName: string;
}

export interface SignedResponse { status: number; headers: Headers; text: string; body?: Response }

/**
 * One btauth/1-signed request. Signs the exact bytes sent with a fresh nonce;
 * a caller that retries calls this again, so every attempt is re-signed.
 */
export async function signedFetch(c: SignedClient, method: string, url: URL, body?: unknown, extra: Record<string, string> = {}, stream = false, signal?: AbortSignal): Promise<SignedResponse> {
  // Checked again at the signing point (the MCP URL and every paid route), so
  // no signature is computed for a foreign host whatever built the URL.
  if (!isTrustedOrigin(url) && !c.discovery.allowUntrustedOrigin) throw untrusted("request URL", url);
  const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
  const { signRequest } = await import("./btauth.js");
  const headers: Record<string, string> = {
    accept: extra.accept ?? "application/json",
    ...(bytes ? { "content-type": "application/json" } : {}),
    ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== "accept")),
    ...signRequest(c.signer, { method, url, body: bytes, receiver: c.discovery.receiver }),
  };
  let res: Response;
  try {
    res = await fetch(url, { method, headers, body: bytes, redirect: "error", signal: signal ?? AbortSignal.timeout(stream ? DEFAULT_STREAM_TOTAL_MS : 300_000) });
  } catch (error) {
    throw new Error(`${method} ${url.href} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (res.status === 402 || !res.ok || !stream) {
    const text = await res.text();
    if (res.status === 402) throw insufficient(c, text);
    if (!res.ok) throw httpError(res.status, text, `${method} ${url.pathname}`);
    return { status: res.status, headers: res.headers, text };
  }
  return { status: res.status, headers: res.headers, text: "", body: res };
}

function parseError(text: string): { code?: string; message?: string; balanceUsd?: number; availableUsd?: number } {
  try {
    const j = JSON.parse(text) as { error?: unknown; message?: unknown; code?: unknown; balance_usd?: unknown; available_usd?: unknown };
    const num = (v: unknown): number | undefined => {
      if (typeof v !== "string" && typeof v !== "number") return undefined;
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? n : undefined;
    };
    const balanceUsd = num(j.balance_usd);
    const availableUsd = num(j.available_usd);
    if (typeof j.error === "string") return { code: j.error, message: typeof j.message === "string" ? j.message : undefined, balanceUsd, availableUsd };
    // Ditto's generic API errors: {"message": "...", "code": "..."}.
    if (j.error == null && typeof j.code === "string") return { code: j.code, message: typeof j.message === "string" ? j.message : undefined, balanceUsd, availableUsd };
    if (j.error && typeof j.error === "object") {
      const e = j.error as { code?: unknown; type?: unknown; message?: unknown };
      return {
        code: typeof e.code === "string" ? e.code : typeof e.type === "string" ? e.type : undefined,
        message: typeof e.message === "string" ? e.message : undefined,
        balanceUsd,
        availableUsd,
      };
    }
  } catch { /* not JSON */ }
  return {};
}

function insufficient(c: SignedClient, text: string): InsufficientBalanceError {
  const e = parseError(text);
  const server = e.message ?? "insufficient_balance";
  const knownBalance = e.balanceUsd !== undefined || e.availableUsd !== undefined;
  const hasFunds = (e.balanceUsd ?? e.availableUsd ?? 0) > 0;
  const headline = hasFunds
    ? `This hotkey (${c.signer.address}) does not have enough available Ditto balance to pay for this request (HTTP 402 insufficient_balance).`
    : knownBalance
      ? `This hotkey (${c.signer.address}) has no Ditto balance to pay for this request (HTTP 402 insufficient_balance).`
      : `This hotkey (${c.signer.address}) could not pay for this request (HTTP 402 insufficient_balance).`;
  return new InsufficientBalanceError([
    headline,
    `Ditto said: ${server}`,
    "Mint gamma and spend it at Ditto's publisher hotkey, then wait about 10 finalized blocks:",
    fundingHelp(c.discovery, c.hotkeyName),
    "Check the credit with `heyditto gamma balance`.",
  ].join("\n"), server);
}

/** Next steps for the hotkey account errors, shared by the Router and API hosts. */
export function accountErrorHint(code: string | undefined): string {
  switch (code) {
    case "terms_not_accepted":
      return " This account has not accepted Ditto's Terms of Service and AI processing notice (or they changed). Read them with `heyditto terms`, then run `heyditto terms accept`.";
    case "terms_version_stale":
      return " The terms changed while you were reading them. Run `heyditto terms` to read the current version, then `heyditto terms accept` again.";
    case "session_expired":
      return " That sign-in session expired or was revoked. Create a new one with `heyditto login-link` or approve a new browser code with `heyditto login --approve <CODE>`.";
    case "coldkey_not_proven":
      return " Ditto could not prove on chain that this coldkey controls the hotkey: the hotkey must be registered to the coldkey (SubtensorModule.Owner) or hold a gamma deposit on SN118 opened by it, at a finalized block. Register or fund the hotkey from that coldkey and try again, or log in without --bind.";
    case "coldkey_signature_invalid":
      return " The coldkey signature did not verify: it must be the coldkey named in the bind, signing the exact challenge text (`btcli wallet sign --no-use-hotkey`). Run `heyditto login --hotkey … --bind` again for a fresh challenge.";
    case "bind_challenge_gone":
      return " That bind challenge expired (they last 10 minutes), was already used, or belongs to another hotkey. Run `heyditto login --hotkey … --bind` again for a fresh one.";
    case "coldkey_signature_required":
      return " This Ditto server needs the coldkey's signature to bind a hotkey; update heyditto (`npm i -g @heyditto/cli`) and bind again.";
    case "bind_challenge_limit":
      return " This hotkey has too many open bind challenges. Wait for them to expire (they last 10 minutes) and run `heyditto login --hotkey … --bind` again, or finish one you already have with --bind-challenge and --coldkey-signature.";
    case "invalid_request":
      return " Ditto could not read the request. For a bind, check that --bind-challenge and --coldkey-signature were copied whole, or run `heyditto login --hotkey … --bind` again for a fresh challenge; if it keeps happening, update heyditto (`npm i -g @heyditto/cli`).";
    case "bind_target_changed":
      return " The coldkey's Ditto account changed after the challenge was issued. Run `heyditto login --hotkey … --bind` again and sign the new challenge.";
    case "coldkey_in_use":
      return " That coldkey is registered on Ditto as a payment key, not an account, so hotkeys cannot bind to it.";
    case "already_bound_elsewhere":
      return " This hotkey is already bound to a different coldkey account. Revoke it there first (`heyditto` from a hotkey of that account, or the app), then bind again.";
    case "hotkey_linked":
      return " This hotkey was linked to a Ditto account in the app and can no longer sign on its own; sign in to that account instead.";
    default:
      return "";
  }
}

function httpError(status: number, text: string, what: string): GammaHTTPError {
  const e = parseError(text);
  let hint = accountErrorHint(e.code);
  if (status === 401 && e.code === "stale_request") hint = " Check this computer's clock.";
  if (status === 401 && e.code === "wrong_receiver") hint = " The publisher hotkey may have changed; rerun to rediscover it.";
  return new GammaHTTPError(`${what}: HTTP ${status}${e.code ? ` ${e.code}` : ""}${e.message ? `: ${e.message}` : ""}.${hint}`, status, e.code);
}

/** The Router's memory state header: `off; reason=terms_not_accepted` while memory is gated. */
export const MEMORY_HEADER = "X-Ditto-Memory";

/** A one-line note when the Router says memory is off for this request, else undefined. */
export function memoryOffNote(headers: Headers): string | undefined {
  const raw = (headers.get(MEMORY_HEADER) ?? "").replace(/[^\x20-\x7e]/g, "").trim().slice(0, 200);
  if (!/^off\b/i.test(raw)) return undefined;
  const reason = /reason=([A-Za-z0-9_.-]+)/.exec(raw)?.[1];
  if (reason === "terms_not_accepted") {
    return "note: memory is off for this account until it accepts Ditto's terms; the answer was served without saving or recalling memories. Run `heyditto terms accept`.";
  }
  return `note: memory is off for this request${reason ? ` (${reason})` : ""}.`;
}

export function apiURL(d: Discovery, pathname: string): URL {
  return new URL(d.apiBase + pathname);
}

/** Signed GET /v1/models. */
export async function listModels(c: SignedClient): Promise<{ raw: unknown; ids: string[] }> {
  const res = await signedFetch(c, "GET", apiURL(c.discovery, "/v1/models"));
  const raw = JSON.parse(res.text) as { data?: Array<{ id?: unknown }> };
  return { raw, ids: (raw.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string") };
}

export interface GammaModelPrice {
  id: string;
  input_usd: number;
  output_usd: number;
  cached_input_usd?: number;
}

export interface GammaPricingDocument {
  default_model?: string;
  models: GammaModelPrice[];
}

/** Fetches GET <pricingUrl> (public, no signature needed). Returns undefined on failure. */
export async function fetchPricing(d: Discovery): Promise<GammaPricingDocument | undefined> {
  if (!d.pricingUrl) return undefined;
  let url: URL;
  try { url = new URL(d.pricingUrl); } catch { return undefined; }
  if (!isTrustedOrigin(url) && !d.allowUntrustedOrigin) return undefined;
  try {
    const doc = await getJSON(url, "pricing document") as { default_model?: unknown; models?: unknown };
    const models = Array.isArray(doc?.models)
      ? doc.models.filter((m): m is GammaModelPrice =>
          Boolean(m) &&
          typeof (m as GammaModelPrice).id === "string" &&
          typeof (m as GammaModelPrice).input_usd === "number" &&
          Number.isFinite((m as GammaModelPrice).input_usd) &&
          typeof (m as GammaModelPrice).output_usd === "number" &&
          Number.isFinite((m as GammaModelPrice).output_usd))
      : [];
    return {
      default_model: typeof doc?.default_model === "string" && doc.default_model ? doc.default_model : undefined,
      models,
    };
  } catch {
    return undefined;
  }
}

/** The pricing document's default model, the model a request should name when the user named none. */
export async function defaultModel(d: Discovery): Promise<string | undefined> {
  const p = await fetchPricing(d);
  return p?.default_model;
}

export function validSessionId(id: string): boolean { return SESSION_PATTERN.test(id); }

/** A streamed answer may take this long in all (15 minutes) by default. */
export const DEFAULT_STREAM_TOTAL_MS = 900_000;
/** A streamed answer may go this long without a byte (2 minutes) by default. */
export const DEFAULT_STREAM_IDLE_MS = 120_000;

export interface StreamLimits { totalMs: number; idleMs: number }

/** Node's setTimeout maximum; a longer delay silently fires after 1 ms. */
export const MAX_TIMER_MS = 2_147_483_647;

/** Throws unless ms is a whole number of milliseconds a timer can hold (1 to MAX_TIMER_MS). */
export function checkTimerMs(ms: number, what: string): number {
  if (!Number.isInteger(ms) || ms < 1 || ms > MAX_TIMER_MS) {
    throw new Error(`${what} must be between 1 ms and ${MAX_TIMER_MS} ms (about 24.8 days)`);
  }
  return ms;
}

/**
 * A timer limit given in `unit` (1 for milliseconds, 1000 for seconds), as
 * whole milliseconds. A value below 1 ms or above the timer maximum is an
 * error rather than a silent 0 or overflow.
 */
export function parseTimerLimit(raw: string, unitMs: number, what: string): number {
  const n = Number(raw.trim());
  if (raw.trim() === "" || !Number.isFinite(n) || n <= 0) throw new Error(`${what} must be a positive number`);
  const ms = Math.floor(n * unitMs);
  if (ms < 1) throw new Error(`${what} is below 1 ms (${unitMs === 1000 ? "at least 0.001 seconds" : "at least 1"})`);
  if (ms > MAX_TIMER_MS) throw new Error(`${what} exceeds the timer maximum of ${MAX_TIMER_MS} ms (about 24.8 days)`);
  return ms;
}

function positiveMs(raw: string | undefined, fallback: number, what: string): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  return parseTimerLimit(raw, 1, what);
}

/** Stream limits from DITTO_GAMMA_STREAM_TIMEOUT_MS and DITTO_GAMMA_STREAM_IDLE_MS, or the defaults. */
export function streamLimits(env: NodeJS.ProcessEnv = process.env): StreamLimits {
  return {
    totalMs: positiveMs(env.DITTO_GAMMA_STREAM_TIMEOUT_MS, DEFAULT_STREAM_TOTAL_MS, "DITTO_GAMMA_STREAM_TIMEOUT_MS"),
    idleMs: positiveMs(env.DITTO_GAMMA_STREAM_IDLE_MS, DEFAULT_STREAM_IDLE_MS, "DITTO_GAMMA_STREAM_IDLE_MS"),
  };
}

export class StreamTimeoutError extends Error {}

export interface ChatOptions {
  model: string;
  prompt: string;
  session: string;
  stream: boolean;
  /** Overall and between-chunk limits for a streamed answer (default: streamLimits()). */
  limits?: StreamLimits;
  /** Receives streamed text as it arrives. */
  onDelta?: (text: string) => void;
}

/**
 * Signed POST /v1/chat/completions. The session header groups turns into one
 * thread of the hotkey account, so repeated chats build that account's history.
 */
export async function chat(c: SignedClient, o: ChatOptions): Promise<{ text: string; raw?: unknown; model?: string; memoryNote?: string }> {
  if (!validSessionId(o.session)) throw new Error("--session must be 1-128 characters of A-Z a-z 0-9 . _ : @ -");
  const body = { model: o.model, messages: [{ role: "user", content: o.prompt }], stream: o.stream };
  const extra: Record<string, string> = { [SESSION_HEADER]: o.session, accept: o.stream ? "text/event-stream" : "application/json" };
  if (!o.stream) return chatOnce(c, body, extra);
  const limits = o.limits ?? streamLimits();
  checkTimerMs(limits.totalMs, "the stream timeout");
  checkTimerMs(limits.idleMs, "the stream idle timeout");
  const ac = new AbortController();
  const overall = new StreamTimeoutError(`the streamed answer took longer than ${limits.totalMs / 1000}s; it was cancelled`);
  const timer = setTimeout(() => ac.abort(overall), limits.totalMs);
  try {
    return await chatStream(c, o, body, extra, limits, ac.signal);
  } catch (error) {
    if (ac.signal.aborted && ac.signal.reason === overall) throw overall;
    throw error;
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
}

async function chatOnce(c: SignedClient, body: unknown, extra: Record<string, string>): Promise<{ text: string; raw?: unknown; model?: string; memoryNote?: string }> {
  const res = await signedFetch(c, "POST", apiURL(c.discovery, "/v1/chat/completions"), body, extra);
  const raw = JSON.parse(res.text) as { model?: string; choices?: Array<{ message?: { content?: unknown } }> };
  const content = raw.choices?.[0]?.message?.content;
  return { text: typeof content === "string" ? content : "", raw, model: raw.model, memoryNote: memoryOffNote(res.headers) };
}

async function chatStream(c: SignedClient, o: ChatOptions, body: unknown, extra: Record<string, string>, limits: StreamLimits, signal: AbortSignal): Promise<{ text: string; raw?: unknown; model?: string; memoryNote?: string }> {
  const res = await signedFetch(c, "POST", apiURL(c.discovery, "/v1/chat/completions"), body, extra, true, signal);
  const memoryNote = memoryOffNote(res.headers);
  if (!res.body) {
    const raw = JSON.parse(res.text) as { model?: string; choices?: Array<{ message?: { content?: unknown } }> };
    const content = raw.choices?.[0]?.message?.content;
    return { text: typeof content === "string" ? content : "", raw, model: raw.model, memoryNote };
  }
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const raw = JSON.parse(await res.body.text()) as { model?: string; choices?: Array<{ message?: { content?: unknown } }> };
    const content = raw.choices?.[0]?.message?.content;
    const text = typeof content === "string" ? content : "";
    o.onDelta?.(text);
    return { text, raw, model: raw.model, memoryNote };
  }
  let text = "";
  let model: string | undefined;
  for await (const data of sseData(res.body, { idleMs: limits.idleMs })) {
    if (data === "[DONE]") break;
    let event: { model?: string; error?: unknown; choices?: Array<{ delta?: { content?: unknown } }> };
    try { event = JSON.parse(data); } catch { continue; }
    if (event.error) {
      const e = parseError(data);
      if (e.code === "insufficient_balance") throw insufficient(c, data);
      throw new GammaHTTPError(`the stream ended with an error${e.code ? ` ${e.code}` : ""}${e.message ? `: ${e.message}` : ""}.${accountErrorHint(e.code)}`, 200, e.code);
    }
    model ??= event.model;
    const delta = event.choices?.[0]?.delta?.content;
    if (typeof delta === "string" && delta) { text += delta; o.onDelta?.(delta); }
  }
  return { text, model, memoryNote };
}

/**
 * Yields each SSE event's joined `data:` lines. When the consumer stops early
 * (a `[DONE]`, an error, a timeout) the body is cancelled, so an SSE response
 * the server leaves open never keeps the request alive. `idleMs` bounds the
 * wait for each chunk.
 */
export async function* sseData(res: Response, opts: { idleMs?: number } = {}): AsyncGenerator<string> {
  if (!res.body) return;
  const decoder = new TextDecoder();
  let buf = "";
  const reader = res.body.getReader();
  const flush = function* (final: boolean): Generator<string> {
    for (;;) {
      const m = /\r?\n\r?\n/.exec(buf);
      let block: string;
      if (m) { block = buf.slice(0, m.index); buf = buf.slice(m.index + m[0].length); }
      else if (final && buf.trim()) { block = buf; buf = ""; }
      else return;
      const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
      if (data) yield data;
    }
  };
  const read = (): ReturnType<typeof reader.read> => {
    const idleMs = opts.idleMs;
    if (!idleMs) return reader.read();
    let timer: NodeJS.Timeout | undefined;
    const idle = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new StreamTimeoutError(`the stream sent nothing for ${idleMs / 1000}s; it was cancelled`)), idleMs);
    });
    return Promise.race([reader.read(), idle]).finally(() => clearTimeout(timer));
  };
  try {
    for (;;) {
      const { done, value } = await read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      yield* flush(false);
    }
    buf += decoder.decode();
    yield* flush(true);
  } finally {
    try { await reader.cancel(); } catch { /* already closed or errored */ }
    try { reader.releaseLock(); } catch { /* a read may still be settling */ }
  }
}

// ---------------------------------------------------------------------------
// Memories over the Router's native MCP surface (/v1/mcp/<server>), which
// authenticates btauth/1 exactly as the paid routes do. Stateless
// streamable-HTTP: every JSON-RPC message is its own signed POST.

const MCP_PROTOCOL_VERSION = "2025-06-18";
let rpcId = 0;

const MCP_SESSION_HEADER = "mcp-session-id";

/** One MCP conversation: the negotiated version and the session id, if the server assigned one. */
interface MCPSession { server: string; version: string; sessionId?: string }

function mcpHeaders(s: MCPSession): Record<string, string> {
  return {
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": s.version,
    ...(s.sessionId ? { [MCP_SESSION_HEADER]: s.sessionId } : {}),
  };
}

async function mcpNotify(c: SignedClient, s: MCPSession, method: string): Promise<void> {
  await signedFetch(c, "POST", apiURL(c.discovery, `/v1/mcp/${encodeURIComponent(s.server)}`), { jsonrpc: "2.0", method }, mcpHeaders(s));
}

async function mcpCall(c: SignedClient, s: MCPSession, method: string, params: unknown): Promise<unknown> {
  const id = ++rpcId;
  const res = await signedFetch(c, "POST", apiURL(c.discovery, `/v1/mcp/${encodeURIComponent(s.server)}`), { jsonrpc: "2.0", id, method, params }, mcpHeaders(s));
  if (method === "initialize") {
    const assigned = res.headers.get(MCP_SESSION_HEADER)?.trim();
    if (assigned) {
      if (!/^[\x21-\x7e]{1,256}$/.test(assigned)) throw new Error("the MCP server assigned an invalid session id");
      s.sessionId = assigned;
    }
  }
  const messages: unknown[] = [];
  if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    for await (const data of sseData(new Response(res.text))) { try { messages.push(JSON.parse(data)); } catch { /* skip */ } }
  } else if (res.text.trim()) {
    const parsed = JSON.parse(res.text) as unknown;
    messages.push(...(Array.isArray(parsed) ? parsed : [parsed]));
  }
  const reply = messages.find((m) => (m as { id?: unknown }).id === id) as { result?: unknown; error?: { message?: string; code?: number } } | undefined;
  if (!reply) throw new Error(`the MCP server answered ${method} with no result`);
  if (reply.error) throw new Error(`MCP ${method} failed: ${reply.error.message ?? `code ${reply.error.code}`}`);
  return reply.result;
}

export const MEMORY_SEARCH_TOOL = "search_memories";

export class MemoryToolUnavailableError extends Error {}

/** An MCP tools/call result as the Router returns it. */
export interface ToolResult { content?: Array<{ type?: string; text?: string }>; isError?: boolean; [k: string]: unknown }

/**
 * Calls one tool of the hotkey account's Router MCP server (`ditto`) with the
 * full lifecycle: initialize, carry any Mcp-Session-Id it assigns, send
 * notifications/initialized, then list and call. Every message is signed.
 * The tool may be offered bare or namespaced (`<server>__<tool>`).
 */
export async function callRouterTool(c: SignedClient, toolName: string, args: Record<string, unknown>): Promise<ToolResult> {
  const session: MCPSession = { server: "ditto", version: MCP_PROTOCOL_VERSION };
  const init = await mcpCall(c, session, "initialize", {
    protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "heyditto-gamma", version: "1" },
  }) as { protocolVersion?: string };
  if (typeof init?.protocolVersion === "string" && init.protocolVersion) session.version = init.protocolVersion;
  await mcpNotify(c, session, "notifications/initialized");
  const list = await mcpCall(c, session, "tools/list", {}) as { tools?: Array<{ name?: string }> };
  const tool = (list.tools ?? []).map((t) => t.name).find((n) => n === toolName || n?.endsWith(`__${toolName}`));
  if (!tool) {
    throw new MemoryToolUnavailableError(`This hotkey account's Router endpoint does not offer ${toolName} yet. Chats are still kept in their session thread; this memory tool for hotkey accounts arrives with a server update.`);
  }
  return await mcpCall(c, session, "tools/call", { name: tool, arguments: args }) as ToolResult;
}

export function toolText(result: ToolResult): string {
  return (result.content ?? []).filter((p) => p.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n");
}

/** Searches the hotkey account's memories with the Router's memory search tool. */
export async function searchMemories(c: SignedClient, query: string, limit?: number): Promise<{ text: string; raw: unknown }> {
  const args: Record<string, unknown> = { queries: [query] };
  if (limit !== undefined) args.limit = limit;
  let result: ToolResult;
  try {
    result = await callRouterTool(c, MEMORY_SEARCH_TOOL, args);
  } catch (error) {
    if (error instanceof MemoryToolUnavailableError) {
      throw new MemoryToolUnavailableError("This hotkey account's Router endpoint does not offer memory search yet. Chats sent with `heyditto chat` are kept in its session thread; memory search for hotkey accounts arrives with a server update.");
    }
    throw error;
  }
  const text = toolText(result);
  if (result.isError) throw new Error(`memory search failed: ${text || "the tool reported an error"}`);
  return { text, raw: result };
}
