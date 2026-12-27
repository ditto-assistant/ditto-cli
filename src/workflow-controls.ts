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
}
