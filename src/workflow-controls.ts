import { Option, type Command } from "commander";
import type { CallRendered } from "./workflow-commands.js";

type Args = Record<string, unknown>;

function integer(raw: string, min: number, max: number): number {
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`Expected an integer between ${min} and ${max}`);
  }
  return n;
}

function object(raw?: string): Args | undefined {
  if (raw === undefined) return undefined;
  let v: unknown;
  try { v = JSON.parse(raw); } catch { throw new Error("Expected a JSON object"); }
  if (!v || Array.isArray(v) || typeof v !== "object") throw new Error("Expected a JSON object");
  return v as Args;
}

function collect(value: string, prev: string[] = []): string[] {
  return [...prev, value];
}

function csvList(values: string[] | undefined, flag: string): string[] | undefined {
  if (!values || values.length === 0) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    for (const part of raw.split(",")) {
      const item = part.trim();
      if (item && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  if (out.length === 0) throw new Error(`${flag} must list at least one value`);
  return out;
}

// These are CLI controls for an authenticated operator. They never enter the
// catalog of tools a script can grant itself.
export function registerWorkflowControls(
  workflows: Command, outputOption: () => Option, call: CallRendered,
  ref: (name: string, space?: string) => Args,
): void {
  const control = (syntax: string, description: string) => workflows.command(syntax)
    .description(description).option("--space <alias>", "workflow space").addOption(outputOption());
  const send = (name: string, opts: {output?: string; space?: string}, args: Args) =>
    call(name, { ...args, space: opts.space }, opts.output, (value) => {
      process.stdout.write(JSON.stringify(value, null, 2) + "\n");
    });
  control("run-info <run-id>", "inspect one run and its pending approvals")
    .action((run_id, o) => send("get_workflow_run", o, { run_id }));
  control("output <run-id>", "read one page of a run's output")
    .option("--step <step>", "step number, name or ID")
    .option("--page <number>", "1-based page", (v) => integer(v, 1, 10000))
    .option("--page-size <chars>", "characters per page", (v) => integer(v, 200, 24000))
    .addOption(new Option("--offset <chars>", "0-based character offset").argParser((v) => integer(v, 0, 10000000)).conflicts("page"))
    .action((run_id, o) => send("read_workflow_run_output", o, { run_id, step: o.step, page: o.page, page_size: o.pageSize, offset: o.offset }));
  control("cancel <run-id>", "cancel a workflow run").option("--reason <text>")
    .action((run_id, o) => send("cancel_workflow_run", o, { run_id, reason: o.reason }));
  control("retry <run-id>", "retry a run (can bill and repeat side effects)")
    .action((run_id, o) => send("retry_workflow_run", o, { run_id }));
  control("restart <run-id>", "resume a failed or canceled run from a step (can bill)")
    .option("--step <step>").option("--inputs-json <object>")
    .action((run_id, o) => send("resume_workflow_run_from_step", o, { run_id, step: o.step, input_overrides: object(o.inputsJson) }));
  control("preview <workflow>", "preview a saved workflow with optional simulated tools")
    .option("--simulate").option("--inputs-json <object>")
    .action((id, o) => send("dry_run_workflow", o, { ...ref(id), simulate: !!o.simulate, inputs: object(o.inputsJson) }));
  control("clone <workflow> <new-name>", "copy a workflow without unattended approvals")
    .action((id, new_name, o) => send("clone_workflow", o, { ...ref(id), new_name, copy_auto_approve: false }));
  control("triggers <workflow>", "list event triggers")
    .action((id, o) => send("list_workflow_event_triggers", o, ref(id)));
  control("test-trigger <workflow> <trigger-id>", "deliver a test event (may launch real work)")
    .option("--payload <object>")
    .action((id, trigger_id, o) => send("test_workflow_event_trigger", o, { ...ref(id), trigger_id, payload: object(o.payload) }));
  control("delete-trigger <workflow> <trigger-id>", "delete a trigger and revoke its URL")
    .requiredOption("--confirm", "confirm revocation")
    .action((id, trigger_id, o) => send("delete_workflow_event_trigger", o, { ...ref(id), trigger_id }));
  control("resolve <action-id>", "resolve a pending workflow action")
    .addOption(new Option("--decision <decision>").choices(["approve", "decline"]).makeOptionMandatory())
    .option("--reason <text>")
    .action((action_id, o) => send("resolve_workflow_approval", o, { action_id, decision: o.decision, reason: o.reason }));
  workflows.command("access <workflow-id>").description("inspect agent roles").addOption(outputOption())
    .action((workflow_id, o) => send("get_workflow_access", o, { workflow_id }));
  workflows.command("set-access <workflow-id>").description("change agent access as the workflow owner")
    .addOption(outputOption()).requiredOption("--confirm", "confirm access change")
    .addOption(new Option("--mode <mode>").choices(["restricted", "space"]))
    .option("--agent <id>")
    .addOption(new Option("--role <role>").choices(["viewer", "runner", "editor"]).conflicts("revoke"))
    .option("--revoke")
    .action((workflow_id, o) => {
      if ((!o.mode && !o.agent) || !!o.agent !== !!(o.role || o.revoke)) {
        throw new Error("Use --mode or pair --agent with --role or --revoke");
      }
      return send("set_workflow_access", o, { workflow_id, agent_access: o.mode, agent_id: o.agent, role: o.role, revoke: o.revoke });
    });

  control("archive <workflow>", "archive a saved workflow (reversible; pauses schedules and hides from list)")
    .action((id, o) => send("set_workflow_archived", o, { ...ref(id), archived: true }));
  control("restore <workflow>", "restore an archived workflow (schedules stay paused until resumed)")
    .action((id, o) => send("set_workflow_archived", o, { ...ref(id), archived: false }));
  control("delete <workflow>", "permanently delete a saved workflow and its schedules, triggers, and run history")
    .requiredOption("--confirm", "confirm permanent deletion")
    .action((id, o) => send("delete_workflow", o, ref(id)));

  control("create [request...]", "compile and save a workflow from a plain-language request (or collect --build-id)")
    .option("--model <slug>", "default model slug from 'heyditto workflows models'")
    .option("--schedule-json <object>", "schedule JSON object (omit for manual)")
    .option("--default-inputs-json <object>", "default inputs JSON object")
    .option("--step-agents-json <object>", "step-to-agent map JSON object")
    .option("--allow-unattended <tools>", "pre-authorized unattended tool names (comma-separated or repeatable)", collect)
    .option("--duplicate-confirmed", "allow creating a workflow with a duplicate name")
    .option("--build-id <id>", "collect a prior compile that returned status building")
    .action((parts: string[], o) => {
      const request = parts.join(" ").trim();
      const buildId = typeof o.buildId === "string" ? o.buildId.trim() : "";
      if (o.buildId !== undefined && !buildId) {
        throw new Error("workflows create: --build-id must not be empty");
      }
      if (!request && !buildId) {
        throw new Error("workflows create: provide a plain-language request or --build-id");
      }
      const args: Args = {};
      if (request) args.request = request;
      if (o.model !== undefined) {
        const model = String(o.model).trim();
        if (!model) throw new Error("workflows create: --model must not be empty");
        args.model = model;
      }
      const schedule = object(o.scheduleJson);
      if (schedule) args.schedule = schedule;
      const defaultInputs = object(o.defaultInputsJson);
      if (defaultInputs) args.default_inputs = defaultInputs;
      const stepAgents = object(o.stepAgentsJson);
      if (stepAgents) args.step_agents = stepAgents;
      const unattended = csvList(o.allowUnattended, "--allow-unattended");
      if (unattended) args.allow_unattended_tools = unattended;
      if (o.duplicateConfirmed) args.duplicate_confirmed = true;
      if (buildId) args.build_id = buildId;
      return send("create_workflow", o, args);
    });

  control("update <workflow>", "edit a saved workflow's steps, name, schedule, model, default inputs, or step agents")
    .option("--change <text>", "plain-language step edit")
    .option("--new-name <name>", "new workflow name")
    .option("--model <slug>", "new model slug from 'heyditto workflows models'")
    .option("--schedule-json <object>", 'new schedule JSON object (or {"runMode":"manual"} to remove)')
    .option("--default-inputs-json <object>", "new default inputs JSON object")
    .option("--step-agents-json <object>", "new step-to-agent map JSON object")
    .option("--allow-unattended <tools>", "pre-authorized unattended tool names (comma-separated or repeatable)", collect)
    .option("--build-id <id>", "collect a prior update compile that returned status building")
    .action((id: string, o) => {
      const args: Args = { ...ref(id) };
      let changed = false;
      if (o.change !== undefined) {
        const change = String(o.change).trim();
        if (!change) throw new Error("workflows update: --change must not be empty");
        args.change = change;
        changed = true;
      }
      if (o.newName !== undefined) {
        const newName = String(o.newName).trim();
        if (!newName) throw new Error("workflows update: --new-name must not be empty");
        args.new_name = newName;
        changed = true;
      }
      if (o.model !== undefined) {
        const model = String(o.model).trim();
        if (!model) throw new Error("workflows update: --model must not be empty");
        args.model = model;
        changed = true;
      }
      const schedule = object(o.scheduleJson);
      if (schedule) { args.schedule = schedule; changed = true; }
      const defaultInputs = object(o.defaultInputsJson);
      if (defaultInputs) { args.default_inputs = defaultInputs; changed = true; }
      const stepAgents = object(o.stepAgentsJson);
      if (stepAgents) { args.step_agents = stepAgents; changed = true; }
      const unattended = csvList(o.allowUnattended, "--allow-unattended");
      if (unattended) { args.allow_unattended_tools = unattended; changed = true; }
      if (o.buildId !== undefined) {
        const buildId = String(o.buildId).trim();
        if (!buildId) throw new Error("workflows update: --build-id must not be empty");
        args.build_id = buildId;
        changed = true;
      }
      if (!changed) {
        throw new Error(
          "workflows update: provide at least one of --change, --new-name, --model, --schedule-json, --default-inputs-json, --step-agents-json, --allow-unattended, or --build-id",
        );
      }
      return send("update_workflow", o, args);
    });

  workflows.command("models [query...]")
    .description("search Ditto's model catalog for agent and workflow model slugs")
    .option("--provider <name>", "filter by provider (e.g. anthropic, openai, google)")
    .option("--all", "include non-tool-capable models (default: tool-capable only)")
    .option("--limit <n>", "max results, 1-50 (default 20)", (v) => integer(v, 1, 50))
    .addOption(outputOption())
    .action((parts: string[], o) => {
      const args: Args = {};
      const query = parts.join(" ").trim();
      if (query) args.query = query;
      if (o.provider) args.provider = o.provider;
      if (o.all) args.tools_only = false;
      if (o.limit !== undefined) args.limit = o.limit;
      return call("search_models", args, o.output, (value) => {
        process.stdout.write(JSON.stringify(value, null, 2) + "\n");
      });
    });
}
