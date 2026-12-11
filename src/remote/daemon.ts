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
import { closeSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";
import { apiBaseURL, configDir, resolveApiKey } from "../config.js";
import { collectInventory } from "../agents/inventory.js";
import { HostClient } from "./host.js";
import type { HostInventory, SessionStartFrame, SessionStartResultFrame } from "./protocol.js";
import { STARTABLE_HARNESSES, SessionStartRefusal, planSessionStart } from "./start.js";

/** How long a start request's result is remembered for retries. */
export const REQUEST_RETENTION_MS = 24 * 60 * 60_000;

export interface StartDeps {
  /** The heyditto entry script (default: this process's). */
  entry?: string;
  spawnImpl?: typeof spawn;
  logDir?: string;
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
    planned = planSessionStart(frame, inventory, (deps.newSessionId ?? randomUUID)());
  } catch (err) {
    const code = err instanceof SessionStartRefusal ? err.code : "launch_failed";
    return { result: { requestId, ok: false, error: { code, message: err instanceof Error ? err.message : String(err) } } };
  }
  const env = { ...(deps.env ?? process.env) };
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

/** Inventory equality ignoring when it was collected. */
export function sameInventory(a: HostInventory | undefined, b: HostInventory): boolean {
  if (!a) return false;
  return JSON.stringify({ ...a, collectedAt: "" }) === JSON.stringify({ ...b, collectedAt: "" });
}

export interface HostDaemonOptions {
  projects: string[];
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
  if (!options.projects.length) throw new Error("name at least one project: heyditto host --project <dir>");
  let inventory = await collectInventory({ projects: options.projects });
  if (!inventory.projects.length) throw new Error("none of the --project folders exist");
  const maxSessions = options.maxSessions ?? 4;
  const running = new Set<ChildProcess>();
  // Results are kept for the protocol's retry window, not by count, so a
  // retried request never starts a second session.
  const results = new Map<string, { result: Omit<SessionStartResultFrame, "type">; at: number }>();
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
        if (running.size >= maxSessions) {
          return host.sessionStartResult({ requestId: frame.requestId, ok: false, error: { code: "busy", message: `${maxSessions} sessions are already running here` } });
        }
        const { result, child } = startSession(frame, inventory, {
          ...options.deps,
          env: { ...process.env, ...(host.hostId ? { DITTO_HOST_ID: host.hostId } : {}), ...options.deps?.env },
        });
        if (child) {
          running.add(child);
          const release = () => running.delete(child);
          child.once("exit", release);
          // An asynchronous spawn failure must not take the daemon down.
          child.once("error", (err) => {
            release();
            // The cached success was premature: a retry must see the failure.
            results.set(frame.requestId, {
              result: { requestId: frame.requestId, ok: false, error: { code: "launch_failed", message: err.message } },
              at: Date.now(),
            });
            options.log(`session ${result.sessionId} failed to start: ${err.message}`);
          });
        }
        results.set(frame.requestId, { result, at: Date.now() });
        options.log(result.ok
          ? `started ${frame.harness} session ${result.sessionId} in ${frame.project}`
          : `refused ${frame.harness} session in ${frame.project}: ${result.error?.message}`);
        host.sessionStartResult(result);
      },
    },
  });

  await host.start();
  options.log(`ready: Ditto can start sessions here in ${inventory.projects.map((p) => p.name).join(", ")} (Ctrl+C to stop)`);
  const refresh = setInterval(() => {
    void collectInventory({ projects: options.projects }).then((next) => {
      if (sameInventory(inventory, next)) return;
      inventory = next;
      host.inventory(next);
    }, () => undefined);
  }, options.refreshMs ?? 5 * 60_000);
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
