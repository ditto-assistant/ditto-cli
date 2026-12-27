/**
 * A client of the T3 Code server running on this machine, over T3's own
 * WebSocket RPC (the one its apps use). heyditto signs in the way T3 documents
 * for headless clients, `t3 auth session issue`, with only the two
 * orchestration scopes. The token stays in memory and is revoked on close.
 */

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveInvocation, whichSync } from "../agents/executable.js";

/** The T3 orchestration protocol this client speaks. T3 refuses any other with 426. */
export const T3_PROTOCOL_VERSION = 2;

const REQUEST_TIMEOUT_MS = 30_000;
const PING_MS = 20_000;

export class T3Error extends Error {}

export interface T3Server {
  origin: string;
  baseDir: string;
}

export interface T3Status {
  installed: boolean;
  running: boolean;
  compatible: boolean;
  version?: string;
  detail?: string;
}

export function t3BaseDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return env.T3CODE_HOME?.trim() || path.join(home, ".t3");
}

/** The running server recorded by T3, or undefined. Loopback only: the token never leaves this machine. */
export function readT3Server(baseDir: string): T3Server | undefined {
  try {
    const state = JSON.parse(readFileSync(path.join(baseDir, "userdata", "server-runtime.json"), "utf8")) as { pid?: unknown; port?: unknown };
    if (!Number.isInteger(state.port) || !Number.isInteger(state.pid)) return undefined;
    try {
      process.kill(state.pid as number, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EPERM") return undefined;
    }
    return { origin: `http://127.0.0.1:${state.port as number}`, baseDir };
  } catch {
    return undefined;
  }
}

/** What answers on the recorded port, from T3's public descriptor; undefined when it is not T3 or does not answer. */
async function describeT3(server: T3Server): Promise<{ compatible: boolean; version?: string } | undefined> {
  try {
    const res = await fetch(`${server.origin}/.well-known/t3/environment`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return undefined;
    const descriptor = (await res.json()) as { serverVersion?: unknown; orchestrationProtocolVersion?: unknown } | null;
    if (typeof descriptor?.orchestrationProtocolVersion !== "number") return undefined;
    return {
      compatible: descriptor.orchestrationProtocolVersion === T3_PROTOCOL_VERSION,
      ...(typeof descriptor.serverVersion === "string" ? { version: descriptor.serverVersion } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Whether T3 Code is here and usable. Reads its public descriptor only; signs in to nothing. */
export async function probeT3(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir(), which: (command: string, env: NodeJS.ProcessEnv) => string | undefined = whichSync): Promise<T3Status> {
  if (!which("t3", env)) return { installed: false, running: false, compatible: false, detail: "t3 is not on PATH" };
  const server = readT3Server(t3BaseDir(env, home));
  const stopped: T3Status = { installed: true, running: false, compatible: false, detail: "T3 Code is not running on this machine" };
  if (!server) return stopped;
  const found = await describeT3(server);
  if (!found) return { ...stopped, detail: "T3 Code is not responding on this machine" };
  return {
    installed: true,
    running: true,
    compatible: found.compatible,
    ...(found.version ? { version: found.version } : {}),
    ...(found.compatible ? {} : { detail: "this heyditto does not support the installed T3 Code version; update both" }),
  };
}

export type T3Cli = (args: string[]) => Promise<string>;

/** Runs the `t3` CLI against one base directory and resolves with its stdout. */
export function t3Cli(baseDir: string, env: NodeJS.ProcessEnv = process.env): T3Cli {
  return (args) =>
    new Promise((resolve, reject) => {
      const target = resolveInvocation("t3", [...args, "--base-dir", baseDir], env);
      execFile(target.command, target.args, { env, encoding: "utf8", timeout: REQUEST_TIMEOUT_MS, windowsHide: true }, (err, stdout) => {
        // stderr can echo arguments and paths; name the command only.
        if (err) reject(new T3Error(`\`t3 ${args.slice(0, 3).join(" ")}\` failed on this machine`));
        else resolve(stdout);
      });
    });
}

interface RpcFrame {
  _tag: string;
  requestId?: string;
  values?: unknown[];
  exit?: { _tag: "Success"; value?: unknown } | { _tag: "Failure"; cause?: unknown };
}

interface PendingCall {
  onValues?: (values: unknown[]) => void;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
}

/** The message a failed RPC carries, bounded; T3 words these for people. */
export function rpcFailureMessage(cause: unknown): string {
  for (const entry of Array.isArray(cause) ? cause : [cause]) {
    const failure = entry as { error?: { message?: unknown; detail?: unknown } } | undefined;
    const text = failure?.error?.detail ?? failure?.error?.message;
    if (typeof text === "string" && text.trim()) return text.trim().slice(0, 500);
  }
  return "T3 Code refused the request";
}

export interface T3Project {
  id: string;
  workspaceRoot: string;
  defaultModelSelection?: T3ModelSelection | null;
}

export interface T3ModelSelection {
  instanceId: string;
  model: string;
  options?: unknown;
}

export class T3Client {
  private nextId = 0;
  private readonly calls = new Map<string, PendingCall>();
  private readonly ping: NodeJS.Timeout;
  private closed = false;
  /** Resolves when the socket is gone, however that happened. */
  readonly gone: Promise<void>;

  private constructor(
    private readonly socket: WebSocket,
    private readonly server: T3Server,
    private readonly cli: T3Cli,
    private readonly token: string,
    private readonly sessionId: string,
  ) {
    let markGone: () => void = () => undefined;
    this.gone = new Promise((resolve) => { markGone = resolve; });
    socket.addEventListener("message", (event) => this.onMessage(String(event.data)));
    socket.addEventListener("close", () => {
      clearInterval(this.ping);
      this.failAll(new T3Error("T3 Code closed the connection"));
      markGone();
    });
    this.ping = setInterval(() => this.write({ _tag: "Ping" }), PING_MS);
    this.ping.unref?.();
  }

  static async connect(server: T3Server, cli: T3Cli = t3Cli(server.baseDir)): Promise<T3Client> {
    // The recorded process and port can outlive T3 and be reused, so check who
    // answers before a token exists to send there.
    const found = await describeT3(server);
    if (!found) throw new T3Error("T3 Code is not responding on this machine");
    if (!found.compatible) throw new T3Error("this heyditto does not support the installed T3 Code version; update both");
    const issued = JSON.parse(
      await cli(["auth", "session", "issue", "--json", "--ttl", "12h", "--label", "Ditto", "--scope", "orchestration:read", "--scope", "orchestration:operate"]),
    ) as { token?: unknown; sessionId?: unknown };
    if (typeof issued.token !== "string" || typeof issued.sessionId !== "string") {
      if (typeof issued.sessionId === "string") await cli(["auth", "session", "revoke", issued.sessionId]).catch(() => undefined);
      throw new T3Error("T3 Code did not issue a session");
    }
    const { token, sessionId } = issued as { token: string; sessionId: string };
    try {
      const res = await fetch(`${server.origin}/api/auth/websocket-ticket`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const ticket = res.ok ? ((await res.json()) as { ticket?: unknown }).ticket : undefined;
      if (typeof ticket !== "string") throw new T3Error(`T3 Code refused the sign-in (${res.status})`);
      const url = new URL("/ws", server.origin.replace(/^http/, "ws"));
      url.searchParams.set("orchestrationProtocol", String(T3_PROTOCOL_VERSION));
      url.searchParams.set("wsTicket", ticket);
      const socket = new WebSocket(url);
      await new Promise<void>((resolve, reject) => {
        const fail = () => reject(new T3Error("T3 Code refused the connection; it may need an update, or heyditto does"));
        const timer = setTimeout(() => { fail(); socket.close(); }, REQUEST_TIMEOUT_MS);
        socket.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
        socket.addEventListener("error", () => { clearTimeout(timer); fail(); }, { once: true });
      });
      return new T3Client(socket, server, cli, token, sessionId);
    } catch (err) {
      await cli(["auth", "session", "revoke", sessionId]).catch(() => undefined);
      throw err instanceof T3Error ? err : new T3Error("could not connect to T3 Code on this machine");
    }
  }

  get connected(): boolean {
    return this.socket.readyState === WebSocket.OPEN;
  }

  async projects(): Promise<T3Project[]> {
    const res = await fetch(`${this.server.origin}/api/projects`, {
      headers: { authorization: `Bearer ${this.token}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new T3Error(`T3 Code did not list its projects (${res.status})`);
    const body = (await res.json()) as { projects?: T3Project[] };
    return Array.isArray(body.projects) ? body.projects : [];
  }

  /** Registers a folder as a T3 project, as `t3 project add` does. */
  async addProject(folder: string): Promise<void> {
    await this.cli(["project", "add", folder]);
  }

  call<T>(tag: string, payload: unknown): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = this.request(tag, payload, { resolve: resolve as (value: unknown) => void, reject });
      const call = this.calls.get(id);
      if (!call) return;
      call.timer = setTimeout(() => {
        this.calls.delete(id);
        reject(new T3Error("T3 Code did not answer in time; check the thread there before trying again"));
      }, REQUEST_TIMEOUT_MS);
    });
  }

  /** Streams until the server ends it or the connection is lost; rejects on failure. */
  stream(tag: string, payload: unknown, onValues: (values: unknown[]) => void): Promise<void> {
    return new Promise((resolve, reject) => {
      this.request(tag, payload, { onValues, resolve: () => resolve(), reject });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.socket.close();
    await this.cli(["auth", "session", "revoke", this.sessionId]).catch(() => undefined);
  }

  private request(tag: string, payload: unknown, call: PendingCall): string {
    const id = String(++this.nextId);
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) {
      call.reject(new T3Error("T3 Code is not connected"));
      return id;
    }
    this.calls.set(id, call);
    this.write({ _tag: "Request", id, tag, payload, headers: [] });
    return id;
  }

  private write(frame: unknown): void {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(frame));
  }

  private onMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    for (const frame of (Array.isArray(parsed) ? parsed : [parsed]) as RpcFrame[]) {
      if (frame?._tag === "Defect") {
        this.failAll(new T3Error("T3 Code reported an internal error"));
        // Its later replies cannot be relied on; the thread reconnects.
        this.socket.close();
        continue;
      }
      const call = frame?.requestId ? this.calls.get(frame.requestId) : undefined;
      if (frame?._tag === "Chunk" && frame.requestId) {
        // Without the acknowledgement the server stops sending.
        this.write({ _tag: "Ack", requestId: frame.requestId });
        call?.onValues?.(frame.values ?? []);
      } else if (frame?._tag === "Exit" && call) {
        this.calls.delete(frame.requestId as string);
        clearTimeout(call.timer);
        if (frame.exit?._tag === "Success") call.resolve(frame.exit.value);
        else call.reject(new T3Error(rpcFailureMessage(frame.exit?.cause)));
      }
    }
  }

  private failAll(err: Error): void {
    for (const call of this.calls.values()) {
      clearTimeout(call.timer);
      call.reject(err);
    }
    this.calls.clear();
  }
}
