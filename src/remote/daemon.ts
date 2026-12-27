/**
 * `heyditto host`: lets Ditto start coding sessions on this machine (host
 * protocol v1.2, docs/remote-session-start.md).
 *
 * - `heyditto host --project <dir>…` keeps one Remote Control connection that
 *   advertises `sessionStart` and this machine's inventory, and answers each
 *   cloud `session.start` by starting `heyditto <harness> --headless …` in the
 *   chosen project. For machines without Ditto Desktop.
 * - `heyditto host start --project <dir>…` reads one session.start frame on
 *   stdin, starts it the same way and prints the session.start.result. Ditto
 *   Desktop calls this on its bundled heyditto, so both hosts share one
 *   validation and launch path.
 *
 * Started sessions are ordinary heyditto sessions: they connect as this
 * machine, announce themselves with the request id, and the cloud drives
 * them with the existing Remote Control tools.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";
import { apiBaseURL, configDir, resolveApiKey } from "../config.js";
import { collectInventory } from "../agents/inventory.js";
import { HostClient, SESSION_ATTACH_TOKEN_ENV } from "./host.js";
import type { HostInventory, SessionStartFrame, SessionStartResultFrame } from "./protocol.js";
import { STARTABLE_HARNESSES, SessionStartRefusal, chatWorkspaceDir, planSessionStart } from "./start.js";

/** How long a start request's result is remembered for retries. */
export const REQUEST_RETENTION_MS = 24 * 60 * 60_000;

export interface StartDeps {
  /** The highest permission mode this machine allows a cloud start (default: no cap). */
  maxPermission?: import("./start.js").PermissionMode;
  /** The heyditto entry script (default: this process's). */
  entry?: string;
  spawnImpl?: typeof spawn;
  logDir?: string;
  /** Override for the built-in zero-repo chat workspace directory. */
  chatWorkspace?: string;
  env?: NodeJS.ProcessEnv;
  newSessionId?: () => string;
}

/**
 * Starts the session a frame asks for, detached so it outlives the caller.
 * Never throws: refusals and launch errors come back as a failed result.
 */
export function startSession(frame: SessionStartFrame, inventory: HostInventory, deps: StartDeps = {}): { result: Omit<SessionStartResultFrame, "type">; child?: ChildProcess; pid?: number } {
  const requestId = typeof frame?.requestId === "string" ? frame.requestId : "";
  let planned;
  try {
    const chatWorkspace = deps.chatWorkspace ?? (deps.env ? chatWorkspaceDir(deps.env) : undefined);
    planned = planSessionStart(
      frame,
      inventory,
      (deps.newSessionId ?? randomUUID)(),
      deps.maxPermission,
      chatWorkspace ? { chatWorkspace } : {},
    );
  } catch (err) {
    const code = err instanceof SessionStartRefusal ? err.code : "launch_failed";
    return { result: { requestId, ok: false, error: { code, message: err instanceof Error ? err.message : String(err) } } };
  }
  if (planned.chatWorkspace) {
    try {
      mkdirSync(planned.cwd, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") chmodSync(planned.cwd, 0o700);
    } catch (err) {
      return { result: { requestId, ok: false, error: { code: "launch_failed", message: `could not create chat workspace ${planned.cwd}: ${err instanceof Error ? err.message : String(err)}` } } };
    }
  }
  const env = { ...(deps.env ?? process.env) };
  delete env[SESSION_ATTACH_TOKEN_ENV];
  const attachToken = typeof frame.attachToken === "string" ? frame.attachToken.trim() : "";
  if (attachToken) env[SESSION_ATTACH_TOKEN_ENV] = attachToken;
  let log: number | "ignore" = "ignore";
  try {
    const dir = deps.logDir ?? path.join(configDir(), "host-sessions");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    log = openSync(path.join(dir, `${planned.sessionId}.log`), "a", 0o600);
  } catch {
    // A session without a log file still runs.
  }
  try {
    const child = (deps.spawnImpl ?? spawn)(process.execPath, [deps.entry ?? process.argv[1], ...planned.args], {
      cwd: planned.cwd,
      env,
      detached: true,
      stdio: ["ignore", log, log],
      windowsHide: true,
    });
    child.unref();
    return { result: { requestId, ok: true, sessionId: planned.sessionId }, child, pid: child.pid };
  } catch (err) {
    return { result: { requestId, ok: false, error: { code: "launch_failed", message: err instanceof Error ? err.message : String(err) } } };
  } finally {
    if (typeof log === "number") closeSync(log);
  }
}

/**
 * Resolves with the spawn error, or undefined once the process is running.
 * The listener stays attached, so a later error can never go unhandled.
 */
export function awaitSpawn(child: ChildProcess, timeoutMs = 5000): Promise<Error | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(err);
    };
    child.on("error", (err) => settle(err));
    child.once("spawn", () => settle());
    // A spawn that reports neither is treated as started: the session
    // announces itself, and a launch that never does is visible in the cloud.
    const timer = setTimeout(() => settle(), timeoutMs);
    timer.unref?.();
  });
}

/** Inventory equality ignoring when it was collected. */
export function sameInventory(a: HostInventory | undefined, b: HostInventory): boolean {
  if (!a) return false;
  return JSON.stringify({ ...a, collectedAt: "" }) === JSON.stringify({ ...b, collectedAt: "" });
}

export interface HostDaemonOptions {
  fleet?: import("./fleet.js").FleetGrant;
  projects: string[];
  /** The highest permission mode Ditto may start sessions in (default: ask first). */
  maxPermission?: import("./start.js").PermissionMode;
  log: (line: string) => void;
  /** Sessions this daemon may have running at once. */
  maxSessions?: number;
  refreshMs?: number;
  signal?: AbortSignal;
  deps?: StartDeps;
}

export async function runHostDaemon(options: HostDaemonOptions): Promise<void> {
  const key = await resolveApiKey();
  if (!key.key) throw new Error("not signed in; run `heyditto login` first");
  let inventory = await collectInventory({ projects: options.projects, fleet: options.fleet });
  if (options.projects.length > 0 && !inventory.projects.length) throw new Error("none of the --project folders exist");
  const maxSessions = options.maxSessions ?? 4;
  const running = new Set<ChildProcess>();
  // Results are kept for the protocol's retry window, not by count, so a
  // retried request never starts a second session.
  const results = new Map<string, { result: Omit<SessionStartResultFrame, "type">; at: number }>();
  const starting = new Map<string, Promise<Omit<SessionStartResultFrame, "type">>>();
  const forgetOld = () => {
    const cutoff = Date.now() - REQUEST_RETENTION_MS;
    for (const [id, entry] of results) if (entry.at < cutoff) results.delete(id);
  };

  const host: HostClient = new HostClient({
    baseUrl: apiBaseURL(),
    apiKey: key.key,
    kind: "cli",
    capabilities: {
      harnesses: [...STARTABLE_HARNESSES],
      attachments: true,
      headless: true,
      teleport: false,
      sessionStart: true,
      inventory,
    },
    log: options.log,
    handlers: {
      // This connection owns no sessions; started ones connect themselves.
      onTurn: () => undefined,
      onInterrupt: () => undefined,
      onCheckpoint: () => undefined,
      onSessionStart: (frame) => {
        forgetOld();
        const previous = results.get(frame.requestId);
        if (previous) return host.sessionStartResult(previous.result);
        const inFlight = starting.get(frame.requestId);
        if (inFlight) return void inFlight.then((result) => host.sessionStartResult(result));
        if (running.size + starting.size >= maxSessions) {
          return host.sessionStartResult({ requestId: frame.requestId, ok: false, error: { code: "busy", message: `${maxSessions} sessions are already running here` } });
        }
        const attempt = (async () => {
          // Recheck the proxy and the real project path before each fleet launch.
          const current = frame.type === "session.fleet.start" && options.fleet
            ? await collectInventory({ projects: options.projects, fleet: options.fleet }).catch(() => undefined)
            : inventory;
          if (!current || (frame.type === "session.fleet.start" && (await resolveApiKey().catch(() => undefined))?.key !== key.key)) return { requestId: frame.requestId, ok: false, error: { code: "disabled" as const, message: "Fleet unavailable." } };
          const { result: planned, child } = startSession(frame, current, {
            ...options.deps,
            maxPermission: options.maxPermission ?? "default",
            env: { ...process.env, ...(host.hostId ? { DITTO_HOST_ID: host.hostId } : {}), ...options.deps?.env, ...(frame.type === "session.fleet.start" ? { DITTO_API_KEY: key.key } : {}) },
          });
          let result = planned;
          if (child) {
            // Answer only once the spawn's outcome is known, so a late spawn
            // error is reported (and cached) as a failure, never as a start.
            const failure = await awaitSpawn(child);
            if (failure) {
              result = { requestId: frame.requestId, ok: false, error: { code: "launch_failed", message: failure.message } };
            } else {
              running.add(child);
              child.once("exit", () => running.delete(child));
            }
          }
          results.set(frame.requestId, { result, at: Date.now() });
          options.log(result.ok
            ? `started ${frame.harness} session ${result.sessionId} in ${frame.project ?? "__ditto_chat__"}`
            : `refused ${frame.harness} session in ${frame.project ?? "__ditto_chat__"}: ${result.error?.message}`);
          return result;
        })();
        starting.set(frame.requestId, attempt);
        void attempt.then((result) => {
          starting.delete(frame.requestId);
          host.sessionStartResult(result);
        });
      },
    },
  });

  await host.start();
  const scope = inventory.projects.length
    ? `in ${inventory.projects.map((p) => p.name).join(", ")} (plus chat workspace)`
    : "in the personal chat workspace";
  options.log(`ready: Ditto can start sessions here ${scope} (Ctrl+C to stop)`);
  const refresh = setInterval(() => {
    void collectInventory({ projects: options.projects, fleet: options.fleet }).then((next) => {
      if (!next.fleet && sameInventory(inventory, next)) return;
      inventory = next;
      host.inventory(next);
    }, () => undefined);
  }, options.refreshMs ?? (options.fleet ? 90_000 : 5 * 60_000));
  refresh.unref?.();

  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    options.signal?.addEventListener("abort", stop, { once: true });
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  clearInterval(refresh);
  host.close();
}
