/**
 * `heyditto code`: thin CLI over Ditto Code's MCP tools for launching and
 * resuming jobs, sending workspace-preserving follow-ups, inspecting status/
 * events/files/artifacts, settling/unsettling threads, and checking live PR state.
 */
import { type Command, Option } from "commander";
import { printTable } from "./commands.js";
import type { CallRendered } from "./workflow-commands.js";

interface CodeOutputOptions {
  space?: string;
  output?: string;
  json?: boolean;
}

function collect(value: string, prev: string[] = []): string[] {
  return [...prev, value];
}

function resolveOutput(options: CodeOutputOptions): string | undefined {
  return options.json ? "json" : options.output;
}

function spaceOption(): Option {
  return new Option("--space <alias>", "space alias (default: personal)");
}

function jsonAlias(): Option {
  return new Option("--json", "shorthand for --output json");
}

function clip(s: string | undefined, n: number): string {
  const one = (s ?? "").replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}...` : one;
}

function out(line: string): void {
  process.stdout.write(`${line}\n`);
}

export interface JobProposalOutput {
  kind?: string;
  status?: string;
  jobId?: string;
  parentJobId?: string;
  workspaceId?: string;
  threadId?: string;
  projectFolder?: string;
  harness?: string;
  model?: string;
  billingMode?: string;
  approvalReason?: string;
  requiresApproval?: boolean;
  requiresPublishApproval?: boolean;
  sessionId?: string;
  approvalUrl?: string;
  next?: string;
}

export function printJobProposal(res: JobProposalOutput): void {
  const id = res.jobId ?? "(unknown)";
  const status = res.status ?? "awaiting_approval";
  out(`Job ${id} (${status})`);
  if (res.parentJobId) out(`  Parent job:   ${res.parentJobId}`);
  if (res.workspaceId) out(`  Workspace:    ${res.workspaceId}`);
  if (res.projectFolder) out(`  Folder:       ${res.projectFolder}`);
  if (res.threadId) out(`  Thread:       ${res.threadId}`);
  if (res.harness || res.model) {
    out(`  Runtime:      ${[res.harness, res.model, res.billingMode].filter(Boolean).join(" / ")}`);
  }
  if (res.requiresPublishApproval) {
    out("  Approval:     publish/deploy requires explicit approval");
  }
  if (res.requiresApproval) {
    out(`  Approval:     required${res.approvalReason ? ` (${res.approvalReason})` : ""}`);
  }
  if (res.approvalUrl) out(`  Approve at:   ${res.approvalUrl}`);
  if (res.next) out(`\n${res.next}`);
}

export interface AgentJobSummary {
  id?: string;
  jobId?: string;
  status?: string;
  title?: string;
  prompt?: string;
  harness?: string;
  model?: string;
  workspaceId?: string;
  threadId?: string;
  parentJobId?: string;
  resumeFromJobId?: string;
  sessionId?: string;
  hasCheckpoint?: boolean;
  canResume?: boolean;
  checkpointSavedAt?: string;
  workspaceArchiveUrl?: string;
  recoveryIssue?: string;
  projectFolder?: string;
  output?: string;
  errorMessage?: string;
  /** get_agent_job_status reports a failure here, not in errorMessage. */
  error?: { message?: string; code?: string };
  createdAt?: string;
  updatedAt?: string;
}

export function printJobList(res: { jobs?: AgentJobSummary[]; total?: number }): void {
  const jobs = res.jobs ?? [];
  if (jobs.length === 0) {
    out("No Ditto Code jobs found.");
    return;
  }
  printTable(
    ["JOB ID", "STATUS", "HARNESS", "TITLE / PROMPT"],
    jobs.map((j) => [
      j.id ?? j.jobId ?? "",
      j.status ?? "",
      j.harness ?? "pi",
      clip(j.title || j.prompt, 64),
    ]),
  );
  if (typeof res.total === "number" && res.total > jobs.length) {
    out(`\nShowing ${jobs.length} of ${res.total} jobs.`);
  }
}

export function printJobStatus(res: AgentJobSummary): void {
  const id = res.jobId ?? res.id ?? "(unknown)";
  out(`Job ${id}: ${res.status ?? "unknown"}`);
  if (res.title) out(`  Title:        ${res.title}`);
  if (res.workspaceId) out(`  Workspace:    ${res.workspaceId}`);
  if (res.projectFolder) out(`  Folder:       ${res.projectFolder}`);
  if (res.threadId) out(`  Thread:       ${res.threadId}`);
  if (res.parentJobId) out(`  Parent job:   ${res.parentJobId}`);
  if (res.resumeFromJobId) out(`  Resumed from: ${res.resumeFromJobId}`);
  if (res.sessionId) out(`  Session:      ${res.sessionId}`);
  if (res.hasCheckpoint !== undefined) {
    out(`  Checkpoint:   ${res.hasCheckpoint ? `saved${res.checkpointSavedAt ? ` at ${res.checkpointSavedAt}` : ""}` : "none"}`);
    if (res.hasCheckpoint && res.canResume !== undefined) out(`  Resumable:    ${res.canResume ? "yes" : "no"}`);
  }
  if (res.workspaceArchiveUrl) out(`  Archive:      ${res.workspaceArchiveUrl}`);
  if (res.recoveryIssue) out(`  Recovery:     ${res.recoveryIssue}`);
  if (res.harness || res.model) {
    out(`  Runtime:      ${[res.harness, res.model].filter(Boolean).join(" / ")}`);
  }
  const failure = res.error?.message || res.errorMessage;
  if (failure) out(`  Error:        ${failure}${res.error?.code ? ` (${res.error.code})` : ""}`);
  if (res.output) out(`\n${res.output.trim()}`);
}

export interface JobEventItem {
  id?: number;
  eventType?: string;
  payload?: unknown;
  createdAt?: string;
}

export function printJobEvents(res: { jobId?: string; status?: string; events?: JobEventItem[]; nextSinceId?: number }): void {
  const events = res.events ?? [];
  if (events.length === 0) {
    out(`No events for job ${res.jobId ?? ""} (status: ${res.status ?? "unknown"}).`);
    return;
  }
  printTable(
    ["ID", "TYPE", "TIME", "DETAIL"],
    events.map((e) => [
      String(e.id ?? ""),
      e.eventType ?? "",
      (e.createdAt ?? "").slice(0, 19),
      clip(typeof e.payload === "string" ? e.payload : JSON.stringify(e.payload ?? {}), 72),
    ]),
  );
  if (typeof res.nextSinceId === "number") {
    out(`\nNext cursor: --since ${res.nextSinceId}`);
  }
}

export interface JobArtifactItem {
  id?: string;
  title?: string;
  path?: string;
  artifactType?: string;
  fileType?: string;
  sizeBytes?: number;
}

export function printJobArtifacts(res: { artifacts?: JobArtifactItem[]; total?: number }): void {
  const items = res.artifacts ?? [];
  if (items.length === 0) {
    out("No artifacts for this job.");
    return;
  }
  printTable(
    ["ID", "TYPE", "PATH", "BYTES"],
    items.map((a) => [
      a.id ?? "",
      a.artifactType || a.fileType || "",
      a.path || a.title || "",
      String(a.sizeBytes ?? 0),
    ]),
  );
}

export interface WorkspaceFileItem {
  path?: string;
  size?: number;
  sizeBytes?: number;
}

export function printJobFiles(res: { workspaceId?: string; files?: WorkspaceFileItem[] }): void {
  const files = res.files ?? [];
  if (files.length === 0) {
    out("No workspace files recorded for this job.");
    return;
  }
  if (res.workspaceId) out(`Workspace ${res.workspaceId}:`);
  for (const f of files) {
    const size = f.size ?? f.sizeBytes;
    out(`  ${f.path ?? ""}${size !== undefined ? ` (${size} B)` : ""}`);
  }
}

export interface ReadJobFileResult {
  path?: string;
  content?: string;
  totalLines?: number;
  truncated?: boolean;
}

export function printJobFileContent(res: ReadJobFileResult): void {
  if (res.content !== undefined) {
    process.stdout.write(res.content);
    if (!res.content.endsWith("\n")) process.stdout.write("\n");
  }
  if (res.truncated) {
    out(`[truncated; total lines: ${res.totalLines ?? "unknown"}]`);
  }
}

export interface ThreadSettleResult {
  threadId?: string;
  status?: string;
  settled?: boolean;
  settledAt?: string | null;
}

export function printThreadSettle(res: ThreadSettleResult): void {
  const state = res.settled ? `settled (${res.settledAt ?? "now"})` : "active (unsettled)";
  out(`Thread ${res.threadId ?? ""}: ${state}`);
}

export interface TrackedPRItem {
  repository?: string;
  number?: number;
  url?: string;
  title?: string;
  state?: string;
  isDraft?: boolean;
  headSha?: string;
  reviewStatus?: string;
  ciStatus?: string;
  syncError?: string;
}

export function printThreadPRs(res: { threadId?: string; pullRequests?: TrackedPRItem[] }): void {
  const prs = res.pullRequests ?? [];
  if (prs.length === 0) {
    out(`No GitHub pull requests tracked on thread ${res.threadId ?? ""}.`);
    return;
  }
  printTable(
    ["PR", "STATE", "REVIEW", "CI", "HEAD", "TITLE"],
    prs.map((p) => [
      `${p.repository ?? ""}#${p.number ?? ""}`,
      p.isDraft ? "draft" : (p.state ?? "unknown"),
      p.reviewStatus ?? "none",
      p.ciStatus ?? "unknown",
      (p.headSha ?? "").slice(0, 7),
      clip(p.title || p.url, 48),
    ]),
  );
  for (const p of prs) {
    if (p.syncError) out(`  sync warning (${p.repository}#${p.number}): ${p.syncError}`);
  }
}

export function buildRunArgs(
  prompt: string,
  options: CodeOutputOptions & { repo?: string[]; model?: string; billing?: string; harness?: string },
): Record<string, unknown> {
  const args: Record<string, unknown> = { prompt: prompt.trim() };
  if (options.repo && options.repo.length > 0) {
    if (options.repo.length === 1) {
      args.repoUrl = options.repo[0];
    } else {
      args.repoUrls = options.repo;
    }
  }
  if (options.model) args.model = options.model;
  if (options.billing) args.billingMode = options.billing;
  if (options.harness) args.harness = options.harness;
  if (options.space) args.space = options.space;
  return args;
}

export function buildResumeArgs(jobId: string, prompt: string): Record<string, unknown> {
  const args: Record<string, unknown> = { jobId: jobId.trim() };
  if (prompt.trim()) args.prompt = prompt.trim();
  return args;
}

export function buildFollowUpArgs(
  jobId: string,
  prompt: string,
  options: CodeOutputOptions & { repo?: string[]; publish?: boolean; deploy?: boolean },
): Record<string, unknown> {
  const args: Record<string, unknown> = {
    jobId: jobId.trim(),
    prompt: prompt.trim(),
  };
  if (options.repo && options.repo.length > 0) args.repoUrls = options.repo;
  if (options.publish) args.publish = true;
  if (options.deploy) args.deploy = true;
  if (options.space) args.space = options.space;
  return args;
}

// --- Coding tasks on your own machines (start_coding_task & friends) ---

export interface CodingMachine {
  id: string;
  name: string;
  kind: string;
  presence?: string;
  online?: boolean;
  sessionStart?: boolean;
  projects?: string[];
  harnesses?: string[];
  note?: string;
}

export interface CodingTaskResult {
  target: string;
  status: string;
  machine?: string;
  threadId?: string;
  harness?: string;
  project?: string;
  errorCode?: string;
  error?: string;
}

export interface CodingTaskRow {
  threadId: string;
  title?: string;
  harness?: string;
  host?: string;
  online?: boolean;
  updatedAt?: string;
}

export function buildSpawnArgs(
  prompt: string,
  options: { on?: string[]; project?: string; harness?: string; model?: string; endpoint?: string; inference?: string; worktree?: string | boolean; title?: string; repo?: string },
): Record<string, unknown> {
  const targets = (options.on ?? []).flatMap((t) => t.split(",")).map((t) => t.trim()).filter(Boolean);
  if (targets.length === 0) throw new Error("--on is required: a machine id or name from `heyditto code machines`, or cloud (repeatable)");
  const args: Record<string, unknown> = { targets, prompt: prompt.trim() };
  if (options.project) args.project = options.project;
  if (options.harness) args.harness = options.harness;
  if (options.model) args.model = options.model;
  if (options.endpoint) args.endpoint = options.endpoint;
  if (options.inference) args.inference = options.inference;
  if (options.title) args.title = options.title;
  if (options.repo) args.repo_url = options.repo;
  if (options.worktree === true) args.worktree = "true";
  else if (typeof options.worktree === "string" && options.worktree) args.worktree = options.worktree;
  return args;
}

export function printCodingMachines(out: { machines?: CodingMachine[] }): void {
  const machines = out.machines ?? [];
  if (machines.length === 0) {
    process.stdout.write("No machines. Turn on \"Let Ditto start coding sessions on this computer\" in Ditto Desktop, or run `heyditto host --project <dir>`.\n");
    return;
  }
  printTable(
    ["NAME", "ID", "STATE", "PROJECTS", "HARNESSES"],
    machines.map((m) => [
      m.name,
      m.id,
      m.sessionStart ? "ready" : (m.presence ?? (m.online ? "online" : "offline")),
      (m.projects ?? []).join(",") || "-",
      (m.harnesses ?? []).join(",") || "-",
    ]),
  );
  for (const m of machines) if (m.note && !m.sessionStart) process.stdout.write(`  ${m.name}: ${m.note}\n`);
}

export function printCodingTaskResults(out: { status?: string; results?: CodingTaskResult[] }): number {
  let failed = 0;
  for (const r of out.results ?? []) {
    const where = r.machine ?? r.target;
    if (r.status === "started") {
      process.stdout.write(`started  ${where}  ${r.harness ?? ""} in ${r.project ?? ""}  thread ${r.threadId}\n`);
    } else if (r.status === "starting") {
      process.stdout.write(`starting ${where}  not confirmed yet; check \`heyditto code tasks\` before retrying\n`);
    } else if (r.status === "awaiting_approval") {
      process.stdout.write(`planned  ${where}  approve it in Ditto (Code → Your tasks)\n`);
    } else {
      failed += 1;
      process.stdout.write(`failed   ${where}  ${r.error ?? r.errorCode ?? "could not start"}\n`);
    }
  }
  return failed > 0 ? 1 : 0;
}

export function printCodingTasks(out: { tasks?: CodingTaskRow[] }): void {
  const tasks = out.tasks ?? [];
  if (tasks.length === 0) {
    process.stdout.write("No coding tasks on your machines.\n");
    return;
  }
  printTable(
    ["THREAD", "MACHINE", "HARNESS", "STATE", "TITLE"],
    tasks.map((t) => [t.threadId, t.host ?? "-", t.harness ?? "-", t.online ? "live" : "offline", t.title ?? ""]),
  );
}

export function registerCodeCommands(
  program: Command,
  addExamples: (c: Command, ex: string) => Command,
  outputOption: () => Option,
  callRendered: CallRendered,
): void {
  const code = program
    .command("code")
    .description("launch, continue, and inspect Ditto Code jobs, threads, and tracked GitHub PRs")
    .summary("run and manage Ditto Code tasks")
    .showHelpAfterError();

  const addCommon = (c: Command): Command => c.addOption(spaceOption()).addOption(outputOption()).addOption(jsonAlias());

  addCommon(
    code
      .command("run <prompt...>")
      .alias("start")
      .description("plan a new Ditto Code job for approval (keeps explicit approval before Cloud Run spend)")
      .option("--repo <url>", "GitHub repository URL to include (repeatable)", collect, [])
      .option("--model <id>", "model override")
      .addOption(new Option("--billing <mode>", "billing mode").choices(["ditto_tokens", "byok_openrouter"]))
      .addOption(new Option("--harness <kind>", "execution harness").choices(["pi", "claude-code", "codex", "cursor", "antigravity"])),
  ).action(async (parts: string[], options: CodeOutputOptions & { repo?: string[]; model?: string; billing?: string; harness?: string }) => {
    const prompt = parts.join(" ").trim();
    if (!prompt) throw new Error("prompt is required");
    await callRendered<JobProposalOutput>("execute_agent_job", buildRunArgs(prompt, options), resolveOutput(options), printJobProposal);
  });

  const addOwn = (c: Command): Command => c.addOption(outputOption()).addOption(jsonAlias());

  // No --space: resume_agent_job finds the job by id alone, and the run stays in that job's space.
  addOwn(
    code
      .command("resume <jobId> [prompt...]")
      .description("continue a failed or cancelled job from its saved checkpoint, after you approve it in Ditto"),
  ).action(async (jobId: string, parts: string[] = [], options: CodeOutputOptions) => {
    const prompt = parts.join(" ").trim();
    await callRendered<JobProposalOutput>("resume_agent_job", buildResumeArgs(jobId, prompt), resolveOutput(options), printJobProposal);
  });

  addOwn(
    code
      .command("machines")
      .description("list your machines that can run coding tasks (Ditto Desktop or heyditto host) and Ditto Cloud"),
  ).action(async (options: CodeOutputOptions) => {
    await callRendered<{ machines?: CodingMachine[] }>("list_coding_machines", {}, resolveOutput(options), printCodingMachines);
  });

  addOwn(
    code
      .command("spawn <prompt...>")
      .description("start a coding task on one or more of your machines and/or Ditto Cloud at once")
      .option("--on <machine>", "machine id or name from `heyditto code machines`, or cloud (repeatable or comma-separated)", collect, [])
      .option("--project <name>", "project on the machine (optional when it has one)")
      .option("--harness <id>", "coding harness on the machine, e.g. claude-code or codex (default: its first startable one)")
      .option("--model <id>", "model id")
      .option("--endpoint <slug>", "Ditto endpoint the session runs against (needed when the machine has no default)")
      .addOption(new Option("--inference <route>", "router bills Ditto credits; cliproxy/native use the machine's own proxy or subscription").choices(["router", "cliproxy", "native"]))
      .option("--worktree [branch]", "start in a new git worktree (optionally named)")
      .option("--title <text>", "task title")
      .option("--repo <url>", "Ditto Cloud: GitHub repository URL"),
  ).action(async (parts: string[], options: CodeOutputOptions & { on?: string[]; project?: string; harness?: string; model?: string; endpoint?: string; inference?: string; worktree?: string | boolean; title?: string; repo?: string }) => {
    const prompt = parts.join(" ").trim();
    if (!prompt) throw new Error("prompt is required");
    await callRendered<{ results?: CodingTaskResult[] }>("start_coding_task", buildSpawnArgs(prompt, options), resolveOutput(options), printCodingTaskResults);
  });

  addOwn(
    code
      .command("tasks")
      .description("list coding tasks running on your machines")
      .option("--online", "only tasks whose machine is online"),
  ).action(async (options: CodeOutputOptions & { online?: boolean }) => {
    await callRendered<{ tasks?: CodingTaskRow[] }>("list_coding_tasks", options.online ? { online_only: true } : {}, resolveOutput(options), printCodingTasks);
  });

  addCommon(
    code
      .command("followup <jobId> <prompt...>")
      .alias("continue")
      .description("send a workspace-preserving follow-up to an existing Ditto Code job (refuses running jobs; publish/deploy always keeps approval)")
      .option("--repo <url>", "additional GitHub repository URL (repeatable)", collect, [])
      .option("--publish", "mark this follow-up as publishing artifacts or an app")
      .option("--deploy", "mark this follow-up as deploying an app or live site"),
  ).action(async (jobId: string, parts: string[], options: CodeOutputOptions & { repo?: string[]; publish?: boolean; deploy?: boolean }) => {
    const prompt = parts.join(" ").trim();
    if (!prompt) throw new Error("prompt is required");
    await callRendered<JobProposalOutput>("followup_agent_job", buildFollowUpArgs(jobId, prompt, options), resolveOutput(options), printJobProposal);
  });

  addCommon(
    code
      .command("list")
      .alias("ls")
      .description("list Ditto Code jobs")
      .option("--status <status>", "filter by status (awaiting_approval, pending, running, completed, failed, cancelled)")
      .option("--limit <n>", "max jobs to return", "20")
      .option("--offset <n>", "pagination offset", "0"),
  ).action(async (options: CodeOutputOptions & { status?: string; limit?: string; offset?: string }) => {
    const args: Record<string, unknown> = {
      limit: Number(options.limit ?? 20),
      offset: Number(options.offset ?? 0),
    };
    if (options.status) args.status = options.status;
    if (options.space) args.space = options.space;
    await callRendered<{ jobs?: AgentJobSummary[]; total?: number }>("list_agent_jobs", args, resolveOutput(options), printJobList);
  });

  addCommon(
    code
      .command("status <jobId>")
      .description("show status, checkpoint, workspace, and output for a Ditto Code job"),
  ).action(async (jobId: string, options: CodeOutputOptions) => {
    const args: Record<string, unknown> = { job_id: jobId.trim() };
    if (options.space) args.space = options.space;
    await callRendered<AgentJobSummary>("get_agent_job_status", args, resolveOutput(options), printJobStatus);
  });

  addCommon(
    code
      .command("events <jobId>")
      .description("read a Ditto Code job's event timeline")
      .option("--since <id>", "return events with id > since", "0")
      .option("--limit <n>", "max events (default 50, max 200)", "50"),
  ).action(async (jobId: string, options: CodeOutputOptions & { since?: string; limit?: string }) => {
    const args: Record<string, unknown> = {
      job_id: jobId.trim(),
      since_id: Number(options.since ?? 0),
      limit: Number(options.limit ?? 50),
    };
    if (options.space) args.space = options.space;
    await callRendered<{ jobId?: string; status?: string; events?: JobEventItem[]; nextSinceId?: number }>(
      "get_agent_job_events",
      args,
      resolveOutput(options),
      printJobEvents,
    );
  });

  addCommon(
    code
      .command("artifacts <jobId>")
      .description("list artifacts produced by a Ditto Code job")
      .option("--type <artifactType>", "filter by artifact type")
      .option("--file-type <ext>", "filter by file type")
      .option("--limit <n>", "max items (default 50)", "50")
      .option("--offset <n>", "pagination offset", "0"),
  ).action(async (jobId: string, options: CodeOutputOptions & { type?: string; fileType?: string; limit?: string; offset?: string }) => {
    const args: Record<string, unknown> = {
      job_id: jobId.trim(),
      limit: Number(options.limit ?? 50),
      offset: Number(options.offset ?? 0),
    };
    if (options.type) args.artifact_type = options.type;
    if (options.fileType) args.file_type = options.fileType;
    if (options.space) args.space = options.space;
    await callRendered<{ artifacts?: JobArtifactItem[]; total?: number }>(
      "list_agent_job_artifacts",
      args,
      resolveOutput(options),
      printJobArtifacts,
    );
  });

  addCommon(
    code
      .command("files <jobId>")
      .description("list workspace files created or modified by a Ditto Code job")
      .option("--pattern <glob>", "optional filename glob pattern")
      .option("--limit <n>", "max files (default 100)", "100"),
  ).action(async (jobId: string, options: CodeOutputOptions & { pattern?: string; limit?: string }) => {
    const args: Record<string, unknown> = {
      job_id: jobId.trim(),
      limit: Number(options.limit ?? 100),
    };
    if (options.pattern) args.pattern = options.pattern;
    if (options.space) args.space = options.space;
    await callRendered<{ workspaceId?: string; files?: WorkspaceFileItem[] }>(
      "list_agent_job_files",
      args,
      resolveOutput(options),
      printJobFiles,
    );
  });

  addCommon(
    code
      .command("read-file <jobId> <filePath>")
      .description("read a line-paginated file from a Ditto Code job workspace (secrets redacted)")
      .option("--offset <n>", "0-based starting line", "0")
      .option("--limit <n>", "max lines (default 200, max 500)", "200"),
  ).action(async (jobId: string, filePath: string, options: CodeOutputOptions & { offset?: string; limit?: string }) => {
    const args: Record<string, unknown> = {
      job_id: jobId.trim(),
      path: filePath,
      offset: Number(options.offset ?? 0),
      limit: Number(options.limit ?? 200),
    };
    if (options.space) args.space = options.space;
    await callRendered<ReadJobFileResult>("read_agent_job_file", args, resolveOutput(options), printJobFileContent);
  });

  addCommon(
    code
      .command("cancel <jobId>")
      .description("cancel a pending, awaiting_approval, or running Ditto Code job"),
  ).action(async (jobId: string, options: CodeOutputOptions) => {
    const args: Record<string, unknown> = { job_id: jobId.trim() };
    if (options.space) args.space = options.space;
    await callRendered<{ jobId?: string; status?: string }>("cancel_agent_job", args, resolveOutput(options), (r) => {
      out(`Job ${r.jobId ?? jobId}: ${r.status ?? "cancelled"}`);
    });
  });

  addCommon(
    code
      .command("settle <threadId>")
      .description("mark a Ditto Code thread as settled (done for now)"),
  ).action(async (threadId: string, options: CodeOutputOptions) => {
    const args: Record<string, unknown> = { thread_id: threadId.trim() };
    if (options.space) args.space = options.space;
    await callRendered<ThreadSettleResult>("settle_code_thread", args, resolveOutput(options), printThreadSettle);
  });

  addCommon(
    code
      .command("unsettle <threadId>")
      .description("mark a settled Ditto Code thread as active again"),
  ).action(async (threadId: string, options: CodeOutputOptions) => {
    const args: Record<string, unknown> = { thread_id: threadId.trim() };
    if (options.space) args.space = options.space;
    await callRendered<ThreadSettleResult>("unsettle_code_thread", args, resolveOutput(options), printThreadSettle);
  });

  addCommon(
    code
      .command("prs <threadId>")
      .description("show tracked GitHub PR state (open/draft/merged/closed, head SHA, review, CI) for a Ditto Code thread")
      .option("--refresh", "force a fresh GitHub status check"),
  ).action(async (threadId: string, options: CodeOutputOptions & { refresh?: boolean }) => {
    const args: Record<string, unknown> = {
      thread_id: threadId.trim(),
      refresh: options.refresh === true,
    };
    if (options.space) args.space = options.space;
    await callRendered<{ threadId?: string; pullRequests?: TrackedPRItem[] }>(
      "get_thread_pull_requests",
      args,
      resolveOutput(options),
      printThreadPRs,
    );
  });

  code
    .command("quota")
    .description("check Ditto Code concurrency capacity, queue state, token balance, and recent spend")
    .addOption(outputOption())
    .addOption(jsonAlias())
    .action(async (options: CodeOutputOptions) => {
      await callRendered<CodeQuotaResult>(
        "get_ditto_code_quota",
        {},
        resolveOutput(options),
        printCodeQuota,
      );
    });

  addExamples(
    code,
    `  heyditto code run "Fix the failing unit test" --repo https://github.com/org/repo
  heyditto code resume <job-id> "Continue from the saved checkpoint"
  heyditto code followup <job-id> "Add a printable checklist"
  heyditto code followup <job-id> "Publish to production" --publish
  heyditto code status <job-id>
  heyditto code files <job-id>
  heyditto code read-file <job-id> README.md
  heyditto code settle <thread-id>
  heyditto code quota
  heyditto code machines
  heyditto code spawn "Fix the flaky test" --on mac-mini --on cloud --repo https://github.com/org/repo --worktree
  heyditto code tasks --online
  heyditto code prs <thread-id> --refresh`,
  );
}

interface CodeQuotaResult {
  concurrency?: {
    canLaunchNow?: boolean;
    inUse?: number;
    limit?: number;
    available?: number;
    blockedBy?: string;
    globalAtCapacity?: boolean;
  };
  queue?: {
    count?: number;
    longestWaitSeconds?: number;
  };
  spend?: {
    windowDays?: number;
    computeMillicents?: number;
    llmMillicents?: number;
    jobCount?: number;
  };
  billing?: {
    dittoTokenBalance?: number;
    dittoTokensAvailable?: boolean;
  };
}

function printCodeQuota(res: CodeQuotaResult): void {
  const c = res.concurrency;
  const q = res.queue;
  const s = res.spend;
  const b = res.billing;
  if (!c && !q && !s && !b) {
    out(JSON.stringify(res, null, 2));
    return;
  }
  if (c) {
    const state = c.canLaunchNow ? "ready" : `blocked${c.blockedBy ? ` (${c.blockedBy})` : ""}`;
    out(`Concurrency: ${c.inUse ?? 0}/${c.limit ?? 0} in use, ${c.available ?? 0} free [${state}]`);
  }
  if (q) {
    const wait = q.longestWaitSeconds ? ` (longest wait ${q.longestWaitSeconds}s)` : "";
    out(`Queue:       ${q.count ?? 0} waiting${wait}`);
  }
  if (b && b.dittoTokenBalance !== undefined) {
    out(`Tokens:      ${b.dittoTokenBalance}${b.dittoTokensAvailable === false ? " (insufficient)" : ""}`);
  }
  if (s) {
    const totalUsd = (((s.computeMillicents ?? 0) + (s.llmMillicents ?? 0)) / 100_000).toFixed(4);
    out(`Spend (${s.windowDays ?? 0}d): $${totalUsd} across ${s.jobCount ?? 0} job(s)`);
  }
}
