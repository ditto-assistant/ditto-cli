import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * MCP OAuth loopback relay (backend docs/mcp-oauth-loopback-relay.md).
 *
 * Some MCP authorization servers accept only allowlisted web callbacks plus
 * loopback ones (RFC 8252). When Ditto's backend chooses loopback for a flow,
 * the authorization server sends the browser to
 * http://127.0.0.1:<port>/callback. This listener answers that one request
 * with a redirect to Ditto's normal callback, carrying the authorization
 * response unchanged, so the backend still checks the state and issuer and
 * exchanges the code. It never reads the code itself.
 */

/** The port the backend expects a listening client to try first. */
export const LOOPBACK_DEFAULT_PORT = 53682;

/** How long a relay waits for the browser before giving up. */
export const LOOPBACK_TIMEOUT_MS = 10 * 60 * 1000;

export const MCP_OAUTH_CALLBACK_PATH = "/api/v2/mcp/oauth/callback";

export type LoopbackOutcome = "relayed" | "timeout" | "closed";

export interface LoopbackRelay {
  port: number;
  /** Resolves once the relay has stopped, saying why. */
  done: Promise<LoopbackOutcome>;
  close(): void;
}

/** The address the relay redirects a /callback request to. */
export function relayLocation(apiBase: string, rawQuery: string): string {
  const base = apiBase.replace(/\/+$/, "");
  return `${base}${MCP_OAUTH_CALLBACK_PATH}${rawQuery ? `?${rawQuery}` : ""}`;
}

function listen(server: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve((server.address() as AddressInfo).port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

/**
 * Starts a one-shot relay on 127.0.0.1, on the default port when it is free
 * and on any free port otherwise.
 */
export async function startLoopbackRelay(
  apiBase: string,
  options: { preferredPort?: number; timeoutMs?: number } = {},
): Promise<LoopbackRelay> {
  let finish: (outcome: LoopbackOutcome) => void = () => {};
  const done = new Promise<LoopbackOutcome>((resolve) => {
    finish = resolve;
  });
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method !== "GET" || url.pathname !== "/callback") {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    const rawQuery = (req.url ?? "").split("?").slice(1).join("?");
    res.writeHead(302, {
      Location: relayLocation(apiBase, rawQuery),
      "Cache-Control": "no-store",
      Connection: "close",
    });
    // One shot: stop listening once the redirect has been written.
    res.end(() => stop("relayed"));
  });
  const stop = (outcome: LoopbackOutcome) => {
    if (stopped) return;
    stopped = true;
    if (timer) clearTimeout(timer);
    server.close();
    server.closeAllConnections();
    finish(outcome);
  };
  let port: number;
  try {
    port = await listen(server, options.preferredPort ?? LOOPBACK_DEFAULT_PORT);
  } catch {
    port = await listen(server, 0);
  }
  timer = setTimeout(() => stop("timeout"), options.timeoutMs ?? LOOPBACK_TIMEOUT_MS);
  timer.unref?.();
  return { port, done, close: () => stop("closed") };
}
