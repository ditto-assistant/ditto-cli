import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { TOOL_DENY_HEADER } from "./claude-deny.js";
import { type McpAttachment, sweepStaleSettings, withClaudeSettings } from "./claude-mcp.js";
import { DRY_RUN_BRIDGE_URL } from "./antigravity-router-bridge.js";
import { type HarnessPlan, type PlanInput, apiRootOf } from "./types.js";

/**
 * Antigravity CLI (`agy`) through Ditto.
 *
 * Antigravity CLI has no per-launch `--mcp-config` flag, and it does not
 * expand `${VAR}` placeholders in `mcp_config.json` headers. Instead, `agy`
 * loads `<dir>/.agents/mcp_config.json` from every directory passed via
 * `--add-dir`. Each launch therefore writes a private `0700` temp workspace
 * containing a `0600` `.agents/mcp_config.json` with the short-lived session
 * key (revoked on exit), and removes the directory as soon as `agy` exits.
 * Making that temp directory an `--add-dir` workspace means the agent's file
 * tools can also read it, which is deliberate: the key is session-scoped and
 * revoked on exit, matching how Claude Code exposes the same key via env.
 * Nothing is written to `~/.gemini` or the user's repository.
 *
 * Per-session settings (such as `modelProvider`, `customModelsConfig`, and MCP
 * permission rules) go through `--settings` (merged with any user `--settings`
 * flag) so the user's `~/.gemini/antigravity-cli/settings.json` stays untouched.
 */

const MCP_DIR_PREFIX = "ditto-antigravity-";
const mcpDirs = new Set<string>();
let exitHookRegistered = false;

const UUID_DB = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db$/i;

/**
 * Environment variables that redirect `agy` away from the user's Antigravity
 * subscription (Gemini API key mode, custom Gemini base URL, or Google Cloud
 * ADC). Stripped in native subscription mode so a parent launch's environment
 * cannot hijack a subscription session.
 */
const NATIVE_ENV_UNSET = ["GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL", "AGY_ADC_AUTH"] as const;

/**
 * Builds `<tmp>/.agents/mcp_config.json` for an attached endpoint catalog.
 *
 * Antigravity CLI requires Streamable HTTP entries with `serverUrl` and sends
 * `headers` verbatim without environment-variable expansion, so the bearer
 * credential must be written directly into the private `0600` temp file.
 * Under `clientAsks` + `unattended` (`-p`), adds `X-Ditto-Tool-Deny: class:gated`
 * so even tools advertised after launch cannot run without a human to approve.
 */
export function antigravityMcpConfig(mcp: McpAttachment, apiKey: string, unattended = false): string {
  const denyGated = unattended && mcp.clientAsks;
  const mcpServers: Record<string, unknown> = {};
  for (const server of mcp.attached) {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      ...server.headers,
      ...(denyGated
        ? { [TOOL_DENY_HEADER]: [server.headers[TOOL_DENY_HEADER], "class:gated"].filter(Boolean).join(",") }
        : {}),
    };
    mcpServers[server.name] = {
      disabled: false,
      serverUrl: server.url,
      headers,
    };
  }
  return JSON.stringify({ mcpServers }, null, 2);
}

/**
 * Permission rules for `--settings` matching Antigravity's `permissions` schema
 * (`mcp(<server>/*)` and `mcp(<server>/<tool>)`).
 *
 * Precedence in Antigravity is `deny > ask > allow`, and unconfigured MCP
 * tools default to `ask`:
 *  - When Ditto holds gated calls itself (or under `--yolo`), allow every
 *    attached server whole (`mcp(<server>/*)`) so nobody is asked twice.
 *  - Under client approvals (`mcp.clientAsks`), allow only the listed ungated
 *    tools by name, and mark gated tools `ask` (or `deny` when unattended).
 *    Any unlisted tool a server advertises later falls to Antigravity's own
 *    default (`ask`) rather than being covered by a server wildcard.
 */
export function antigravityMcpPermissions(
  mcp: McpAttachment,
  unattended = false,
): { allow?: string[]; ask?: string[]; deny?: string[] } {
  const allow: string[] = [];
  const ask: string[] = [];
  const deny: string[] = [];
  for (const server of mcp.attached) {
    if (!mcp.clientAsks) {
      allow.push(`mcp(${server.name}/*)`);
      continue;
    }
    for (const tool of server.allowTools) allow.push(`mcp(${server.name}/${tool})`);
    for (const tool of server.askTools) {
      if (unattended) deny.push(`mcp(${server.name}/${tool})`);
      else ask.push(`mcp(${server.name}/${tool})`);
    }
  }
  const permissions: { allow?: string[]; ask?: string[]; deny?: string[] } = {};
  if (allow.length) permissions.allow = allow;
  if (ask.length) permissions.ask = ask;
  if (deny.length) permissions.deny = deny;
  return permissions;
}

/**
 * Writes a private `0700` temp directory containing `0600` `.agents/mcp_config.json`
 * for `--add-dir`. Removed explicitly on launch exit via `removeAntigravityMcpDir`,
 * on process exit as a fallback, and swept by later launches if killed by a signal.
 */
export function writeAntigravityMcpDir(
  mcp: McpAttachment,
  apiKey: string,
  unattended = false,
  tmp: string = os.tmpdir(),
): string {
  if (mcpDirs.size === 0) sweepStaleSettings(tmp, undefined, undefined, MCP_DIR_PREFIX);
  const root = mkdtempSync(path.join(tmp, `${MCP_DIR_PREFIX}${process.pid}-`));
  chmodSync(root, 0o700);
  mcpDirs.add(root);
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once("exit", () => {
      for (const dir of mcpDirs) {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // Best effort on exit; sweepStaleSettings cleans any remaining dir later.
        }
      }
      mcpDirs.clear();
    });
  }
  const agentsDir = path.join(root, ".agents");
  mkdirSync(agentsDir, { recursive: true, mode: 0o700 });
  chmodSync(agentsDir, 0o700);
  writeFileSync(path.join(agentsDir, "mcp_config.json"), antigravityMcpConfig(mcp, apiKey, unattended), { mode: 0o600 });
  return root;
}

/**
 * Removes a temp MCP directory created by `writeAntigravityMcpDir`.
 * Never throws so callers can finish cleanup (such as revoking the session
 * key); a directory that could not be removed stays registered for exit retry.
 */
export function removeAntigravityMcpDir(
  dir: string | undefined,
  rmImpl: (target: string) => void = (target) => rmSync(target, { recursive: true, force: true }),
): void {
  if (!dir) return;
  try {
    rmImpl(dir);
    mcpDirs.delete(dir);
  } catch {
    // Keep registered for process-exit cleanup retry; never block key revocation.
  }
}

/** Directory where Antigravity CLI stores saved conversation databases. */
export function antigravityConversationsDir(home: string = os.homedir()): string {
  return path.join(home, ".gemini", "antigravity-cli", "conversations");
}

/**
 * Snapshots existing conversation UUIDs before launching `agy`, so the launch
 * can identify the exact conversation it created once `agy` exits.
 * Returns an empty set when the directory does not exist yet (`ENOENT`), and
 * `undefined` on any other read failure so callers skip resume-ID detection
 * rather than treating a failed read as an empty baseline.
 */
export function snapshotAntigravityConversations(
  home: string = os.homedir(),
  readDir: (dir: string) => string[] = readdirSync,
): Set<string> | undefined {
  const ids = new Set<string>();
  let entries: string[];
  try {
    entries = readDir(antigravityConversationsDir(home));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return ids;
    return undefined;
  }
  for (const name of entries) {
    const match = UUID_DB.exec(name);
    if (match) ids.add(match[1]);
  }
  return ids;
}

/**
 * Returns the single new conversation UUID created since `before`, or
 * `undefined` when the baseline or current scan is unavailable, or when none
 * or more than one appeared (for example, a parallel `agy` session) so
 * `--resume` never attaches someone else's conversation.
 */
export function findNewAntigravityConversation(
  before: Set<string> | undefined,
  home: string = os.homedir(),
  readDir: (dir: string) => string[] = readdirSync,
): string | undefined {
  if (!before) return undefined;
  const after = snapshotAntigravityConversations(home, readDir);
  if (!after) return undefined;
  const created: string[] = [];
  for (const id of after) {
    if (!before.has(id)) created.push(id);
  }
  return created.length === 1 ? created[0] : undefined;
}

/**
 * Builds the `customModelsConfig` entry that lets `agy --model <id>` route any
 * model ID exposed by a Gemini-API-compatible endpoint (such as CLIProxy),
 * including effort-suffixed or non-built-in IDs. `agy` strips `gemini-api://`
 * and sends the remainder verbatim as `<id>` in
 * `POST /v1beta/models/<id>:streamGenerateContent?alt=sse` against
 * `GOOGLE_GEMINI_BASE_URL`.
 */
function customGeminiModelEntry(model: string): Record<string, unknown> {
  const customModels: Record<string, unknown> = {};
  Object.defineProperty(customModels, model, {
    value: {
      modelName: `gemini-api://${model}`,
      label: model,
      toolFormatterType: "TOOL_FORMATTER_TYPE_NONE",
    },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return { customModels };
}

/**
 * Builds the `agy` invocation for Ditto Router (default, any model), CLIProxy
 * (`localInference`), or native Antigravity subscription (`mcpOnly`) launches.
 * - `mcpDir`: private `--add-dir` directory from `writeAntigravityMcpDir`.
 * - `routerBridge`: per-launch loopback Gemini-to-OpenAI bridge for Ditto Router.
 */
export function planAntigravity(
  input: PlanInput,
  mcpDir?: string,
  routerBridge?: { baseUrl: string; bridgeKey: string },
): HarnessPlan {
  const args: string[] = [];
  if (mcpDir) args.push("--add-dir", mcpDir);
  if (input.resumeId) args.push("--resume", input.resumeId);
  else if (input.resumeLast) args.push("--continue");
  if (input.model) args.push("--model", input.model);
  if (input.yolo) args.push("--dangerously-skip-permissions");
  else if (input.yellow) args.push("--mode", "accept-edits");
  else if (input.plan) args.push("--mode", "plan");
  if (input.prompt !== undefined) args.push("-p", input.prompt);
  args.push(...input.passthrough);

  const unattended = input.prompt !== undefined || Boolean(input.unattended);
  const useGeminiApi = !input.mcpOnly;
  const settings: Record<string, unknown> = {
    // Pin the auth mode for this session even if ~/.gemini/antigravity-cli/settings.json
    // saved a different modelProvider.
    modelProvider: useGeminiApi ? "gemini" : "",
  };
  if (useGeminiApi && input.model) {
    settings.customModelsConfig = customGeminiModelEntry(input.model);
  }
  if (input.mcp) {
    const permissions = antigravityMcpPermissions(input.mcp, unattended);
    if (Object.keys(permissions).length) settings.permissions = permissions;
  }

  if (input.mcpOnly) {
    return {
      command: "agy",
      args: withClaudeSettings(args, settings, { cwd: input.cwd }),
      envSet: {},
      envUnset: [...NATIVE_ENV_UNSET],
      installHint: "install Antigravity CLI: curl -fsSL https://antigravity.google/cli/install.sh | sh (then `agy login`)",
    };
  }

  if (input.localInference) {
    // CLIProxy speaks Gemini's `/v1beta/models/...` at the root (no `/v1`).
    // Never forward the cloud MCP key here; `input.apiKey` is the local proxy key.
    return {
      command: "agy",
      args: withClaudeSettings(args, settings, { cwd: input.cwd }),
      envSet: {
        GOOGLE_GEMINI_BASE_URL: apiRootOf(input.baseUrl),
        GEMINI_API_KEY: input.apiKey,
      },
      envUnset: ["AGY_ADC_AUTH"],
      installHint: "install Antigravity CLI: curl -fsSL https://antigravity.google/cli/install.sh | sh",
    };
  }

  // Ditto Router mode: point `agy` at the per-launch loopback bridge so any
  // model supported by Ditto Router (Claude, GPT, Gemini, Grok, aliases, or
  // the endpoint default) works over Gemini's wire protocol without exposing
  // the real Ditto endpoint key in `GEMINI_API_KEY`.
  return {
    command: "agy",
    args: withClaudeSettings(args, settings, { cwd: input.cwd }),
    envSet: {
      GOOGLE_GEMINI_BASE_URL: routerBridge?.baseUrl ?? DRY_RUN_BRIDGE_URL,
      GEMINI_API_KEY: routerBridge?.bridgeKey ?? input.apiKey,
    },
    envUnset: ["AGY_ADC_AUTH"],
    installHint: "install Antigravity CLI: curl -fsSL https://antigravity.google/cli/install.sh | sh",
  };
}
