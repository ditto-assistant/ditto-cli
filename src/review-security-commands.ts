import { type Command, Option } from "commander";
import { apiFetch, type Company, resolveCompany } from "./api.js";
import { reviewGit } from "./review-snapshot.js";
import { readStoredAuth } from "./store.js";

/**
 * HeyDitto Security Review & Code Augmentation CLI (`heyditto review security`,
 * aliased as `heyditto review pentest`).
 *
 * Talks to the same `/api/v5/review/.../pentest*` control-plane routes as the
 * developer console (`developer.heyditto.ai`), enforcing the backend's
 * `agentic_pentest` feature flag and workspace manager permissions.
 */

export const SECURITY_MODES = ["local_sandbox", "authorized_staging", "authorized_prod_readonly"] as const;
export type SecurityMode = (typeof SECURITY_MODES)[number];

export const SECURITY_RUN_KINDS = ["manual", "fix"] as const;
export type SecurityRunKind = (typeof SECURITY_RUN_KINDS)[number];

export interface SecurityPolicy {
  repositoryId: string;
  fullName: string;
  memoryKgId: string;
  pentestEnabled: boolean;
  pentestMode: SecurityMode | string;
  pentestVerifiedOrigins: string[];
}

export interface SecurityRepoConfig {
  found: boolean;
  enabled: boolean;
  mode?: string;
  scaffoldPr: boolean;
  scaffoldDir?: string;
  stubs: string[];
  parseError?: string;
}

export interface SecurityRun {
  id: string;
  repositoryId: string;
  prNumber: number;
  headSha: string;
  headRef: string;
  triggerKind: string;
  status: string;
  conclusion?: string;
  mode: string;
  agentJobId?: string;
  checkRunId?: number;
  requestedBy?: string;
  findingsCount: number;
  memoryWrittenCount: number;
  sanitizedReport?: unknown;
  autofixPrUrl?: string;
  message?: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SecurityStub {
  id: string;
  displayName: string;
  service: string;
  protocol: string;
  defaultFileStem: string;
  endpoints: string[];
  faultKnobs: string[];
  securityInvariants: string[];
  syntheticFixtureNote: string;
  boilerplateHint: string;
}

export interface SecurityStubTemplate {
  stubId: string;
  language: string;
  filename: string;
  content: string;
}

export interface SecurityStatusResponse {
  policy: SecurityPolicy;
  runs: SecurityRun[];
  stubCatalog?: {
    stubs: SecurityStub[];
    supportedLanguages: string[];
    defaultScaffoldDir: string;
  };
  repoConfig?: SecurityRepoConfig;
  verificationChallenge?: {
    origin: string;
    token: string;
    dnsTxtHost?: string;
    dnsTxtValue?: string;
    wellKnownUrl?: string;
  };
}

interface ScopeOptions {
  org?: string;
  output?: string;
}

interface RepoTargetOptions extends ScopeOptions {
  directory?: string;
}

interface SecurityStatusOptions extends RepoTargetOptions {
  limit?: string;
  verifyOrigin?: string;
}

interface SecuritySetOptions extends RepoTargetOptions {
  enabled?: string;
  mode?: string;
  memorySpace?: string;
  verifiedOrigins?: string;
}

interface SecurityRunOptions extends RepoTargetOptions {
  pr?: string;
  kind?: string;
}

export interface OrgSecurityRepoEntry {
  repositoryId: string;
  repoId: number;
  installationId: number;
  fullName: string;
}

export interface OrgSecurityPolicy {
  scopeKey: string;
  enabled: boolean;
  mode: SecurityMode | string;
  memoryKgId: string;
  verifiedOrigins: string[];
  prodDeniedPaths: string[];
  prodMaxRps: number;
  prodMaxRequests: number;
  includeAllRepos: boolean;
  includedRepoIds: number[];
}

export interface OrgSecurityStatusResponse {
  policy: OrgSecurityPolicy;
  repositories: OrgSecurityRepoEntry[];
  selectedRepositories: OrgSecurityRepoEntry[];
  runs: SecurityRun[];
  verificationChallenge?: SecurityStatusResponse["verificationChallenge"];
}

export interface SecurityStubsOptions extends ScopeOptions {
  stub?: string;
  lang?: string;
}

interface OrgSecurityStatusOptions extends ScopeOptions {
  limit?: string;
  verifyOrigin?: string;
}

interface OrgSecuritySetOptions extends ScopeOptions {
  enabled?: string;
  mode?: string;
  memorySpace?: string;
  verifiedOrigins?: string;
  prodDeniedPaths?: string;
  prodMaxRps?: string;
  prodMaxRequests?: string;
  includeAllRepos?: string;
  includedRepoIds?: string;
}

interface OrgSecurityRunOptions extends ScopeOptions {
  mode?: string;
  installationId?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isJSON(options: ScopeOptions): boolean {
  return options.output === "json" || options.output === "raw";
}

function writeJSON(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function resolveScope(options: ScopeOptions): Promise<Company | undefined> {
  const wanted = options.org?.trim() || (await readStoredAuth())?.defaultCompany;
  if (!wanted) return undefined;
  return resolveCompany(wanted);
}

function buildQuery(company: Company | undefined, extra?: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  if (company) params.set("company", company.id);
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined && v !== "") params.set(k, v);
    }
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

function repositoryFromRemote(remote: string): string {
  const match = /^(?:git@github\.com:|https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/)([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(remote.trim());
  if (!match) throw new Error("cannot identify a GitHub repository from origin; pass <owner/name>");
  return match[1]!;
}

async function resolveRepositoryName(arg: string | undefined, directory: string | undefined): Promise<string> {
  const trimmed = arg?.trim();
  if (trimmed) return trimmed;
  const cwd = directory?.trim() || process.cwd();
  const remote = await reviewGit(cwd, ["remote", "get-url", "origin"]);
  return repositoryFromRemote(remote.toString("utf8"));
}

async function findReviewRepo(fullName: string, company: Company | undefined): Promise<{ id: string; fullName: string }> {
  const out = await apiFetch<{ repositories?: { id: string; fullName: string }[] }>(`/api/v5/review${buildQuery(company)}`);
  const repos = out.repositories ?? [];
  const repo = repos.find((r) => r.fullName.toLowerCase() === fullName.toLowerCase());
  if (!repo) {
    const known = repos.map((r) => r.fullName).join(", ");
    throw new Error(
      `${fullName} is not set up for HeyDitto Review${company ? ` in ${company.slug}` : " in your personal workspace (pass --org?)"}.` +
        (known ? `\n\nRepositories here: ${known}` : ""),
    );
  }
  return repo;
}

function intFlag(flag: string, value: string, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${flag} must be a whole number from ${min} to ${max}`);
  return n;
}

function parseOnOff(flag: string, value: string): boolean {
  const norm = value.trim().toLowerCase();
  if (norm !== "on" && norm !== "off") throw new Error(`${flag} must be on or off`);
  return norm === "on";
}

function formatRunLine(run: SecurityRun): string {
  const target = run.prNumber > 0 ? `PR #${run.prNumber}` : run.headRef || "default branch";
  const sha = run.headSha ? run.headSha.slice(0, 7) : "";
  const conclusion = run.conclusion ? ` (${run.conclusion})` : "";
  return `  ${run.id}  ${run.status}${conclusion}  ${run.triggerKind}  ${target}${sha ? ` @${sha}` : ""}  findings=${run.findingsCount}`;
}

export async function cmdReviewSecurityStatus(repository: string | undefined, options: SecurityStatusOptions): Promise<void> {
  const limit = options.limit !== undefined ? String(intFlag("--limit", options.limit, 1, 50)) : undefined;
  const company = await resolveScope(options);
  const fullName = await resolveRepositoryName(repository, options.directory);
  const repo = await findReviewRepo(fullName, company);
  const out = await apiFetch<SecurityStatusResponse>(
    `/api/v5/review/repositories/${encodeURIComponent(repo.id)}/pentest${buildQuery(company, {
      limit,
      verify_origin: options.verifyOrigin?.trim(),
    })}`,
  );
  if (isJSON(options)) return writeJSON(out);

  const p = out.policy;
  const rc = out.repoConfig;
  const lines = [
    `HeyDitto Security Review · ${p.fullName}`,
    `  server opt-in     ${p.pentestEnabled ? "on" : "off"}`,
    `  mode ceiling      ${p.pentestMode || "local_sandbox"}`,
    `  memory space      ${p.memoryKgId || "(none)"}`,
    `  verified origins  ${p.pentestVerifiedOrigins.length ? p.pentestVerifiedOrigins.join(", ") : "(none)"}`,
  ];
  if (rc) {
    if (!rc.found) {
      lines.push("  default .ditto/   not found (commit [pentest] in .ditto/config.toml on the default branch)");
    } else if (rc.parseError) {
      lines.push(`  default .ditto/   parse error: ${rc.parseError}`);
    } else {
      lines.push(
        `  default .ditto/   enabled=${rc.enabled ? "on" : "off"}  mode=${rc.mode || "local_sandbox"}  scaffold_pr=${rc.scaffoldPr ? "on" : "off"}  scaffold_dir=${rc.scaffoldDir || ".ditto/scaffolds"}`,
      );
      if (rc.stubs.length) lines.push(`  configured stubs  ${rc.stubs.join(", ")}`);
    }
  }
  if (out.verificationChallenge) {
    const ch = out.verificationChallenge;
    lines.push("  origin challenge:");
    if (ch.dnsTxtHost && ch.dnsTxtValue) lines.push(`    DNS TXT      ${ch.dnsTxtHost} -> ${ch.dnsTxtValue}`);
    if (ch.wellKnownUrl) lines.push(`    Well-known   ${ch.wellKnownUrl}`);
    lines.push(`    Token        ${ch.token}`);
  }
  if (out.runs.length) {
    lines.push(`Recent runs (${out.runs.length}):`);
    for (const run of out.runs) lines.push(formatRunLine(run));
  } else {
    lines.push("Recent runs: none");
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

export async function cmdReviewSecuritySet(repository: string | undefined, options: SecuritySetOptions): Promise<void> {
  const body: Record<string, unknown> = {};
  if (options.enabled !== undefined) body.pentestEnabled = parseOnOff("--enabled", options.enabled);
  if (options.mode !== undefined) {
    const mode = options.mode.trim().toLowerCase();
    if (!(SECURITY_MODES as readonly string[]).includes(mode)) {
      throw new Error(`--mode must be ${SECURITY_MODES.join(" or ")}`);
    }
    body.pentestMode = mode;
  }
  if (options.memorySpace !== undefined) body.memoryKgId = options.memorySpace.trim();
  if (options.verifiedOrigins !== undefined) {
    const raw = options.verifiedOrigins.trim();
    body.pentestVerifiedOrigins = raw
      ? raw.split(",").map((s) => s.trim()).filter(Boolean)
      : [];
  }
  if (Object.keys(body).length === 0) {
    throw new Error("nothing to change; pass at least one flag (see `heyditto review security set --help`)");
  }
  const company = await resolveScope(options);
  const fullName = await resolveRepositoryName(repository, options.directory);
  const repo = await findReviewRepo(fullName, company);
  const out = await apiFetch<{ policy: SecurityPolicy }>(
    `/api/v5/review/repositories/${encodeURIComponent(repo.id)}/pentest${buildQuery(company)}`,
    { method: "PATCH", body },
  );
  if (isJSON(options)) return writeJSON(out);

  const p = out.policy;
  const lines = [
    `Saved HeyDitto Security Review for ${p.fullName}:`,
    `  server opt-in     ${p.pentestEnabled ? "on" : "off"}`,
    `  mode ceiling      ${p.pentestMode || "local_sandbox"}`,
    `  memory space      ${p.memoryKgId || "(none)"}`,
    `  verified origins  ${p.pentestVerifiedOrigins.length ? p.pentestVerifiedOrigins.join(", ") : "(none)"}`,
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

export async function cmdReviewSecurityRun(repository: string | undefined, options: SecurityRunOptions): Promise<void> {
  const prNumber = options.pr !== undefined ? intFlag("--pr", options.pr, 1, 2_147_483_647) : 0;
  const kind = (options.kind ?? "manual").trim().toLowerCase();
  if (!(SECURITY_RUN_KINDS as readonly string[]).includes(kind)) {
    throw new Error(`--kind must be ${SECURITY_RUN_KINDS.join(" or ")}`);
  }
  const company = await resolveScope(options);
  const fullName = await resolveRepositoryName(repository, options.directory);
  const repo = await findReviewRepo(fullName, company);
  const out = await apiFetch<{ run: SecurityRun }>(
    `/api/v5/review/repositories/${encodeURIComponent(repo.id)}/pentest/runs${buildQuery(company)}`,
    { method: "POST", body: { prNumber, kind } },
  );
  if (isJSON(options)) return writeJSON(out);

  const r = out.run;
  const target = r.prNumber > 0 ? `${repo.fullName} #${r.prNumber}` : `${repo.fullName} (${r.headRef || "default branch"})`;
  process.stdout.write(`Queued HeyDitto Security Review (${r.triggerKind}, ${r.mode}) for ${target}\nRun: ${r.id}\nStatus: ${r.status}\nHead: ${r.headSha}\n`);
}

export async function cmdReviewSecurityRunStatus(runId: string, options: ScopeOptions): Promise<void> {
  const trimmed = runId.trim();
  if (!UUID_RE.test(trimmed)) throw new Error(`${runId} is not a run UUID`);
  const company = await resolveScope(options);
  const out = await apiFetch<{ run: SecurityRun }>(
    `/api/v5/review/pentest/runs/${encodeURIComponent(trimmed)}${buildQuery(company)}`,
  );
  if (isJSON(options)) return writeJSON(out);

  const r = out.run;
  const lines = [
    `HeyDitto Security Review run ${r.id}`,
    `  status       ${r.status}${r.conclusion ? ` (${r.conclusion})` : ""}`,
    `  trigger      ${r.triggerKind} · mode=${r.mode}`,
    `  target       ${r.prNumber > 0 ? `PR #${r.prNumber}` : r.headRef || "default branch"} @${r.headSha}`,
    `  findings     ${r.findingsCount} (memory written: ${r.memoryWrittenCount})`,
  ];
  if (r.autofixPrUrl) lines.push(`  PR           ${r.autofixPrUrl}`);
  if (r.message) lines.push(`  message      ${r.message}`);
  process.stdout.write(`${lines.join("\n")}\n`);
}

export async function cmdReviewSecurityOrgStatus(options: OrgSecurityStatusOptions): Promise<void> {
  const limit = options.limit !== undefined ? String(intFlag("--limit", options.limit, 1, 50)) : undefined;
  const company = await resolveScope(options);
  const out = await apiFetch<OrgSecurityStatusResponse>(
    `/api/v5/review/pentest/org${buildQuery(company, {
      limit,
      verify_origin: options.verifyOrigin?.trim(),
    })}`,
  );
  if (isJSON(options)) return writeJSON(out);

  const p = out.policy;
  const lines = [
    `HeyDitto Whole-Org Security Review · ${p.scopeKey}`,
    `  org opt-in        ${p.enabled ? "on" : "off"}`,
    `  mode ceiling      ${p.mode || "local_sandbox"}`,
    `  memory space      ${p.memoryKgId || "(none)"}`,
    `  verified origins  ${p.verifiedOrigins.length ? p.verifiedOrigins.join(", ") : "(none)"}`,
    `  prod guardrails   methods=GET/HEAD/OPTIONS  max_rps=${p.prodMaxRps}  max_requests=${p.prodMaxRequests}`,
    `  prod denied paths ${p.prodDeniedPaths.length ? p.prodDeniedPaths.join(", ") : "(defaults)"}`,
    `  repo scope        ${p.includeAllRepos ? "all enabled org repos" : `selected (${p.includedRepoIds.length})`} · active=${out.selectedRepositories.length}/${out.repositories.length}`,
  ];
  if (out.selectedRepositories.length) {
    lines.push(`  in-scope repos    ${out.selectedRepositories.map((r) => r.fullName).join(", ")}`);
  }
  if (out.verificationChallenge) {
    const ch = out.verificationChallenge;
    lines.push("  origin challenge:");
    if (ch.dnsTxtHost && ch.dnsTxtValue) lines.push(`    DNS TXT      ${ch.dnsTxtHost} -> ${ch.dnsTxtValue}`);
    if (ch.wellKnownUrl) lines.push(`    Well-known   ${ch.wellKnownUrl}`);
    lines.push(`    Token        ${ch.token}`);
  }
  if (out.runs.length) {
    lines.push(`Recent runs (${out.runs.length}):`);
    for (const run of out.runs) lines.push(formatRunLine(run));
  } else {
    lines.push("Recent runs: none");
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

export async function cmdReviewSecurityOrgSet(options: OrgSecuritySetOptions): Promise<void> {
  const body: Record<string, unknown> = {};
  if (options.enabled !== undefined) body.enabled = parseOnOff("--enabled", options.enabled);
  if (options.mode !== undefined) {
    const mode = options.mode.trim().toLowerCase();
    if (!(SECURITY_MODES as readonly string[]).includes(mode)) {
      throw new Error(`--mode must be ${SECURITY_MODES.join(", ")}`);
    }
    body.mode = mode;
  }
  if (options.memorySpace !== undefined) body.memoryKgId = options.memorySpace.trim();
  if (options.verifiedOrigins !== undefined) {
    const raw = options.verifiedOrigins.trim();
    body.verifiedOrigins = raw ? raw.split(",").map((s) => s.trim()).filter(Boolean) : [];
  }
  if (options.prodDeniedPaths !== undefined) {
    const raw = options.prodDeniedPaths.trim();
    body.prodDeniedPaths = raw ? raw.split(",").map((s) => s.trim()).filter(Boolean) : [];
  }
  if (options.prodMaxRps !== undefined) body.prodMaxRps = intFlag("--prod-max-rps", options.prodMaxRps, 1, 10);
  if (options.prodMaxRequests !== undefined) body.prodMaxRequests = intFlag("--prod-max-requests", options.prodMaxRequests, 1, 1000);
  if (options.includeAllRepos !== undefined) body.includeAllRepos = parseOnOff("--include-all-repos", options.includeAllRepos);
  if (options.includedRepoIds !== undefined) {
    const raw = options.includedRepoIds.trim();
    body.includedRepoIds = raw
      ? raw.split(",").map((s) => intFlag("--included-repo-ids", s.trim(), 1, Number.MAX_SAFE_INTEGER))
      : [];
  }
  if (Object.keys(body).length === 0) {
    throw new Error("nothing to change; pass at least one flag (see `heyditto review security org set --help`)");
  }
  const company = await resolveScope(options);
  const out = await apiFetch<{ policy: OrgSecurityPolicy }>(
    `/api/v5/review/pentest/org${buildQuery(company)}`,
    { method: "PATCH", body },
  );
  if (isJSON(options)) return writeJSON(out);
  const p = out.policy;
  process.stdout.write(
    `Saved HeyDitto Whole-Org Security Review for ${p.scopeKey}:\n` +
      `  org opt-in        ${p.enabled ? "on" : "off"}\n` +
      `  mode ceiling      ${p.mode}\n` +
      `  verified origins  ${p.verifiedOrigins.length ? p.verifiedOrigins.join(", ") : "(none)"}\n` +
      `  prod guardrails   max_rps=${p.prodMaxRps}  max_requests=${p.prodMaxRequests}\n`,
  );
}

export async function cmdReviewSecurityOrgRun(options: OrgSecurityRunOptions): Promise<void> {
  const body: Record<string, unknown> = {};
  if (options.mode !== undefined) {
    const mode = options.mode.trim().toLowerCase();
    if (!(SECURITY_MODES as readonly string[]).includes(mode)) {
      throw new Error(`--mode must be ${SECURITY_MODES.join(", ")}`);
    }
    body.mode = mode;
  }
  if (options.installationId !== undefined) {
    body.installationId = intFlag("--installation-id", options.installationId, 1, Number.MAX_SAFE_INTEGER);
  }
  const company = await resolveScope(options);
  const out = await apiFetch<{ run: SecurityRun; repositories: OrgSecurityRepoEntry[] }>(
    `/api/v5/review/pentest/org/runs${buildQuery(company)}`,
    { method: "POST", body },
  );
  if (isJSON(options)) return writeJSON(out);
  const r = out.run;
  process.stdout.write(
    `Queued HeyDitto Whole-Org Security Sweep (${r.mode}) across ${out.repositories.length} repos\n` +
      `Run: ${r.id}\nStatus: ${r.status}\nRepos: ${out.repositories.map((repo) => repo.fullName).join(", ")}\n`,
  );
}

export async function cmdReviewSecurityStubs(options: SecurityStubsOptions): Promise<void> {
  if (options.lang && !options.stub) {
    throw new Error("--stub is required when --lang is supplied");
  }
  const company = await resolveScope(options);
  const out = await apiFetch<{
    stubs: SecurityStub[];
    supportedLanguages: string[];
    defaultScaffoldDir: string;
    template?: SecurityStubTemplate;
  }>(`/api/v5/review/pentest/stubs${buildQuery(company, {
    stub: options.stub?.trim(),
    lang: options.lang?.trim(),
  })}`);
  if (isJSON(options)) return writeJSON(out);
  if (out.template) {
    process.stdout.write(`// ${out.defaultScaffoldDir}/${out.template.filename} (${out.template.stubId}, ${out.template.language})\n${out.template.content}`);
    if (!out.template.content.endsWith("\n")) process.stdout.write("\n");
    return;
  }
  const lines = [
    `HeyDitto Code Augmentation offline stubs (default scaffold_dir: ${out.defaultScaffoldDir}; starter languages: ${out.supportedLanguages.join(", ")}):`,
  ];
  for (const stub of out.stubs) {
    lines.push(`  ${stub.id.padEnd(10)} ${stub.displayName} (${stub.protocol}) — knobs: ${stub.faultKnobs.join(", ")}`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

export function registerReviewSecurityCommands(
  review: Command,
  addExamples: (c: Command, ex: string) => Command,
  outputOption: () => Option,
  orgOption: () => Option,
): void {
  const scoped = (command: Command): Command => command.addOption(orgOption()).addOption(outputOption());
  const security = review
    .command("security")
    .alias("pentest")
    .description("HeyDitto Security Review & Code Augmentation settings, runs, and offline simulator stubs")
    .summary("configure and run HeyDitto Security Review");

  addExamples(
    scoped(
      security
        .command("status", { isDefault: true })
        .description("show server-side security review policy, default-branch .ditto/config.toml readout, and recent runs")
        .argument("[repository]", "owner/name (default: current checkout's GitHub origin)")
        .option("--limit <n>", "number of recent runs to return (1-50)")
        .option("--verify-origin <origin>", "return the DNS TXT / /.well-known ownership challenge for an HTTPS staging origin")
        .option("--directory <directory>", "checkout directory for origin auto-detection (default: current directory)")
        .action(cmdReviewSecurityStatus),
    ),
    `  heyditto review security status ditto-assistant/backend --org omniaura
  heyditto review security status --org omniaura
  heyditto review security status ditto-assistant/backend --verify-origin https://staging.example.com --org omniaura`,
  );

  addExamples(
    scoped(
      security
        .command("set")
        .description("configure server-side HeyDitto Security Review opt-in, mode ceiling, Space memory binding, or verified origins")
        .argument("[repository]", "owner/name (default: current checkout's GitHub origin)")
        .option("--enabled <on|off>", "enable or disable HeyDitto Security Review on this repository")
        .addOption(new Option("--mode <mode>", "local_sandbox, authorized_staging, or authorized_prod_readonly").choices([...SECURITY_MODES]))
        .option("--memory-space <kg-id>", "bind a Space knowledge graph ID for payload-free findings (pass empty string to clear)")
        .option("--verified-origins <origins>", "comma-separated verified HTTPS staging origins (pass empty string to clear)")
        .option("--directory <directory>", "checkout directory for origin auto-detection (default: current directory)")
        .action(cmdReviewSecuritySet),
    ),
    `  heyditto review security set ditto-assistant/backend --enabled on --mode local_sandbox --org omniaura
  heyditto review security set --enabled on --org omniaura
  heyditto review security set ditto-assistant/backend --enabled off --org omniaura`,
  );

  addExamples(
    scoped(
      security
        .command("run")
        .description("queue an on-demand sandboxed HeyDitto Security Review audit or hardening run")
        .argument("[repository]", "owner/name (default: current checkout's GitHub origin)")
        .option("--pr <number>", "pull request number (omit to audit the default branch)")
        .addOption(new Option("--kind <kind>", "manual (audit) or fix (hardening PR)").choices([...SECURITY_RUN_KINDS]))
        .option("--directory <directory>", "checkout directory for origin auto-detection (default: current directory)")
        .action(cmdReviewSecurityRun),
    ),
    `  heyditto review security run ditto-assistant/backend --org omniaura
  heyditto review security run ditto-assistant/backend --pr 42 --kind manual --org omniaura`,
  );

  addExamples(
    scoped(
      security
        .command("run-status")
        .description("show one sanitized HeyDitto Security Review run")
        .argument("<run-id>", "security run UUID")
        .action(cmdReviewSecurityRunStatus),
    ),
    `  heyditto review security run-status 11111111-1111-4111-8111-111111111111 --org omniaura`,
  );

  addExamples(
    scoped(
      security
        .command("stubs")
        .description("list curated offline API simulator stubs or render a Go/TS/Python starter stub")
        .option("--stub <id>", "stub id (stripe, github, oauth, llm, webhook, postgres)")
        .option("--lang <lang>", "starter language: go, ts, or py (requires --stub)")
        .action(cmdReviewSecurityStubs),
    ),
    `  heyditto review security stubs --org omniaura
  heyditto review security stubs --stub stripe --lang go --org omniaura`,
  );

  const org = security
    .command("org")
    .description("whole-organization multi-repo HeyDitto Security Review policy and sweeps");

  addExamples(
    scoped(
      org
        .command("status", { isDefault: true })
        .description("show whole-org security policy, in-scope repositories, and recent runs")
        .option("--limit <n>", "number of recent runs to return (1-50)")
        .option("--verify-origin <origin>", "return the DNS TXT / /.well-known ownership challenge for an org HTTPS origin")
        .action(cmdReviewSecurityOrgStatus),
    ),
    `  heyditto review security org status --org omniaura
  heyditto review security org status --verify-origin https://api.heyditto.ai --org omniaura`,
  );

  addExamples(
    scoped(
      org
        .command("set")
        .description("configure whole-org multi-repo security review, verified staging/prod origins, and read-only prod guardrails")
        .option("--enabled <on|off>", "enable or disable whole-org security sweeps")
        .addOption(new Option("--mode <mode>", "local_sandbox, authorized_staging, or authorized_prod_readonly").choices([...SECURITY_MODES]))
        .option("--memory-space <kg-id>", "bind an org Space knowledge graph ID for cross-repo findings")
        .option("--verified-origins <origins>", "comma-separated ownership-verified HTTPS staging/prod origins")
        .option("--prod-denied-paths <paths>", "comma-separated sensitive path prefixes blocked in authorized_prod_readonly")
        .option("--prod-max-rps <n>", "max proxy requests per second in authorized_prod_readonly (1-10)")
        .option("--prod-max-requests <n>", "max total target requests per run in authorized_prod_readonly (1-1000)")
        .option("--include-all-repos <on|off>", "include every enabled repository in the org (default on)")
        .option("--included-repo-ids <ids>", "comma-separated GitHub repo IDs when --include-all-repos is off")
        .action(cmdReviewSecurityOrgSet),
    ),
    `  heyditto review security org set --enabled on --mode authorized_prod_readonly --verified-origins https://api.heyditto.ai --org omniaura
  heyditto review security org set --enabled on --mode local_sandbox --include-all-repos on --org omniaura`,
  );

  addExamples(
    scoped(
      org
        .command("run")
        .description("queue an on-demand whole-organization multi-repo security sweep")
        .addOption(new Option("--mode <mode>", "override mode within org ceiling").choices([...SECURITY_MODES]))
        .option("--installation-id <id>", "target a specific GitHub App installation ID if multiple exist")
        .action(cmdReviewSecurityOrgRun),
    ),
    `  heyditto review security org run --org omniaura
  heyditto review security org run --mode authorized_prod_readonly --org omniaura`,
  );
}
