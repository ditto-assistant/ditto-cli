/** `heyditto t3 session`: a Ditto remote session whose turns run in a T3 Code thread. */

import { apiBaseURL, resolveApiKey } from "../config.js";
import { RemoteSession } from "../remote/controller.js";
import { sessionAttachTokenOverride } from "../remote/host.js";
import { PERMISSION_MODES, type PermissionMode } from "../remote/start.js";
import { readT3Server, T3Client, T3Error, t3BaseDir } from "./client.js";
import { T3Thread } from "./thread.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface T3SessionOptions {
  session: string;
  remoteStartId?: string;
  model?: string;
  worktree?: string;
  permissionMode?: string;
}

export async function runT3Session(options: T3SessionOptions, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const permissionMode = (options.permissionMode ?? "default") as PermissionMode;
  if (!PERMISSION_MODES.includes(permissionMode)) throw new Error(`--permission-mode must be ${PERMISSION_MODES.join(", ")}`);
  if (!UUID.test(options.session)) throw new Error("--session must be a UUID");
  if (options.remoteStartId !== undefined && !UUID.test(options.remoteStartId)) throw new Error("--remote-start-id must be a UUID");
  const { key } = await resolveApiKey();
  if (!key) throw new Error("a T3 Code session needs a Ditto login (run `heyditto login`)");
  const attachToken = sessionAttachTokenOverride(env);
  delete env.DITTO_SESSION_ATTACH_TOKEN;
  const log = (line: string) => process.stderr.write(`ditto: ${line}\n`);

  const session = new RemoteSession({
    harness: "t3code",
    sessionId: options.session,
    cwd: process.cwd(),
    mode: "headless",
    baseUrl: apiBaseURL(),
    apiKey: key,
    log,
    announce: { ...(options.remoteStartId ? { startRequestId: options.remoteStartId } : {}), ...(options.model ? { model: options.model } : {}), inference: "native" },
    hostOptions: options.remoteStartId && attachToken ? { startRequestId: options.remoteStartId, attachToken } : undefined,
  });
  const thread = new T3Thread({
    cwd: process.cwd(),
    permissionMode,
    model: options.model,
    worktree: options.worktree,
    log,
    ask: (prompt) => session.askHeadless(prompt),
    connect: () => {
      // Read each time: T3 can come back on another port.
      const server = readT3Server(t3BaseDir(env));
      if (!server) throw new T3Error("T3 Code is not running on this machine");
      return T3Client.connect(server);
    },
  });
  session.attachHeadless((prompt) => thread.runTurn(prompt));
  await session.start();
  log(`T3 Code session ${options.session} is ready`);
  await new Promise<void>((resolve) => {
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });
  await thread.close();
  await session.stop();
}
