import os from "node:os";
import { authFilePath, packageVersion } from "../config.js";
import { readStoredAuth, updateStoredAuth } from "../store.js";
import {
  type CheckpointRequestFrame,
  HOST_WS_PATH,
  type HostCapabilities,
  type HostFrame,
  type HostInventory,
  type PromptAnswerFrame,
  type ServerFrame,
  type SessionAnnounceFrame,
  type SessionCommandsFrame,
  type SessionHandedOffFrame,
  type SessionRestoreFrame,
  type SessionStartFrame,
  type SessionStartResultFrame,
  type SessionStatus,
  type TurnFinishedFrame,
  type TurnDeliverFrame,
  type WelcomeFrame,
  isServerFrame,
} from "./protocol.js";

/**
 * The host side of the bridge: one WebSocket to the backend that announces
 * the coding sessions this machine runs and receives turns for them.
 *
 * The connection is best effort. A backend without the hosts endpoint, or a
 * flaky network, never blocks the harness: the client keeps retrying in the
 * background with backoff and re-announces every known session when it gets
 * back in, and the harness keeps running locally the whole time.
 */

export interface HostHandlers {
  onTurn: (turn: TurnDeliverFrame) => void;
  onInterrupt: (turnId: string) => void;
  onCheckpoint: (request: CheckpointRequestFrame) => void;
  onPromptAnswer?: (answer: PromptAnswerFrame) => void;
  onRestore?: (request: SessionRestoreFrame) => void;
  onHandedOff?: (notice: SessionHandedOffFrame) => void;
  /** v1.2: only hosts that advertise `capabilities.sessionStart` get these. */
  onSessionStart?: (request: SessionStartFrame) => void;
}

/** Environment variable carrying a scoped attach token for a remote-started session. */
export const SESSION_ATTACH_TOKEN_ENV = "DITTO_SESSION_ATTACH_TOKEN";

/** A UUID host id from DITTO_HOST_ID: Ditto Desktop runs sessions as its own machine. */
export function hostIdOverride(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env.DITTO_HOST_ID?.trim();
  return value && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : undefined;
}

/** A scoped attach token from DITTO_SESSION_ATTACH_TOKEN for a remote-started session. */
export function sessionAttachTokenOverride(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env[SESSION_ATTACH_TOKEN_ENV]?.trim();
  return value || undefined;
}

export interface HostClientOptions {
  baseUrl: string;
  apiKey: string;
  capabilities: HostCapabilities;
  handlers: HostHandlers;
  name?: string;
  /** Default "cli". */
  kind?: "cli" | "desktop";
  /** v1.2: the `session.start` request id this scoped session is answering. */
  startRequestId?: string;
  /** v1.2: short-lived scoped token issued for a remote-started session on an enrolled host. */
  attachToken?: string;
  /** Called for status lines; defaults to silence. */
  log?: (line: string) => void;
  /**
   * How long a dropped connection may stay down before it is reported. The
   * backend drops every host socket on deploy and they are back within a
   * couple of seconds, so a blip that recovers inside this window says nothing.
   */
  quietReconnectMs?: number;
  /** Overrides for tests. */
  heartbeatSeconds?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  /** Maximum graceful-exit wait for final frames; tests can shorten it. */
  finalCloseTimeoutMs?: number;
}

const SEEN_TURNS_MAX = 1000;

function wsUrl(baseUrl: string): string {
  const u = new URL(baseUrl);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = `${u.pathname.replace(/\/+$/, "")}${HOST_WS_PATH}`;
  u.search = "";
  return u.toString();
}

export class HostClient {
  readonly options: HostClientOptions;
  hostId?: string;
  private pinnedHostId?: string;
  private authPath?: string;
  private pendingHostIdSave?: Promise<void>;
  private socket?: WebSocket;
  private connected = false;
  private closing = false;
  private attempt = 0;
  private heartbeat?: NodeJS.Timeout;
  private missedPongs = 0;
  private readonly sessions = new Map<string, SessionAnnounceFrame>();
  private readonly resolvedPrompts = new Map<string, string>();
  private readonly catalogs = new Map<string, SessionCommandsFrame>();
  private readonly finalSessions = new Map<string, Map<string, TurnFinishedFrame>>();
  private readonly finalWaiters = new Set<() => void>();
  private readonly seenTurns: string[] = [];
  private readonly seenSet = new Set<string>();
  private welcomeWaiters: Array<() => void> = [];
  /** Pending report of a drop, cancelled if the connection comes back first. */
  private outageTimer?: NodeJS.Timeout;
  /** True once a drop has been reported, until the next welcome. */
  private outageReported = false;

  constructor(options: HostClientOptions) {
    this.options = options;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  /** Starts connecting; resolves after the first `welcome` or after `timeoutMs` (still retrying in the background). */
  async start(timeoutMs = 4000): Promise<boolean> {
    // A session Ditto Desktop starts belongs to Desktop's machine identity,
    // not to whatever host id this CLI install stored for itself.
    this.authPath = authFilePath();
    this.pinnedHostId = hostIdOverride();
    this.hostId = this.pinnedHostId ?? (await readStoredAuth(this.authPath))?.hostId;
    void this.connectLoop();
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      this.welcomeWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  private async connectLoop(): Promise<void> {
    while (!this.closing) {
      try {
        await this.connectOnce();
      } catch (err) {
        // While a drop is pending or already reported, every retry fails the
        // same way; one line about the outage is enough.
        if (!this.outageTimer && !this.outageReported) {
          this.options.log?.(`remote control: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (this.closing) return;
      const base = this.options.reconnectBaseMs ?? 1000;
      const max = this.options.reconnectMaxMs ?? 30_000;
      const delay = Math.min(max, base * 2 ** Math.min(this.attempt, 6)) * (0.75 + Math.random() * 0.5);
      this.attempt += 1;
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  private connectOnce(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(wsUrl(this.options.baseUrl), {
        // Node's WebSocket (undici) accepts request headers; browsers do not, but this is the CLI.
        headers: { Authorization: `Bearer ${this.options.apiKey}` },
      } as unknown as string[]);
      this.socket = socket;
      // Resolves only once the socket closes after a successful welcome, so the
      // loop never opens a second connection next to a live one.
      let welcomed = false;
      let settled = false;
      const fail = (message: string) => {
        if (settled) return;
        settled = true;
        reject(new Error(message));
      };
      socket.addEventListener("open", () => {
        const startRequestId = this.options.startRequestId?.trim();
        const attachToken = this.options.attachToken?.trim();
        this.send({
          type: "hello",
          kind: this.options.kind ?? "cli",
          name: this.options.name ?? os.hostname(),
          platform: `${process.platform}-${process.arch}`,
          version: packageVersion,
          capabilities: this.options.capabilities,
          ...(this.hostId ? { hostId: this.hostId } : {}),
          ...(startRequestId && attachToken ? { startRequestId, attachToken } : {}),
        });
      });
      socket.addEventListener("message", (event) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(typeof event.data === "string" ? event.data : String(event.data));
        } catch {
          return;
        }
        if (!isServerFrame(parsed)) return;
        if (parsed.type === "welcome") {
          welcomed = true;
          this.onWelcome(parsed);
          return;
        }
        this.dispatch(parsed);
      });
      socket.addEventListener("error", () => fail("connection failed"));
      socket.addEventListener("close", (event) => {
        this.stopHeartbeat();
        const wasConnected = this.connected;
        this.connected = false;
        if (wasConnected && !this.closing) this.noteDrop(event.code);
        if (welcomed) {
          if (!settled) {
            settled = true;
            resolve();
          }
          return;
        }
        fail(`closed (${event.code}${event.reason ? ` ${event.reason}` : ""})`);
      });
    });
  }

  /** Reports a drop only if it outlasts quietReconnectMs. */
  private noteDrop(code: number): void {
    if (this.outageTimer || this.outageReported) return;
    this.outageTimer = setTimeout(() => {
      this.outageTimer = undefined;
      if (this.closing || this.connected) return;
      this.outageReported = true;
      this.options.log?.(`remote control: disconnected (${code}); reconnecting in the background`);
    }, this.options.quietReconnectMs ?? 15_000);
    this.outageTimer.unref?.();
  }

  private clearOutage(): void {
    if (this.outageTimer) clearTimeout(this.outageTimer);
    this.outageTimer = undefined;
    this.outageReported = false;
  }

  private onWelcome(frame: WelcomeFrame): void {
    if (this.closing) return;
    if (this.outageReported) this.options.log?.("remote control: reconnected");
    this.clearOutage();
    this.connected = true;
    this.attempt = 0;
    this.missedPongs = 0;
    // A pinned id (DITTO_HOST_ID) or scoped attachToken belongs to the parent
    // host's machine identity: never replaced or persisted to auth.json.
    const hasAttachToken = Boolean(this.options.attachToken?.trim());
    if (frame.hostId && !this.pinnedHostId && !hasAttachToken && frame.hostId !== this.hostId) {
      this.hostId = frame.hostId;
      const targetPath = this.authPath ?? authFilePath();
      const previous = this.pendingHostIdSave ?? Promise.resolve();
      this.pendingHostIdSave = previous
        .then(() => updateStoredAuth({ hostId: frame.hostId }, targetPath))
        .then(() => undefined)
        .catch(() => undefined);
    }
    this.startHeartbeat(frame.heartbeatSeconds || this.options.heartbeatSeconds || 30);
    for (const session of this.sessions.values()) {
      this.send(session);
      const resolvedPromptId = this.resolvedPrompts.get(session.sessionId);
      if (resolvedPromptId) this.send({ type: "session.status", sessionId: session.sessionId, status: session.status, resolvedPromptId });
      const catalog = this.catalogs.get(session.sessionId);
      if (catalog) this.send(catalog);
    }
    this.flushFinalSessions();
    const waiters = this.welcomeWaiters;
    this.welcomeWaiters = [];
    for (const w of waiters) w();
  }

  private dispatch(frame: ServerFrame): void {
    switch (frame.type) {
      case "ping":
        this.send({ type: "pong", t: frame.t });
        return;
      case "pong":
        this.missedPongs = 0;
        return;
      case "turn.deliver":
        if (this.seenSet.has(frame.turnId)) {
          this.send({ type: "turn.ack", turnId: frame.turnId });
          return;
        }
        this.remember(frame.turnId);
        this.options.handlers.onTurn(frame);
        return;
      case "turn.interrupt":
        this.options.handlers.onInterrupt(frame.turnId);
        return;
      case "checkpoint.request":
        this.options.handlers.onCheckpoint(frame);
        return;
      case "prompt.answer":
        this.options.handlers.onPromptAnswer?.(frame);
        return;
      case "session.restore": {
        const handler = this.options.handlers.onRestore;
        if (!handler) {
          this.send({ type: "session.restore.failed", handoffId: frame.handoffId, sessionId: frame.sessionId, error: "host cannot restore sessions" });
          return;
        }
        handler(frame);
        return;
      }
      case "session.handed_off":
        this.options.handlers.onHandedOff?.(frame);
        return;
      case "session.fleet.start":
      case "session.start": {
        const handler = this.options.handlers.onSessionStart;
        if (!handler || !this.options.capabilities.sessionStart) {
          this.sessionStartResult({ requestId: frame.requestId, ok: false, error: { code: "disabled", message: "This connection does not start sessions." } });
          return;
        }
        handler(frame);
        return;
      }
      default:
        return;
    }
  }

  private remember(turnId: string): void {
    this.seenSet.add(turnId);
    this.seenTurns.push(turnId);
    if (this.seenTurns.length > SEEN_TURNS_MAX) {
      const old = this.seenTurns.shift();
      if (old) this.seenSet.delete(old);
    }
  }

  private startHeartbeat(seconds: number): void {
    this.stopHeartbeat();
    this.heartbeat = setInterval(() => {
      if (this.missedPongs >= 3) {
        // Reported through the close handler, like any other drop.
        this.socket?.close(4000, "heartbeat lost");
        return;
      }
      this.missedPongs += 1;
      this.send({ type: "ping", t: Date.now() });
    }, Math.max(1, seconds) * 1000);
    this.heartbeat.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }

  send(frame: HostFrame): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(frame));
    return true;
  }

  /** v1.2: replaces the inventory sent with hello and pushes it now. */
  inventory(inventory: HostInventory): void {
    this.options.capabilities.inventory = inventory;
    this.send({ type: "host.inventory", inventory });
  }

  /** v1.2: answers a session.start. */
  sessionStartResult(result: Omit<SessionStartResultFrame, "type">): void {
    this.send({ type: "session.start.result", ...result });
  }

  announce(session: Omit<SessionAnnounceFrame, "type">): void {
    const frame: SessionAnnounceFrame = { type: "session.announce", ...session };
    this.sessions.set(session.sessionId, frame);
    this.send(frame);
  }

  /** Announces a session's command catalog; re-sent with the session after a reconnect. */
  commands(frame: Omit<SessionCommandsFrame, "type">): void {
    const full: SessionCommandsFrame = { type: "session.commands", ...frame };
    this.catalogs.set(frame.sessionId, full);
    this.send(full);
  }

  status(sessionId: string, status: SessionStatus, resolvedPromptId?: string): void {
    const known = this.sessions.get(sessionId);
    if (known) known.status = status;
    if (resolvedPromptId) this.resolvedPrompts.set(sessionId, resolvedPromptId);
    this.send({ type: "session.status", sessionId, status, ...(resolvedPromptId ? { resolvedPromptId } : {}) });
  }

  closed(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.resolvedPrompts.delete(sessionId);
    this.catalogs.delete(sessionId);
    this.send({ type: "session.closed", sessionId });
  }

  /** Keep final receipts and their session until all frames can be sent, in order. */
  finalizeSession(sessionId: string, receipt: TurnFinishedFrame): void {
    let receipts = this.finalSessions.get(sessionId);
    if (!receipts) {
      receipts = new Map();
      this.finalSessions.set(sessionId, receipts);
    }
    if (!receipts.has(receipt.turnId)) receipts.set(receipt.turnId, receipt);
    this.flushFinalSessions();
  }

  private flushFinalSessions(): void {
    if (!this.connected) return;
    for (const [sessionId, receipts] of this.finalSessions) {
      try {
        // If the socket drops between frames, replaying the same turn receipt
        // on the next connection is safe; the backend handles turn IDs idempotently.
        for (const receipt of receipts.values()) {
          if (!this.send(receipt)) return;
        }
        if (!this.send({ type: "session.closed", sessionId })) return;
      } catch {
        return;
      }
      this.finalSessions.delete(sessionId);
      this.sessions.delete(sessionId);
      this.resolvedPrompts.delete(sessionId);
      this.catalogs.delete(sessionId);
    }
    if (this.finalSessions.size === 0) {
      for (const resolve of this.finalWaiters) resolve();
      this.finalWaiters.clear();
    }
  }

  /** Allow a brief reconnect on exit; never keep the user's terminal open indefinitely. */
  async closeAfterFinals(timeoutMs = this.options.finalCloseTimeoutMs ?? 5000): Promise<boolean> {
    if (this.finalSessions.size > 0) {
      const delivered = await new Promise<boolean>((resolve) => {
        const done = () => { clearTimeout(timer); this.finalWaiters.delete(done); resolve(true); };
        const timer = setTimeout(() => { this.finalWaiters.delete(done); resolve(false); }, timeoutMs);
        this.finalWaiters.add(done);
      });
      if (!delivered) this.options.log?.("remote control: could not report the terminal's final state before disconnecting");
      this.close();
      await this.pendingHostIdSave;
      return delivered;
    }
    this.close();
    await this.pendingHostIdSave;
    return true;
  }

  /** Resolves once any in-flight hostId persistence write has settled. */
  waitForPendingWrites(): Promise<void> {
    return this.pendingHostIdSave ?? Promise.resolve();
  }

  /** Announces every session closed and stops reconnecting. */
  close(): void {
    this.closing = true;
    this.stopHeartbeat();
    this.clearOutage();
    for (const id of [...this.sessions.keys()]) this.closed(id);
    this.socket?.close(1000, "host exiting");
    this.socket = undefined;
  }
}
