/**
 * Router profiles: a `.ditto/endpoints/<name>.toml` declares a Ditto Router
 * endpoint in version control, and `heyditto repo apply` makes the caller's
 * account match it.
 *
 * A profile is materialised per owner, not shared by id. `owner = "@omniaura"`
 * applies it to that organization's endpoint (the caller must be able to manage
 * it there); `owner = "personal"` (the default) applies it to the caller's own
 * endpoint, so anyone who clones the repository gets the same Router setup in
 * their own account, billed to them. The endpoint is found by slug within that
 * owner; there is no id in the file, because ids differ per account.
 *
 * Only keys the file names are written. Settings it leaves out keep whatever
 * the endpoint has, so a profile can pin the prompt and the model without
 * owning the tool list a person curated in the console.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  type EndpointInput,
  type InferenceEndpoint,
  type OpenRouterProviderPrefs,
  type UpstreamPool,
  type UpstreamPoolLeg,
  apiFetch,
  createEndpoint,
  listCompanies,
  updateEndpoint,
} from "../api.js";
import { type ClaudeHooksConfig, ClaudeHooksError, parseClaudeHooks } from "../agents/claude-hooks.js";
import type { EndpointDecl } from "./types.js";
import { resolveDittoFile } from "./paths.js";

/** `[settings]` keys a profile may set, mapped to the PATCH body field. */
const SETTING_FIELDS: Record<string, keyof EndpointInput | "codeMode" | "subagentRoutes" | "tools" | "autoApproveTools" | "requiredConnections" | "toolApprovalMode" | "speculativeCompaction"> = {
  system_prompt: "systemPrompt",
  model_mode: "modelMode",
  routing_mode: "routingMode",
  billing_mode: "billingMode",
  provider_key_ids: "providerKeyIds",
  stream_granularity: "streamGranularity",
  context_compaction: "contextCompaction",
  result_compression: "resultCompression",
  speculative_compaction: "speculativeCompaction",
  tool_compression: "toolCompression",
  code_mode: "codeMode",
  precompact_at_tokens: "precompactAtTokens",
  max_tool_rounds: "maxToolRounds",
  memory_depth: "memoryDepth",
  recall: "recallEnabled",
  record: "recordEnabled",
  record_trace: "recordTrace",
  record_attachments: "recordAttachments",
  trace_retention_days: "traceRetentionDays",
  batch: "batchEnabled",
  batch_max_requests: "batchMaxRequests",
  tools: "tools",
  tool_approval_mode: "toolApprovalMode",
  auto_approve_tools: "autoApproveTools",
  tool_deny: "toolDeny",
  client_approvals: "clientApprovals",
  required_connections: "requiredConnections",
  kind_routes: "kindRoutes",
  model_routes: "modelRoutes",
  subagent_routes: "subagentRoutes",
  aliases: "aliases",
};

/** Harness prompt settings: stored in providerOptions, text read from a checked-in file. */
const HARNESSES = ["claude", "codex"] as const;
type Harness = (typeof HARNESSES)[number];

export interface HarnessPromptDecl {
  /** Path of the prompt text, relative to the profile file. */
  file?: string;
  /** "replace" (default) swaps the harness's own prompt; "append" adds to it. */
  mode?: "replace" | "append";
  /** Track new harness baselines (only meaningful in append mode). */
  autoupdate?: boolean;
}

export interface ProfileOwner {
  kind: "personal" | "org";
  /** Organization slug without the @, for kind "org". */
  org?: string;
}

/** One planned write: what changes on which endpoint. */
export interface ApplyPlan {
  profile: string;
  slug: string;
  owner: ProfileOwner;
  companyId?: string;
  action: "create" | "update" | "unchanged";
  endpointId?: string;
  /** Field → [current, wanted]. Prompt text is summarised by length. */
  changes: Record<string, [unknown, unknown]>;
  body: Record<string, unknown>;
}

export class ProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileError";
  }
}

export function parseOwner(raw: unknown, profile: string): ProfileOwner {
  if (raw === undefined || raw === "personal") return { kind: "personal" };
  if (typeof raw === "string" && /^@[a-z0-9][a-z0-9-]{0,63}$/.test(raw)) return { kind: "org", org: raw.slice(1) };
  throw new ProfileError(`endpoints.${profile}.settings.owner must be "personal" or "@<org-slug>", got ${JSON.stringify(raw)}`);
}

/**
 * Builds the endpoint body a profile asks for, reading prompt files relative
 * to the profile's directory. Unknown setting keys fail rather than being
 * ignored: a typo in version-controlled config must not silently mean "keep".
 */
export async function profileBody(decl: EndpointDecl, profileDir: string): Promise<{ body: Record<string, unknown>; options: Record<string, unknown | null> }> {
  const settings = { ...(decl.settings ?? {}) } as Record<string, unknown>;
  delete settings.owner;
  const body: Record<string, unknown> = {};
  if (decl.model) body.model = decl.model;
  if (decl.description) body.name = decl.description;
  const options: Record<string, unknown | null> = {};
  const fallback = settings.failover;
  delete settings.failover;
  if (fallback !== undefined) {
    if (!fallback || typeof fallback !== "object" || Array.isArray(fallback)) throw new ProfileError("settings.failover must be a table");
    const f = fallback as Record<string, unknown>;
    const cap = f.max_cost_usd === undefined && f.enabled === false ? 0 : f.max_cost_usd;
    if (Object.keys(f).some(k => !["enabled", "model", "max_cost_usd"].includes(k)) || typeof f.enabled !== "boolean" || (f.model !== undefined && typeof f.model !== "string") || typeof cap !== "number" || !Number.isFinite(cap) || cap < 0 || cap > 1_000_000 || (f.enabled && cap < 0.000001)) throw new ProfileError("settings.failover needs enabled, optional model and a finite max_cost_usd (required and positive when enabled)");
    body.failover = { enabled: f.enabled, model: typeof f.model === "string" ? f.model.trim() : "", maxCostUsd: cap };
  }
  const rawPool = settings.upstream_pool;
  delete settings.upstream_pool;
  if (rawPool !== undefined) {
    body.upstreamPool = parseUpstreamPool(rawPool, decl.name);
  }
  if (settings.reasoning_effort !== undefined) {
    const v = settings.reasoning_effort;
    delete settings.reasoning_effort;
    if (typeof v !== "string" || !["none", "minimal", "low", "medium", "high", "xhigh"].includes(v.trim().toLowerCase())) {
      throw new ProfileError(`endpoints.${decl.name}.settings.reasoning_effort must be one of none, minimal, low, medium, high, xhigh`);
    }
    options.reasoning_effort = v.trim().toLowerCase();
  }
  for (const harness of HARNESSES) {
    const raw = settings[`${harness}_prompt`];
    delete settings[`${harness}_prompt`];
    if (raw === undefined) continue;
    const p = raw as HarnessPromptDecl;
    if (typeof p !== "object" || p === null || Array.isArray(p)) {
      throw new ProfileError(`endpoints.${decl.name}.settings.${harness}_prompt must be a table, e.g. { file = "${harness}.md" }`);
    }
    for (const k of Object.keys(p)) {
      if (!["file", "mode", "autoupdate"].includes(k)) throw new ProfileError(`endpoints.${decl.name}.settings.${harness}_prompt.${k}: unknown key (file, mode, autoupdate)`);
    }
    if (p.file !== undefined) {
      options[`${harness}_system_prompt`] = await readPromptFile(decl.name, harness, profileDir, p.file);
    }
    if (p.mode !== undefined) {
      if (p.mode !== "replace" && p.mode !== "append") throw new ProfileError(`endpoints.${decl.name}.settings.${harness}_prompt.mode must be replace or append`);
      options[`${harness}_prompt_mode`] = p.mode;
    }
    if (p.autoupdate !== undefined) {
      if (typeof p.autoupdate !== "boolean") throw new ProfileError(`endpoints.${decl.name}.settings.${harness}_prompt.autoupdate must be true or false`);
      options[`${harness}_prompt_autoupdate`] = p.autoupdate;
    }
  }
  // Router tool rounds written into Claude Code's own transcript as native
  // blocks, so a replay never depends on the gateway's memory (DITTO-1260).
  if (settings.claude_native_tool_blocks !== undefined) {
    const v = settings.claude_native_tool_blocks;
    delete settings.claude_native_tool_blocks;
    if (typeof v !== "boolean") throw new ProfileError(`endpoints.${decl.name}.settings.claude_native_tool_blocks must be true or false`);
    options.claude_native_tool_blocks = v;
  }
  // Which surface `heyditto <agent>` gives the endpoint's tools by default:
  // "mcp" attaches them as the agent's own MCP servers, "router" keeps them
  // on the router (DITTO-1497). --mcp / --no-mcp override it per launch.
  for (const key of TOOL_SURFACE_SETTINGS) {
    if (settings[key] === undefined) continue;
    const v = settings[key];
    delete settings[key];
    if (v !== "mcp" && v !== "router") throw new ProfileError(`endpoints.${decl.name}.settings.${key} must be "mcp" or "router"`);
    options[key] = v;
  }
  // Ditto's Claude Code hooks are repository policy, read from this file at
  // launch (repoDefaultProfile). Their paths mean nothing outside the
  // repository, so they are validated here and never written to the endpoint.
  if (settings.claude_hooks !== undefined) {
    hooksOf(decl);
    delete settings.claude_hooks;
  }
  for (const [key, choices] of Object.entries({ claude_inference: ["router", "native"], claude_remote_transport: ["cli", "channels"] })) {
    const value = settings[key];
    delete settings[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !choices.includes(value)) throw new ProfileError(`endpoints.${decl.name}.settings.${key} must be ${choices.join(" or ")}`);
    options[key] = value;
  }
  for (const [key, value] of Object.entries(settings)) {
    const field = SETTING_FIELDS[key];
    if (!field) {
      throw new ProfileError(
        `endpoints.${decl.name}.settings.${key}: unknown setting. Known: owner, failover, upstream_pool, reasoning_effort, claude_prompt, codex_prompt, claude_native_tool_blocks, ${TOOL_SURFACE_SETTINGS.join(", ")}, claude_inference, claude_remote_transport, claude_hooks, ${Object.keys(SETTING_FIELDS).join(", ")}`,
      );
    }
    body[field] = field === "toolDeny" ? denyRules(decl.name, value) : value;
  }
  return { body, options };
}

const POOL_KEYS = new Set(["enabled", "key_strategy", "fallback_to_ditto", "legs"]);
const LEG_KEYS = new Set([
  "id",
  "provider",
  "billing",
  "weight",
  "tier",
  "fallback_only",
  "key_strategy",
  "key_ids",
  "key_labels",
  "model",
  "models",
  "requests_per_minute",
  "concurrency",
  "overflow",
  "batch_wait_seconds",
  "openrouter_provider",
]);
const OR_PROVIDER_KEYS = new Set(["order", "ignore", "sort", "allow_fallbacks"]);

function isStringList(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim().length > 0);
}

function parseUpstreamPool(raw: unknown, profile: string): UpstreamPool {
  const prefix = `endpoints.${profile}.settings.upstream_pool`;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ProfileError(`${prefix} must be a table`);
  }
  const t = raw as Record<string, unknown>;
  for (const k of Object.keys(t)) {
    if (!POOL_KEYS.has(k)) throw new ProfileError(`${prefix}.${k}: unknown key`);
  }
  if (typeof t.enabled !== "boolean") {
    throw new ProfileError(`${prefix}.enabled must be true or false`);
  }
  const pool: UpstreamPool = { enabled: t.enabled };
  if (t.key_strategy !== undefined) {
    if (t.key_strategy !== "drain" && t.key_strategy !== "weighted") {
      throw new ProfileError(`${prefix}.key_strategy must be "drain" or "weighted"`);
    }
    pool.keyStrategy = t.key_strategy;
  }
  if (t.fallback_to_ditto !== undefined) {
    if (typeof t.fallback_to_ditto !== "boolean") {
      throw new ProfileError(`${prefix}.fallback_to_ditto must be true or false`);
    }
    pool.fallbackToDitto = t.fallback_to_ditto;
  }
  if (t.legs !== undefined) {
    if (!Array.isArray(t.legs)) throw new ProfileError(`${prefix}.legs must be an array of tables`);
    pool.legs = t.legs.map((rawLeg, i) => parseUpstreamPoolLeg(rawLeg, `${prefix}.legs[${i}]`));
  }
  if (pool.enabled) {
    const legs = pool.legs ?? [];
    if (legs.length === 0) throw new ProfileError(`${prefix}: enabled pool requires at least one leg`);
    if (!legs.some((l) => !l.fallbackOnly && l.weight > 0)) {
      throw new ProfileError(`${prefix}: enabled pool requires at least one primary (non-fallback_only) leg with positive weight`);
    }
  }
  return pool;
}

function parseUpstreamPoolLeg(raw: unknown, prefix: string): UpstreamPoolLeg {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ProfileError(`${prefix} must be a table`);
  }
  const t = raw as Record<string, unknown>;
  for (const k of Object.keys(t)) {
    if (!LEG_KEYS.has(k)) throw new ProfileError(`${prefix}.${k}: unknown key`);
  }
  if (typeof t.provider !== "string" || !t.provider.trim()) {
    throw new ProfileError(`${prefix}.provider must be a non-empty string`);
  }
  const fallbackOnly = t.fallback_only === true;
  if (t.fallback_only !== undefined && typeof t.fallback_only !== "boolean") {
    throw new ProfileError(`${prefix}.fallback_only must be true or false`);
  }
  const weight = t.weight === undefined && fallbackOnly ? 0 : t.weight;
  if (typeof weight !== "number" || !Number.isInteger(weight) || weight < 0 || (!fallbackOnly && weight < 1)) {
    throw new ProfileError(`${prefix}.weight must be a positive integer (or 0 when fallback_only = true)`);
  }
  const leg: UpstreamPoolLeg = { provider: t.provider.trim().toLowerCase(), weight };
  if (t.id !== undefined) {
    if (typeof t.id !== "string" || !t.id.trim()) throw new ProfileError(`${prefix}.id must be a non-empty string`);
    leg.id = t.id.trim();
  }
  if (t.billing !== undefined) {
    if (t.billing !== "byok" && t.billing !== "ditto") throw new ProfileError(`${prefix}.billing must be "byok" or "ditto"`);
    leg.billing = t.billing;
  }
  if (t.tier !== undefined) {
    if (typeof t.tier !== "number" || !Number.isInteger(t.tier) || t.tier < 0 || t.tier > 100) {
      throw new ProfileError(`${prefix}.tier must be an integer between 0 and 100`);
    }
    leg.tier = t.tier;
  }
  if (fallbackOnly) leg.fallbackOnly = true;
  if (t.key_strategy !== undefined) {
    if (t.key_strategy !== "drain" && t.key_strategy !== "weighted") {
      throw new ProfileError(`${prefix}.key_strategy must be "drain" or "weighted"`);
    }
    leg.keyStrategy = t.key_strategy;
  }
  if (t.key_ids !== undefined) {
    if (!isStringList(t.key_ids)) throw new ProfileError(`${prefix}.key_ids must be a list of non-empty strings`);
    leg.keyIds = t.key_ids.map((s) => s.trim());
  }
  if (t.key_labels !== undefined) {
    if (!isStringList(t.key_labels)) throw new ProfileError(`${prefix}.key_labels must be a list of non-empty strings`);
    leg.keyLabels = t.key_labels.map((s) => s.trim());
  }
  if (t.model !== undefined) {
    if (typeof t.model !== "string" || !t.model.trim()) throw new ProfileError(`${prefix}.model must be a non-empty string`);
    leg.model = t.model.trim();
  }
  if (t.models !== undefined) {
    if (!t.models || typeof t.models !== "object" || Array.isArray(t.models)) {
      throw new ProfileError(`${prefix}.models must be a table of model overrides`);
    }
    const models: Record<string, string> = {};
    for (const [mk, mv] of Object.entries(t.models as Record<string, unknown>)) {
      if (typeof mv !== "string" || !mv.trim()) throw new ProfileError(`${prefix}.models.${mk} must be a non-empty string`);
      models[mk.trim()] = mv.trim();
    }
    leg.models = models;
  }
  if (t.requests_per_minute !== undefined) {
    if (typeof t.requests_per_minute !== "number" || !Number.isInteger(t.requests_per_minute) || t.requests_per_minute < 1 || t.requests_per_minute > 100_000) {
      throw new ProfileError(`${prefix}.requests_per_minute must be an integer between 1 and 100000`);
    }
    leg.requestsPerMinute = t.requests_per_minute;
  }
  if (t.concurrency !== undefined) {
    if (!t.concurrency || typeof t.concurrency !== "object" || Array.isArray(t.concurrency)) {
      throw new ProfileError(`${prefix}.concurrency must be a table { initial, ceiling }`);
    }
    const c = t.concurrency as Record<string, unknown>;
    for (const ck of Object.keys(c)) {
      if (ck !== "initial" && ck !== "ceiling") throw new ProfileError(`${prefix}.concurrency.${ck}: unknown key`);
    }
    if (typeof c.initial !== "number" || !Number.isInteger(c.initial) || c.initial < 1 || c.initial > 2048 ||
        typeof c.ceiling !== "number" || !Number.isInteger(c.ceiling) || c.ceiling < 1 || c.ceiling > 2048 ||
        c.initial > c.ceiling) {
      throw new ProfileError(`${prefix}.concurrency requires integer initial and ceiling in 1..2048 with initial <= ceiling`);
    }
    leg.concurrency = { initial: c.initial, ceiling: c.ceiling };
  }
  if (t.overflow !== undefined) {
    if (typeof t.overflow !== "boolean") throw new ProfileError(`${prefix}.overflow must be true or false`);
    if (t.overflow) leg.overflow = true;
  }
  if (t.batch_wait_seconds !== undefined) {
    if (typeof t.batch_wait_seconds !== "number" || !Number.isInteger(t.batch_wait_seconds) || t.batch_wait_seconds < 30 || t.batch_wait_seconds > 300) {
      throw new ProfileError(`${prefix}.batch_wait_seconds must be an integer between 30 and 300`);
    }
    leg.batchWaitSeconds = t.batch_wait_seconds;
  }
  if (t.openrouter_provider !== undefined) {
    if (!t.openrouter_provider || typeof t.openrouter_provider !== "object" || Array.isArray(t.openrouter_provider)) {
      throw new ProfileError(`${prefix}.openrouter_provider must be a table`);
    }
    const orp = t.openrouter_provider as Record<string, unknown>;
    for (const ok of Object.keys(orp)) {
      if (!OR_PROVIDER_KEYS.has(ok)) throw new ProfileError(`${prefix}.openrouter_provider.${ok}: unknown key`);
    }
    const prefs: OpenRouterProviderPrefs = {};
    if (orp.order !== undefined) {
      if (!isStringList(orp.order)) throw new ProfileError(`${prefix}.openrouter_provider.order must be a list of non-empty strings`);
      prefs.order = orp.order.map((s) => s.trim());
    }
    if (orp.ignore !== undefined) {
      if (!isStringList(orp.ignore)) throw new ProfileError(`${prefix}.openrouter_provider.ignore must be a list of non-empty strings`);
      prefs.ignore = orp.ignore.map((s) => s.trim());
    }
    if (orp.sort !== undefined) {
      if (typeof orp.sort !== "string" || !orp.sort.trim()) throw new ProfileError(`${prefix}.openrouter_provider.sort must be a non-empty string`);
      prefs.sort = orp.sort.trim();
    }
    if (orp.allow_fallbacks !== undefined) {
      if (typeof orp.allow_fallbacks !== "boolean") throw new ProfileError(`${prefix}.openrouter_provider.allow_fallbacks must be true or false`);
      prefs.allowFallbacks = orp.allow_fallbacks;
    }
    leg.openRouterProvider = prefs;
  }
  return leg;
}

/**
 * Deny rules in the form the server stores them (toolgate.NormalizeDenyRules:
 * trimmed, lower-case, without the mcp__ditto__ prefix, deduplicated), so a
 * profile written either way reads back unchanged instead of re-patching on
 * every apply. The server still validates each rule.
 */
function denyRules(profile: string, value: unknown): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new ProfileError(`endpoints.${profile}.settings.tool_deny must be a list of strings, e.g. ["gmail__send_*", "class:gated"]`);
  }
  const rules = value.map((v: string) => v.trim().toLowerCase().replace(/^mcp__ditto__/, ""));
  return [...new Set(rules)];
}

/**
 * Reads a prompt file that must live inside the repository's `.ditto/`. The
 * check runs on the RESOLVED path: a symlink checked in under `.ditto/` that
 * points at ~/.ssh or a credentials file would otherwise pass a lexical check
 * and send that file's contents to the endpoint as its system prompt.
 */
async function readPromptFile(profile: string, harness: string, profileDir: string, rel: string): Promise<string> {
  const field = `endpoints.${profile}.settings.${harness}_prompt.file`;
  const r = await resolveDittoFile(path.resolve(profileDir, ".."), profileDir, rel);
  if ("problem" in r) {
    switch (r.problem.kind) {
      case "ditto-escapes-repo":
        throw new ProfileError(`${field}: .ditto/ must be a directory inside the repository, not a link out of it`);
      case "unreadable":
        throw new ProfileError(`endpoints.${profile}: cannot read ${harness} prompt ${rel}: ${r.problem.message}`);
      case "escapes-ditto":
        throw new ProfileError(`${field} must stay inside .ditto/ (symlinks included): ${rel}`);
      case "not-a-file":
        throw new ProfileError(`${field} is not a regular file: ${rel}`);
    }
  }
  return readFile(r.file, "utf8");
}

function summarise(field: string, v: unknown): unknown {
  if (typeof v === "string" && (field.endsWith("_system_prompt") || field === "systemPrompt") && v.length > 80) return `<${v.length} chars>`;
  return v;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(normalise(a)) === JSON.stringify(normalise(b));
}

function normalise(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(normalise);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([, val]) => val !== undefined)
        .sort(([x], [y]) => x.localeCompare(y))
        .map(([k, val]) => [k, normalise(val)]),
    );
  }
  return v ?? null;
}

/** Endpoints owned by exactly this owner: an org's catalog, or the caller's personal (no company) ones. */
async function ownerEndpoints(companyId: string | undefined): Promise<InferenceEndpoint[]> {
  const query = companyId ? `?company=${encodeURIComponent(companyId)}` : "";
  const res = await apiFetch<{ endpoints?: InferenceEndpoint[] }>(`/api/v5/inference/endpoints${query}`);
  const all = res.endpoints ?? [];
  return companyId ? all.filter((e) => e.companyId === companyId) : all.filter((e) => !e.companyId);
}

/** Resolves where a profile lives and what writing it would change, without writing. */
export async function planProfile(decl: EndpointDecl, profileDir: string): Promise<ApplyPlan> {
  const owner = parseOwner((decl.settings as Record<string, unknown> | undefined)?.owner, decl.name);
  const slug = decl.slug ?? decl.name;
  let companyId: string | undefined;
  if (owner.kind === "org") {
    const org = (await listCompanies()).find((c) => c.slug === owner.org || c.id === owner.org);
    if (!org) throw new ProfileError(`profile ${decl.name} requires organization @${owner.org}, and you are not a member of it`);
    companyId = org.id;
  }
  const { body, options } = await profileBody(decl, profileDir);
  const current = (await ownerEndpoints(companyId)).find((e) => e.slug === slug);
  const plan: ApplyPlan = { profile: decl.name, slug, owner, companyId, action: "unchanged", endpointId: current?.id, changes: {}, body: {} };
  if (!current) {
    plan.action = "create";
    const merged: Record<string, unknown | null> = { ...options };
    for (const [k, v] of Object.entries(merged)) if (v === null) delete merged[k];
    plan.body = { slug, name: decl.description ?? slug, ...body, ...(Object.keys(merged).length ? { providerOptions: merged } : {}), ...(companyId ? { companyId } : {}) };
    for (const [k, v] of Object.entries(plan.body)) plan.changes[k] = [undefined, summarise(k, v)];
    return plan;
  }
  if (body.failover) {
    const declared = (decl.settings as Record<string, unknown>).failover as Record<string, unknown>;
    const wanted = body.failover as Record<string, unknown>;
    // The API merges omitted fields under its row lock. Never replay a GET
    // snapshot: another editor may have changed it before this plan applies.
    if (declared.model === undefined) delete wanted.model;
    if (declared.max_cost_usd === undefined) delete wanted.maxCostUsd;
  }
  const cur = current as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(body)) {
    const matches = k === "failover"
      ? Object.entries(v as Record<string, unknown>).every(([field, value]) => same((current.failover as unknown as Record<string, unknown> | undefined)?.[field], value))
      : same(cur[k], v);
    if (!matches) {
      plan.body[k] = v;
      plan.changes[k] = [summarise(k, cur[k]), summarise(k, v)];
    }
  }
  const curOptions = (current.providerOptions ?? {}) as Record<string, unknown>;
  const nextOptions: Record<string, unknown> = { ...curOptions };
  let optionsChanged = false;
  for (const [k, v] of Object.entries(options)) {
    if (same(curOptions[k], v)) continue;
    optionsChanged = true;
    plan.changes[`providerOptions.${k}`] = [summarise(k, curOptions[k]), summarise(k, v)];
    if (v === null) delete nextOptions[k];
    else nextOptions[k] = v;
  }
  if (optionsChanged) plan.body.providerOptions = nextOptions;
  plan.action = Object.keys(plan.body).length ? "update" : "unchanged";
  return plan;
}

/** Performs a plan. Returns the endpoint as the server now has it. */
export async function applyPlan(plan: ApplyPlan): Promise<InferenceEndpoint | undefined> {
  if (plan.action === "unchanged") return undefined;
  if (plan.action === "create") return createEndpoint(plan.body as EndpointInput);
  return updateEndpoint(plan.endpointId as string, plan.body as EndpointInput);
}

export function isHarness(v: string): v is Harness {
  return (HARNESSES as readonly string[]).includes(v);
}

/** Where a launch's repository profile comes from, for the log line and errors. */
export interface RepoProfile {
  /** The profile name from .ditto/endpoints/, or the raw slug when default_endpoint names none. */
  name: string;
  slug: string;
  owner: ProfileOwner;
  repoDir: string;
  launchDefaults?: Record<string, unknown>;
  /** Ditto's Claude Code hooks this profile asks for (claude-hooks.ts). */
  hooks?: ClaudeHooksConfig;
  /** The profile file, for messages: ".ditto/endpoints/dev.toml". */
  file?: string;
}

/**
 * The profile a launch should use when no --endpoint was passed: the nearest
 * enclosing repository's `repository.default_endpoint`. Returns undefined when
 * there is no .ditto/config.toml or it names no default, so a launch outside a
 * configured repository behaves exactly as before.
 */
export async function repoDefaultProfile(startDir: string): Promise<RepoProfile | undefined> {
  const { loadDittoConfig, DittoConfigNotFound } = await import("./load.js");
  let dir = path.resolve(startDir);
  for (;;) {
    try {
      const eff = await loadDittoConfig(dir);
      const wanted = eff.config.repository.defaultEndpoint;
      if (!wanted) return undefined;
      const decl = eff.endpoints[wanted];
      if (!decl) return { name: wanted, slug: wanted, owner: { kind: "personal" }, repoDir: dir };
      const file = eff.sources[`endpoints.${decl.name}`]?.path;
      return {
        name: decl.name, slug: decl.slug ?? decl.name, owner: parseOwner((decl.settings as Record<string, unknown> | undefined)?.owner, decl.name), repoDir: dir, launchDefaults: claudeLaunchDefaults(decl),
        hooks: hooksOf(decl), file: file ? path.relative(dir, file) : undefined,
      };
    } catch (e) {
      if (!(e instanceof DittoConfigNotFound)) throw e;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** Picks the endpoint a repository profile names, scoped to its owner. */
export async function findProfileEndpoint(profile: RepoProfile, endpoints: InferenceEndpoint[]): Promise<InferenceEndpoint | undefined> {
  if (profile.owner.kind === "personal") return endpoints.find((e) => e.slug === profile.slug && !e.companyId);
  const org = (await listCompanies()).find((c) => c.slug === profile.owner.org || c.id === profile.owner.org);
  if (!org) throw new ProfileError(`this repository's profile ${profile.name} requires organization @${profile.owner.org}, and you are not a member of it. Pass --endpoint to use another.`);
  return endpoints.find((e) => e.slug === profile.slug && e.companyId === org.id);
}

/** `settings.claude_hooks`, validated; a bad value is a ProfileError like any other setting. */
/** Per-agent default tool surface, one setting per agent with native MCP. */
const TOOL_SURFACE_SETTINGS = ["claude_tool_surface", "codex_tool_surface", "grok_tool_surface"];

function hooksOf(decl: EndpointDecl): ClaudeHooksConfig | undefined {
  try {
    return parseClaudeHooks((decl.settings as Record<string, unknown> | undefined)?.claude_hooks, `endpoints.${decl.name}.settings`);
  } catch (e) {
    if (e instanceof ClaudeHooksError) throw new ProfileError(e.message);
    throw e;
  }
}

/** Read only launch settings; launching must not require reading prompt files or applying the profile. */
function claudeLaunchDefaults(decl: EndpointDecl): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, choices] of Object.entries({ claude_inference: ["router", "native"], claude_remote_transport: ["cli", "channels"], ...Object.fromEntries(TOOL_SURFACE_SETTINGS.map((k) => [k, ["router", "mcp"]])) })) {
    const value = (decl.settings as Record<string, unknown> | undefined)?.[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !choices.includes(value)) throw new ProfileError(`endpoints.${decl.name}.settings.${key} must be ${choices.join(" or ")}`);
    out[key] = value;
  }
  return out;
}
