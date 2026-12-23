import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { TOOL_DENY_HEADER } from "./claude-deny.js";
import { MCP_KEY_ENV, type McpAttachment, mergeSettings, sweepStaleSettings } from "./claude-mcp.js";
import type { HarnessPlan, PlanInput } from "./types.js";

/**
 * Gemini CLI (`@google/gemini-cli`, binary `gemini`) through Ditto.
 *
 * Gemini CLI runs in BYOS (`native` / `--mcp-only`) mode using the user's own
 * Google OAuth subscription (`~/.gemini/oauth_creds.json`) or `GEMINI_API_KEY`.
 * Ditto injects its MCP servers and optional Remote Control hooks via a
 * per-launch private settings file pointed to by
 * `GEMINI_CLI_SYSTEM_SETTINGS_PATH`, which Gemini CLI merges on top of user
 * and workspace settings without modifying `~/.gemini/settings.json` or the
 * repository. Gemini CLI expands `${VAR}` references in settings strings at
 * runtime, so the short-lived MCP key rides in `DITTO_ROUTER_MCP_KEY` and
 * never touches disk or argv.
 */

export const GEMINI_SYSTEM_SETTINGS_ENV = "GEMINI_CLI_SYSTEM_SETTINGS_PATH";

const SETTINGS_DIR_PREFIX = "ditto-gemini-settings-";
const settingsDirs = new Set<string>();
let exitHookRegistered = false;

export interface GeminiHookServer {
  socketPath: string;
  scriptPath: string;
  nodePath: string;
}

export interface GeminiSettingsOptions {
  mcp?: McpAttachment;
  unattended?: boolean;
  hookServer?: GeminiHookServer;
  env?: NodeJS.ProcessEnv;
  tmp?: string;
  /** Override for tests; defaults to Gemini CLI's system settings path. */
  existingSystemSettingsPath?: string;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Gemini CLI's system settings path (mirrors `@google/gemini-cli` `getSystemSettingsPath`). */
export function defaultGeminiSystemSettingsPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const fromEnv = env[GEMINI_SYSTEM_SETTINGS_ENV]?.trim();
  if (fromEnv) return fromEnv;
  if (platform === "darwin") return "/Library/Application Support/GeminiCli/settings.json";
  if (platform === "win32") return "C:\\ProgramData\\gemini-cli\\settings.json";
  return "/etc/gemini-cli/settings.json";
}

/**
 * Builds the `mcpServers` map for Gemini CLI settings.json.
 *
 * Uses `httpUrl` (Streamable HTTP) and `${DITTO_ROUTER_MCP_KEY}` env expansion
 * so no key is written to disk. Under `clientAsks`, servers are untrusted so
 * Gemini CLI prompts before gated tools; when `unattended` (`-p`/`--headless`),
 * gated tools are both excluded locally and denied server-side (`class:gated`).
 */
export function geminiMcpServers(mcp: McpAttachment, unattended = false): Record<string, unknown> {
  const denyGated = unattended && mcp.clientAsks;
  const mcpServers: Record<string, unknown> = {};
  for (const server of mcp.attached) {
    const headers: Record<string, string> = {
      Authorization: `Bearer \${${MCP_KEY_ENV}}`,
      ...server.headers,
      ...(denyGated
        ? { [TOOL_DENY_HEADER]: [server.headers[TOOL_DENY_HEADER], "class:gated"].filter(Boolean).join(",") }
        : {}),
    };
    const entry: Record<string, unknown> = {
      httpUrl: server.url,
      headers,
      trust: !mcp.clientAsks,
    };
    if (denyGated && server.askTools.length > 0) {
      entry.excludeTools = server.askTools;
    }
    mcpServers[server.name] = entry;
  }
  return mcpServers;
}

/** Gemini CLI `hooks` config reporting turn boundaries to the CLI Remote Control host. */
export function geminiHookConfig(server: GeminiHookServer): Record<string, unknown> {
  const command = (event: string) =>
    `${shellQuote(server.nodePath)} ${shellQuote(server.scriptPath)} ${shellQuote(server.socketPath)} gemini ${event}`;
  return {
    BeforeAgent: [{ hooks: [{ type: "command", command: command("BeforeAgent"), timeout: 5000 }] }],
    AfterAgent: [{ hooks: [{ type: "command", command: command("AfterAgent"), timeout: 5000 }] }],
  };
}

/** Builds the JSON object merged into the per-launch Gemini system settings file. */
export function geminiSettingsObject(options: Pick<GeminiSettingsOptions, "mcp" | "unattended" | "hookServer">): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (options.mcp) {
    const servers = geminiMcpServers(options.mcp, Boolean(options.unattended));
    if (Object.keys(servers).length > 0) out.mcpServers = servers;
  }
  if (options.hookServer) {
    out.hooks = geminiHookConfig(options.hookServer);
  }
  return out;
}

function readExistingSystemSettings(filePath: string): Record<string, unknown> {
  try {
    if (!existsSync(filePath)) return {};
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Unreadable or non-JSON system settings: proceed with Ditto's overlay only.
  }
  return {};
}

/**
 * Writes a private `0700` temp dir with `0600` `settings.json` for
 * `GEMINI_CLI_SYSTEM_SETTINGS_PATH`, preserving any existing system settings.
 * Returns the file path, or `undefined` when there is nothing to inject.
 */
export function writeGeminiSettings(options: GeminiSettingsOptions): string | undefined {
  const overlay = geminiSettingsObject(options);
  if (Object.keys(overlay).length === 0) return undefined;
  const env = options.env ?? process.env;
  const existingPath = options.existingSystemSettingsPath ?? defaultGeminiSystemSettingsPath(env);
  const merged = mergeSettings(readExistingSystemSettings(existingPath), overlay);
  const tmp = options.tmp ?? os.tmpdir();

  if (settingsDirs.size === 0) sweepStaleSettings(tmp, undefined, undefined, SETTINGS_DIR_PREFIX);
  const dir = mkdtempSync(path.join(tmp, `${SETTINGS_DIR_PREFIX}${process.pid}-`));
  chmodSync(dir, 0o700);
  settingsDirs.add(dir);
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once("exit", () => {
      for (const d of settingsDirs) {
        try {
          rmSync(d, { recursive: true, force: true });
        } catch {
          // Best effort on exit; sweepStaleSettings cleans any remaining dir later.
        }
      }
      settingsDirs.clear();
    });
  }
  const file = path.join(dir, "settings.json");
  writeFileSync(file, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
  return file;
}

/**
 * Removes the private temp directory holding a file from `writeGeminiSettings`.
 * Never throws so callers can always finish cleanup (such as revoking the session key).
 */
export function removeGeminiSettings(
  filePath: string | undefined,
  rmImpl: (target: string) => void = (target) => rmSync(target, { recursive: true, force: true }),
): void {
  if (!filePath) return;
  const dir = path.dirname(filePath);
  if (!path.basename(dir).startsWith(SETTINGS_DIR_PREFIX)) return;
  try {
    rmImpl(dir);
    settingsDirs.delete(dir);
  } catch {
    // Keep registered for process-exit retry.
  }
}

/**
 * Builds the `gemini` invocation for native BYOS (`--mcp-only`) launches.
 *
 * Inference stays on the user's own Google OAuth login or `GEMINI_API_KEY`
 * (never overridden with Ditto Router credentials). Inherited
 * `GOOGLE_GEMINI_BASE_URL` overrides from parent launches are scrubbed so a
 * parent gateway cannot hijack the native Gemini subscription.
 */
export function planGemini(input: PlanInput, settingsPath?: string): HarnessPlan {
  const args: string[] = [];
  if (input.resumeId) args.push("--resume", input.resumeId);
  else if (input.resumeLast) args.push("--resume", "latest");

  if (input.model) args.push("-m", input.model);

  if (input.yolo) args.push("--yolo");
  else if (input.yellow) args.push("--approval-mode", "auto_edit");
  else if (input.plan) args.push("--approval-mode", "plan");

  if (input.prompt !== undefined) args.push("-p", input.prompt);
  args.push(...input.passthrough);

  const envSet: Record<string, string> = {};
  if (input.mcp) envSet[MCP_KEY_ENV] = input.mcpApiKey ?? input.apiKey;
  if (settingsPath) envSet[GEMINI_SYSTEM_SETTINGS_ENV] = settingsPath;

  return {
    command: "gemini",
    args,
    envSet,
    envUnset: ["GOOGLE_GEMINI_BASE_URL"],
    installHint: "install Gemini CLI: npm i -g @google/gemini-cli (then run `gemini` to sign in)",
  };
}
