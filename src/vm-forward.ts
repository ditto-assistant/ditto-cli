import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { clientHeaders, packageName, packageVersion } from "./config.js";

export interface LocalPortForwardOptions {
  apiBaseUrl: string;
  apiKey: string;
  vmId: string;
  remotePort: number;
  localPort: number;
}

export interface LocalPortForwardHandle {
  localPort: number;
  url: string;
  close: () => Promise<void>;
}

function buildProxyPath(vmId: string, remotePort: number, reqUrl: string): string {
  const cleanUrl = reqUrl.startsWith("/") ? reqUrl : `/${reqUrl}`;
  return `/api/v5/compute/vms/${encodeURIComponent(vmId)}/ports/${remotePort}/proxy${cleanUrl}`;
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

/**
 * Starts a loopback-only (`127.0.0.1`) HTTP + WebSocket forwarder into a
 * Compute Router VM's authenticated proxy endpoint. Provider port tokens stay
 * strictly on Ditto's backend; the local listener authenticates to Ditto with
 * the caller's API key.
 */
export async function startLocalPortForward(opts: LocalPortForwardOptions): Promise<LocalPortForwardHandle> {
  const targetOrigin = new URL(opts.apiBaseUrl);
  const isTLS = targetOrigin.protocol === "https:";
  const upstreamPort = targetOrigin.port ? Number.parseInt(targetOrigin.port, 10) : isTLS ? 443 : 80;
  const baseHeaders = {
    Authorization: `Bearer ${opts.apiKey}`,
    "User-Agent": `${packageName}/${packageVersion}`,
    ...clientHeaders(),
  };

  const server = http.createServer((req, res) => {
    const proxyPath = buildProxyPath(opts.vmId, opts.remotePort, req.url ?? "/");
    const headers = stripHopByHopHeaders(req.headers);
    delete headers.host;
    delete headers.authorization;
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
    const proxyPath = buildProxyPath(opts.vmId, opts.remotePort, req.url ?? "/");
    const connectFn = isTLS
      ? () => tls.connect({ host: targetOrigin.hostname, port: upstreamPort, servername: targetOrigin.hostname })
      : () => net.connect({ host: targetOrigin.hostname, port: upstreamPort });
    const upstreamSocket = connectFn();

    const lines: string[] = [`${req.method ?? "GET"} ${proxyPath} HTTP/1.1`];
    const seen = new Set<string>();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (lower === "host" || lower === "authorization") continue;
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

    upstreamSocket.on("connect", () => {
      upstreamSocket.write(lines.join("\r\n"));
      if (head.length > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });
    const destroyBoth = () => {
      upstreamSocket.destroy();
      clientSocket.destroy();
    };
    upstreamSocket.on("error", destroyBoth);
    clientSocket.on("error", destroyBoth);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.localPort, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : opts.localPort;
  return {
    localPort: boundPort,
    url: `http://127.0.0.1:${boundPort}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
