/** Shared types for the coding-agent launchers. Pure data, no I/O. */

import type { ClaudeHookAttachment } from "./claude-hooks.js";
import type { ClaudeMcpAttachment } from "./claude-mcp.js";

export type Harness = "claude" | "codex" | "grok" | "gemini" | "cursor" | "opencode" | "antigravity";

export const HARNESSES: readonly Harness[] = ["claude", "codex", "grok", "gemini", "cursor", "opencode", "antigravity"];

export const KEY_EXPIRIES = [
  "1h",
  "4h",
  "8h",
  "12h",
  "1d",
  "1w",
  "1mo",
  "3mo",
  "6mo",
  "1y",
  "never",
] as const;
export type KeyExpiry = (typeof KEY_EXPIRIES)[number];

/**
 * Server-side safety expiry for the key a launcher mints. The key is normally
 * revoked the moment the agent exits, so this only has to outlive the longest
 * session anyone leaves open; a day was too short for multi-day worktree
 * sessions, which died mid-work with "401 this Ditto endpoint key has expired".
 */
export const DEFAULT_LAUNCH_EXPIRY: KeyExpiry = "1mo";

/** Header the Ditto gateway groups turns by; every launch sends one. */
export const SESSION_HEADER = "X-Ditto-Session-Id";

/**
 * Headers naming the harness and its installed version on every inference
 * request. The router reads these first to serve the prompts of that exact
 * release, and falls back to parsing the User-Agent when they are absent.
 */
export const HARNESS_HEADER = "X-Ditto-Harness";
export const HARNESS_VERSION_HEADER = "X-Ditto-Harness-Version";

/** Env var the Codex provider reads the endpoint key from. */
export const CODEX_KEY_ENV = "DITTO_INFERENCE_API_KEY";

/** Everything a harness planner needs to build argv + env. */
export interface PlanInput {
  /** Inference gateway base URL ending in /v1, e.g. https://api.heyditto.ai/v1 */
  baseUrl: string;
  /** Plaintext endpoint key (already minted) or a placeholder for --dry-run. */
  apiKey: string;
  /** Separate cloud MCP credential when inference is local. */
  mcpApiKey?: string;
  /** Direct CLIProxy inference; do not forward Router headers or auth overrides. */
  localInference?: boolean;
  /**
   * CLIProxy only: the dedicated model id Claude Code's Auto Mode classifier
   * requests (CLAUDE_CODE_AUTO_MODE_MODEL), already checked against the
   * proxy's catalog by cliProxyClassifierModel.
   */
  autoModeClassifierModel?: string;
  /** Ditto session id sent as X-Ditto-Session-Id. */
  sessionId: string;
  /**
   * Installed harness version from `<harness> --version`, sent as
   * X-Ditto-Harness-Version. Undefined when it could not be read: the header
   * is then omitted rather than guessed.
   */
  harnessVersion?: string;
  /** Model id to request; undefined leaves the harness default (gateway routes it). */
  model?: string;
  /** Harness-native session/thread id to resume, when resuming. */
  resumeId?: string;
  /** Resume the most recent harness session (claude --continue / codex resume --last). */
  resumeLast?: boolean;
  /** Headless prompt: claude -p / codex exec. */
  prompt?: string;
  yolo?: boolean;
  yellow?: boolean;
  plan?: boolean;
  /** Turns run with nobody to answer a permission prompt (-p or --headless). */
  unattended?: boolean;
  /** Extra argv forwarded verbatim to the harness. */
  passthrough: string[];
  /** Router tool deny rules to forward (claude-deny.ts); Claude only. */
  toolDeny?: string[];
  /** The endpoint's tools attached as the agent's own MCP servers (claude-mcp.ts); Claude and Codex. */
  mcp?: ClaudeMcpAttachment;
  /** Ditto's own Claude Code hooks from the repository profile (claude-hooks.ts); Claude only. */
  hooks?: ClaudeHookAttachment;
  /** Keep model inference on the user's native harness subscription/account (Ditto supplies MCP tools and remote control). */
  mcpOnly?: boolean;
  remoteTransport?: "cli" | "channels";
  /** Where the harness runs; relative paths in its passthrough argv mean files there. */
  cwd?: string;
  /** Parent environment to derive the child environment from. */
  env: NodeJS.ProcessEnv;
}

export interface HarnessPlan {
  command: string;
  args: string[];
  /** Env vars set on the child (in addition to the inherited environment). */
  envSet: Record<string, string>;
  /** Env vars removed from the child environment. */
  envUnset: string[];
  /** Human-readable install hint when the binary is missing. */
  installHint: string;
}

/** Strips the first `--` separator commander leaves in a variadic passthrough list. */
export function stripSeparator(args: string[]): string[] {
  const i = args.indexOf("--");
  if (i === -1) return args;
  return [...args.slice(0, i), ...args.slice(i + 1)];
}

/** Applies a plan's env changes to a copy of the given environment. */
export function childEnv(plan: HarnessPlan, parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...parent };
  delete env.DITTO_SESSION_ATTACH_TOKEN;
  for (const k of plan.envUnset) delete env[k];
  Object.assign(env, plan.envSet);
  return env;
}

/** Base URL with a trailing /v1 removed: what ANTHROPIC_BASE_URL expects. */
export function apiRootOf(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
}

export function maskKey(key: string): string {
  if (key.length <= 8) return "…";
  return `${key.slice(0, 10)}…${key.slice(-4)}`;
}
