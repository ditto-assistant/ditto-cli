/**
 * `heyditto harnesses` and `heyditto host`: what this machine can run, and
 * letting Ditto start coding sessions on it (docs/remote-session-start.md).
 */
import path from "node:path";
import type { Command } from "commander";
import { configDir } from "./config.js";
import { parseFleetGrant } from "./remote/fleet.js";
import { collectInventory, formatInventory } from "./agents/inventory.js";
import { REQUEST_RETENTION_MS, awaitSpawn, runHostDaemon, startSession } from "./remote/daemon.js";
import type { SessionStartFrame } from "./remote/protocol.js";
import { type StoredStart, startOnce } from "./remote/start-store.js";
import { PERMISSION_MODES, type PermissionMode } from "./remote/start.js";

function parsePermission(raw: string): PermissionMode {
  if (!(PERMISSION_MODES as readonly string[]).includes(raw)) throw new Error(`--max-permission must be one of ${PERMISSION_MODES.join(", ")}`);
  return raw as PermissionMode;
}

function printResult(result: StoredStart): void {
  process.stdout.write(`${JSON.stringify({ type: "session.start.result", ...result })}\n`);
  if (!result.ok) process.exitCode = 1;
}

/** `--max-sessions`: digits only, 1-32 ("16x" is a typo, not 16). */
export function parseMaxSessions(raw: string): number {
  const value = /^[0-9]+$/.test(raw) ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isInteger(value) || value < 1 || value > 32) throw new Error("--max-sessions must be a whole number from 1 to 32");
  return value;
}

/** The stdin frame, or undefined when it is not a session.start object. */
export function parseStartFrame(text: string): SessionStartFrame | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const type = (parsed as { type?: unknown }).type;
  return type === "session.start" || type === "session.fleet.start" ? (parsed as SessionStartFrame) : undefined;
}

function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

export function registerHostCommands(
  program: Command,
  addExamples: (cmd: Command, text: string) => void,
): void {
  const harnesses = program
    .command("harnesses")
    .description("show the coding harnesses, sign-ins, inference routes and models on this machine")
    .option("--json", "print the inventory JSON Ditto uses to plan remote sessions")
    .option("--fleet <grant>", "opt into one org-uuid:workflow-uuid:absolute-project-path (Codex with local CLIProxy)")
    .option("--project <dir>", "include a project folder (repeatable)", collect, [])
    .action(async (options: { fleet?: string; json?: boolean; project: string[] }) => {
      const inventory = await collectInventory({ fleet: parseFleetGrant(options.fleet), projects: options.project });
      process.stdout.write(options.json ? `${JSON.stringify(inventory, null, 2)}\n` : `${formatInventory(inventory)}\n`);
    });
  addExamples(harnesses, `  heyditto harnesses
  heyditto harnesses --json --project ~/code/app`);

  const host = program
    .command("host")
    .description("let Ditto start coding sessions on this machine, in the projects you name (until Ctrl+C)")
    .option("--fleet <grant>", "opt into one org-uuid:workflow-uuid:absolute-project-path (Codex with local CLIProxy)")
    .option("--project <dir>", "a project folder Ditto may start sessions in (repeatable)", collect, [])
    .option("--max-sessions <n>", "sessions this host may have running at once", "4")
    .option("--max-permission <mode>", "most permissive mode Ditto may start sessions in: default (harness asks first), acceptEdits or bypass", "default")
    .action(async (options: { fleet?: string; project: string[]; maxSessions: string; maxPermission: string }) => {
      const maxSessions = parseMaxSessions(options.maxSessions);
      await runHostDaemon({ fleet: parseFleetGrant(options.fleet), projects: options.project, maxSessions, maxPermission: parsePermission(options.maxPermission), log: (line) => process.stderr.write(`heyditto host: ${line}\n`) });
    });
  host
    .command("start")
    .description("start one session from a session.start frame on stdin and print the result (used by Ditto Desktop)")
    .option("--fleet <grant>", "opt into one org-uuid:workflow-uuid:absolute-project-path (Codex with local CLIProxy)")
    .option("--project <dir>", "a project folder the session may use (repeatable)", collect, [])
    // Ditto Desktop enforces its own per-account cap before calling this.
    .option("--max-permission <mode>", "most permissive mode to allow: default, acceptEdits or bypass (default: no cap; the caller decides)", "bypass")
    .action(async (options: { fleet?: string; project: string[]; maxPermission: string }) => {
      const maxPermission = parsePermission(options.maxPermission);
      let text = "";
      try {
        text = await readStdin();
      } catch {
        // An unreadable stdin is the same as a malformed frame.
      }
      const frame = parseStartFrame(text);
      if (!frame) return printResult({ requestId: "", ok: false, error: { code: "invalid_request", message: "stdin is not a session.start frame" } });
      const requestId = typeof frame.requestId === "string" ? frame.requestId : "";
      let inventory;
      try {
        inventory = await collectInventory({ fleet: parseFleetGrant(options.fleet), projects: options.project });
      } catch (err) {
        return printResult({ requestId, ok: false, error: { code: "launch_failed", message: `could not read this machine's inventory: ${err instanceof Error ? err.message : String(err)}` } });
      }
      // Idempotent across runs: a retried frame gets the first result back.
      // pid is for the local caller (Ditto Desktop's Stop); hosts strip it
      // before forwarding the result to the backend.
      let started: StoredStart | undefined;
      try {
        printResult(await startOnce(requestId, path.join(configDir(), "host-sessions", "requests"), REQUEST_RETENTION_MS, async (markLaunched) => {
          const { result, child, pid } = startSession(frame, inventory, { maxPermission });
          if (!child) return result;
          // Recorded before the outcome is known, so a crash here can never
          // lead a retry to launch a second session.
          if (result.sessionId) markLaunched({ sessionId: result.sessionId, ...(pid ? { pid } : {}) });
          const failure = await awaitSpawn(child);
          started = failure
            ? { requestId, ok: false, error: { code: "launch_failed", message: failure.message } }
            : { ...result, ...(pid ? { pid } : {}) };
          return started;
        }));
      } catch (err) {
        // The request record could not be used; still answer, with the real
        // result when the session already started.
        printResult(started ?? { requestId, ok: false, error: { code: "launch_failed", message: `could not record the start request: ${err instanceof Error ? err.message : String(err)}` } });
      }
    });
  addExamples(host, `  heyditto host --project ~/code/app --project ~/code/api
  heyditto harnesses --json --project ~/code/app      what Ditto sees from this host`);
}
