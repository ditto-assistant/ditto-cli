/**
 * `heyditto harnesses` and `heyditto host`: what this machine can run, and
 * letting Ditto start coding sessions on it (docs/remote-session-start.md).
 */
import type { Command } from "commander";
import { collectInventory, formatInventory } from "./agents/inventory.js";
import { runHostDaemon, startSession } from "./remote/daemon.js";
import type { SessionStartFrame } from "./remote/protocol.js";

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
    .option("--project <dir>", "include a project folder (repeatable)", collect, [])
    .action(async (options: { json?: boolean; project: string[] }) => {
      const inventory = await collectInventory({ projects: options.project });
      process.stdout.write(options.json ? `${JSON.stringify(inventory, null, 2)}\n` : `${formatInventory(inventory)}\n`);
    });
  addExamples(harnesses, `  heyditto harnesses
  heyditto harnesses --json --project ~/code/app`);

  const host = program
    .command("host")
    .description("let Ditto start coding sessions on this machine, in the projects you name (until Ctrl+C)")
    .option("--project <dir>", "a project folder Ditto may start sessions in (repeatable)", collect, [])
    .option("--max-sessions <n>", "sessions this host may have running at once", "4")
    .action(async (options: { project: string[]; maxSessions: string }) => {
      const maxSessions = Number.parseInt(options.maxSessions, 10);
      if (!Number.isInteger(maxSessions) || maxSessions < 1 || maxSessions > 32) throw new Error("--max-sessions must be 1-32");
      await runHostDaemon({ projects: options.project, maxSessions, log: (line) => process.stderr.write(`heyditto host: ${line}\n`) });
    });
  host
    .command("start")
    .description("start one session from a session.start frame on stdin and print the result (used by Ditto Desktop)")
    .option("--project <dir>", "a project folder the session may use (repeatable)", collect, [])
    .action(async (options: { project: string[] }) => {
      let frame: SessionStartFrame;
      try {
        frame = JSON.parse(await readStdin()) as SessionStartFrame;
      } catch {
        process.stdout.write(`${JSON.stringify({ type: "session.start.result", requestId: "", ok: false, error: { code: "launch_failed", message: "stdin is not a session.start frame" } })}\n`);
        process.exitCode = 1;
        return;
      }
      const inventory = await collectInventory({ projects: options.project });
      const { result, pid } = startSession(frame, inventory);
      // pid is for the local caller (Ditto Desktop's Stop); it is not part of
      // the frame a host forwards to the backend.
      process.stdout.write(`${JSON.stringify({ type: "session.start.result", ...result, ...(pid ? { pid } : {}) })}\n`);
      if (!result.ok) process.exitCode = 1;
    });
  addExamples(host, `  heyditto host --project ~/code/app --project ~/code/api
  heyditto harnesses --json --project ~/code/app      what Ditto sees from this host`);
}
