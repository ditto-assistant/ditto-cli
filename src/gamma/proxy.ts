/**
 * Loopback-only btauth/1 signing proxy for coding harnesses (`heyditto claude`,
 * `heyditto codex`) running on a Bittensor hotkey login.
 *
 * Coding agents cannot compute per-request btauth/1 signatures themselves.
 * Each launch starts an ephemeral server on `127.0.0.1:0` gated by a random
 * per-session bearer token, strips the local bearer, re-signs each allowed
 * inference request with the hotkey (fresh nanosecond nonce per attempt), and
 * streams the Router's response (including SSE) back verbatim.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { HEADER_CRYPTO, HEADER_HOTKEY, HEADER_NONCE, HEADER_RECEIVER, HEADER_SIGNATURE, HEADER_VERSION, signRequest } from "./btauth.js";
import { apiURL, type GammaPricingDocument, isTrustedOrigin, type SignedClient, UntrustedOriginError } from "./client.js";

export const DRY_RUN_GAMMA_PROXY_URL = "http://127.0.0.1:<gamma-proxy>";
export const DRY_RUN_GAMMA_TOKEN = "<gamma-session-token>";

/** User-facing message returned when Ditto Router answers HTTP 402. */
export const EMPTY_BALANCE_MESSAGE =
  "hotkey balance is empty, fund it with heyditto gamma fund <amount> --wallet <wallet> --hotkey <hotkey>";

/** Maximum request body buffered for hashing and signing (matches Router limit). */
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 30 * 60_000;

/**
 * Only inference routes are signed and forwarded. The proxy must never act as
 * a general btauth/1 signing oracle for account or MCP routes.
 */
const ALLOWED_ROUTES: Record<string, readonly string[]> = {
  "/v1/messages": ["POST"],
  "/v1/messages/count_tokens": ["POST"],
  "/v1/models": ["GET"],
  "/v1/responses": ["POST"],
  "/v1/chat/completions": ["POST"],
};

const FORWARDED_REQUEST_HEADERS = new Set([
  "accept",
  "content-type",
  "user-agent",
  "anthropic-version",
  "anthropic-beta",
  "x-claude-code-request-class",
  "x-claude-code-agent-id",
  "x-ditto-session-id",
  "x-ditto-harness",
  "x-ditto-harness-version",
  "idempotency-key",
  "openai-beta",
]);

const BTAUTH_HEADERS = new Set(
  [HEADER_VERSION, HEADER_HOTKEY, HEADER_RECEIVER, HEADER_NONCE, HEADER_CRYPTO, HEADER_SIGNATURE].map((h) => h.toLowerCase()),
);

export interface GammaProxyConfig {
  client: SignedClient;
  /** Default X-Ditto-Session-Id when the harness omits it. */
  sessionId?: string;
  /** Default X-Ditto-Harness when the harness omits it. */
  harness?: string;
  /** Default X-Ditto-Harness-Version when the harness omits it. */
  harnessVersion?: string;
  /** Override the 402 empty-balance message (tests / custom hints). */
  emptyBalanceMessage?: string;
  /** Upstream request deadline in ms (default 30 minutes). */
  timeoutMs?: number;
  /** Maximum request body bytes accepted before returning 413 (default 16 MiB). */
  maxRequestBytes?: number;
  /** Injectable fetch for unit tests. */
  fetchImpl?: typeof fetch;
}

export interface GammaProxy {
  /** Loopback root URL (`http://127.0.0.1:<port>`, no `/v1`). */
  baseUrl: string;
  /** Ephemeral port bound on 127.0.0.1. */
  port: number;
  /** Random per-session bearer required on every incoming request. */
  token: string;
  /** Closes the loopback listener and aborts in-flight upstream requests. Never throws. */
  close(): Promise<void>;
}

/** Abbreviates an SS58 address (`5Abcde…wxyz`) so full hotkeys are not printed by default. */
export function maskHotkey(ss58: string): string {
  const trimmed = ss58.trim();
  if (trimmed.length <= 12) return "…";
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
}

/** Formats a decimal USD balance string to `$X.XX`, or undefined if unreadable. */
export function formatBalanceUsd(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return `$${n.toFixed(2)}`;
}

/** Adaptive CLAUDE_CODE_MAX_OUTPUT_TOKENS bounds for hotkey launches. */
export const MIN_GAMMA_CLAUDE_MAX_OUTPUT_TOKENS = 1024;
export const MAX_GAMMA_CLAUDE_MAX_OUTPUT_TOKENS = 16384;
const ADAPTIVE_OUTPUT_BALANCE_SHARE = 0.3;
const ADAPTIVE_OUTPUT_STEP = 1024;
const DEFAULT_CLAUDE_MODEL_SLUG = "anthropic/claude-opus-5.5";

function normalizeModelSlug(model: string | undefined): string {
  const raw = model?.trim().toLowerCase() ?? "";
  if (!raw) return DEFAULT_CLAUDE_MODEL_SLUG;
  if (raw === "opus") return "anthropic/claude-opus-5.5";
  if (raw === "sonnet") return "anthropic/claude-sonnet-5.5";
  if (raw === "haiku") return "anthropic/claude-haiku-5.5";
  const stripped = raw.replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, "");
  if (stripped.includes("/")) return stripped;
  if (stripped.startsWith("claude-")) {
    return `anthropic/${stripped.replace(/(\d)-(\d)/g, "$1.$2")}`;
  }
  return stripped;
}

function outputUsdPerMillionFor(model: string | undefined, pricing?: GammaPricingDocument): number {
  const slug = normalizeModelSlug(model);
  if (pricing?.models?.length) {
    const exact = pricing.models.find((m) => m.id.toLowerCase() === slug);
    if (exact && exact.output_usd > 0) return exact.output_usd;
    const base = slug.split(":", 1)[0]!;
    const byBase = pricing.models.find((m) => m.id.toLowerCase() === base);
    if (byBase && byBase.output_usd > 0) return byBase.output_usd;
  }
  if (slug.includes("haiku")) return 1.0;
  if (slug.includes("sonnet")) return 11.5;
  if (slug.includes("mythos") || slug.includes("fable")) return 57.5;
  return 23.0;
}

/**
 * Picks CLAUDE_CODE_MAX_OUTPUT_TOKENS for a hotkey launch from the current USD
 * balance and model output price so the output hold stays a modest share of
 * the balance while leaving room for prompt input and multi-turn work.
 */
export function adaptiveClaudeMaxOutputTokens(
  remainingUsd: string | undefined,
  model: string | undefined,
  pricing?: GammaPricingDocument,
): number {
  if (remainingUsd === undefined || remainingUsd.trim() === "") return MAX_GAMMA_CLAUDE_MAX_OUTPUT_TOKENS;
  const balance = Number(remainingUsd);
  if (!Number.isFinite(balance) || balance < 0) return MAX_GAMMA_CLAUDE_MAX_OUTPUT_TOKENS;
  const outputPrice = outputUsdPerMillionFor(model, pricing);
  if (!Number.isFinite(outputPrice) || outputPrice <= 0) return MAX_GAMMA_CLAUDE_MAX_OUTPUT_TOKENS;
  const rawTokens = Math.floor(((balance * ADAPTIVE_OUTPUT_BALANCE_SHARE) / outputPrice) * 1_000_000);
  const stepped = Math.floor(rawTokens / ADAPTIVE_OUTPUT_STEP) * ADAPTIVE_OUTPUT_STEP;
  return Math.max(MIN_GAMMA_CLAUDE_MAX_OUTPUT_TOKENS, Math.min(MAX_GAMMA_CLAUDE_MAX_OUTPUT_TOKENS, stepped));
}

function parseNonNegNumber(raw: unknown): number | undefined {
  if (typeof raw !== "string" && typeof raw !== "number") return undefined;
  if (typeof raw === "string" && raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function formatFloorUsd(n: number): string {
  const cents = Math.floor(n * 100 + 1e-9);
  if (n > 0 && cents === 0) return "<$0.01";
  return `$${(cents / 100).toFixed(2)}`;
}

function formatCeilUsd(n: number): string {
  if (n <= 0) return "$0.00";
  const cents = Math.ceil(n * 100 - 1e-9);
  return `$${(cents / 100).toFixed(2)}`;
}

function smallerModelHint(model: string | undefined): string {
  const lower = (model ?? "").toLowerCase();
  if (lower.includes("haiku") || lower.includes("luna") || lower.includes("flash") || lower.includes("mini")) {
    return "";
  }
  if (lower.includes("sonnet")) {
    return ", or use a smaller model with -m claude-haiku-5-5";
  }
  return ", or use a smaller model with -m claude-sonnet-5-5";
}

/**
 * Turns Ditto Router's HTTP 402 insufficient_balance response body into an
 * accurate user-facing error message. Only reports an empty balance when the
 * balance is actually empty (or unknown); when the hotkey has funds that are
 * below this request's hold, surfaces the exact balance, hold, and model.
 */
export function formatInsufficientBalanceMessage(rawBody: string, fallbackEmptyMessage = EMPTY_BALANCE_MESSAGE): string {
  let parsed: Record<string, unknown> | undefined;
  try {
    const v = JSON.parse(rawBody);
    if (v && typeof v === "object") parsed = v as Record<string, unknown>;
  } catch {
    return fallbackEmptyMessage;
  }
  if (!parsed) return fallbackEmptyMessage;

  const balance = parseNonNegNumber(parsed.balance_usd);
  const available = parseNonNegNumber(parsed.available_usd) ?? balance;
  const held = parseNonNegNumber(parsed.held_usd) ?? 0;
  const required = parseNonNegNumber(parsed.required_usd);
  const model = typeof parsed.model === "string" && parsed.model.trim() ? parsed.model.trim() : undefined;

  if (required !== undefined && required > 0 && available !== undefined) {
    const total = balance ?? available;
    if (total === 0 && held === 0) return fallbackEmptyMessage;
    const modelPart = model ? ` (${model})` : "";
    const alt = smallerModelHint(model);
    if (held > 0 && balance !== undefined && balance >= required) {
      return `available balance ${formatFloorUsd(available)} (${formatCeilUsd(held)} held by in-flight requests) is below this request's hold of ${formatCeilUsd(required)}${modelPart}. Wait for running requests to finish, fund more with \`heyditto gamma fund\`${alt}`;
    }
    return `balance ${formatFloorUsd(available)} is below this request's hold of ${formatCeilUsd(required)}${modelPart}. Fund more with \`heyditto gamma fund\`${alt}`;
  }

  const serverMessage = typeof parsed.message === "string" ? parsed.message.trim() : "";
  if (serverMessage && /below\b|hold\b/i.test(serverMessage)) {
    return `${serverMessage} Fund more with \`heyditto gamma fund\`.`;
  }
  return fallbackEmptyMessage;
}

/** One tidy startup line for hotkey-billed harness launches (never prints a full SS58). */
export function gammaStartupLine(agentLabel: string, hotkey: string, remainingUsd?: string): string {
  const balance = formatBalanceUsd(remainingUsd);
  const parts = [
    `${agentLabel} via Ditto Router`,
    `billed to hotkey ${maskHotkey(hotkey)} (gamma)`,
    ...(balance ? [`balance ${balance}`] : []),
  ];
  return parts.join(" · ");
}

function isAnthropicPath(pathname: string): boolean {
  return pathname === "/v1/messages" || pathname === "/v1/messages/count_tokens";
}

function constantTimeMatch(actual: string | undefined, expected: string): boolean {
  if (!actual) return false;
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function extractClientToken(headers: http.IncomingHttpHeaders): string | undefined {
  const auth = Array.isArray(headers.authorization) ? headers.authorization[0] : headers.authorization;
  if (auth !== undefined) {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    return m ? m[1]!.trim() : undefined;
  }
  const apiKey = Array.isArray(headers["x-api-key"]) ? headers["x-api-key"][0] : headers["x-api-key"];
  return apiKey?.trim() || undefined;
}

function writeProxyError(
  res: http.ServerResponse,
  pathname: string,
  status: number,
  type: string,
  message: string,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.writableEnded) return;
  const body = isAnthropicPath(pathname)
    ? JSON.stringify({ type: "error", error: { type, message } })
    : JSON.stringify({ error: { type, code: type, message } });
  const payload = Buffer.from(body, "utf8");
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "content-length": String(payload.length),
    ...extraHeaders,
  });
  res.end(payload);
}

async function readBodyBytes(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    size += buf.length;
    if (tooLarge) continue;
    if (size > maxBytes) {
      tooLarge = true;
      chunks.length = 0;
      continue;
    }
    chunks.push(buf);
  }
  if (tooLarge) {
    throw Object.assign(new Error("request body exceeds maximum size"), { status: 413 });
  }
  return Buffer.concat(chunks);
}

function pickResponseHeaders(headers: Headers, streaming: boolean): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, rawName) => {
    const name = rawName.toLowerCase();
    if (
      name === "content-type" ||
      name === "cache-control" ||
      name === "retry-after" ||
      name === "request-id" ||
      name === "x-request-id" ||
      name.startsWith("x-ditto-") ||
      name.startsWith("anthropic-ratelimit-") ||
      name.startsWith("x-ratelimit-")
    ) {
      out[name] = value;
    }
  });
  if (streaming && !out["cache-control"]) out["cache-control"] = "no-cache";
  return out;
}

async function writeChunk(res: http.ServerResponse, chunk: Uint8Array): Promise<boolean> {
  if (res.writableEnded || res.destroyed) return false;
  if (res.write(chunk)) return true;
  return new Promise<boolean>((resolve) => {
    const onDrain = () => {
      cleanup();
      resolve(!res.writableEnded && !res.destroyed);
    };
    const onEnd = () => {
      cleanup();
      resolve(false);
    };
    const cleanup = () => {
      res.off("drain", onDrain);
      res.off("close", onEnd);
      res.off("error", onEnd);
    };
    res.once("drain", onDrain);
    res.once("close", onEnd);
    res.once("error", onEnd);
  });
}

/**
 * Starts a loopback-only signing proxy bound to `127.0.0.1:0` with a random
 * per-session bearer token. Every allowed request is re-signed with btauth/1
 * and forwarded to `config.client.discovery.apiBase`.
 */
export async function startGammaProxy(config: GammaProxyConfig): Promise<GammaProxy> {
  const { client } = config;
  const probeUrl = apiURL(client.discovery, "/v1/messages");
  if (!isTrustedOrigin(probeUrl) && !client.discovery.allowUntrustedOrigin) {
    throw new UntrustedOriginError(
      `refusing to sign for ${probeUrl.origin}: btauth/1 requests are signed only for https://heyditto.ai and *.heyditto.ai`,
    );
  }

  const token = `ditto_gamma_${randomBytes(32).toString("hex")}`;
  const fetchImpl = config.fetchImpl ?? fetch;
  const emptyBalanceMessage = config.emptyBalanceMessage ?? EMPTY_BALANCE_MESSAGE;
  const timeoutMs = config.timeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  const maxRequestBytes = config.maxRequestBytes ?? MAX_REQUEST_BYTES;
  const activeControllers = new Set<AbortController>();

  const server = http.createServer(async (req, res) => {
    let parsed: URL;
    try {
      parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      writeProxyError(res, "/", 400, "invalid_request_error", "invalid request target");
      return;
    }
    const pathname = parsed.pathname;

    if (!constantTimeMatch(extractClientToken(req.headers), token)) {
      writeProxyError(res, pathname, 401, "authentication_error", "invalid or missing session token");
      return;
    }

    const allowedMethods = ALLOWED_ROUTES[pathname];
    if (!allowedMethods) {
      writeProxyError(res, pathname, 404, "not_found_error", `unsupported path: ${pathname}`);
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    if (!allowedMethods.includes(method)) {
      writeProxyError(res, pathname, 405, "invalid_request_error", `${method} is not allowed on ${pathname}`, {
        allow: allowedMethods.join(", "),
      });
      return;
    }

    let rawBody: Buffer | undefined;
    if (method !== "GET" && method !== "HEAD") {
      try {
        rawBody = await readBodyBytes(req, maxRequestBytes);
      } catch (err) {
        const status = (err as { status?: number }).status ?? 400;
        writeProxyError(
          res,
          pathname,
          status,
          "invalid_request_error",
          err instanceof Error ? err.message : "could not read request body",
          status === 413 ? { connection: "close" } : {},
        );
        return;
      }
    }

    const upstreamUrl = apiURL(client.discovery, `${pathname}${parsed.search}`);
    if (!isTrustedOrigin(upstreamUrl) && !client.discovery.allowUntrustedOrigin) {
      writeProxyError(res, pathname, 403, "permission_error", `refusing to forward signed request to untrusted origin ${upstreamUrl.origin}`);
      return;
    }

    const upstreamHeaders: Record<string, string> = {};
    for (const [rawKey, rawVal] of Object.entries(req.headers)) {
      const key = rawKey.toLowerCase();
      if (BTAUTH_HEADERS.has(key) || !FORWARDED_REQUEST_HEADERS.has(key)) continue;
      const val = Array.isArray(rawVal) ? rawVal.join(", ") : rawVal;
      if (val !== undefined && val !== "") upstreamHeaders[key] = val;
    }
    if (rawBody !== undefined && !upstreamHeaders["content-type"]) {
      upstreamHeaders["content-type"] = "application/json";
    }
    if (!upstreamHeaders["x-ditto-session-id"] && config.sessionId) {
      upstreamHeaders["x-ditto-session-id"] = config.sessionId;
    }
    if (!upstreamHeaders["x-ditto-harness"] && config.harness) {
      upstreamHeaders["x-ditto-harness"] = config.harness;
    }
    if (!upstreamHeaders["x-ditto-harness-version"] && config.harnessVersion) {
      upstreamHeaders["x-ditto-harness-version"] = config.harnessVersion;
    }

    let btauthHeaders: Record<string, string>;
    try {
      btauthHeaders = signRequest(client.signer, {
        method,
        url: upstreamUrl,
        body: rawBody,
        receiver: client.discovery.receiver,
      });
    } catch (err) {
      writeProxyError(res, pathname, 502, "api_error", err instanceof Error ? err.message : "could not sign request");
      return;
    }
    Object.assign(upstreamHeaders, btauthHeaders);

    const controller = new AbortController();
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    activeControllers.add(controller);
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on("close", onClose);
    let streamingSse = false;

    try {
      const upstream = await fetchImpl(upstreamUrl, {
        method,
        headers: upstreamHeaders,
        body: rawBody === undefined ? undefined : new Uint8Array(rawBody),
        redirect: "error",
        signal: AbortSignal.any([controller.signal, timeoutSignal]),
      });

      if (upstream.status === 402) {
        const raw402 = Buffer.from(await upstream.arrayBuffer().catch(() => new ArrayBuffer(0))).toString("utf8");
        const type = isAnthropicPath(pathname) ? "api_error" : "insufficient_balance";
        const message = formatInsufficientBalanceMessage(raw402, emptyBalanceMessage);
        writeProxyError(res, pathname, 402, type, message);
        return;
      }

      const contentType = upstream.headers.get("content-type") ?? "";
      const isSse = upstream.ok && contentType.toLowerCase().includes("text/event-stream") && upstream.body !== null;

      if (isSse && upstream.body) {
        streamingSse = true;
        const respHeaders = pickResponseHeaders(upstream.headers, true);
        res.writeHead(upstream.status, respHeaders);
        res.flushHeaders();
        const reader = upstream.body.getReader();
        let completed = false;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) {
              completed = true;
              break;
            }
            if (value && value.byteLength > 0) {
              const ok = await writeChunk(res, value);
              if (!ok) {
                controller.abort();
                break;
              }
            }
          }
        } finally {
          if (!completed) await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
        if (!res.writableEnded) res.end();
        return;
      }

      const respBuf = Buffer.from(await upstream.arrayBuffer());
      if (!res.writableEnded) {
        const respHeaders = pickResponseHeaders(upstream.headers, false);
        respHeaders["content-length"] = String(respBuf.length);
        res.writeHead(upstream.status, respHeaders);
        res.end(respBuf);
      }
    } catch (err) {
      if (controller.signal.aborted) {
        if (!res.writableEnded) res.end();
        return;
      }
      const timedOut = timeoutSignal.aborted;
      const status = timedOut ? 504 : 502;
      const message = timedOut
        ? "Ditto Router request timed out"
        : err instanceof Error
          ? err.message
          : "Ditto Router proxy error";
      if (!res.headersSent) {
        writeProxyError(res, pathname, status, "api_error", message);
      } else if (!res.writableEnded) {
        if (streamingSse) {
          const error = isAnthropicPath(pathname)
            ? { type: "error", error: { type: "api_error", message } }
            : pathname === "/v1/responses"
              ? { type: "error", code: "api_error", message }
              : { error: { type: "api_error", code: "api_error", message } };
          res.write(`event: error\ndata: ${JSON.stringify(error)}\n\n`);
        }
        res.end();
      }
    } finally {
      res.off("close", onClose);
      activeControllers.delete(controller);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  let closed = false;

  return {
    baseUrl,
    port: addr.port,
    token,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      for (const controller of activeControllers) controller.abort();
      activeControllers.clear();
      try {
        server.closeAllConnections();
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      } catch {
        // Never throw during shutdown cleanup.
      }
    },
  };
}
