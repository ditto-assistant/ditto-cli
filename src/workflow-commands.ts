/**
 * `heyditto workflows`: a thin front end over the Ditto MCP workflow tools
 * (list_workflows, get_workflow, list_workflow_runs, run_workflow,
 * set_workflow_paused, apply_workflow). The capability lives in the MCP tool;
 * this file only maps flags to arguments and renders results as text.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type Command, Option } from "commander";
import { printTable } from "./commands.js";
import { DittoConfigError } from "./dittoconfig/load.js";
import { type WorkflowApplyResult, enclosingDittoDir, formatWorkflowPlan, parseWorkflowFile, workflowApplyArgs } from "./dittoconfig/workflows.js";
import { type WorkflowToolsResult, generateWorkflowTypes } from "./workflow-types.js";

/** callToolRendered from cli.ts with the --output value still unparsed. */
export type CallRendered = <T>(name: string, args: Record<string, unknown>, output: string | undefined, render: (out: T) => number | void) => Promise<void>;

interface WorkflowOptions {
  space?: string;
  output?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A workflow id (a UUID, as list_workflows shows it) is sent as workflow_id; anything else as the (case-insensitive) name. */
export function workflowRef(ref: string, space?: string): Record<string, unknown> {
  const r = ref.trim();
  const args: Record<string, unknown> = UUID_RE.test(r) ? { workflow_id: r } : { name: r };
  if (space) args.space = space;
  return args;
}

function spaceOption(): Option {
  return new Option("--space <alias>", "space the workflow lives in, e.g. acme/research (heyditto knowledge-graphs lists them); default: personal");
}

function collect(value: string, prev: string[] = []): string[] {
  return [...prev, value];
}

/** --inputs-json first, then each --input k=v on top. */
export function parseWorkflowInputs(pairs: string[] | undefined, json: string | undefined): Record<string, unknown> | undefined {
  let inputs: Record<string, unknown> | undefined;
  if (json !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch (e) {
      throw new Error(`--inputs-json must be valid JSON: ${(e as Error).message}`);
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--inputs-json must be a JSON object keyed by input name");
    inputs = { ...(parsed as Record<string, unknown>) };
  }
  for (const pair of pairs ?? []) {
    const eq = pair.indexOf("=");
    if (eq <= 0) throw new Error(`--input must be key=value, got ${JSON.stringify(pair)}`);
    inputs = { ...(inputs ?? {}), [pair.slice(0, eq)]: pair.slice(eq + 1) };
  }
  return inputs;
}

function age(iso: string | undefined): string {
  if (!iso) return "";
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return iso;
  if (ms < 0) return "just now";
  const m = Math.round(ms / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

function clip(s: string | undefined, n: number): string {
  const one = (s ?? "").replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

interface WorkflowSummary {
  id: string;
  name: string;
  schedule?: string;
  lastRun?: string;
  attention?: string;
  enabled?: boolean;
  paused?: boolean;
}

/** list_workflows as a table: name, schedule, state, last run. */
export function printWorkflows(out: { workflows?: WorkflowSummary[] }): void {
  const flows = out.workflows ?? [];
  if (flows.length === 0) {
    process.stdout.write("No workflows yet.\n");
    return;
  }
  printTable(
    ["NAME", "SCHEDULE", "STATE", "LAST RUN", "ID"],
    flows.map((w) => {
      // lastRun is "<status> at <RFC3339>".
      const m = /^(.*) at (\S+)$/.exec(w.lastRun ?? "");
      const last = m ? `${m[1]} ${age(m[2])}` : (w.lastRun ?? "never");
      return [w.name, w.schedule || "manual", w.paused ? "paused" : w.enabled === false ? "disabled" : "active", last, w.id];
    }),
  );
  for (const w of flows) if (w.attention) process.stdout.write(`\n${w.name}: ${w.attention}`);
  if (flows.some((w) => w.attention)) process.stdout.write("\n");
}

interface WorkflowDetail {
  recipe_id?: string;
  name?: string;
  description?: string;
  state?: string;
  enabled?: boolean;
  schedule?: { summary?: string; cronExpr?: string; timezone?: string } | null;
  steps?: Array<Record<string, unknown>>;
  url?: string;
}

export function printWorkflow(w: WorkflowDetail): void {
  const lines = [`${w.name ?? "(unnamed)"}  [${w.state ?? (w.enabled === false ? "disabled" : "active")}]`];
  if (w.recipe_id) lines.push(`id:        ${w.recipe_id}`);
  if (w.description) lines.push(`about:     ${w.description}`);
  const s = w.schedule;
  lines.push(`schedule:  ${s ? (s.summary ?? `${s.cronExpr ?? ""}${s.timezone ? ` (${s.timezone})` : ""}`) : "manual"}`);
  if (w.url) lines.push(`link:      ${w.url}`);
  process.stdout.write(`${lines.join("\n")}\n`);
  const steps = w.steps ?? [];
  if (steps.length) {
    process.stdout.write("\n");
    printTable(
      ["#", "STEP", "KIND", "MODEL", "TOOLS"],
      steps.map((st, i) => {
        const tools = (st.allowedTools ?? st.allowed_tools ?? st.tools) as unknown;
        return [
          String(i + 1),
          String(st.name ?? st.key ?? st.id ?? ""),
          String(st.kind ?? st.type ?? ""),
          String(st.model ?? ""),
          Array.isArray(tools) ? String(tools.length) : "",
        ];
      }),
    );
  }
}

interface RunSummary {
  id: string;
  status: string;
  trigger?: string;
  started?: string;
  duration?: string;
  result?: string;
  error?: string;
  link?: string;
}

export function printWorkflowRuns(out: { workflow?: string; schedule?: string; paused?: boolean; note?: string; runs?: RunSummary[] }): void {
  if (out.workflow) process.stdout.write(`${out.workflow}${out.schedule ? `  (${out.schedule}${out.paused ? ", paused" : ""})` : ""}\n`);
  const runs = out.runs ?? [];
  if (runs.length === 0) {
    process.stdout.write(`${out.note ?? "No runs yet."}\n`);
    return;
  }
  printTable(
    ["RUN", "STATUS", "TRIGGER", "STARTED", "DURATION", "RESULT"],
    runs.map((r) => [r.id, r.status, r.trigger ?? "", r.started ? age(r.started) : "", r.duration ?? "", clip(r.error ? `error: ${r.error}` : r.result, 60)]),
  );
}

export function printRunStarted(out: { status?: string; run_id?: string; workflow?: string; link?: string; instructions?: string }): number {
  if (out.run_id) {
    process.stdout.write(`started ${out.workflow ?? "workflow"}: run ${out.run_id}\n`);
    if (out.link) process.stdout.write(`${out.link}\n`);
    process.stdout.write(`check it with: heyditto workflows runs ${JSON.stringify(out.workflow ?? out.run_id)}\n`);
    return 0;
  }
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  return 0;
}

export function printPaused(out: { workflow?: string; state?: string; schedule?: string; link?: string; note?: string }): void {
  process.stdout.write(`${out.workflow ?? "workflow"}: ${out.state ?? "updated"}${out.schedule ? `  (${out.schedule})` : ""}\n`);
  if (out.note) process.stdout.write(`${out.note}\n`);
}

function printWorkflowEventTriggerResult(out: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}

function parseWorkflowTriggerPayload(value: string | undefined): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (e) {
    throw new Error(`--payload-json must be valid JSON: ${(e as Error).message}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--payload-json must be a JSON object");
  return parsed as Record<string, unknown>;
}

export const WORKFLOW_TOML_HELP = `
Workflow file (.ditto/workflows/<slug>.toml; snake_case, unknown keys fail):
  managed = true                  # default true; false = skipped by repo apply
  name = "Weekly digest"          # required, 1-120 chars
  slug = "weekly-digest"          # default: file basename; ^[a-z0-9][a-z0-9-]{0,62}$
  description = "..."
  # space = "acme/research"       # omit for personal; cannot change later
  enabled = true                  # false = saved but paused

  [schedule]                      # omit the table for manual-only
  cron = "0 9 * * 1"              # use cron + optional timezone, OR event = true
  timezone = "UTC"
  # event = true                  # runs on signed webhook/GitHub event delivery

  [[steps]]                       # 1-20 steps, run in order
  key = "digest"                  # ^[a-z0-9_-]{1,40}$, unique
  name = "Write the digest"
  kind = "agentic"                # agentic (default) | script
  goal_file = "prompts/weekly-digest.md"     # OR goal = "..." (exactly one; <= 32 KiB)
                                  # goal_file is relative to .ditto/ and must stay inside it
  # script = "..."                # kind = "script" only; OR script_file = "workflows/notify.ts"
                                  # script_file: .js sent as is, .ts module with
                                  # export default function main(context) { ... }
                                  # (types stripped; no imports; heyditto workflows types)
  model = "claude-sonnet-5-5"
  allowed_tools = ["search_memories", "search_web", "notify_me"]   # heyditto workflows types lists yours
  # auto_approve_tools = ["..."]   # tools that would wait for approval; subset of allowed_tools
  timeout_seconds = 1500
  max_tool_calls = 150
  max_turns = 30
  # budget_millicents = 50000

auto_approve_tools in a reviewed definition is the consent for unattended
runs. Credentials never belong in a workflow file: validation refuses
credential-named keys and token-shaped text in goals and scripts.`;

/** --names a,b,c as a list (trimmed, empty entries dropped). */
export function parseToolNames(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const names = value.split(",").map((n) => n.trim()).filter(Boolean);
  if (names.length === 0) throw new Error("--names must list at least one tool name, e.g. --names search_memories,notify_me");
  return names;
}

/** Registers `heyditto workflows list|get|runs|run|pause|resume|apply|types`. */
export function registerWorkflowCommands(
  program: Command,
  addExamples: (c: Command, ex: string) => Command,
  outputOption: () => Option,
  callRendered: CallRendered,
): void {
  const workflows = program
    .command("workflows")
    .description("list, run, pause and apply Ditto workflows (also: .ditto/workflows/*.toml with heyditto repo apply)")
    .summary("list, run and apply Ditto workflows");

  addExamples(
    workflows
      .command("list", { isDefault: true })
      .description("list workflows: name, schedule, state and last run")
      .addOption(spaceOption())
      .addOption(outputOption())
      .action(async (options: WorkflowOptions) => {
        await callRendered("list_workflows", options.space ? { space: options.space } : {}, options.output, printWorkflows);
      }),
    `  heyditto workflows
  heyditto workflows list --space acme/research --output json`,
  );

  addExamples(
    workflows
      .command("get <workflow>")
      .description("show one workflow (by id or name): steps, schedule and state")
      .addOption(spaceOption())
      .addOption(outputOption())
      .action(async (ref: string, options: WorkflowOptions) => {
        await callRendered("get_workflow", workflowRef(ref, options.space), options.output, printWorkflow);
      }),
    `  heyditto workflows get "Weekly digest"`,
  );

  addExamples(
    workflows
      .command("runs <workflow>")
      .description("list a workflow's recent runs, newest first")
      .option("--limit <n>", "how many runs (1-20, default 5)")
      .addOption(spaceOption())
      .addOption(outputOption())
      .action(async (ref: string, options: WorkflowOptions & { limit?: string }) => {
        const args = workflowRef(ref, options.space);
        if (options.limit !== undefined) {
          const n = /^\d+$/.test(options.limit) ? Number(options.limit) : Number.NaN;
          if (!Number.isInteger(n) || n < 1 || n > 20) throw new Error("--limit must be a whole number from 1 to 20");
          args.limit = n;
        }
        await callRendered("list_workflow_runs", args, options.output, printWorkflowRuns);
      }),
    `  heyditto workflows runs "Weekly digest" --limit 10`,
  );

  addExamples(
    workflows
      .command("run <workflow>")
      .description("start a workflow now in the background (bills normally)")
      .option("--input <key=value>", "an input value (repeatable)", collect)
      .option("--inputs-json <json>", "all inputs as one JSON object; --input values override it")
      .addOption(spaceOption())
      .addOption(outputOption())
      .action(async (ref: string, options: WorkflowOptions & { input?: string[]; inputsJson?: string }) => {
        const args = workflowRef(ref, options.space);
        const inputs = parseWorkflowInputs(options.input, options.inputsJson);
        if (inputs) args.inputs = inputs;
        await callRendered("run_workflow", args, options.output, printRunStarted);
      }),
    `  heyditto workflows run "Weekly digest"
  heyditto workflows run digest --input topic=billing --input days=7`,
  );

  addExamples(
    workflows
      .command("event-triggers <workflow>")
      .description("list event triggers and recent delivery receipts for a workflow")
      .option("--limit <n>", "delivery receipts per trigger (0-50, default 10)")
      .addOption(spaceOption())
      .addOption(outputOption())
      .action(async (ref: string, options: WorkflowOptions & { limit?: string }) => {
        const args = workflowRef(ref, options.space);
        if (options.limit !== undefined) {
          const n = /^\d+$/.test(options.limit) ? Number(options.limit) : Number.NaN;
          if (!Number.isInteger(n) || n < 0 || n > 50) throw new Error("--limit must be a whole number from 0 to 50");
          args.delivery_limit = n;
        }
        await callRendered<Record<string, unknown>>("list_workflow_event_triggers", args, options.output, printWorkflowEventTriggerResult);
      }),
    `  heyditto workflows event-triggers "Weekly digest" --limit 10`,
  );

  addExamples(
    workflows
      .command("test-event-trigger <workflow> <trigger-id>")
      .description("send a safe test event through one of a workflow's event triggers")
      .option("--payload-json <json>", "optional JSON object payload")
      .addOption(spaceOption())
      .addOption(outputOption())
      .action(async (ref: string, triggerID: string, options: WorkflowOptions & { payloadJson?: string }) => {
        const args: Record<string, unknown> = { ...workflowRef(ref, options.space), trigger_id: triggerID };
        const payload = parseWorkflowTriggerPayload(options.payloadJson);
        if (payload !== undefined) args.payload = payload;
        await callRendered<Record<string, unknown>>("test_workflow_event_trigger", args, options.output, printWorkflowEventTriggerResult);
      }),
    `  heyditto workflows test-event-trigger "Weekly digest" trigger-id --payload-json '{"event":"test"}'`,
  );

  addExamples(
    workflows
      .command("delete-event-trigger <workflow> <trigger-id>")
      .description("revoke and permanently delete one of a workflow's event triggers")
      .addOption(spaceOption())
      .addOption(outputOption())
      .action(async (ref: string, triggerID: string, options: WorkflowOptions) => {
        await callRendered<Record<string, unknown>>("delete_workflow_event_trigger", { ...workflowRef(ref, options.space), trigger_id: triggerID }, options.output, printWorkflowEventTriggerResult);
      }),
    `  heyditto workflows delete-event-trigger "Weekly digest" trigger-id`,
  );

  for (const [verb, paused] of [["pause", true], ["resume", false]] as const) {
    addExamples(
      workflows
        .command(`${verb} <workflow>`)
        .description(paused ? "pause a workflow's schedule (and any in-progress run); run still works" : "resume a paused workflow's schedule")
        .addOption(spaceOption())
        .addOption(outputOption())
        .action(async (ref: string, options: WorkflowOptions) => {
          await callRendered("set_workflow_paused", { ...workflowRef(ref, options.space), paused }, options.output, printPaused);
        }),
      `  heyditto workflows ${verb} "Weekly digest"`,
    );
  }

  addExamples(
    workflows
      .command("types")
      .description("generate TypeScript declarations (.d.ts) of the tools a workflow script step can call")
      .addOption(spaceOption())
      .option("--out <file>", "write the declarations to this file (default: stdout)")
      .option("--names <a,b>", "only these tools (comma-separated); default: every tool available to workflows")
      .action(async (options: WorkflowOptions & { out?: string; names?: string }) => {
        const args: Record<string, unknown> = {};
        if (options.space) args.space = options.space;
        const names = parseToolNames(options.names);
        if (names) args.names = names;
        await callRendered<WorkflowToolsResult>("list_workflow_tools", args, undefined, (r) => {
          // Refuse before writing: a failed run must not overwrite a good --out file.
          if (r.unknown?.length) {
            process.stderr.write(`error: unknown tool(s): ${r.unknown.join(", ")}\n`);
            return 1;
          }
          const tools = Array.isArray(r.tools) ? r.tools : [];
          const dts = generateWorkflowTypes(tools, { space: options.space });
          if (options.out) {
            mkdirSync(path.dirname(path.resolve(options.out)), { recursive: true });
            writeFileSync(options.out, dts);
            process.stderr.write(`wrote ${tools.length} tool declaration(s) to ${options.out}\n`);
          } else {
            process.stdout.write(dts);
          }
        });
      }),
    `  heyditto workflows types --space acme/research --out .ditto/workflows/ditto-tools.d.ts
  heyditto workflows types --names search_memories,notify_me --out .ditto/workflows/ditto-tools.d.ts

Script steps can be TypeScript: script_file = "workflows/digest.ts" pointing at
a module whose default export is the step function. Typecheck it with a
tsconfig that includes the generated file (lib es2022, types [], noEmit).`,
  );

  addExamples(
    workflows
      .command("apply <file>")
      .description("create or update one workflow from a TOML file (idempotent, matched by slug)")
      .option("--dry-run", "print what would change and write nothing")
      .addOption(outputOption())
      .action(async (file: string, options: WorkflowOptions & { dryRun?: boolean }) => {
        const abs = path.resolve(file);
        let args: Record<string, unknown>;
        let space: string | undefined;
        let slug: string;
        try {
          const dittoDir = enclosingDittoDir(abs);
          const decl = await parseWorkflowFile(abs, dittoDir);
          if (decl.managed === false) process.stderr.write(`note: ${file} has managed = false (repo apply skips it); applying because it was named explicitly\n`);
          args = await workflowApplyArgs(decl, abs, dittoDir, !!options.dryRun);
          space = decl.space;
          slug = decl.slug;
        } catch (e) {
          if (!(e instanceof DittoConfigError)) throw e;
          process.stderr.write(`${e.message}\n`);
          process.exitCode = 1;
          return;
        }
        await callRendered<WorkflowApplyResult>("apply_workflow", args, options.output, (r) => {
          for (const line of formatWorkflowPlan(slug, space, r, !!options.dryRun)) process.stdout.write(`${line}\n`);
          if (r.status && r.status !== "planned" && r.status !== "unchanged") process.stdout.write(`${r.status}${r.link ? `: ${r.link}` : ""}\n`);
        });
      }),
    `  heyditto workflows apply .ditto/workflows/weekly-digest.toml --dry-run
  heyditto workflows apply .ditto/workflows/weekly-digest.toml
${WORKFLOW_TOML_HELP}`,
  );
}
