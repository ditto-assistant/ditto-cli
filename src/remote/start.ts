/**
 * Starting a session for a cloud `session.start` (host protocol v1.2,
 * docs/remote-session-start.md). Pure decisions only: which routes a harness
 * supports, whether a request fits this machine's inventory, and the
 * `heyditto <harness>` argv that runs it. `heyditto host` and Ditto Desktop
 * both spawn exactly this argv, so a cloud start behaves like a terminal one.
 */

import os from "node:os";
import path from "node:path";
import type { Harness } from "../agents/types.js";
import type {
  HarnessName,
  HostInventory,
  InferenceRoute,
  SessionStartError,
  SessionStartFrame,
  StartSessionMode,
} from "./protocol.js";

/** Harnesses heyditto can run headless today (src/remote/headless.ts). */
export const STARTABLE_HARNESSES: readonly HarnessName[] = ["claude-code", "codex", "grok", "gemini", "t3code"];

/** Inventory ids in display order. */
export const INVENTORY_HARNESSES: readonly HarnessName[] = ["claude-code", "codex", "grok", "gemini", "cursor", "opencode", "antigravity", "pi", "t3code"];

/** Built-in virtual project name for zero-repo personal chat sessions. */
export const CHAT_WORKSPACE_PROJECT = "__ditto_chat__";

/** Isolated directory for zero-repo Ditto Chat sessions (`git: false`, created on demand). */
export function chatWorkspaceDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  const base = env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config");
  return path.join(base, "heyditto", "chat-workspace");
}

/** The heyditto subcommand for a protocol harness id (pi has none yet). */
export function launcherHarness(id: HarnessName): Harness | undefined {
  switch (id) {
    case "claude-code":
      return "claude";
    case "codex":
    case "grok":
    case "gemini":
    case "cursor":
    case "opencode":
    case "antigravity":
      return id;
    default:
      return undefined;
  }
}

/**
 * Inference routes `heyditto <harness>` supports locally, reported in
 * `heyditto harnesses` / host inventory: Router is the default launch for
 * routed harnesses, `--cliproxy` exists for Claude, Codex and Antigravity,
 * and the harness's own sign-in (`native`) is `--mcp-only` for Claude, Codex,
 * Grok, Gemini and Antigravity, and the only mode for Gemini and Cursor.
 * Remote `session.start` eligibility is gated separately by
 * `STARTABLE_HARNESSES` (so local-only harnesses like Cursor, OpenCode and
 * Antigravity remain `startable: false` and are refused with `not_startable`
 * by `planSessionStart`).
 */
export function supportedRoutes(id: HarnessName): InferenceRoute[] {
  switch (id) {
    case "claude-code":
    case "codex":
    case "antigravity":
      return ["router", "cliproxy", "native"];
    case "grok":
      return ["router", "native"];
    case "gemini":
    case "cursor":
    case "t3code":
      return ["native"];
    case "opencode":
      return ["router"];
    default:
      return [];
  }
}

/** The route a launch with these options uses. */
export function inferenceRoute(harness: Harness, options: { cliproxy?: boolean; mcpOnly?: boolean }): InferenceRoute {
  if (harness === "cursor" || harness === "gemini" || options.mcpOnly) return "native";
  return options.cliproxy ? "cliproxy" : "router";
}

/** Permission modes from least to most permissive. */
export const PERMISSION_MODES = ["default", "acceptEdits", "bypass"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/** Whether a requested mode is within a machine's local cap. */
export function permissionAllowed(requested: string | undefined, cap: PermissionMode): boolean {
  const index = PERMISSION_MODES.indexOf((requested ?? "default") as PermissionMode);
  return index !== -1 && index <= PERMISSION_MODES.indexOf(cap);
}

export class SessionStartRefusal extends Error {
  constructor(readonly code: SessionStartError, message: string) {
    super(message);
  }
}

export interface PlannedStart {
  /** argv after the heyditto entry point. */
  args: string[];
  cwd: string;
  sessionId: string;
  route: InferenceRoute;
  /** True when targeting the built-in zero-repo chat workspace (created on demand). */
  chatWorkspace?: boolean;
}

export interface PlanSessionStartOptions {
  /** Override for the built-in chat workspace directory (default: chatWorkspaceDir()). */
  chatWorkspace?: string;
}

const SESSION_MODES: readonly StartSessionMode[] = ["code", "chat"];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_MODEL = /^[A-Za-z0-9._:/@-]{1,128}$/;
const SAFE_SLUG = /^[A-Za-z0-9._-]{1,128}$/;
const SAFE_WORKTREE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;

/** Finds a request's project by name, or by a path inside one of them. */
export function resolveProject(project: string, inventory: Pick<HostInventory, "projects">): HostInventory["projects"][number] | undefined {
  const wanted = project.trim();
  if (!wanted) return undefined;
  const byName = inventory.projects.filter((p) => p.name === wanted);
  if (byName.length === 1) return byName[0];
  if (path.isAbsolute(wanted)) {
    const resolved = path.resolve(wanted);
    return inventory.projects.find((p) => {
      const rel = path.relative(p.path, resolved);
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    });
  }
  return undefined;
}

/** The branch a request wants a worktree on, or undefined when it wants none. */
function requestedWorktree(frame: SessionStartFrame, project: HostInventory["projects"][number]): string | undefined {
  if (!frame.worktree) return undefined;
  const name = frame.worktree === true ? `ditto-${frame.requestId.slice(0, 8).toLowerCase()}` : String(frame.worktree);
  if (!SAFE_WORKTREE.test(name) || name.includes("..")) throw new SessionStartRefusal("invalid_request", "worktree must be a simple branch name");
  if (!project.git) throw new SessionStartRefusal("invalid_request", `${project.name} is not a git repository, so it cannot get a worktree`);
  return name;
}

/**
 * Validates a session.start against this machine and returns the launch.
 * Throws SessionStartRefusal with the contract's error code.
 */
export function planSessionStart(
  frame: SessionStartFrame,
  inventory: HostInventory,
  sessionId: string,
  maxPermission: PermissionMode = "bypass",
  options: PlanSessionStartOptions = {},
): PlannedStart {
  if (!UUID.test(frame.requestId ?? "")) throw new SessionStartRefusal("invalid_request", "requestId must be a UUID");
  if (frame.permissionMode !== undefined && !PERMISSION_MODES.includes(frame.permissionMode as PermissionMode)) {
    throw new SessionStartRefusal("invalid_request", `unknown permission mode ${JSON.stringify(frame.permissionMode)}`);
  }
  if (frame.sessionMode !== undefined && !SESSION_MODES.includes(frame.sessionMode)) {
    throw new SessionStartRefusal("invalid_request", `unknown session mode ${JSON.stringify(frame.sessionMode)}`);
  }
  // The person's local cap: the cloud can never raise it.
  if (!permissionAllowed(frame.permissionMode, maxPermission)) {
    throw new SessionStartRefusal("disabled", `this machine allows Ditto to start sessions in ${maxPermission === "default" ? "ask-first" : maxPermission} mode at most (heyditto host --max-permission)`);
  }
  const entry = inventory.harnesses.find((h) => h.id === frame.harness);
  const launcher = launcherHarness(frame.harness);
  if (!entry) throw new SessionStartRefusal("unknown_harness", `unknown harness ${String(frame.harness)}`);
  if (!entry.installed) throw new SessionStartRefusal("not_installed", `${entry.name} is not installed on this machine`);
  if ((!launcher && frame.harness !== "t3code") || !STARTABLE_HARNESSES.includes(frame.harness)) {
    throw new SessionStartRefusal("not_startable", `${entry.name} cannot be started remotely yet`);
  }
  const rawProject = typeof frame.project === "string" ? frame.project.trim() : "";
  const isChatWorkspace = rawProject === CHAT_WORKSPACE_PROJECT || (frame.sessionMode === "chat" && rawProject === "");
  const project = isChatWorkspace
    ? { name: CHAT_WORKSPACE_PROJECT, path: options.chatWorkspace ?? chatWorkspaceDir(), git: false }
    : resolveProject(rawProject, inventory);
  if (!project) throw new SessionStartRefusal("unknown_project", `no project ${JSON.stringify(frame.project)} on this machine`);

  if (frame.type === "session.fleet.start" || frame.fleet !== undefined) {
    const offer = inventory.fleet;
    const age = Date.now() - Date.parse(inventory.collectedAt);
    if (frame.type !== "session.fleet.start" || !offer || !frame.fleet ||
        frame.fleet.orgId !== offer.orgId || frame.fleet.workflowId !== offer.workflowId ||
        frame.project !== offer.project || project.name !== offer.project || !project.git ||
        frame.inference !== "cliproxy" || frame.harness !== "codex" || frame.worktree !== true ||
        (frame.permissionMode ?? "default") !== "default" || frame.endpoint !== undefined || frame.model !== undefined ||
        !Number.isFinite(age) || age < 0 || age > 5 * 60_000 || !(offer.quotaRemainingPercent >= 1)) {
      throw new SessionStartRefusal("disabled", "This machine has no current fleet grant and capacity for this request.");
    }
  }

  const supported = supportedRoutes(frame.harness);
  const route = frame.inference ?? (supported.includes(inventory.defaultInference) ? inventory.defaultInference : supported.length === 1 ? supported[0] : inventory.defaultInference);
  if (!supported.includes(route)) {
    throw new SessionStartRefusal("unsupported_inference", `${entry.name} does not support ${route} inference (supported: ${supported.join(", ")})`);
  }
  if (route === "cliproxy" && !inventory.cliproxy.available) {
    throw new SessionStartRefusal("cliproxy_unavailable", inventory.cliproxy.detail || "CLIProxy is not available on this machine");
  }
  if (route === "router" && !inventory.router.available) {
    throw new SessionStartRefusal("router_unavailable", "this machine is not signed in to Ditto Router");
  }
  if (route === "native" && entry.signedIn === false) {
    throw new SessionStartRefusal("not_signed_in", `${entry.name} is not signed in on this machine`);
  }
  if (!entry.startable) {
    throw new SessionStartRefusal("not_startable", entry.detail ?? `${entry.name} cannot be started remotely yet`);
  }
  if (frame.model !== undefined && !SAFE_MODEL.test(frame.model)) throw new SessionStartRefusal("invalid_request", "model must be a plain model id");
  const worktree = requestedWorktree(frame, project);

  // T3 Code runs the agent itself: no Ditto endpoint, key or MCP servers to attach.
  if (!launcher) {
    if (isChatWorkspace) throw new SessionStartRefusal("invalid_request", `${entry.name} sessions need a project`);
    const t3Args = ["t3", "session", "--remote-start-id", frame.requestId.toLowerCase(), "--session", sessionId, "--permission-mode", frame.permissionMode ?? "default"];
    if (frame.model !== undefined) t3Args.push("-m", frame.model);
    if (worktree) t3Args.push("--worktree", worktree);
    return { args: t3Args, cwd: project.path, sessionId, route };
  }

  const args: string[] = [launcher, "--headless", "--remote-start-id", frame.requestId.toLowerCase(), "--session", sessionId];
  if (frame.model !== undefined) args.push("-m", frame.model);
  // State the route even when it is the default, so a saved per-session
  // default (native account, CLIProxy) never silently overrides the request.
  if (route === "cliproxy") args.push("--cliproxy");
  else if (route === "native" && (launcher === "claude" || launcher === "codex" || launcher === "grok" || launcher === "gemini")) args.push("--mcp-only");
  else if (route === "router") {
    if (launcher === "claude" || launcher === "codex") args.push("--no-cliproxy");
    if (launcher === "claude" || launcher === "codex" || launcher === "grok") args.push("--no-mcp-only");
  }
  // Every route launches against a Ditto endpoint: it bills Router inference
  // and, on CLIProxy or a native sign-in, still supplies tools and remote
  // control. Unattended, there is nobody to pick one.
  if (frame.endpoint !== undefined) {
    if (!SAFE_SLUG.test(frame.endpoint)) throw new SessionStartRefusal("invalid_request", "endpoint must be an endpoint slug");
    args.push("--endpoint", frame.endpoint);
  } else if (!inventory.router.endpoint) {
    throw new SessionStartRefusal("router_unavailable", "no Ditto endpoint is selected on this machine; pass endpoint, or run `heyditto endpoints use <slug>` there");
  }
  if (worktree) args.push("--worktree", worktree);
  if (frame.permissionMode === "acceptEdits") {
    if (launcher === "cursor" || launcher === "opencode") throw new SessionStartRefusal("invalid_request", `${entry.name} has no accept-edits mode`);
    args.push("--yellow");
  } else if (frame.permissionMode === "bypass") {
    args.push("--yolo");
  }
  return { args, cwd: project.path, sessionId, route, chatWorkspace: isChatWorkspace };
}
