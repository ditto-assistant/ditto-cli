import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { clientHeaders, packageName, packageVersion } from "./config.js";

export const FORWARD_TOKEN_HEADER = "x-ditto-forward-token";
export const FORWARD_TOKEN_QUERY = "_ditto_fwd_token";
const FORWARD_COOKIE_PREFIX = "_ditto_fwd_auth";

function forwardCookieName(boundPort: number): string {
  return `${FORWARD_COOKIE_PREFIX}_${boundPort}`;
}

export interface LocalPortForwardOptions {
  apiBaseUrl: string;
  apiKey: string;
  vmId: string;
  remotePort: number;
  localPort: number;
  /** Optional explicit per-launch token (defaults to 32 random bytes as hex). */
  token?: string;
}

export interface LocalPortForwardHandle {
  localPort: number;
  url: string;
  /** Browser-ready URL that exchanges the per-launch token for a SameSite=Strict HttpOnly cookie. */
  authUrl: string;
  /** Per-launch capability token required via X-Ditto-Forward-Token header, cookie, or query. */
  token: string;
  close: () => Promise<void>;
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function stripHopByHopHeaders(src: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const drop = new Set(HOP_BY_HOP_HEADERS);
  const conn = src.connection;
  const connValues = Array.isArray(conn) ? conn : typeof conn === "string" ? [conn] : [];
  for (const val of connValues) {
    for (const token of val.split(",")) {
      const name = token.trim().toLowerCase();
      if (name) drop.add(name);
    }
  }
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(src)) {
    if (v === undefined) continue;
    if (drop.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

function constantTimeEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function allowedLoopbackHosts(boundPort: number): Set<string> {
  return new Set([`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`]);
}

function isAllowedLoopbackHost(hostHeader: string | undefined, boundPort: number): boolean {
  if (!hostHeader) return false;
  return allowedLoopbackHosts(boundPort).has(hostHeader.trim().toLowerCase());
}

function isAllowedOrigin(originHeader: string | undefined, boundPort: number): boolean {
  if (originHeader === undefined) return true;
  try {
    const parsed = new URL(originHeader);
    if (parsed.protocol !== "http:") return false;
    return allowedLoopbackHosts(boundPort).has(parsed.host.toLowerCase());
  } catch {
    return false;
  }
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (name) out[name] = val;
  }
  return out;
}

function stripForwardCookie(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined;
  const kept = cookieHeader
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && !p.startsWith(`${FORWARD_COOKIE_PREFIX}_`) && !p.startsWith(`${FORWARD_COOKIE_PREFIX}=`));
  return kept.length > 0 ? kept.join("; ") : undefined;
}

function safeDecodeQueryComponent(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    return raw;
  }
}

function parseRawTarget(rawUrl: string): { queryToken: string; cleanedUrl: string; malformed: boolean } {
  let target = rawUrl || "/";
  if (!target.startsWith("/")) {
    // Absolute-form HTTP/1.1 request target: validate syntax with URL(), then
    // slice the raw path+query directly so dot-segments are not normalized.
    try {
      new URL(target);
    } catch {
      return { queryToken: "", cleanedUrl: "/", malformed: true };
    }
    const schemeEnd = target.indexOf("://");
    const pathStart = schemeEnd === -1 ? -1 : target.indexOf("/", schemeEnd + 3);
    const queryStart = schemeEnd === -1 ? -1 : target.indexOf("?", schemeEnd + 3);
    if (pathStart !== -1 && (queryStart === -1 || pathStart < queryStart)) {
      target = target.slice(pathStart);
    } else if (queryStart !== -1) {
      target = `/${target.slice(queryStart)}`;
    } else {
      target = "/";
    }
  }
  const qIdx = target.indexOf("?");
  if (qIdx === -1) {
    return { queryToken: "", cleanedUrl: target, malformed: false };
  }
  const rawPath = target.slice(0, qIdx);
  const rawQuery = target.slice(qIdx + 1);
  let queryToken = "";
  const kept: string[] = [];
  for (const part of rawQuery.split("&")) {
    if (part.length === 0) {
      kept.push(part);
      continue;
    }
    const eq = part.indexOf("=");
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    const decodedKey = safeDecodeQueryComponent(rawKey);
    if (decodedKey === FORWARD_TOKEN_QUERY) {
      if (!queryToken && eq !== -1) {
        queryToken = safeDecodeQueryComponent(part.slice(eq + 1));
      }
      continue;
    }
    kept.push(part);
  }
  const cleanedUrl = kept.length > 0 ? `${rawPath}?${kept.join("&")}` : rawPath;
  return { queryToken, cleanedUrl, malformed: false };
}

function safeRedirectLocation(cleanedUrl: string): string {
  // Prevent protocol-relative or backslash-prefixed open redirects (e.g. "//evil" or "/\evil").
  if (!cleanedUrl.startsWith("/") || cleanedUrl.startsWith("//") || cleanedUrl.includes("\\")) {
    return "/";
  }
  return cleanedUrl;
}

function extractRequestToken(
  req: http.IncomingMessage,
  cookieName: string,
  expectedToken: string,
): { token: string; fromQuery: boolean; cleanedUrl: string; malformed: boolean } {
  const { queryToken, cleanedUrl, malformed } = parseRawTarget(req.url ?? "/");
  if (malformed) {
    return { token: "", fromQuery: false, cleanedUrl: "/", malformed: true };
  }

  const headerRaw = req.headers[FORWARD_TOKEN_HEADER];
  const headerToken = Array.isArray(headerRaw) ? headerRaw[0] ?? "" : headerRaw ?? "";
  if (headerToken) {
    return { token: headerToken, fromQuery: false, cleanedUrl, malformed: false };
  }
  // Prefer a valid query bootstrap token over any existing cookie so relaunching
  // refreshes a stale cookie, while still falling back to a valid cookie if the
  // user opens an old bookmarked authUrl.
  if (queryToken && constantTimeEquals(queryToken, expectedToken)) {
    return { token: queryToken, fromQuery: true, cleanedUrl, malformed: false };
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[cookieName]) {
    let decoded = cookies[cookieName];
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      /* keep raw */
    }
    return { token: decoded, fromQuery: false, cleanedUrl, malformed: false };
  }
  if (queryToken) {
    return { token: queryToken, fromQuery: true, cleanedUrl, malformed: false };
  }
  return { token: "", fromQuery: false, cleanedUrl, malformed: false };
}

function buildProxyPath(vmId: string, remotePort: number, reqUrl: string): string {
  const cleanUrl = reqUrl.startsWith("/") ? reqUrl : `/${reqUrl}`;
  return `/api/v5/compute/vms/${encodeURIComponent(vmId)}/ports/${remotePort}/proxy${cleanUrl}`;
}

/**
 * Starts a loopback-only (`127.0.0.1`) HTTP + WebSocket forwarder into a
 * Compute Router VM's authenticated proxy endpoint.
 *
 * Defense-in-depth:
 * - Enforces an unguessable per-launch capability token on both HTTP and
 *   WebSocket upgrade paths (`X-Ditto-Forward-Token` header, `SameSite=Strict`
 *   `HttpOnly` loopback cookie, or initial `?_ditto_fwd_token=` bootstrap URL).
 * - Enforces a loopback `Host` allowlist and same-origin `Origin` checks to
 *   prevent DNS rebinding and cross-origin WebSocket hijacking.
 * - Provider port tokens stay strictly on Ditto's backend; the local listener
 *   authenticates to Ditto with the caller's API key server-bound.
 */
export async function startLocalPortForward(opts: LocalPortForwardOptions): Promise<LocalPortForwardHandle> {
  const targetOrigin = new URL(opts.apiBaseUrl);
  const isTLS = targetOrigin.protocol === "https:";
  const upstreamPort = targetOrigin.port ? Number.parseInt(targetOrigin.port, 10) : isTLS ? 443 : 80;
  const launchToken = opts.token?.trim() || crypto.randomBytes(32).toString("hex");
  const baseHeaders = {
    Authorization: `Bearer ${opts.apiKey}`,
    "User-Agent": `${packageName}/${packageVersion}`,
    ...clientHeaders(),
  };

  let boundPort = opts.localPort;
  const activeUpgradeSockets = new Set<net.Socket>();

  const server = http.createServer((req, res) => {
    if (!isAllowedLoopbackHost(req.headers.host, boundPort) || !isAllowedOrigin(req.headers.origin, boundPort)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("forbidden host or origin\n");
      return;
    }
    const cookieName = forwardCookieName(boundPort);
    const { token, fromQuery, cleanedUrl, malformed } = extractRequestToken(req, cookieName, launchToken);
    if (malformed) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("malformed request target\n");
      return;
    }
    if (!token || !constantTimeEquals(token, launchToken)) {
      res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`unauthorized: provide ${FORWARD_TOKEN_HEADER} header or open the launch URL with ?${FORWARD_TOKEN_QUERY}=...\n`);
      return;
    }
    // Bootstrap browser sessions via HttpOnly SameSite=Strict cookie scoped to
    // this listener's port-specific cookie name and redirect to the clean URL.
    if (fromQuery && (req.method === "GET" || req.method === "HEAD")) {
      res.writeHead(302, {
        Location: safeRedirectLocation(cleanedUrl),
        "Set-Cookie": `${cookieName}=${encodeURIComponent(launchToken)}; HttpOnly; SameSite=Strict; Path=/`,
        "Cache-Control": "no-store",
      });
      res.end();
      return;
    }

    const proxyPath = buildProxyPath(opts.vmId, opts.remotePort, cleanedUrl);
    const headers = stripHopByHopHeaders(req.headers);
    delete headers.host;
    delete headers.authorization;
    delete headers[FORWARD_TOKEN_HEADER];
    const cleanCookie = stripForwardCookie(req.headers.cookie);
    if (cleanCookie) headers.cookie = cleanCookie;
    else delete headers.cookie;
    Object.assign(headers, baseHeaders, { host: targetOrigin.host });

    const requestFn = isTLS ? https.request : http.request;
    const upstream = requestFn(
      {
        hostname: targetOrigin.hostname,
        port: upstreamPort,
        path: proxyPath,
        method: req.method ?? "GET",
        headers,
      },
      (upRes) => {
        const resHeaders = stripHopByHopHeaders(upRes.headers);
        res.writeHead(upRes.statusCode ?? 502, resHeaders);
        upRes.on("error", () => {
          res.destroy();
        });
        upRes.pipe(res);
      },
    );
    upstream.on("error", (err) => {
      if (res.headersSent) {
        res.destroy(err);
        return;
      }
      res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`forward proxy error: ${err.message}\n`);
    });
    res.on("close", () => {
      if (!res.writableEnded) {
        upstream.destroy();
      }
    });
    req.pipe(upstream);
  });

  server.on("upgrade", (req, clientSocket, head) => {
    if (!isAllowedLoopbackHost(req.headers.host, boundPort) || !isAllowedOrigin(req.headers.origin, boundPort)) {
      clientSocket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const cookieName = forwardCookieName(boundPort);
    const { token, cleanedUrl, malformed } = extractRequestToken(req, cookieName, launchToken);
    if (malformed) {
      clientSocket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    if (!token || !constantTimeEquals(token, launchToken)) {
      clientSocket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      clientSocket.destroy();
      return;
    }

    const proxyPath = buildProxyPath(opts.vmId, opts.remotePort, cleanedUrl);
    const connectFn = isTLS
      ? () => tls.connect({ host: targetOrigin.hostname, port: upstreamPort, servername: targetOrigin.hostname })
      : () => net.connect({ host: targetOrigin.hostname, port: upstreamPort });
    const upstreamSocket = connectFn();

    activeUpgradeSockets.add(clientSocket as net.Socket);
    activeUpgradeSockets.add(upstreamSocket);

    const lines: string[] = [`${req.method ?? "GET"} ${proxyPath} HTTP/1.1`];
    const seen = new Set<string>();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (lower === "host" || lower === "authorization" || lower === FORWARD_TOKEN_HEADER) continue;
      if (lower === "cookie") {
        const cleaned = stripForwardCookie(Array.isArray(v) ? v.join("; ") : v);
        if (cleaned) {
          seen.add("cookie");
          lines.push(`Cookie: ${cleaned}`);
        }
        continue;
      }
      seen.add(lower);
      if (Array.isArray(v)) {
        for (const item of v) lines.push(`${k}: ${item}`);
      } else {
        lines.push(`${k}: ${v}`);
      }
    }
    lines.push(`Host: ${targetOrigin.host}`);
    for (const [k, v] of Object.entries(baseHeaders)) {
      if (!seen.has(k.toLowerCase())) {
        lines.push(`${k}: ${v}`);
      }
    }
    lines.push("", "");

    let cleaned = false;
    const destroyBoth = () => {
      if (cleaned) return;
      cleaned = true;
      activeUpgradeSockets.delete(clientSocket as net.Socket);
      activeUpgradeSockets.delete(upstreamSocket);
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      if (!clientSocket.destroyed) clientSocket.destroy();
    };

    upstreamSocket.on("connect", () => {
      upstreamSocket.write(lines.join("\r\n"));
      if (head.length > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });
    upstreamSocket.on("error", destroyBoth);
    clientSocket.on("error", destroyBoth);
    upstreamSocket.on("end", () => {
      if (!clientSocket.writableEnded) clientSocket.end();
    });
    clientSocket.on("end", () => {
      if (!upstreamSocket.writableEnded) upstreamSocket.end();
    });
    upstreamSocket.on("close", destroyBoth);
    clientSocket.on("close", destroyBoth);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.localPort, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  boundPort = typeof addr === "object" && addr ? addr.port : opts.localPort;
  const baseUrl = `http://127.0.0.1:${boundPort}`;
  return {
    localPort: boundPort,
    url: baseUrl,
    authUrl: `${baseUrl}/?${FORWARD_TOKEN_QUERY}=${encodeURIComponent(launchToken)}`,
    token: launchToken,
    close: () =>
      new Promise<void>((resolve) => {
        for (const sock of activeUpgradeSockets) {
          sock.destroy();
        }
        activeUpgradeSockets.clear();
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
