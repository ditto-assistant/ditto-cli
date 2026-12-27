/**
 * Types for the `.ditto/` repository contract (schema version 1). They mirror
 * backend `pkg/dittoconfig` field for field; `schema.json` next to this file is
 * that package's JSON Schema export, and `schema.test` pins its checksum so a
 * schema change on either side is visible.
 */

export const DITTO_CONFIG_VERSION = 1;
export const DITTO_DIR = ".ditto";
export const CONFIG_FILE = "config.toml";
export const LOCAL_FILE = "local.toml";
export const ENDPOINTS_DIR = "endpoints";
export const WORKFLOWS_DIR = "workflows";
export const MISE_FILE = "mise.toml";
export const SECRET_REF_PREFIX = "secret://";

export type HarnessKindSetting = "auto" | "claude-code" | "codex" | "none";
export type SessionSelection = "latest" | "explicit";
export type UnpushedPolicy = "refuse" | "acknowledge";

export interface Binding {
  apiBase: string;
}

export interface RepositorySection {
  name?: string;
  defaultEndpoint?: string;
  bindings?: Record<string, Binding>;
}

export interface TeleportSection {
  captureRoots?: string[];
  exclude?: string[];
  include?: string[];
  harness: { kind: HarnessKindSetting; session: SessionSelection };
  requiredMirrors?: string[];
  offload: { unpushed: UnpushedPolicy; destination?: string };
}

export interface ServiceDecl {
  name: string;
  image?: string;
  command?: string;
  port?: number;
  healthcheck?: string;
}

export interface EnvironmentSection {
  miseConfig?: string;
  services?: ServiceDecl[];
  vars?: Record<string, string>;
  secrets?: Record<string, string>;
}

export interface TasksSection {
  setup?: string;
  build?: string;
  test?: string;
  lint?: string;
  dev?: string;
}

export interface PolicySection {
  repair: { maxAttempts: number; installOnly: boolean };
}

export interface DittoConfig {
  version: number;
  repository: RepositorySection;
  teleport: TeleportSection;
  environment: EnvironmentSection;
  tasks: TasksSection;
  policy: PolicySection;
}

export interface EndpointDecl {
  managed: boolean;
  name: string;
  slug?: string;
  description?: string;
  model?: string;
  fallbacks?: string[];
  settings?: Record<string, unknown>;
}

/** One `[[steps]]` entry of a `.ditto/workflows/<slug>.toml` (TOML keys, snake_case as the apply_workflow tool takes them). */
export interface WorkflowStepDecl {
  key: string;
  name: string;
  /**
   * A decision asks a model one question (`goal`) with no tools and answers in
   * `output_schema`; its out-edges in `[[edges]]` are its branches.
   */
  kind?: "agentic" | "script" | "decision";
  goal?: string;
  /** Path relative to `.ditto/`; must resolve inside it. */
  goal_file?: string;
  script?: string;
  /**
   * Path relative to `.ditto/` (must resolve inside it): a `.js` file sent as
   * `script` unchanged, or a `.ts` module whose default export is the step
   * function, compiled to a script body.
   */
  script_file?: string;
  model?: string;
  allowed_tools?: string[];
  auto_approve_tools?: string[];
  /**
   * Decision steps only: a JSON Schema object of the answer. Its fields are
   * what branch guards read, as `<step key>.<field>`.
   */
  output_schema?: Record<string, unknown>;
  /** Run this step only if the condition holds. */
  condition?: WorkflowConditionDecl;
  timeout_seconds?: number;
  max_tool_calls?: number;
  max_turns?: number;
  budget_millicents?: number;
}

/** A step's `condition` or an edge's `guard`: `key` is a context path such as "triage.category". */
export interface WorkflowConditionDecl {
  key: string;
  op: string;
  value?: string | number | boolean;
  /** Default "skip"; "stop" ends the run when a step's condition fails. */
  otherwise?: "skip" | "stop";
}

/** One `[[edges]]` entry, between step keys. */
export interface WorkflowEdgeDecl {
  from: string;
  to: string;
  /** Default "seq". A decision's branches are its out-edges, usually "branch". */
  kind?: "seq" | "branch" | "parallel" | "loop_back";
  guard?: WorkflowConditionDecl;
  /** loop_back only: the most times it fires. */
  max_iterations?: number;
}

/**
 * A `.ditto/workflows/<slug>.toml`: a Ditto workflow applied by `heyditto repo
 * apply` through the `apply_workflow` MCP tool. Not part of the config digest.
 */
export type WorkflowBilling =
  | { mode: "ditto_credits"; weekly_limit_cents: number }
  | { mode: "byok"; weekly_limit_cents: number; provider: string; key_name?: string; org_id?: string };

export interface WorkflowDecl {
  billing?: { from: "config" } | { mode: "ditto_credits" | "byok"; weekly_limit_cents: number; vault?: string };
  /** Default true; false = skipped by apply. */
  managed?: boolean;
  name: string;
  /** Defaults to the file's basename. */
  slug: string;
  description?: string;
  /** Space alias/id; omitted = personal. */
  space?: string;
  enabled?: boolean;
  /** Omitted = manual only. `event = true` runs it when a signed webhook or GitHub event arrives. */
  schedule?: { cron?: string; timezone?: string; manual?: boolean; event?: boolean; memory_hooks?: string[] };
  steps: WorkflowStepDecl[];
  /** Omitted = the steps run in order. Present = exactly these edges between step keys. */
  edges?: WorkflowEdgeDecl[];
}

import type { MemoryConfig } from "./memory.js";

export type Layer = "default" | "workspace" | "repo" | "local" | "override";

export interface Source {
  layer: Layer;
  path?: string;
}

export interface EffectiveConfig {
  config: DittoConfig;
  endpoints: Record<string, EndpointDecl>;
  /** `.ditto/workflows/*.toml` by slug. Deliberately outside digest(). */
  workflows: Record<string, WorkflowDecl>;
  /** `[memory]` defaults and hooks from `.ditto/config.toml` / `.ditto/local.toml`. Deliberately outside digest(). */
  memory?: MemoryConfig;
  misePath: string;
  sources: Record<string, Source>;
  layers: Layer[];
  warnings: string[];
}

/** The record teleport embeds in a manifest as repos[].dittoConfig. */
export interface DittoConfigSummary {
  version: number;
  digest: string;
  misePath?: string;
  layers?: Layer[];
}

export function defaults(): DittoConfig {
  return {
    version: DITTO_CONFIG_VERSION,
    repository: {},
    teleport: { harness: { kind: "auto", session: "latest" }, offload: { unpushed: "refuse" } },
    environment: {},
    tasks: {},
    policy: { repair: { maxAttempts: 3, installOnly: true } },
  };
}
