/**
 * Host bridge protocol v1.2 — the JSON frames a Remote Control host (this CLI,
 * or ditto-desktop) exchanges with the backend over one WebSocket. Field
 * names are the contract shared with the backend; keep them stable.
 */

export const HOST_WS_PATH = "/api/v5/hosts/ws";
export const PROTOCOL_VERSION = "1.2";

export type HostKind = "cli" | "desktop";
export type SessionMode = "tui" | "headless";
export type SessionStatus = "idle" | "running";
export type HarnessName = "claude-code" | "codex" | "grok" | "gemini" | "cursor" | "opencode" | "antigravity" | "pi" | "t3code";

/**
 * How a session's model calls are paid for (v1.2): Ditto Router endpoint
 * (Ditto credits), a local CLIProxy, or the harness's own sign-in with Ditto
 * supplying only tools. See docs/remote-session-start.md.
 */
export type InferenceRoute = "router" | "cliproxy" | "native";

/** What a machine can run, from `heyditto harnesses --json` (v1.2). */
export interface HostInventory {
  fleet?: import("./fleet.js").FleetOffer;
  version: 1;
  collectedAt: string;
  heyditto: { version: string; source: "cli" | "desktop" };
  /** Active heyditto profile, or null when none is selected. */
  profile: string | null;
  /** The route a session gets when a start request names none. */
  defaultInference: "router" | "cliproxy";
  router: { available: boolean; endpoint?: string };
  cliproxy: { state: string; available: boolean; models: string[]; detail?: string };
  projects: Array<{ name: string; path: string; git: boolean }>;
  harnesses: HarnessInventory[];
}

export interface HarnessInventory {
  id: HarnessName;
  name: string;
  installed: boolean;
  version?: string;
  /** null when sign-in cannot be determined without side effects. */
  signedIn: boolean | null;
  /** heyditto can start it headless for a cloud request on this machine. */
  startable: boolean;
  /** Routes heyditto supports for this harness here, now. */
  inference: InferenceRoute[];
  /** Known model ids per route; partial, any id may still be requested. */
  models: Partial<Record<InferenceRoute, string[]>>;
  detail?: string;
}

/** Fields a v1.2 session.announce adds about how it was started. */
export interface RemoteAnnounceExtras {
  startRequestId?: string;
  model?: string;
  inference?: InferenceRoute;
}
export type PromptDeliveryMode = "queue" | "steer";

export interface PromptDeliveryCapabilities {
  /** The host retains busy prompts in its own FIFO. */
  queue: boolean;
  /** The host can force immediate native prompt submission while busy. */
  steer: boolean;
  interrupt: boolean;
  /** Notifications are scheduled by the native client, without a queue guarantee. */
  nativeScheduling?: boolean;
  /** Pending dialogs clear only on this socket’s exact resolvedPromptId. */
  promptResolution?: boolean;
}

export interface HostCapabilities {
  harnesses: HarnessName[];
  attachments: true;
  headless: boolean;
  teleport: boolean;
  promptDelivery?: PromptDeliveryCapabilities;
  /** v1.2: this long-lived connection accepts `session.start` (opted in). */
  sessionStart?: boolean;
  /** v1.2: what this machine can run. */
  inventory?: HostInventory;
}

export interface HelloFrame {
  type: "hello";
  kind: HostKind;
  name: string;
  platform: string;
  version: string;
  capabilities: HostCapabilities;
  /** Identity from an earlier `welcome`, so the same machine keeps its host id. */
  hostId?: string;
  /** v1.2: the `session.start` request id this scoped session is answering. */
  startRequestId?: string;
  /** v1.2: short-lived scoped token issued for a remote-started session on an enrolled host. */
  attachToken?: string;
}

export interface WelcomeFrame {
  type: "welcome";
  hostId: string;
  heartbeatSeconds: number;
  serverTime: string;
}

export interface SessionAnnounceFrame extends RemoteAnnounceExtras {
  type: "session.announce";
  sessionId: string;
  harness: HarnessName;
  cwd: string;
  mode: SessionMode;
  status: SessionStatus;
}

export interface SessionStatusFrame {
  type: "session.status";
  sessionId: string;
  status: SessionStatus;
  /** Exact dialog resolved by native metadata or an explicit answer. */
  resolvedPromptId?: string;
}

export interface SessionClosedFrame {
  type: "session.closed";
  sessionId: string;
}

export interface Attachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  /** Presigned GET url, valid for about 15 minutes. */
  url: string;
}

export type TurnKind = "prompt" | "command" | "answer";

export interface TurnDeliverFrame {
  type: "turn.deliver";
  turnId: string;
  sessionId: string;
  /** Default "prompt". */
  kind?: TurnKind;
  text: string;
  /** Prompt only. Omitted means normal queued delivery. Never silently downgraded. */
  deliveryMode?: PromptDeliveryMode;
  attachments?: Attachment[];
  /** kind "command": a harness slash command / skill from the session's catalog. */
  command?: { name: string; args?: string };
  /** kind "answer": the user's reply to a `prompt.request`. */
  answer?: { promptId: string; value: string };
}

export type CommandSource = "builtin" | "custom" | "skill" | "plugin";

/** One entry of a session's command catalog (`session.commands`). */
export interface CommandEntry {
  /** As typed after the slash (Claude `review`, `frontend-design:frontend-design`; Codex `prompts:deploy`), or `$skill` for Codex skills. */
  name: string;
  description: string;
  source: CommandSource;
  argsHint?: string;
  /** Whether the command works in a headless session (`claude -p "/name args"` / `codex exec`). */
  headless: boolean;
}

export interface SessionCommandsFrame {
  type: "session.commands";
  sessionId: string;
  harness: HarnessName;
  commands: CommandEntry[];
}

export type PromptKind = "permission" | "question" | "choice";

export interface PromptRequestFrame {
  type: "prompt.request";
  promptId: string;
  sessionId: string;
  kind: PromptKind;
  text: string;
  options?: Array<{ id: string; label: string }>;
  default?: string;
}

export interface PromptAnswerFrame {
  type: "prompt.answer";
  promptId: string;
  value: string;
}

export interface TurnInterruptFrame {
  type: "turn.interrupt";
  turnId: string;
}

export interface CheckpointRequestFrame {
  type: "checkpoint.request";
  sessionId: string;
  reason?: string;
}

export interface TurnAckFrame {
  type: "turn.ack";
  turnId: string;
}
export interface TurnStartedFrame {
  type: "turn.started";
  turnId: string;
}
export interface TurnFinishedFrame {
  response?: string;
  type: "turn.finished";
  turnId: string;
  exitCode?: number | null;
  interrupted?: boolean;
  error?: string;
  /** The command cannot run in this session's mode (e.g. a TUI-only builtin in headless mode). */
  unsupported?: string;
}
export interface CheckpointDoneFrame {
  type: "checkpoint.done";
  sessionId: string;
  generation: number;
}
export interface CheckpointFailedFrame {
  type: "checkpoint.failed";
  sessionId: string;
  error: string;
}
export interface SessionRestoreFrame {
  type: "session.restore";
  handoffId: string;
  capsuleId: string;
  sessionId: string;
  threadId?: string;
  harness?: string;
  harnessSessionId?: string;
  branch?: string;
  headSha?: string;
  workspaceId?: string;
  projectFolder?: string;
  resumePrompt?: string;
  generation: number;
  cloudLocal?: boolean;
}
export interface SessionRestoreDoneFrame {
  type: "session.restore.done";
  handoffId: string;
  sessionId: string;
  branch?: string;
  headSha?: string;
  cwd?: string;
  uncommittedFiles?: number;
}
export interface SessionRestoreFailedFrame {
  type: "session.restore.failed";
  handoffId: string;
  sessionId: string;
  error: string;
}
export interface SessionHandedOffFrame {
  type: "session.handed_off";
  handoffId: string;
  sessionId: string;
  targetKind: string;
  targetHostId?: string;
  targetSessionId?: string;
  capsuleId?: string;
  generation?: number;
}
export interface PingFrame {
  type: "ping";
  t?: number;
}
export interface PongFrame {
  type: "pong";
  t?: number;
}

/** v1.2: the machine's inventory changed. */
export interface HostInventoryFrame {
  type: "host.inventory";
  inventory: HostInventory;
}

/** Whether a remote start targets a coding project or a zero-repo chat workspace. */
export type StartSessionMode = "code" | "chat";

/** v1.2: the cloud asks this machine to start a session. */
export interface SessionStartFrame {
  type: "session.start" | "session.fleet.start";
  fleet?: { orgId: string; workflowId: string };
  requestId: string;
  harness: HarnessName;
  /** A project name (or path) from the inventory, `"__ditto_chat__"`, or omitted when `sessionMode === "chat"`. */
  project?: string;
  /** `"code"` (default, requires an inventory project) or `"chat"` (defaults to the built-in chat workspace when `project` is omitted). */
  sessionMode?: StartSessionMode;
  model?: string;
  /** Omitted: the machine's profile default (inventory.defaultInference). */
  inference?: InferenceRoute;
  /** router only: endpoint slug (default: the profile's). */
  endpoint?: string;
  /** Run in <repo>/.worktrees/<name> on its own branch; true: a generated name. */
  worktree?: string | boolean;
  permissionMode?: "default" | "acceptEdits" | "bypass";
  /** Display title for the session's thread; the backend applies it, heyditto ignores it. */
  title?: string;
  /** Short-lived scoped attach token for child sessions spawned by an enrolled host. */
  attachToken?: string;
}

export type SessionStartError =
  | "disabled"
  | "invalid_request"
  | "not_startable"
  | "unknown_project"
  | "unknown_harness"
  | "not_installed"
  | "not_signed_in"
  | "unsupported_inference"
  | "cliproxy_unavailable"
  | "router_unavailable"
  | "busy"
  | "launch_failed";

/** v1.2: the answer to a session.start. */
export interface SessionStartResultFrame {
  type: "session.start.result";
  requestId: string;
  ok: boolean;
  sessionId?: string;
  error?: { code: SessionStartError; message: string };
}

/** Frames the host sends. */
export type HostFrame =
  | HelloFrame
  | SessionAnnounceFrame
  | SessionStatusFrame
  | SessionClosedFrame
  | SessionCommandsFrame
  | PromptRequestFrame
  | TurnAckFrame
  | TurnStartedFrame
  | TurnFinishedFrame
  | CheckpointDoneFrame
  | CheckpointFailedFrame
  | SessionRestoreDoneFrame
  | SessionRestoreFailedFrame
  | HostInventoryFrame
  | SessionStartResultFrame
  | PingFrame
  | PongFrame;

/** Frames the backend sends. */
export type ServerFrame =
  | WelcomeFrame
  | TurnDeliverFrame
  | TurnInterruptFrame
  | CheckpointRequestFrame
  | PromptAnswerFrame
  | SessionRestoreFrame
  | SessionHandedOffFrame
  | SessionStartFrame
  | PingFrame
  | PongFrame;

export function isServerFrame(value: unknown): value is ServerFrame {
  return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";
}
