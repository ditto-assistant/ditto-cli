import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Command } from "commander";
import { DittoConfigError, DittoConfigNotFound, loadDittoConfig, slugify, summarize } from "./load.js";
import { CONFIG_FILE, DITTO_DIR, ENDPOINTS_DIR, MISE_FILE, WORKFLOWS_DIR, type WorkflowDecl } from "./types.js";
import { type McpCall, type WorkflowApplyResult, callApplyWorkflow, formatWorkflowPlan, workflowApplyArgs } from "./workflows.js";
import { type ApplyPlan, ProfileError, applyPlan, planProfile } from "./profiles.js";
import { MISE_TOOL_FOR_TYPE } from "../teleport/catalog.js";
import { type CapturePlan, discoverWorkspace } from "../teleport/workspace.js";
import { formatBytes } from "../teleport/types.js";

function out(line: string): void {
  process.stdout.write(line + "\n");
}
function err(line: string): void {
  process.stderr.write(line + "\n");
}

/** Runs `fn` with one connected Ditto MCP client (cli.ts owns the connection and auth). */
export type WithMcp = <T>(fn: (call: McpCall) => Promise<T>) => Promise<T>;

/** `heyditto repo init|validate|show|apply` — the repository's `.ditto/` contract. */
export function registerConfigCommands(program: Command, addExamples: (c: Command, ex: string) => Command, withMcp: WithMcp): void {
  const config = program.command("repo").description("scaffold, validate and inspect a repository's .ditto/ configuration");
  addExamples(
    config
      .command("init [path]")
      .description("write a starter .ditto/ (config.toml + mise.toml) from the projects detected in a repository")
      .option("--force", "overwrite existing .ditto files")
      .action(cmdInit),
    `  heyditto repo init              scaffold .ditto/ for the current repository
  heyditto repo init ~/code/app   scaffold for another checkout`,
  );
  config
    .command("validate [path]")
    .description("validate .ditto/config.toml, .ditto/endpoints/*.toml, .ditto/workflows/*.toml and the mise choice; exit 1 on any problem")
    .option("--workspace <dir>", "parent folder whose .ditto/ supplies defaults")
    .action(async (pathArg: string | undefined, options: { workspace?: string }) => {
      const dir = path.resolve(pathArg ?? process.cwd());
      try {
        const eff = await loadDittoConfig(dir, { workspaceDir: options.workspace });
        for (const w of eff.warnings) err(`warning: ${w}`);
        const memNote = eff.memory?.defaultSpace ? `, memory space: ${eff.memory.defaultSpace}` : "";
        out(`ok: ${path.join(DITTO_DIR, CONFIG_FILE)} is valid (schema v${eff.config.version}, ${Object.keys(eff.endpoints).length} endpoint(s), ${Object.keys(eff.workflows).length} workflow(s)${memNote}, mise: ${eff.misePath || "none"}, digest ${summarize(eff).digest.slice(0, 12)})`);
      } catch (e) {
        if (e instanceof DittoConfigNotFound) {
          err(`no ${DITTO_DIR}/${CONFIG_FILE} in ${dir}; run \`heyditto repo init\` to create one`);
        } else if (e instanceof DittoConfigError) {
          err(e.message);
        } else {
          throw e;
        }
        process.exitCode = 1;
      }
    });
  addExamples(
    config
      .command("apply [path]")
      .description("create or update the Router endpoints in .ditto/endpoints/*.toml and the workflows in .ditto/workflows/*.toml; everything is planned before anything is written")
      .option("--profile <name>", "apply only this endpoint profile (workflows are skipped)")
      .option("--dry-run", "print what would change and write nothing")
      .option("--json", "machine-readable output")
      .action((pathArg: string | undefined, options: ApplyOptions) => cmdApply(pathArg, options, withMcp)),
    `  heyditto repo apply --dry-run          show what each profile and workflow would change
  heyditto repo apply                    make your endpoints and workflows match the repository
  heyditto repo apply --profile dev      apply one endpoint profile

Workflows (.ditto/workflows/<slug>.toml) are upserted by slug with the
apply_workflow tool; see \`heyditto workflows apply --help\` for the schema.`,
  );
  config
    .command("show [path]")
    .description("print the effective configuration with the layer each table came from")
    .option("--workspace <dir>", "parent folder whose .ditto/ supplies defaults")
    .option("--json", "machine-readable output")
    .action(async (pathArg: string | undefined, options: { workspace?: string; json?: boolean }) => {
      const dir = path.resolve(pathArg ?? process.cwd());
      try {
        const eff = await loadDittoConfig(dir, { workspaceDir: options.workspace });
        if (options.json) {
          out(JSON.stringify({ ...eff, summary: summarize(eff) }, null, 2));
          return;
        }
        out(`repository: ${eff.config.repository.name}   digest: ${summarize(eff).digest.slice(0, 12)}   layers: ${eff.layers.join(" < ") || "defaults"}`);
        for (const [table, src] of Object.entries(eff.sources).sort()) {
          out(`  ${table.padEnd(24)} ${src.layer}${src.path ? `  (${path.relative(dir, src.path)})` : ""}`);
        }
        out(`  mise: ${eff.misePath || "none"}`);
        if (eff.memory) {
          const hooks = eff.memory.hooks
            ? Object.entries({
                before_save: eff.memory.hooks.beforeSave,
                after_save: eff.memory.hooks.afterSave,
                before_update: eff.memory.hooks.beforeUpdate,
                after_update: eff.memory.hooks.afterUpdate,
                before_search: eff.memory.hooks.beforeSearch,
                after_search: eff.memory.hooks.afterSearch,
              })
                .filter(([, v]) => Boolean(v))
                .map(([k, v]) => `${k}=${v}`)
            : [];
          out(`  memory: space=${eff.memory.defaultSpace ?? "main"}${eff.memory.defaultSource ? `, source=${eff.memory.defaultSource}` : ""}${hooks.length ? `, hooks=[${hooks.join(", ")}]` : ""}`);
        }
        for (const [slug, w] of Object.entries(eff.workflows)) {
          const sched = !w.schedule || w.schedule.manual
            ? "manual"
            : w.schedule.event
              ? "on event"
              : w.schedule.memory_hooks
              ? `on ${w.schedule.memory_hooks.join(", ")}`
              : `${w.schedule.cron}${w.schedule.timezone ? ` (${w.schedule.timezone})` : ""}`;
          out(`  workflow ${slug}: ${w.name} -> ${w.space ?? "personal"}, ${w.steps.length} step(s), schedule ${sched}${w.enabled === false ? ", paused" : ""}${w.managed === false ? ", managed = false" : ""}`);
          for (const st of w.steps) {
            if (st.goal_file) out(`    step ${st.key}: goal_file ${st.goal_file}`);
            if (st.script_file) out(`    step ${st.key}: script_file ${st.script_file}`);
          }
        }
        for (const w of eff.warnings) err(`warning: ${w}`);
      } catch (e) {
        if (e instanceof DittoConfigNotFound || e instanceof DittoConfigError) {
          err(e.message);
          process.exitCode = 1;
          return;
        }
        throw e;
      }
    });
}

interface ApplyOptions {
  profile?: string;
  dryRun?: boolean;
  json?: boolean;
}

interface WorkflowPlan {
  slug: string;
  file: string;
  space?: string;
  args: Record<string, unknown>;
  plan: WorkflowApplyResult;
  result?: WorkflowApplyResult;
  applied: boolean;
  /** Why the write failed; set only on the entry that failed. */
  error?: string;
}

async function cmdApply(pathArg: string | undefined, options: ApplyOptions, withMcp: WithMcp): Promise<void> {
  const dir = path.resolve(pathArg ?? process.cwd());
  let eff;
  try {
    eff = await loadDittoConfig(dir);
  } catch (e) {
    if (e instanceof DittoConfigNotFound || e instanceof DittoConfigError) {
      err(e.message);
      process.exitCode = 1;
      return;
    }
    throw e;
  }
  const names = options.profile ? [options.profile] : Object.keys(eff.endpoints).sort();
  // --profile narrows the run to one endpoint profile; workflows only apply in a full run.
  const workflows = options.profile ? [] : Object.values(eff.workflows);
  if (names.length === 0 && workflows.length === 0) {
    err(`no profiles in ${path.join(DITTO_DIR, ENDPOINTS_DIR)}/`);
    process.exitCode = 1;
    return;
  }
  const profileDir = path.join(dir, DITTO_DIR, ENDPOINTS_DIR);
  const results: Array<ApplyPlan & { applied: boolean; error?: string }> = [];
  for (const name of names) {
    const decl = eff.endpoints[name];
    if (!decl) {
      err(`no profile named ${name}; have: ${Object.keys(eff.endpoints).join(", ")}`);
      process.exitCode = 1;
      return;
    }
    if (!decl.managed) {
      if (!options.json) out(`${name}: managed = false, skipped`);
      continue;
    }
    let plan: ApplyPlan;
    try {
      plan = await planProfile(decl, profileDir);
    } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      err(e.message);
      process.exitCode = 1;
      return;
    }
    results.push({ ...plan, applied: false });
  }

  // Workflows are planned with apply_workflow dry_run = true, all of them,
  // before ANY endpoint or workflow is written: a bad goal or an unknown tool
  // in the last workflow must not leave the endpoints and first workflows
  // half-applied.
  const dittoDir = path.join(dir, DITTO_DIR);
  const managed: WorkflowDecl[] = [];
  for (const w of workflows) {
    if (w.managed === false) {
      if (!options.json) out(`workflow ${w.slug}: managed = false, skipped`);
      continue;
    }
    managed.push(w);
  }
  const flows: WorkflowPlan[] = [];
  const write = async (call?: McpCall): Promise<void> => {
    if (call) {
      for (const w of managed) {
        const file = eff.sources[`workflows.${w.slug}`]?.path ?? path.join(dittoDir, WORKFLOWS_DIR, `${w.slug}.toml`);
        const args = await workflowApplyArgs(w, file, dittoDir, true);
        try {
          flows.push({ slug: w.slug, file, space: w.space, args, plan: await callApplyWorkflow(call, args), applied: false });
        } catch (e) {
          // Reported under --json as a failed plan, not as an absent workflow.
          flows.push({ slug: w.slug, file, space: w.space, args, plan: { action: "failed" }, applied: false, error: (e as Error).message });
          throw e;
        }
      }
    }
    for (const result of results) {
      const where = result.owner.kind === "org" ? `@${result.owner.org}` : "personal";
      if (!options.json) {
        out(`${result.profile} -> ${where}/${result.slug}: ${result.action}${options.dryRun && result.action !== "unchanged" ? " (dry run)" : ""}`);
        for (const [field, [from, to]] of Object.entries(result.changes)) {
          out(`  ${field}: ${JSON.stringify(from) ?? "unset"} -> ${JSON.stringify(to)}`);
        }
      }
      // applied is set only once the write succeeded; a failure is recorded
      // on this entry so --json tells failed apart from never attempted.
      if (!options.dryRun && result.action !== "unchanged") {
        try {
          await applyPlan(result);
        } catch (e) {
          result.error = (e as Error).message;
          throw e;
        }
        result.applied = true;
      }
    }
    for (const f of flows) {
      if (!options.json) for (const line of formatWorkflowPlan(f.slug, f.space, f.plan, !!options.dryRun)) out(line);
    }
    if (!call || options.dryRun) return;
    for (const f of flows) {
      if (f.plan.action === "unchanged") continue;
      try {
        f.result = await callApplyWorkflow(call, { ...f.args, dry_run: false });
      } catch (e) {
        f.error = (e as Error).message;
        throw e;
      }
      f.applied = true;
      if (!options.json) out(`workflow ${f.slug}: ${f.result.status ?? "applied"}${f.result.link ? `  ${f.result.link}` : ""}`);
    }
  };
  // A repository without workflows never opens an MCP connection. Either way a
  // failure is reported, and under --json the report below still prints:
  // earlier endpoints or workflows may already have been applied, and
  // automation needs to see which.
  try {
    await (managed.length ? withMcp(write) : write());
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    err(e instanceof DittoConfigError ? e.message : `error: ${e.message}`);
    process.exitCode = 1;
  }
  if (options.json) {
    out(JSON.stringify([
      ...results.map(({ body: _body, ...r }) => r),
      ...flows.map((f) => ({ workflow: f.slug, file: path.relative(dir, f.file), space: f.space ?? "personal", action: f.plan.action, changes: f.plan.changes ?? [], plan: f.plan, ...(f.result ? { result: f.result } : {}), applied: f.applied, ...(f.error ? { error: f.error } : {}) })),
    ], null, 2));
  }
}

async function cmdInit(pathArg: string | undefined, options: { force?: boolean }): Promise<void> {
  const dir = path.resolve(pathArg ?? process.cwd());
  const discovery = await discoverWorkspace(dir, { maxDepth: 2 });
  const types = [...new Set(discovery.projects.flatMap((p) => p.types))];
  const tools = [...new Set(types.map((t) => MISE_TOOL_FOR_TYPE[t]).filter(Boolean))];
  const dittoDir = path.join(dir, DITTO_DIR);
  await mkdir(path.join(dittoDir, "endpoints"), { recursive: true });
  const configPath = path.join(dittoDir, CONFIG_FILE);
  const misePath = path.join(dittoDir, MISE_FILE);
  const rootMise = path.join(dir, MISE_FILE);
  if (!options.force && (await exists(configPath))) {
    err(`${path.relative(process.cwd(), configPath)} exists; pass --force to overwrite`);
    process.exitCode = 1;
    return;
  }
  // repository.name must start with a letter or digit; slugify (kept identical to
  // the backend's, which feeds the digest) can leave a leading underscore.
  const name = slugify(path.basename(dir)).replace(/^_+/, "") || "repo";
  const labels = discovery.projects.filter((p) => p.labels.length).map((p) => `${p.relPath}: ${p.labels.join(", ")}`);
  const config = `# Ditto repository configuration — see https://heyditto.ai/docs/ditto-config
version = 1

[repository]
name = "${name}"
# default_endpoint = "work"   # a name from .ditto/endpoints/ or an existing endpoint slug

[teleport]
# capture_roots = ["."]
# exclude = ["fixtures/large/"]     # on top of the built-in and per-language rules
# include = ["vendor/"]             # force a path back in
# required_mirrors = ["ditto-primary", "ditto-secondary"]

[teleport.harness]
kind = "auto"          # auto | claude-code | codex | none
session = "latest"     # latest | explicit

[teleport.offload]
unpushed = "refuse"    # refuse | acknowledge

[environment]
${(await exists(rootMise)) ? 'mise_config = "mise.toml"' : `mise_config = "${DITTO_DIR}/${MISE_FILE}"`}
# [environment.vars]
# DITTO_ENV = "local"
# [environment.secrets]
# OPENAI_API_KEY = "secret://openai/api-key"   # references only, never values

[tasks]
# setup = "mise:setup"
# test = "npm test"

[policy.repair]
max_attempts = 3
install_only = true
`;
  await writeFile(configPath, config);
  out(`wrote ${path.relative(process.cwd(), configPath)}`);
  if (!(await exists(rootMise)) && (options.force || !(await exists(misePath)))) {
    const toolLines = tools.length ? tools.map((t) => `${t} = "latest"   # pin a version before relying on it`).join("\n") : "# node = \"22\"";
    await writeFile(
      misePath,
      `# Tools, environment and tasks for this repository (https://mise.jdx.dev).
# Detected: ${labels.join("; ") || "no known project types"}
[tools]
${toolLines}

[env]
# NON-secret values only; secrets live in Ditto Secrets and are referenced from .ditto/config.toml

[tasks.setup]
run = "echo 'declare your setup here'"
`,
    );
    out(`wrote ${path.relative(process.cwd(), misePath)}`);
  } else if (await exists(rootMise)) {
    out(`kept existing ${MISE_FILE} (declared as environment.mise_config)`);
  }
  await writeFile(path.join(dittoDir, ".gitignore"), "local.toml\n");
  out(`wrote ${path.relative(process.cwd(), path.join(dittoDir, ".gitignore"))}`);
  for (const l of labels) out(`  detected ${l}`);
  out("next: review .ditto/config.toml, then `heyditto repo validate` and `heyditto teleport plan`");
}

async function exists(p: string): Promise<boolean> {
  return stat(p).then(() => true, () => false);
}

/** Human rendering of a capture plan. */
export function formatCapturePlan(plan: CapturePlan): string[] {
  const lines: string[] = [];
  lines.push(`${plan.kind === "repo" ? "repository" : "folder"} ${plan.root}: ${plan.repos.length} repo(s), ${formatBytes(plan.totals.includedBytes)} to capture, ${formatBytes(plan.totals.excludedBytes)} excluded`);
  for (const r of plan.repos) {
    const kinds = r.projects.map((p) => `${p.relPath === "." ? "" : p.relPath + ": "}${p.labels.join("/") || "unknown"}`).join(", ");
    lines.push(`  ${r.relPath}  [${r.kind}]  ${kinds}`);
    lines.push(`    include ${formatBytes(r.includedBytes)} in ${r.includedFiles} files${r.estimatePartial ? " (estimate partial)" : ""}`);
    for (const rule of r.rules.filter((x) => x.bytes > 0 || x.source === "config").sort((a, b) => b.bytes - a.bytes)) {
      lines.push(`    exclude ${rule.pattern.padEnd(40)} ${formatBytes(rule.bytes).padStart(10)}  ${rule.reason}`);
    }
    if (r.excludedEstimatePartial) lines.push("    note: excluded sizes are a lower bound (too many files to count)");
    for (const inc of r.includes) lines.push(`    force-include ${inc}  (.ditto teleport.include)`);
    for (const t of r.trackedArtifacts) lines.push(`    note: ${t} is git-tracked; excluded from the working tree but its bytes remain in history packs`);
    if (r.dittoConfig) lines.push(`    .ditto: digest ${r.dittoConfig.digest.slice(0, 12)} (${(r.dittoConfig.layers ?? []).join(" < ") || "defaults"})${r.dittoConfig.misePath ? `, mise ${r.dittoConfig.misePath}` : ""}`);
    for (const w of r.configWarnings) lines.push(`    warning: ${w}`);
  }
  for (const s of plan.symlinks) lines.push(`  symlink ${s.relPath} → ${s.target}: ${s.status}`);
  for (const u of plan.unrelated) lines.push(`  unrelated: ${u}  (not part of any project; blocks a whole-folder offload)`);
  for (const c of plan.conflicts) lines.push(`  conflict: ${c}`);
  if (plan.repos.length === 0) lines.push("  no repositories found");
  return lines;
}

/** Read helper for tests and scripts. */
export async function readText(p: string): Promise<string> {
  return readFile(p, "utf8");
}
