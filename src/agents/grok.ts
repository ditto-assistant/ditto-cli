import { mkdir, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TOOL_DENY_HEADER } from "./claude-deny.js";
import { MCP_KEY_ENV, type McpAttachment, TOOL_SURFACE_HEADER, TOOL_SURFACE_MCP } from "./claude-mcp.js";
import { type HarnessPlan, type PlanInput, SESSION_HEADER } from "./types.js";

/** Env var the grok provider reads the endpoint key from. */
export const GROK_KEY_ENV = "DITTO_INFERENCE_API_KEY";

/** Env var that carries the Ditto session id into the request headers. */
export const GROK_SESSION_ENV = "DITTO_SESSION_ID";

/** Catalog key of the Ditto model inside the launch GROK_HOME. */
export const GROK_MODEL_ID = "ditto";

/**
 * Launch-scoped GROK_HOME for one session, under the CLI config dir.
 *
 * GROK_HOME cannot stay at ~/.grok: a signed-in auth.json beats XAI_API_KEY
 * for every request, which would send the user's xAI session token to the
 * Ditto gateway instead of the endpoint key. A home without auth.json makes
 * the key resolve. The home persists per session id so grok's on-disk
 * sessions (resume, export) survive across launches of the same session.
 */
export function grokHomeDir(configDir: string, sessionId: string): string {
  return path.join(configDir, "grok-homes", sessionId);
}

/** User directories the launch home shares by symlink so nothing is lost. */
const GROK_SHARED_DIRS = [
  "agents",
  "bundled",
  "installed-plugins",
  "marketplace-cache",
  "memory",
  "personas",
  "plugin-data",
  "plugins",
  "sessions",
  "skills",
  "trusted_folders.toml",
  "vendor",
] as const;

/**
 * Creates (if missing) the launch GROK_HOME: the Ditto model config, hooks
 * placeholder, and symlinks to the user's skills/plugins. config.toml is
 * rewritten whenever `input` is given (the launch), hooks/ditto.json whenever
 * a hook server is — they carry no secrets (keys ride env vars) but do carry
 * launch-scoped settings like the attached MCP servers and the hook socket.
 * A hook refresh passes no input, so it keeps the launch's model and servers.
 * Returns the home path.
 */
export async function ensureGrokHome(
  configDir: string,
  sessionId: string,
  input: PlanInput | undefined,
  hookServer?: { socketPath: string; scriptPath: string; nodePath: string },
  userHome: string = os.homedir(),
): Promise<string> {
  const home = grokHomeDir(configDir, sessionId);
  await mkdir(path.join(home, "hooks"), { recursive: true });
  for (const name of GROK_SHARED_DIRS) {
    const target = path.join(userHome, ".grok", name);
    const link = path.join(home, name);
    try {
      await symlink(target, link);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") continue; // missing source or other failure: skip, best effort
    }
  }
  if (input) {
    const authLink = path.join(home, "auth.json");
    if (input.mcpOnly) {
      // Native BYOS mode: keep the user's own xAI sign-in via symlink (never
      // copy or read secrets) and omit the Ditto Router [model.ditto] override.
      try {
        await symlink(path.join(userHome, ".grok", "auth.json"), authLink);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
          // Best effort when auth.json is missing or XAI_API_KEY is used.
        }
      }
    } else {
      // Router mode: remove any auth.json symlink from a prior native launch so
      // xAI tokens can never be sent to Ditto Router instead of the endpoint key.
      await unlink(authLink).catch(() => {});
    }
    const mcpBlock = input.mcp ? grokMcpConfig(input.mcp, Boolean(input.unattended || input.prompt !== undefined)) : "";
    const parts = input.mcpOnly ? [mcpBlock] : [grokModelConfig(input), mcpBlock];
    const body = parts.filter(Boolean).join("\n\n");
    await writeFile(path.join(home, "config.toml"), body ? `${body}\n` : "");
  }
  if (hookServer) await writeFile(path.join(home, "hooks", "ditto.json"), grokHookConfig(hookServer));
  return home;
}

/** The TOML `[model.ditto]` entry that routes grok at the Ditto gateway. */
export function grokModelConfig(input: PlanInput): string {
  // env_http_headers resolves the session id from an env var when the client
  // is built, so X-Ditto-Session-Id rides every inference request — main
  // turns and title calls alike — without a secret ever touching disk.
  return [
    `[model.${GROK_MODEL_ID}]`,
    `model = ${JSON.stringify(input.model ?? "grok-4.5")}`,
    `base_url = ${JSON.stringify(input.baseUrl)}`,
    `name = ${JSON.stringify("Ditto")}`,
    `env_key = ${JSON.stringify(GROK_KEY_ENV)}`,
    `context_window = 200000`,
    `env_http_headers = { ${JSON.stringify(SESSION_HEADER)} = ${JSON.stringify(GROK_SESSION_ENV)} }`,
    // The tools are attached as MCP servers; the router must not inject them again.
    ...(input.mcp ? [`extra_headers = { ${JSON.stringify(TOOL_SURFACE_HEADER)} = ${JSON.stringify(TOOL_SURFACE_MCP)} }`] : []),
    "",
    "[models]",
    `default = ${JSON.stringify(GROK_MODEL_ID)}`,
  ].join("\n");
}

/**
 * Native MCP for grok: each attached server as a `[mcp_servers.<name>]` table
 * in the launch GROK_HOME, with the key read from MCP_KEY_ENV
 * (bearer_token_env_var), and `[permission]` rules that put the endpoint's
 * approval policy into grok's own prompts. Grok names a tool `server__tool`;
 * ask beats allow, so a server-wide allow plus one ask per gated tool asks
 * about exactly the calls Ditto would have held. An unattended launch runs
 * grok with --always-approve, which skips ask rules but never deny rules, so
 * there the gated tools are denied instead: nobody is there to approve them.
 */
export function grokMcpConfig(mcp: McpAttachment, unattended = false): string {
  const lines: string[] = [];
  const allow: string[] = [];
  const ask: string[] = [];
  // An unattended run's --always-approve would also run a gated tool the
  // server advertises after launch, which no rule here names: Ditto refuses
  // those (tighten-only deny header, toolgate class:gated).
  const denyUnlisted = unattended && mcp.clientAsks;
  for (const server of mcp.attached) {
    const headers = denyUnlisted
      ? { ...server.headers, [TOOL_DENY_HEADER]: [server.headers[TOOL_DENY_HEADER], "class:gated"].filter(Boolean).join(",") }
      : server.headers;
    lines.push(
      `[mcp_servers.${JSON.stringify(server.name)}]`,
      `url = ${JSON.stringify(server.url)}`,
      `bearer_token_env_var = ${JSON.stringify(MCP_KEY_ENV)}`,
      "enabled = true",
      `headers = { ${Object.entries(headers).map(([k, v]) => `${JSON.stringify(k)} = ${JSON.stringify(v)}`).join(", ")} }`,
      "",
    );
    // When grok decides gated calls, a tool it was not told about falls to
    // its default (ask) instead of a server-wide allow (see clientAsks).
    if (mcp.clientAsks) for (const tool of server.allowTools) allow.push(`MCPTool(${server.name}__${tool})`);
    else allow.push(`MCPTool(${server.name}__*)`);
    for (const tool of server.askTools) ask.push(`MCPTool(${server.name}__${tool})`);
  }
  lines.push("[permission]", `allow = ${JSON.stringify(allow)}`);
  if (ask.length) lines.push(`${unattended ? "deny" : "ask"} = ${JSON.stringify(ask)}`);
  return lines.join("\n");
}

const GROK_HOOK_EVENTS = ["UserPromptSubmit", "Stop", "PreToolUse"] as const;

/** The `$GROK_HOME/hooks/ditto.json` that reports turn boundaries to the CLI host. */
export function grokHookConfig(server: { socketPath: string; scriptPath: string; nodePath: string }): string {
  const command = [server.nodePath, server.scriptPath, server.socketPath, "grok"].map((s) => JSON.stringify(s)).join(" ");
  const hooks: Record<string, unknown> = {};
  for (const event of GROK_HOOK_EVENTS) {
    hooks[event] = [
      {
        // grok maps Claude-style tool names in matchers, but ask_user_question
        // is its native name; match that (PreToolUse only).
        ...(event === "PreToolUse" ? { matcher: "ask_user_question" } : {}),
        hooks: [{ type: "command", command, timeout: 5 }],
      },
    ];
  }
  return JSON.stringify({ hooks }, null, 2);
}

/**
 * Builds the `grok` invocation.
 *
 * Routing goes through the launch GROK_HOME (see ensureGrokHome): its
 * `[model.ditto]` points every request at the Ditto gateway, and the global
 * env redirects any first-party housekeeping call (the session title) there
 * too, with XAI_API_KEY carrying the same endpoint key. The session id is
 * pinned with `-s` so grok's own wire header (x-grok-session-id) and on-disk
 * session match the Ditto thread; resume reopens that id.
 */
export function planGrok(input: PlanInput, grokHome: string, grokResume = false): HarnessPlan {
  const args: string[] = [];
  // -s pins grok's session id (UUID only); --resume reopens one. They are
  // mutually exclusive, like claude's --session-id/--resume. A later turn in
  // an existing session must RESUME: grok rejects -s with "Session ID … is
  // already in use" when the launch home already holds that session.
  const uuidShaped = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (input.resumeId) args.push("--resume", input.resumeId);
  else if (input.resumeLast || grokResume) args.push("--resume");
  else if (uuidShaped.test(input.sessionId)) args.push("-s", input.sessionId);

  if (input.model) args.push("-m", input.model);

  if (input.yolo) args.push("--always-approve");
  else if (input.yellow) args.push("--permission-mode", "auto");
  else if (input.plan) args.push("--permission-mode", "plan");
  else if (input.prompt !== undefined) args.push("--always-approve"); // a -p run cannot answer permission prompts

  if (input.prompt !== undefined) args.push("-p", input.prompt);
  args.push(...input.passthrough);

  if (input.mcpOnly) {
    // Native BYOS mode: keep inference on the user's own Grok subscription
    // (symlinked auth.json or inherited XAI_API_KEY) and drop any parent
    // Ditto Router gateway overrides, while keeping GROK_HOME (MCP + hooks).
    return {
      command: "grok",
      args,
      envSet: {
        GROK_HOME: grokHome,
        [GROK_SESSION_ENV]: input.sessionId,
        ...(input.mcp ? { [MCP_KEY_ENV]: input.mcpApiKey ?? input.apiKey } : {}),
      },
      envUnset: ["GROK_MODELS_BASE_URL", "GROK_XAI_API_BASE_URL", GROK_KEY_ENV],
      installHint: "install Grok: curl -fsSL https://grok.com/install | sh (or see https://grok.com)",
    };
  }

  return {
    command: "grok",
    args,
    envSet: {
      GROK_HOME: grokHome,
      // Redirect any call that bypasses the model config (housekeeping to the
      // first-party API) at the gateway as well, with the endpoint key.
      GROK_MODELS_BASE_URL: input.baseUrl,
      GROK_XAI_API_BASE_URL: input.baseUrl.replace(/\/v1\/?$/, ""),
      XAI_API_KEY: input.apiKey,
      // The `[model.ditto]` env_key. Unset, grok 1.0.77 sent the gateway no
      // endpoint key and every turn failed with a 401.
      [GROK_KEY_ENV]: input.apiKey,
      [GROK_SESSION_ENV]: input.sessionId,
      ...(input.mcp ? { [MCP_KEY_ENV]: input.mcpApiKey ?? input.apiKey } : {}),
    },
    envUnset: [],
    installHint: "install Grok: curl -fsSL https://grok.com/install | sh (or see https://grok.com)",
  };
}
