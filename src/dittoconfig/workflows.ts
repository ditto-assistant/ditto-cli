/**
 * Workflows as code (DITTO-3404): a `.ditto/workflows/<slug>.toml` declares a
 * Ditto workflow (a recipe plus its schedule) in version control, and
 * `heyditto repo apply` upserts it through the `apply_workflow` MCP tool.
 *
 * The file is read here, validated as strictly as an endpoint profile (unknown
 * keys fail, `goal_file` must resolve inside `.ditto/`), and mapped 1:1 onto
 * the tool's snake_case arguments. Workflows are deliberately NOT part of the
 * `.ditto` config digest: that digest is mirrored by the Go package and
 * describes the environment a teleport restores, not server-side state.
 */
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { DittoConfigError, checkSecretLiterals } from "./load.js";
import { resolveDittoFile } from "./paths.js";
import { billingConfig } from "./workflow-billing.js";
import { compileTsStepScript } from "./workflow-script.js";
import {
  DITTO_DIR, type Source, WORKFLOWS_DIR, type WorkflowConditionDecl, type WorkflowDecl, type WorkflowEdgeDecl, type WorkflowStepDecl,
} from "./types.js";

export const WORKFLOW_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const WORKFLOW_STEP_KEY_RE = /^[a-z0-9_-]{1,40}$/;
export const WORKFLOW_KINDS = ["agentic", "script", "decision"] as const;
export const WORKFLOW_EDGE_KINDS = ["seq", "branch", "parallel", "loop_back"] as const;
export const CONDITION_OPS = ["exists", "not_exists", "truthy", "falsy", "equals", "not_equals", "contains", "not_contains", "gt", "lt"] as const;
const OPS_WITHOUT_VALUE = new Set(["exists", "not_exists", "truthy", "falsy"]);
const MAX_STEPS = 20;
const MAX_GOAL_BYTES = 32 * 1024;

const WORKFLOW_KEYS = new Set(["managed", "name", "slug", "description", "space", "enabled", "schedule", "steps", "edges", "billing"]);
const SCHEDULE_KEYS = new Set(["cron", "timezone", "manual", "event", "memory_hooks"]);
/** Memory events a workflow can run on (`[schedule] memory_hooks`), in the server's order. */
export const MEMORY_HOOK_EVENTS = ["before_save", "after_save", "before_update", "after_update", "before_search", "after_search"] as const;
/** The longest a before_* hook may take: someone is waiting for it. */
const MAX_INLINE_HOOK_SECONDS = 10;
const STEP_KEYS = new Set([
  "key", "name", "kind", "goal", "goal_file", "script", "script_file", "model", "allowed_tools", "auto_approve_tools",
  "output_schema", "condition", "timeout_seconds", "max_tool_calls", "max_turns", "budget_millicents",
]);
const CONDITION_KEYS = new Set(["key", "op", "value", "otherwise"]);
const EDGE_KEYS = new Set(["from", "to", "kind", "guard", "max_iterations"]);
const STEP_INT_KEYS = ["timeout_seconds", "max_tool_calls", "max_turns", "budget_millicents"] as const;

/**
 * Credential shapes that must never sit in a checked-in goal or script.
 * checkSecretLiterals covers credential-named keys; workflow text is free
 * prose, so it is also scanned for well-known token formats.
 */
const SECRET_VALUE_RE =
  /(sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|ditto_[a-z]+_[A-Za-z0-9]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;

type Table = Record<string, unknown>;

function isTable(v: unknown): v is Table {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

/** Loads every `.ditto/workflows/*.toml` in name order, keyed by slug. */
export async function loadWorkflows(repoDir: string, sources: Record<string, Source>): Promise<Record<string, WorkflowDecl>> {
  const dittoDir = path.join(repoDir, DITTO_DIR);
  const dir = path.join(dittoDir, WORKFLOWS_DIR);
  let entries: string[];
  try {
    entries = (await readdir(dir)).filter((n) => n.endsWith(".toml")).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  const out: Record<string, WorkflowDecl> = {};
  for (const name of entries) {
    const file = path.join(dir, name);
    const decl = await parseWorkflowFile(file, dittoDir);
    if (out[decl.slug]) throw new DittoConfigError(`duplicate workflow slug ${decl.slug}`, file, "slug");
    out[decl.slug] = decl;
    sources[`workflows.${decl.slug}`] = { layer: "repo", path: file };
  }
  return out;
}

/**
 * Parses and validates one workflow file. `dittoDir` is the `.ditto/`
 * directory `goal_file` paths resolve against; without one (a file applied
 * from outside any `.ditto/`), `goal_file` is refused.
 */
export async function parseWorkflowFile(file: string, dittoDir: string | undefined): Promise<WorkflowDecl> {
  let doc: Table;
  try {
    doc = parseToml(await readFile(file, "utf8")) as Table;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code) throw new DittoConfigError(`cannot read: ${(err as Error).message}`, file);
    throw new DittoConfigError(`invalid TOML: ${(err as Error).message}`, file);
  }
  const fail = (field: string, msg: string): never => {
    throw new DittoConfigError(msg, file, field);
  };
  for (const k of Object.keys(doc)) {
    if (!WORKFLOW_KEYS.has(k)) fail(k, `unknown key (known: ${[...WORKFLOW_KEYS].join(", ")})`);
  }
  const decl = doc as unknown as WorkflowDecl;
  if (decl.managed !== undefined && typeof decl.managed !== "boolean") fail("managed", "must be true or false");
  if (decl.slug === undefined) decl.slug = path.basename(file).replace(/\.toml$/, "");
  if (typeof decl.slug !== "string" || !WORKFLOW_SLUG_RE.test(decl.slug)) {
    fail("slug", `must match ${WORKFLOW_SLUG_RE.source} (lowercase letters, digits and -, max 63 chars); set slug = "..." when the file name is not one`);
  }
  if (typeof decl.name !== "string" || !decl.name.trim() || [...decl.name].length > 120) fail("name", "required, 1-120 characters");
  if (decl.description !== undefined && typeof decl.description !== "string") fail("description", "must be a string");
  if (decl.space !== undefined && (typeof decl.space !== "string" || !decl.space.trim())) fail("space", "must be a space alias or id, e.g. \"acme/research\"; omit it for personal");
  if (decl.enabled !== undefined && typeof decl.enabled !== "boolean") fail("enabled", "must be true or false");

  if (decl.schedule !== undefined) {
    const s = decl.schedule as unknown;
    if (!isTable(s)) fail("schedule", "must be a table: [schedule] cron = \"0 * * * *\"");
    const sched = s as Table;
    for (const k of Object.keys(sched)) {
      if (!SCHEDULE_KEYS.has(k)) fail(`schedule.${k}`, `unknown key (known: ${[...SCHEDULE_KEYS].join(", ")})`);
    }
    if (sched.manual !== undefined && sched.manual !== true) fail("schedule.manual", "may only be true; omit [schedule] for a manual workflow");
    if (sched.event !== undefined && sched.event !== true) fail("schedule.event", "may only be true; omit it for a cron schedule");
    if (sched.manual === true && sched.event === true) fail("schedule", "set manual = true or event = true, not both");
    if (sched.memory_hooks !== undefined) {
      const events = sched.memory_hooks;
      if (!Array.isArray(events) || events.length === 0) fail("schedule.memory_hooks", `must list at least one of ${MEMORY_HOOK_EVENTS.join(", ")}`);
      for (const e of events as unknown[]) {
        if (!(MEMORY_HOOK_EVENTS as readonly unknown[]).includes(e)) fail("schedule.memory_hooks", `${JSON.stringify(e)} is not a memory event (known: ${MEMORY_HOOK_EVENTS.join(", ")})`);
      }
      if (["manual", "event", "cron", "timezone"].some((k) => sched[k] !== undefined)) fail("schedule", "memory_hooks takes no manual, event, cron or timezone");
    } else if (sched.manual === true || sched.event === true) {
      if (sched.cron !== undefined || sched.timezone !== undefined) fail("schedule", `${sched.manual === true ? "manual" : "event"} = true takes no cron or timezone`);
    } else {
      if (typeof sched.cron !== "string" || !sched.cron.trim()) fail("schedule.cron", "required: a cron expression such as \"0 * * * *\" (omit [schedule] for a manual-only workflow)");
      if ((sched.cron as string).trim().split(/\s+/).length < 5) fail("schedule.cron", `must have at least 5 fields: ${JSON.stringify(sched.cron)}`);
      if (sched.timezone !== undefined && (typeof sched.timezone !== "string" || !sched.timezone.trim())) fail("schedule.timezone", "must be an IANA time zone such as \"UTC\"");
    }
  }

  if (!Array.isArray(decl.steps) || decl.steps.length === 0) fail("steps", "at least one [[steps]] entry is required");
  if (decl.steps.length > MAX_STEPS) fail("steps", `at most ${MAX_STEPS} steps`);
  const keys = new Set<string>();
  for (let i = 0; i < decl.steps.length; i++) {
    const raw = decl.steps[i] as unknown;
    const at = `steps[${i}]`;
    if (!isTable(raw)) fail(at, "must be a table");
    const step = raw as unknown as WorkflowStepDecl;
    for (const k of Object.keys(step)) {
      if (!STEP_KEYS.has(k)) fail(`${at}.${k}`, `unknown key (known: ${[...STEP_KEYS].join(", ")})`);
    }
    if (typeof step.key !== "string" || !WORKFLOW_STEP_KEY_RE.test(step.key)) fail(`${at}.key`, `required, must match ${WORKFLOW_STEP_KEY_RE.source}`);
    if (keys.has(step.key)) fail(`${at}.key`, `duplicate step key ${step.key}`);
    keys.add(step.key);
    const sf = `steps[${step.key}]`;
    if (typeof step.name !== "string" || !step.name.trim()) fail(`${sf}.name`, "required");
    const kind = step.kind ?? "agentic";
    if (!(WORKFLOW_KINDS as readonly string[]).includes(kind)) fail(`${sf}.kind`, "must be agentic, script or decision");
    if (kind === "agentic" || kind === "decision") {
      if ((step.goal === undefined) === (step.goal_file === undefined)) fail(sf, "set exactly one of goal or goal_file");
      if (step.script !== undefined) fail(`${sf}.script`, "only for kind = \"script\"");
      if (step.script_file !== undefined) fail(`${sf}.script_file`, "only for kind = \"script\"");
      if (step.goal !== undefined && (typeof step.goal !== "string" || !step.goal.trim())) fail(`${sf}.goal`, "must be non-empty text");
      if (step.goal_file !== undefined && (typeof step.goal_file !== "string" || !step.goal_file)) fail(`${sf}.goal_file`, "must be a path relative to .ditto/");
      const goal = step.goal ?? (await readGoalFile(file, dittoDir, sf, step.goal_file as string));
      if (Buffer.byteLength(goal, "utf8") > MAX_GOAL_BYTES) fail(`${sf}.goal${step.goal === undefined ? "_file" : ""}`, `goal is ${Buffer.byteLength(goal, "utf8")} bytes; the limit is ${MAX_GOAL_BYTES}`);
      checkSecretText(file, `${sf}.${step.goal === undefined ? "goal_file" : "goal"}`, goal);
    } else {
      if (step.goal !== undefined || step.goal_file !== undefined) fail(sf, "a script step takes script or script_file, not goal or goal_file");
      if (step.script !== undefined && step.script_file !== undefined) fail(sf, "set exactly one of script or script_file");
      if (step.script_file !== undefined) {
        if (typeof step.script_file !== "string" || !step.script_file) fail(`${sf}.script_file`, "must be a path relative to .ditto/");
        // Read and compiled here so validate catches a bad file; the apply args
        // read it again, and readScriptFile scans every read for credentials.
        await readScriptFile(file, dittoDir, sf, step.script_file as string);
      } else {
        if (typeof step.script !== "string" || !step.script.trim()) fail(`${sf}.script`, "required for kind = \"script\" (or script_file)");
        checkSecretText(file, `${sf}.script`, step.script as string);
      }
    }
    if (step.model !== undefined && (typeof step.model !== "string" || !step.model.trim())) fail(`${sf}.model`, "must be a model id");
    for (const list of ["allowed_tools", "auto_approve_tools"] as const) {
      const v = step[list];
      if (v !== undefined && (!Array.isArray(v) || v.some((t) => typeof t !== "string" || !t.trim()))) fail(`${sf}.${list}`, "must be a list of tool names");
    }
    const extra = (step.auto_approve_tools ?? []).filter((t) => !(step.allowed_tools ?? []).includes(t));
    if (extra.length) fail(`${sf}.auto_approve_tools`, `must be a subset of allowed_tools; not allowed: ${extra.join(", ")}`);
    if (kind === "decision") {
      checkDecisionStep(step, sf, fail);
    } else if (step.output_schema !== undefined) {
      fail(`${sf}.output_schema`, "only for kind = \"decision\"");
    }
    if (step.condition !== undefined) checkCondition(step.condition, `${sf}.condition`, fail);
    for (const k of STEP_INT_KEYS) {
      const v = step[k];
      if (v !== undefined && (typeof v !== "number" || !Number.isInteger(v) || v < 0)) fail(`${sf}.${k}`, "must be a non-negative integer");
    }
  }
  if (decl.billing !== undefined) {
    if (!decl.steps.some(s => s.kind === "script" && s.allowed_tools?.includes("execute_budgeted_agent_job"))) fail("billing", "requires a script allowing execute_budgeted_agent_job");
    await resolveBilling(decl, file, dittoDir);
  }
  if (decl.edges !== undefined) checkEdges(decl, fail);
  // A before_* hook runs while the caller waits: one short script that only reads.
  const inline = decl.schedule?.memory_hooks?.find((e) => e.startsWith("before_"));
  if (inline) {
    const [step] = decl.steps;
    if (decl.steps.length !== 1 || step.kind !== "script" || step.condition !== undefined) {
      fail("steps", `a ${inline} hook must be exactly one script step with no condition; put longer work in a separate after_* workflow`);
    }
    if (step.auto_approve_tools?.length) fail(`steps[${step.key}].auto_approve_tools`, `a ${inline} hook may only read; put actions in a separate after_* workflow`);
    if ((step.timeout_seconds ?? 0) > MAX_INLINE_HOOK_SECONDS) fail(`steps[${step.key}].timeout_seconds`, `a ${inline} hook may take at most ${MAX_INLINE_HOOK_SECONDS} seconds`);
  }
  if (decl.name) checkSecretText(file, "name", decl.name);
  if (decl.description) checkSecretText(file, "description", decl.description);
  // Credential-named keys anywhere in the file (a step's `key` is its id, and a
  // condition's `key` a context path: neither is a credential).
  try {
    checkSecretLiterals("workflow", { ...doc, steps: undefined, edges: undefined });
    decl.steps.forEach((s, i) => {
      const { key: _key, condition, ...rest } = s;
      checkSecretLiterals(`workflow.steps[${i}]`, rest as Table);
      if (condition) checkSecretLiterals(`workflow.steps[${i}].condition`, { ...condition, key: undefined } as Table);
    });
    (decl.edges ?? []).forEach((e, i) => {
      if (e.guard) checkSecretLiterals(`workflow.edges[${i}].guard`, { ...e.guard, key: undefined } as Table);
    });
  } catch (e) {
    if (e instanceof DittoConfigError) throw new DittoConfigError(e.message.replace(/^dittoconfig: /, ""), file);
    throw e;
  }
  return decl;
}

type Fail = (field: string, msg: string) => never;

/**
 * A decision step's own fields: its answer schema is an object naming at
 * least one field, and it has no tools (it makes one model call; an earlier
 * step fetches what it decides from).
 */
function checkDecisionStep(step: WorkflowStepDecl, sf: string, fail: Fail): void {
  const schema = step.output_schema as unknown;
  if (schema === undefined) {
    fail(`${sf}.output_schema`, `required for kind = "decision": a table naming the fields of its answer, read by its branches as ${step.key}.<field>`);
  }
  if (!isTable(schema)) fail(`${sf}.output_schema`, "must be a table (a JSON Schema object)");
  const t = schema as Table;
  if (t.type !== "object") fail(`${sf}.output_schema.type`, "must be \"object\"");
  if (!isTable(t.properties) || Object.keys(t.properties).length === 0) fail(`${sf}.output_schema.properties`, "must name at least one field");
  if ((step.allowed_tools ?? []).some((x) => x !== "none") || (step.auto_approve_tools ?? []).length) {
    fail(sf, "a decision step makes one model call without tools, so it takes no allowed_tools or auto_approve_tools; fetch what it needs in an earlier step");
  }
}

function checkCondition(raw: unknown, at: string, fail: Fail): void {
  if (!isTable(raw)) fail(at, "must be a table: { key = \"triage.category\", op = \"equals\", value = \"spam\" }");
  const c = raw as Table;
  for (const k of Object.keys(c)) {
    if (!CONDITION_KEYS.has(k)) fail(`${at}.${k}`, `unknown key (known: ${[...CONDITION_KEYS].join(", ")})`);
  }
  if (typeof c.key !== "string" || !c.key.trim()) fail(`${at}.key`, "required: a context path such as \"triage.category\"");
  if (typeof c.op !== "string" || !(CONDITION_OPS as readonly string[]).includes(c.op)) fail(`${at}.op`, `must be one of ${CONDITION_OPS.join(", ")}`);
  if (c.value !== undefined && !["string", "number", "boolean"].includes(typeof c.value)) fail(`${at}.value`, "must be text, a number or true/false");
  // The value is sent to the server as written, so it is scanned like a goal.
  if (typeof c.value === "string" && SECRET_VALUE_RE.test(c.value)) {
    fail(`${at}.value`, "contains what looks like a credential; keep secrets in Ditto Secrets or a connected app, never in a checked-in workflow");
  }
  if (!OPS_WITHOUT_VALUE.has(c.op as string) && (c.value === undefined || String(c.value).trim() === "")) fail(`${at}.value`, `required for op = "${String(c.op)}"`);
  if (c.otherwise !== undefined && c.otherwise !== "skip" && c.otherwise !== "stop") fail(`${at}.otherwise`, "must be \"skip\" or \"stop\"");
}

/**
 * `[[edges]]` against the steps, and a decision's branch guards against its
 * answer schema, so `repo validate` catches a guard the server would refuse.
 * Graph rules (one entry, reachability, bounded loops) stay the server's: the
 * dry run reports them.
 */
function checkEdges(decl: WorkflowDecl, fail: Fail): void {
  if (!Array.isArray(decl.edges)) fail("edges", "must be a list of [[edges]] tables");
  const steps = new Map(decl.steps.map((s) => [s.key, s]));
  (decl.edges as unknown[]).forEach((raw, i) => {
    const at = `edges[${i}]`;
    if (!isTable(raw)) fail(at, "must be a table");
    const e = raw as unknown as WorkflowEdgeDecl;
    for (const k of Object.keys(e)) {
      if (!EDGE_KEYS.has(k)) fail(`${at}.${k}`, `unknown key (known: ${[...EDGE_KEYS].join(", ")})`);
    }
    for (const end of ["from", "to"] as const) {
      if (typeof e[end] !== "string" || !steps.has(e[end])) fail(`${at}.${end}`, `must be a step key (one of ${[...steps.keys()].join(", ")})`);
    }
    const kind = e.kind ?? "seq";
    if (!(WORKFLOW_EDGE_KINDS as readonly string[]).includes(kind)) fail(`${at}.kind`, `must be one of ${WORKFLOW_EDGE_KINDS.join(", ")}`);
    if (e.max_iterations !== undefined) {
      if (typeof e.max_iterations !== "number" || !Number.isInteger(e.max_iterations) || e.max_iterations < 1) fail(`${at}.max_iterations`, "must be a positive integer");
      if (kind !== "loop_back") fail(`${at}.max_iterations`, "only for kind = \"loop_back\"");
    }
    if (e.guard === undefined) return;
    checkCondition(e.guard, `${at}.guard`, fail);
    const from = steps.get(e.from);
    if (from?.kind === "decision") checkDecisionGuard(from, e.guard, `${at}.guard`, fail);
  });
}

/** A branch guard reads its own decision: a declared field, compared with a value the field can take. */
function checkDecisionGuard(step: WorkflowStepDecl, g: WorkflowConditionDecl, at: string, fail: Fail): void {
  const [root, ...path] = g.key.trim().split(".");
  if (root !== step.key) fail(`${at}.key`, `a branch of decision ${step.key} must read its answer: ${step.key} or ${step.key}.<field>`);
  // The whole answer can only be tested without a value (exists, truthy).
  if (path.length === 0 && !OPS_WITHOUT_VALUE.has(g.op)) fail(`${at}.key`, `a guard that compares a value must read a field: ${step.key}.<field>`);
  let field: Table = step.output_schema as Table;
  for (const seg of path) {
    const props = field.properties;
    const next = isTable(props) ? props[seg] : undefined;
    if (!isTable(next)) fail(`${at}.key`, `${g.key} is not a field the decision's output_schema declares`);
    field = next as Table;
  }
  if (g.op !== "equals" && g.op !== "not_equals") return;
  const want = String(g.value).trim();
  if (Array.isArray(field.enum) && !field.enum.some((v) => String(v).trim().toLowerCase() === want.toLowerCase())) {
    fail(`${at}.value`, `${JSON.stringify(want)} is not one of the values ${g.key} allows (${field.enum.map(String).join(", ")})`);
  }
  if (field.type === "boolean" && !["true", "false"].includes(want.toLowerCase())) fail(`${at}.value`, `${g.key} is true/false; compare it with true or false`);
}

export function checkSecretText(file: string, field: string, text: string): void {
  if (SECRET_VALUE_RE.test(text)) {
    throw new DittoConfigError("contains what looks like a credential; keep secrets in Ditto Secrets or a connected app, never in a checked-in workflow", file, field);
  }
}

async function readGoalFile(file: string, dittoDir: string | undefined, sf: string, rel: string): Promise<string> {
  return readDittoText(file, dittoDir, `${sf}.goal_file`, rel, "goal_file needs the workflow to live under a .ditto/ directory; use goal = \"...\" instead");
}

/** Script file extensions: `.js` is sent as is, `.ts` is compiled by compileTsStepScript. */
export const SCRIPT_FILE_EXTENSIONS = [".js", ".ts"] as const;

/**
 * Reads a step's `script_file` and returns the script body to send: a `.js`
 * file unchanged, a `.ts` module compiled from its default export.
 */
async function readScriptFile(file: string, dittoDir: string | undefined, sf: string, rel: string): Promise<string> {
  const field = `${sf}.script_file`;
  const ext = path.extname(rel).toLowerCase();
  if (!(SCRIPT_FILE_EXTENSIONS as readonly string[]).includes(ext)) throw new DittoConfigError(`must be a .js or .ts file: ${rel}`, file, field);
  const source = await readDittoText(file, dittoDir, field, rel, "script_file needs the workflow to live under a .ditto/ directory; use script = \"...\" instead");
  // The raw source, before type stripping could erase a literal in a type.
  checkSecretText(file, field, source);
  if (ext === ".js") {
    if (!source.trim()) throw new DittoConfigError(`is empty: ${rel}`, file, field);
    return source;
  }
  const r = compileTsStepScript(source);
  if ("problem" in r) throw new DittoConfigError(`${rel}: ${r.problem}`, file, field);
  return r.script;
}

async function readDittoText(file: string, dittoDir: string | undefined, field: string, rel: string, noDitto: string): Promise<string> {
  if (!dittoDir) throw new DittoConfigError(noDitto, file, field);
  const r = await resolveDittoFile(dittoDir, dittoDir, rel);
  if ("problem" in r) {
    switch (r.problem.kind) {
      case "ditto-escapes-repo":
        throw new DittoConfigError(".ditto/ must be a directory inside the repository, not a link out of it", file, field);
      case "unreadable":
        throw new DittoConfigError(`cannot read ${rel}: ${r.problem.message}`, file, field);
      case "escapes-ditto":
        throw new DittoConfigError(`must stay inside .ditto/ (symlinks included): ${rel}`, file, field);
      case "not-a-file":
        throw new DittoConfigError(`is not a regular file: ${rel}`, file, field);
    }
  }
  return readFile(r.file, "utf8");
}

/** Finds the `.ditto/` directory that contains `file`, if any. */
export function enclosingDittoDir(file: string): string | undefined {
  let dir = path.dirname(path.resolve(file));
  for (;;) {
    if (path.basename(dir) === DITTO_DIR) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

async function resolveBilling(decl: WorkflowDecl, file: string, dittoDir: string | undefined) {
  if (decl.billing === undefined) return undefined;
  let config: Table = {};
  if ("from" in Object(decl.billing) || "vault" in Object(decl.billing)) {
    const raw = await readDittoText(file, dittoDir, "billing", "config.toml", "billing needs a repository config.toml");
    try { config = parseToml(raw) as Table; }
    catch { throw new DittoConfigError("invalid repository config.toml", file, "billing"); }
  }
  return billingConfig(config, file, checkSecretText)(decl.billing);
}

/** The `apply_workflow` arguments for a declaration (contract: snake_case; goal_file read into goal). */
export async function workflowApplyArgs(decl: WorkflowDecl, file: string, dittoDir: string | undefined, dryRun: boolean): Promise<Record<string, unknown>> {
  const billing = await resolveBilling(decl, file, dittoDir);
  const steps: Record<string, unknown>[] = [];
  for (const s of decl.steps) {
    const kind = s.kind ?? "agentic";
    const step: Record<string, unknown> = { key: s.key, name: s.name, kind };
    if (kind === "script") step.script = s.script ?? (await readScriptFile(file, dittoDir, `steps[${s.key}]`, s.script_file as string));
    else step.goal = s.goal ?? (await readGoalFile(file, dittoDir, `steps[${s.key}]`, s.goal_file as string));
    if (billing && kind === "script" && s.allowed_tools?.includes("execute_budgeted_agent_job")) {
      step.script = `const workflowBilling = Object.freeze(${JSON.stringify(billing)});\n${step.script}`;
    }
    if (s.model !== undefined) step.model = s.model;
    // A decision's only tool list is "none", which is what sending none means.
    if (s.allowed_tools !== undefined && kind !== "decision") step.allowed_tools = [...s.allowed_tools];
    if (s.auto_approve_tools !== undefined) step.auto_approve_tools = [...s.auto_approve_tools];
    if (s.output_schema !== undefined) step.output_schema = structuredClone(s.output_schema);
    if (s.condition !== undefined) step.condition = conditionArg(s.condition);
    for (const k of STEP_INT_KEYS) if (s[k] !== undefined) step[k] = s[k];
    steps.push(step);
  }
  const args: Record<string, unknown> = { slug: decl.slug, name: decl.name };
  if (decl.description !== undefined) args.description = decl.description;
  if (decl.space !== undefined) args.space = decl.space;
  args.steps = steps;
  if (decl.edges !== undefined) {
    args.edges = decl.edges.map((e) => {
      const edge: Record<string, unknown> = { from: e.from, to: e.to, kind: e.kind ?? "seq" };
      if (e.guard !== undefined) edge.guard = conditionArg(e.guard);
      if (e.max_iterations !== undefined) edge.max_iterations = e.max_iterations;
      return edge;
    });
  }
  if (decl.schedule) {
    args.schedule = decl.schedule.manual
      ? { manual: true }
      : decl.schedule.event
        ? { event: true }
        : decl.schedule.memory_hooks
        ? { memory_hooks: decl.schedule.memory_hooks }
        : { cron: decl.schedule.cron, ...(decl.schedule.timezone !== undefined ? { timezone: decl.schedule.timezone } : {}) };
  }
  // Only an explicit `enabled` is sent: a file that does not manage it must not
  // resume a workflow someone paused (the server keeps the current state).
  if (decl.enabled !== undefined) args.enabled = decl.enabled;
  // The reviewed file is the consent for its own standing permissions: the
  // server saves a newly auto-approved tool only when it is named here.
  const unattended = [...new Set(decl.steps.flatMap((s) => s.auto_approve_tools ?? []))].sort();
  if (unattended.length) args.allow_unattended_tools = unattended;
  args.dry_run = dryRun;
  return args;
}

function conditionArg(c: WorkflowConditionDecl): Record<string, unknown> {
  const out: Record<string, unknown> = { key: c.key, op: c.op };
  if (c.value !== undefined) out.value = c.value;
  if (c.otherwise !== undefined) out.otherwise = c.otherwise;
  return out;
}

/** apply_workflow's result (contract). */
export interface WorkflowApplyResult {
  status?: "created" | "updated" | "unchanged" | "planned" | string;
  action?: "create" | "update" | "unchanged" | string;
  workflow_id?: string;
  slug?: string;
  workflow?: string;
  space?: string;
  schedule?: string;
  enabled?: boolean;
  changes?: string[];
  /** Risks the definition carries that do not stop it applying, in plain sentences. */
  warnings?: string[];
  link?: string;
}

/** One MCP tool call: the first text block and whether the tool reported an error. */
export type McpCall = (name: string, args: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>;

/** Calls apply_workflow and parses its JSON result; a tool error throws with the server's message. */
export async function callApplyWorkflow(call: McpCall, args: Record<string, unknown>): Promise<WorkflowApplyResult> {
  const r = await call("apply_workflow", args);
  if (r.isError) throw new Error(`workflow ${String(args.slug)}: ${r.text}`);
  try {
    const parsed: unknown = JSON.parse(r.text);
    if (isTable(parsed)) return parsed as WorkflowApplyResult;
  } catch {
    // fall through
  }
  throw new Error(`workflow ${String(args.slug)}: apply_workflow returned an unexpected result: ${r.text.slice(0, 200)}`);
}

/** `workflow <slug> -> <space or personal>: <action>` plus its changes. */
export function formatWorkflowPlan(slug: string, space: string | undefined, r: WorkflowApplyResult, dryRun: boolean): string[] {
  const action = r.action ?? r.status ?? "unknown";
  const lines = [`workflow ${slug} -> ${space || "personal"}: ${action}${dryRun && action !== "unchanged" ? " (dry run)" : ""}`];
  if (r.changes?.length) lines.push(`  changes: ${r.changes.join(", ")}`);
  for (const w of r.warnings ?? []) lines.push(`  warning: ${w}`);
  return lines;
}
