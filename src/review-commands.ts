import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type Command, Option } from "commander";
import { ApiError, apiFetch, type Company, resolveCompany } from "./api.js";
import { cmdReviewAccess, diagnoseLinkRefusal, guideAccessForAdd } from "./github-access.js";
import { registerReviewFindingCommands } from "./review-findings.js";
import { registerReviewSecurityCommands } from "./review-security-commands.js";
import { readStoredAuth } from "./store.js";
import { captureReviewSnapshot, reviewGit } from "./review-snapshot.js";
import { findingsList, formatRecommendation, isVisibleFinding, gateExitCode, malformedLocalRun, recommendLocalReview, scopeOutcome, type Recommendation, type RecommendOptions } from "./review-recommendation.js";
import { freezeAgentTrace, readAgentTrace, type AgentTrace } from "./review-trace.js";

/**
 * Ditto Review repository settings: the developer console's Review →
 * Repository settings page, from the shell.
 *
 * The server replaces a repository's settings wholesale on save, so `set`
 * reads the repository, applies only the flags given and sends the whole row
 * back with the revision it read. A tab or another agent that saved in
 * between makes the server refuse the write (409) instead of having its
 * change rolled back silently.
 */

/** One repository as `GET /api/v5/review` lists it. */
export interface ReviewSkipRules {
  headBranches?: string[];
  baseBranches?: string[];
  titles?: string[];
  authors?: string[];
  labels?: string[];
  bots?: boolean;
}

export interface ReviewRepository {
  repoId?: number;
  skipRules?: ReviewSkipRules;
  id: string;
  fullName: string;
  endpointId: string;
  revision: number;
  enabled: boolean;
  verify: boolean;
  reviewDrafts: boolean;
  postSummary: boolean;
  autofixCi: boolean;
  allowFixCommand: boolean;
  resolveFixedThreads: boolean;
  reviewVerdicts: boolean;
  blockingSeverity: string;
  instructions: string;
  mode: string;
  trigger: string;
  minSeverity: string;
  pathFilters: string[] | null;
  pathInstructions: unknown[] | null;
  budgetCents: number;
  maxMinutes: number;
  minConfidence: number;
  maxComments: number;
  autofixMaxPushes: number;
  monthlyBudgetUsd: number | null;
  /** Fast mode: the review runs on GLM-5.3-FlashX (backend#3351). Absent from older backends. */
  fastMode?: boolean;
  /** Token efficiency mode: fewer lenses, lower tool-round cap, final-only PR updates. Default true. */
  efficientMode?: boolean;
  lastError?: string;
}

export interface ScopeOptions {
  org?: string;
  output?: string;
}

interface SetOptions extends ScopeOptions {
  skipRulesFile?: string;
  clearSkipRules?: boolean;
  maxMinutes?: string;
  budgetCents?: string;
  enabled?: string;
  fast?: string;
  efficient?: string;
  mode?: string;
  autofixMaxPushes?: string;
}

interface GateOptions extends ScopeOptions {
  repository?: string;
  directory?: string;
}

export interface PRGateReport {
  repository: string;
  pr: number;
  url?: string;
  status: "READY" | "WAITING" | "BLOCKED";
  headSha: string;
  baseRef: string;
  state: string;
  draft: boolean;
  mergeable: string;
  autoMerge: boolean;
  merge: { methods: string[]; deleteBranchOnMerge: boolean };
  review: {
    exactHeadApproved: boolean;
    changesRequested: boolean;
    inProgress: boolean;
    latestState?: string;
    latestCommit?: string;
    runId?: string;
    runStatus?: string;
  };
  checks: {
    required: string[];
    passed: number;
    pending: string[];
    failed: string[];
    missing: string[];
    allRuns: number;
    nonTerminal: number;
    failedAny: string[];
  };
  threads: { unresolved: number; total: number; complete: boolean };
  branchRules: {
    requiredApprovals: number;
    requireCodeOwnerReview: boolean;
    requireThreadResolution: boolean;
    warning?: string;
  };
  blocking: string[];
  waiting: string[];
}

/** Review modes (backend reviewRepositoryInput.mode): suggest only comments; autofix also pushes fix commits. */
const REVIEW_MODES = ["suggest", "autofix"] as const;

/** The server's bounds (backend reviewLimits). */
const MIN_MAX_MINUTES = 5;
const MAX_MAX_MINUTES = 45;
const MAX_BUDGET_CENTS = 10_000;
/** The backend accepts 1-5 (autofixMaxPushes); off is --mode suggest. */
const MAX_AUTOFIX_PUSHES = 5;

export function isJSON(options: { output?: string }): boolean {
  return options.output === "json" || options.output === "raw";
}

export async function resolveScope(options: ScopeOptions): Promise<Company | undefined> {
  const wanted = options.org?.trim() || (await readStoredAuth())?.defaultCompany;
  if (!wanted) return undefined;
  return resolveCompany(wanted);
}

function scopeQuery(company: Company | undefined): string {
  return company ? `?company=${encodeURIComponent(company.id)}` : "";
}

export async function listReviewRepositories(company: Company | undefined): Promise<ReviewRepository[]> {
  const out = await apiFetch<{ repositories?: ReviewRepository[] }>(`/api/v5/review${scopeQuery(company)}`);
  return out.repositories ?? [];
}

export interface ReviewRun {
  id: string;
  repositoryId: string;
  prNumber: number;
  status: string;
  headSha: string;
  attempts: number;
  reviewUrl?: string;
  error?: string;
  cancelRequested?: boolean;
  chargedCredits?: number;
  creditsPerDollar?: number;
  summary?: unknown;
}

interface ReviewList {
  repositories: ReviewRepository[];
  runs: ReviewRun[];
}

interface ReviewDetail {
  run: ReviewRun;
  repository: ReviewRepository;
  result?: unknown;
  attempts?: unknown[];
}

interface WatchOptions extends ScopeOptions {
  interval?: string;
  timeout?: string;
  watch?: boolean;
}

interface LocalOptions extends ScopeOptions {
  staged?: boolean;
  base?: string;
  profile?: string;
  contextFile?: string;
  repository?: string;
  directory?: string;
  preview?: boolean;
  timeout?: string;
  requestId?: string;
  gate?: boolean;
  trace?: string;
  issue?: string;
}

interface ScopeItem { scope_item: string; evidence_refs?: string[]; met: boolean; required: boolean; reason?: string }
interface ScopeResult { source?: string; key?: string; url?: string; status: string; items?: ScopeItem[]; error?: string }
interface LocalVerdict { event: string; reason?: string; blockingSeverity?: string; blockingFindings?: number; scopeKey?: string; scopeUnmet?: ScopeItem[] }

/** Exit code for a completed local review whose verdict requests changes. */
export const REQUEST_CHANGES_EXIT = 2;

interface LocalRun {
  runId: string;
  status: string;
  profile: string;
  snapshotDigest: string;
  budgetCents: number;
  maxSeconds: number;
  chargedCredits?: number;
  creditsPerDollar?: number;
  error?: string;
  workspaceCurrent?: boolean | null;
  workspaceCurrentReason?: string;
  recommendation?: Recommendation;
  reuse?: unknown;
  inheritance?: unknown;
  result?: {
    complete?: boolean;
    error?: string;
    costUsd?: number;
    findings?: { status?: string; severity?: string; path?: string; line?: number; startLine?: number; title?: string; body?: string; explanation?: string }[];
    local?: { changedCoverageComplete?: boolean; contextComplete?: boolean; [key: string]: unknown };
    scope?: ScopeResult;
    verdict?: LocalVerdict;
    [key: string]: unknown;
  };
}

function repositoryFromRemote(remote: string): string {
  const match = /^(?:git@github\.com:|https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/)([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(remote.trim());
  if (!match) throw new Error("cannot identify a GitHub repository from origin; pass --repository <owner/name>");
  return match[1];
}

function printLocalRun(run: LocalRun, options: LocalOptions, recommendOpts?: RecommendOptions): Recommendation {
  const recommendation = recommendLocalReview(run, recommendOpts);
  run.recommendation = recommendation;
  if (isJSON(options)) { writeJSON(run); return recommendation; }
  const result = run.result;
  process.stdout.write(`Local review ${run.status} · ${run.profile}\nRun: ${run.runId}\nSnapshot: ${run.snapshotDigest}\n`);
  const list = findingsList(result);
  const findings = (list ?? []).filter(isVisibleFinding) as NonNullable<NonNullable<LocalRun["result"]>["findings"]>;
  // A null list is empty only when the engine also says the review is complete.
  const reportable = list !== undefined && (Array.isArray(result?.findings) || result?.complete === true) && malformedLocalRun(run).length === 0 && ["completed", "partial"].includes(run.status);
  if (reportable) {
    process.stdout.write(`${findings.length ? `${findings.length} finding${findings.length === 1 ? "" : "s"} in reviewed scope` : "No findings in reviewed scope"}\n`);
    for (const f of findings) process.stdout.write(`\n${f.severity ?? "finding"} · ${f.path ?? ""}:${f.line ?? f.startLine ?? ""} · ${f.title ?? ""}\n${f.body ?? f.explanation ?? ""}\n`);
  } else process.stdout.write("No review result is available for this run.\n");
  printScope(result?.scope);
  if (result?.verdict) printVerdict(result.verdict);
  if (recommendation.verdict !== "approve" && (!result?.complete || run.status !== "completed")) process.stdout.write("Review incomplete; check coverage and errors before relying on this result.\n");
  if (result?.local?.contextComplete === false) process.stdout.write("Surrounding context was bounded; omitted files were not reviewed.\n");
  if (run.workspaceCurrent === false) process.stdout.write("The working tree changed after capture; these findings describe the saved snapshot.\n");
  if (run.workspaceCurrent === null) process.stdout.write("Current working-tree identity could not be checked; these findings describe the saved snapshot.\n");
  process.stdout.write(`Limits: ${run.maxSeconds}s, ${money(run.budgetCents)} maximum inference budget\n`);
  if (run.chargedCredits !== undefined) process.stdout.write(`Charged: ${run.chargedCredits} credits${run.creditsPerDollar ? ` (${run.creditsPerDollar} credits/USD)` : ""}\n`);
  if (run.error || result?.error) process.stdout.write(`Error: ${run.error || result?.error}\n`);
  process.stdout.write(formatRecommendation(recommendation));
  return recommendation;
}

function printScope(scope: ScopeResult | undefined): void {
  if (!scope) return;
  const name = scope.key ? `${scope.key}${scope.url ? ` (${scope.url})` : ""}` : "the agent's task prompt";
  if (scope.status !== "checked") {
    const why: Record<string, string> = { no_items: "no checkable written requirements", not_found: "issue not found; scope not checked", unavailable: "issue could not be read; scope not checked", incomplete: "scope check incomplete" };
    process.stdout.write(`\nLinked issue ${name}: ${why[scope.status] ?? scope.status}${scope.error ? ` (${scope.error})` : ""}\n`);
    return;
  }
  const outcome = scopeOutcome({ scope });
  if (outcome.kind === "unchecked") { process.stdout.write(`\nLinked issue ${name}: ${outcome.reason}\n`); return; }
  const items = (Array.isArray(scope.items) ? scope.items : []).filter((i): i is ScopeItem => typeof i === "object" && i !== null);
  // The recommendation's rule: required unless explicitly false, met only when true.
  const required = items.filter(i => i.required !== false);
  process.stdout.write(`\nLinked issue ${name}: ${required.filter(i => i.met === true).length} of ${required.length} written requirements met${scope.error ? ` (${scope.error})` : ""}\n`);
  for (const it of items) {
    const mark = it.required === false ? "-" : it.met === true ? "✓" : "✗";
    const detail = it.met === true ? (it.evidence_refs ?? []).slice(0, 3).join(", ") : it.reason ?? "";
    process.stdout.write(`  ${mark} ${it.scope_item}${detail ? `\n      ${detail}` : ""}\n`);
  }
}

function printVerdict(v: LocalVerdict): void {
  if (v.event === "REQUEST_CHANGES") {
    const reasons: string[] = [];
    if (v.blockingFindings) reasons.push(`${v.blockingFindings} blocking finding${v.blockingFindings === 1 ? "" : "s"} (${v.blockingSeverity ?? "high"} or above)`);
    if (v.scopeUnmet?.length) reasons.push(`${v.scopeUnmet.length} written requirement${v.scopeUnmet.length === 1 ? "" : "s"} of ${v.scopeKey || "the task"} not met`);
    process.stdout.write(`\nVerdict: changes requested — ${reasons.join("; ")}\n`);
    for (const it of v.scopeUnmet ?? []) process.stdout.write(`  missing: "${it.scope_item}"\n`);
  } else if (v.event === "APPROVE") process.stdout.write("\nVerdict: approved\n");
  else process.stdout.write(`\nVerdict: no verdict (${v.reason === "scope_unverified" ? "the linked issue's requirements could not be checked" : "the review is incomplete"})\n`);
}

function errorDetail(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { cause?: unknown }).cause;
  if (cause instanceof Error) {
    const code = (cause as { code?: unknown }).code;
    const detail = [
      typeof code === "string" && code ? code : undefined,
      cause.message && cause.message !== error.message ? cause.message : undefined,
    ]
      .filter((v): v is string => Boolean(v))
      .join(": ");
    if (detail) return `${error.message} (${detail})`;
  }
  return error.message;
}

function isTransientReadError(error: unknown): boolean {
  return error instanceof TypeError || (error instanceof ApiError && (error.status >= 500 || [408, 429].includes(error.status)));
}

/**
 * Local review POST admission is strictly idempotent by (repository_id, request_id)
 * and request_digest on the server. Only transport errors and gateway/availability
 * status codes (408/502/503/504) are safe to replay automatically with the exact
 * same request ID and snapshot payload; HTTP 500 and client 4xx errors are never retried.
 */
function isTransientAdmissionError(error: unknown): boolean {
  return error instanceof TypeError || (error instanceof ApiError && [408, 502, 503, 504].includes(error.status));
}

async function retryTransientRead<T>(fn: () => Promise<T>, label: string): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await fn(); }
    catch (error) {
      if (!isTransientReadError(error) || attempt >= 2) throw error;
      process.stderr.write(`Review ${label} temporarily unavailable (${errorDetail(error)}); retrying.\n`);
      await delay(500 * (attempt + 1));
    }
  }
}

async function admitLocalRun(
  route: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ run: LocalRun; attempts: number }> {
  const maxRetries = 2;
  for (let attempt = 1; ; attempt++) {
    try {
      // Complete an in-flight admission response even on Ctrl-C so a returned
      // run can be cancelled.
      const run = await apiFetch<LocalRun>(route, { method: "POST", body, signal: AbortSignal.timeout(90000) });
      return { run, attempts: attempt };
    } catch (error) {
      if (!isTransientAdmissionError(error) || signal.aborted || attempt > maxRetries) {
        if (error instanceof Error) (error as Error & { admitAttempts?: number }).admitAttempts = attempt;
        throw error;
      }
      process.stderr.write(`Review admission temporarily unavailable (${errorDetail(error)}); retrying idempotently with the same request ID (${attempt}/${maxRetries}).\n`);
      try {
        await delay(1000 * attempt, undefined, { signal });
      } catch {
        if (error instanceof Error) (error as Error & { admitAttempts?: number }).admitAttempts = attempt;
        throw error;
      }
    }
  }
}

async function pollLocalRun(route: string, signal: AbortSignal): Promise<LocalRun> {
  for (let attempt = 0; ; attempt++) {
    try { return await apiFetch<LocalRun>(route, { signal }); }
    catch (error) {
      if (!isTransientReadError(error) || signal.aborted || attempt === 8) throw error;
      process.stderr.write(`Review status is temporarily unavailable (${errorDetail(error)}); retrying the read.\n`);
      await delay(Math.min(5000, 500 * 2 ** attempt), undefined, { signal });
    }
  }
}

// A deep local review runs for the repository's max-minutes (at most 45);
// the wait adds capture and up to 10 minutes of queue time.
const LOCAL_DEEP_DEFAULT_TIMEOUT_SECONDS = 45 * 60 + 10 * 60 + 5 * 60;
const LOCAL_MAX_TIMEOUT_SECONDS = 3600;

export async function cmdReviewLocal(options: LocalOptions): Promise<void> {
  if (options.staged && options.base) throw new Error("--staged and --base cannot be used together");
  if (options.preview && options.gate) throw new Error("--preview starts no review, so it cannot satisfy --gate");
  const profile = options.profile ?? "quick";
  if (!["quick", "standard", "deep"].includes(profile)) throw new Error("--profile must be quick, standard or deep");
  if (options.requestId) { try { runPath(options.requestId); } catch { throw new Error("--request-id must be a UUID"); } }
  // A deep run may wait up to 10 minutes queued and then run for the
  // repository's max-minutes, at most 45 (DITTO-2455, FB-132 / DITTO-2835).
  const timeout = intFlag("--timeout", options.timeout ?? (profile === "deep" ? String(LOCAL_DEEP_DEFAULT_TIMEOUT_SECONDS) : "1200"), 1, LOCAL_MAX_TIMEOUT_SECONDS) * 1000;
  const context = options.contextFile ? new TextDecoder("utf-8", { fatal: true }).decode(await readFile(options.contextFile)) : undefined;
  if (context && (Buffer.byteLength(context) > 16000 || context.includes("\0"))) throw new Error("--context-file must contain at most 16000 UTF-8 bytes without NUL characters");
  const issueKey = options.issue?.trim().toUpperCase();
  if (issueKey && !/^[A-Z][A-Z0-9_]{1,9}-[1-9][0-9]{0,8}$/.test(issueKey)) throw new Error("--issue must be an issue key such as DITTO-123");
  // The trace is only read; it stays where the agent wrote it.
  const trace: AgentTrace | undefined = options.trace ? await readAgentTrace(options.trace) : undefined;
  const linked = { ...(issueKey ? { issueKey } : {}), ...(trace ? { trace } : {}) };
  // Preview deliberately has no auth or network dependency.
  const company = options.preview ? undefined : await retryTransientRead(() => resolveScope(options), "workspace lookup");
  const repos = options.preview ? [] : await retryTransientRead(() => listReviewRepositories(company), "repository list");
  const controller = new AbortController();
  let interrupted = 0, timedOut = false, runId: string | undefined, posted = false, capturedRoot: string | undefined;
  const interrupt = (signal: NodeJS.Signals) => { interrupted = signal === "SIGTERM" ? 143 : 130; controller.abort(); };
  const onInt = () => interrupt("SIGINT"), onTerm = () => interrupt("SIGTERM");
  process.on("SIGINT", onInt); process.on("SIGTERM", onTerm);
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
  const requestId = options.requestId?.toLowerCase() ?? randomUUID();
  const recovery = async (): Promise<string> => {
    const args = ["heyditto", "review", "local", "--request-id", requestId, "--profile", profile];
    if (capturedRoot) args.push("--directory", capturedRoot);
    if (options.staged) args.push("--staged");
    if (options.base) args.push("--base", options.base);
    if (options.contextFile) args.push("--context-file", path.resolve(options.contextFile));
    // The session file keeps growing; recover with the exact trace sent.
    if (trace) {
      // Never fall back to the live session file: it may have grown since.
      try { args.push("--trace", await freezeAgentTrace(trace, requestId)); }
      catch (error) { return `unavailable: the exact trace could not be saved (${error instanceof Error ? error.message : String(error)})`; }
    }
    if (issueKey) args.push("--issue", issueKey);
    if (options.repository) args.push("--repository", options.repository);
    if (company) args.push("--org", company.id);
    return args.map(arg => /^[a-zA-Z0-9_./:=@-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'").join(" ");
  };
  try {
    const captured = await captureReviewSnapshot({ staged: options.staged, base: options.base, cwd: options.directory, signal: controller.signal });
    capturedRoot = captured.root;
    const { snapshot } = captured;
    const preview = {
      requestId, profile, snapshotDigest: snapshot.digest, mode: snapshot.mode, baseSha: snapshot.baseSha,
      changedPaths: snapshot.changedPaths, baseFileCount: snapshot.baseFiles.length, headFileCount: snapshot.headFiles.length,
      contentBytes: captured.bytes, payloadBytes: Buffer.byteLength(JSON.stringify({ requestId, snapshot, profile, context, ...linked })),
      ...(issueKey ? { issueKey } : {}),
      ...(trace ? { trace: { format: trace.format, promptBytes: Buffer.byteLength(trace.initialPrompt), steps: trace.steps.length, truncated: trace.truncated === true } } : {}),
      contextComplete: snapshot.contextComplete, omittedContext: snapshot.omittedContext, skipped: snapshot.skipped,
    };
    if (options.preview) {
      if (isJSON(options)) return writeJSON(preview);
      process.stdout.write(`Local review preview · ${profile}\nSnapshot: ${snapshot.digest}\nSelected changes: ${snapshot.changedPaths.length}\nContext files: ${snapshot.headFiles.length} (${captured.bytes} decoded bytes; ${preview.payloadBytes} payload bytes)\n`);
      for (const file of snapshot.changedPaths) process.stdout.write(`  ${file}\n`);
      if (issueKey) process.stdout.write(`Linked issue: ${issueKey}\n`);
      if (trace) process.stdout.write(`Agent trace: ${trace.format}, ${trace.steps.length} steps${trace.truncated ? " (middle steps omitted)" : ""}\n`);
      process.stdout.write(`Omitted context: ${snapshot.omittedContext.length}; skipped files: ${snapshot.skipped.length}\nNo source uploaded; no review started.\n`);
      return;
    }
    if (!snapshot.changedPaths.length) {
      const recommendation: Recommendation = { verdict: "none", approved: false, reasons: ["no changes were selected, so nothing was reviewed"], blocking: 0, nits: 0 };
      const empty = { status: "skipped", reason: "no_changes", snapshotDigest: snapshot.digest, changedPaths: [], recommendation };
      if (isJSON(options)) writeJSON(empty); else process.stdout.write(`No working-diff changes to review.\n${formatRecommendation(recommendation)}`);
      if (options.gate) process.exitCode = gateExitCode(recommendation);
      return;
    }
    const fullName = options.repository ?? repositoryFromRemote((await reviewGit(captured.root, ["remote", "get-url", "origin"], undefined, controller.signal)).toString("utf8"));
    const repo = repos.find(r => r.fullName.toLowerCase() === fullName.toLowerCase());
    if (!repo) throw new Error(`${fullName} is not set up in this workspace; see heyditto review repos${options.org ? ` --org ${options.org}` : ""}`);
    process.stderr.write(`Uploading ${snapshot.changedPaths.length} changed paths with ${snapshot.headFiles.length} context files (${preview.payloadBytes} bytes) for ${profile} review; omitted context: ${snapshot.omittedContext.length}.\nRequest: ${requestId}\n`);
    if (controller.signal.aborted) throw controller.signal.reason;
    posted = true;
    const admitted = await admitLocalRun(
      `/api/v5/review/repositories/${encodeURIComponent(repo.id)}/local${scopeQuery(company)}`,
      { requestId, snapshot, profile, ...(context ? { context } : {}), ...linked },
      controller.signal,
    );
    let run = admitted.run;
    try { runPath(run?.runId); } catch { throw new Error("Review API returned no valid run ID"); }
    runId = run.runId;
    process.stderr.write(`Local review run: ${runId}\n`);
    const route = `/api/v5/review/local/runs/${encodeURIComponent(runId)}`;
    let prior = "";
    let polls = 0;
    for (;;) {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (!run || typeof run !== "object" || typeof run.status !== "string") throw new Error("Review API returned a malformed run (no status); no recommendation was produced");
      if (run.status !== prior) { process.stderr.write(`Local review: ${run.status}\n`); prior = run.status; }
      if (TERMINAL_REVIEW_STATUSES.has(run.status)) {
        if (run.snapshotDigest !== snapshot.digest) throw new Error("Review API returned a result for a different snapshot");
        clearTimeout(timer);
        try {
          const current = await captureReviewSnapshot({ staged: options.staged, base: options.base, cwd: captured.root, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) });
          run.workspaceCurrent = current.snapshot.digest === snapshot.digest;
        } catch { run.workspaceCurrent = null; run.workspaceCurrentReason = "Snapshot could not be recaptured"; }
        const changedSet = new Set(snapshot.changedPaths);
        const skippedChanged = snapshot.skipped.some(f => changedSet.has(f.path));
        const recommendation = printLocalRun(run, options, { skippedChanged, changedPaths: snapshot.changedPaths });
        if (interrupted) process.exitCode = interrupted;
        else if (options.gate) process.exitCode = gateExitCode(recommendation);
        else if (recommendation.verdict !== "approve" && (["failed", "cancelled", "partial"].includes(run.status) || (run.status === "completed" && run.result?.complete !== true) || malformedLocalRun(run).length)) process.exitCode = 1;
        // Without --gate only completeness and the linked issue's written scope
        // set the exit status (findings alone keep 0, as before), by the rule
        // --gate uses: 2 for an unmet requirement, 1 for a scope not fully checked.
        else if (scopeOutcome(run.result).kind === "changes") process.exitCode = REQUEST_CHANGES_EXIT;
        else if (scopeOutcome(run.result).kind === "unchecked") process.exitCode = 1;
        return;
      }
      if (!ACTIVE_REVIEW_STATUSES.has(run.status)) throw new Error(`unknown local review status: ${run.status}`);
      await delay(polls < 4 ? 500 : 2000, undefined, { signal: controller.signal });
      polls++;
      run = await pollLocalRun(`${route}${scopeQuery(company)}`, controller.signal);
    }
  } catch (error) {
    if (runId) {
      try {
        await apiFetch(`/api/v5/review/local/runs/${encodeURIComponent(runId)}/cancel${scopeQuery(company)}`, { method: "POST", signal: AbortSignal.timeout(5000) });
        process.stderr.write(`Cancellation requested for ${runId}.\n`);
      } catch { process.stderr.write(`Could not confirm cancellation of ${runId}; use heyditto review local-status ${runId}${options.org ? ` --org ${options.org}` : ""} to inspect it.\n`); }
    }
    const admitAttempts = error instanceof Error ? ((error as Error & { admitAttempts?: number }).admitAttempts ?? 1) : 1;
    const retryNote = admitAttempts > 1
      ? `Changed source, profile or context is refused; ${admitAttempts - 1} idempotent ${admitAttempts - 1 === 1 ? "retry" : "retries"} with the same request ID also failed.`
      : "Changed source, profile or context is refused; no automatic retry was made.";
    if (interrupted || timedOut) {
      process.stderr.write(`${timedOut ? "Local review timed out" : "Local review interrupted"}${runId ? ` (run ${runId})` : posted ? `; admission outcome is unknown (request ${requestId})` : ""}.\n`);
      if (posted && !runId) process.stderr.write(`Recover the same admission: ${await recovery()}\n${retryNote}\n`);
      if (isJSON(options)) {
        const status = timedOut ? "timed_out" : "interrupted";
        writeJSON({ status, requestId, ...(runId ? { runId } : {}), recommendation: { verdict: "none", approved: false, reasons: [timedOut ? "local review timed out; a timed-out run is never approval" : "local review interrupted; an interrupted run is never approval"], blocking: 0, nits: 0 } satisfies Recommendation });
      }
      process.exitCode = interrupted || 124;
      return;
    }
    if (posted && !runId && error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408) {
      if (error.status === 404) throw new Error("The local review endpoint is unavailable on this Ditto backend; no local review was admitted.");
      throw new Error(`Ditto refused the local review request (HTTP ${error.status}${refusalDetail(error.body)}). No review was admitted and nothing was approved.`);
    }
    if (posted && !runId) throw new Error(`${errorDetail(error)}\nAdmission outcome is unknown; request ${requestId}.\nRecover the same admission: ${await recovery()}\n${retryNote}`);
    throw error;
  } finally {
    clearTimeout(timer); process.removeListener("SIGINT", onInt); process.removeListener("SIGTERM", onTerm);
  }
}

export async function cmdReviewLocalStatus(id: string, options: ScopeOptions & { gate?: boolean }): Promise<void> {
  runPath(id);
  const company = await resolveScope(options);
  const run = await apiFetch<LocalRun>(`/api/v5/review/local/runs/${encodeURIComponent(id)}${scopeQuery(company)}`);
  if (!run || typeof run !== "object" || typeof run.status !== "string") throw new Error("Review API returned a malformed run (no status); no recommendation was produced");
  run.workspaceCurrent = null;
  run.workspaceCurrentReason = "Status reads do not recapture a local checkout";
  const recommendation = printLocalRun(run, options);
  if (options.gate) process.exitCode = gateExitCode(recommendation);
}

export async function cmdReviewLocalCancel(id: string, options: ScopeOptions): Promise<void> {
  runPath(id);
  const company = await resolveScope(options);
  const result = await apiFetch(`/api/v5/review/local/runs/${encodeURIComponent(id)}/cancel${scopeQuery(company)}`, { method: "POST" });
  if (isJSON(options)) writeJSON(result); else process.stdout.write(`Cancellation requested for local review ${id}.\n`);
}

/** The error code, reference and decode detail of a refused admission, e.g.
 * `review_local_input · ref … · json: unknown field "anchorRef"`. */
function refusalDetail(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object") return "";
    const o = parsed as Record<string, unknown>, e = (o.error && typeof o.error === "object" ? o.error : o) as Record<string, unknown>;
    // The backend's specific reason is in params.problem (go-kit errs);
    // message is the generic factory text. Older bodies use a string error.
    const params = (o.params && typeof o.params === "object" ? o.params : {}) as Record<string, unknown>;
    const parts = [e.code, e.ref ?? o.ref, params.problem, e.message ?? o.message, typeof o.error === "string" ? o.error : undefined, e.detail]
      .filter((v, i, all): v is string => typeof v === "string" && v.length > 0 && all.indexOf(v) === i);
    return parts.length ? ` · ${parts.join(" · ").slice(0, 400)}` : "";
  } catch { return ""; }
}

const TERMINAL_REVIEW_STATUSES = new Set(["completed", "partial", "failed", "cancelled", "skipped", "superseded"]);
const ACTIVE_REVIEW_STATUSES = new Set(["queued", "running", "publishing"]);

function runPath(id: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new Error("run id must be a UUID (see `heyditto review runs`)");
  }
  return `/api/v5/review/runs/${encodeURIComponent(id)}`;
}

async function findReviewRepository(fullName: string, company: Company | undefined): Promise<ReviewRepository> {
  const repos = await listReviewRepositories(company);
  const repo = repos.find((r) => r.fullName.toLowerCase() === fullName.trim().toLowerCase());
  if (!repo) throw new Error(`${fullName} is not set up in this workspace (see \`heyditto review repos --org <organization>\`).`);
  return repo;
}

export function writeJSON(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printRun(detail: ReviewDetail, options: ScopeOptions): void {
  if (isJSON(options)) return writeJSON(detail);
  const r = detail.run;
  process.stdout.write(`${detail.repository.fullName} #${r.prNumber}: ${r.status}${r.cancelRequested ? " (cancellation requested)" : ""}\n`);
  process.stdout.write(`Run: ${r.id}\nHead: ${r.headSha}\n`);
  if (r.reviewUrl) process.stdout.write(`Review: ${r.reviewUrl}\n`);
  if (r.summary) process.stdout.write(`Summary: ${JSON.stringify(r.summary)}\n`);
  if (r.error) process.stdout.write(`Error: ${r.error}\n`);
}

interface ReviewQueue {
  queue: { id: string; kind: string; status: string; fullName: string; prNumber: number; headSha: string; createdAt: string; source: string }[];
  truncated: boolean;
  securityVisible: boolean;
  automaticIntervalSeconds: number;
}

export async function cmdReviewQueue(fullName: string | undefined, options: ScopeOptions): Promise<void> {
  const company = await resolveScope(options);
  const query = new URLSearchParams(scopeQuery(company));
  query.set("queue", "true");
  if (fullName) query.set("repository", fullName.trim());
  const out = await apiFetch<ReviewQueue>(`/api/v5/review?${query}`);
  if (!Array.isArray(out.queue)) throw new Error("This server does not support the review queue yet.");
  if (isJSON(options)) return writeJSON(out);
  process.stdout.write(`Automatic code review starts at most once every ${out.automaticIntervalSeconds}s per repository.\n`);
  if (!out.securityVisible) process.stdout.write("Security Review is unavailable in this workspace.\n");
  if (!out.queue.length) process.stdout.write("No queued or active reviews.\n");
  for (const r of out.queue) {
    const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(r.createdAt)) / 1000));
    const target = r.prNumber ? `${r.fullName} #${r.prNumber}` : r.fullName;
    process.stdout.write(`${r.kind}  ${r.status}  ${target}  ${r.headSha.slice(0, 7)}  ${seconds}s old  ${r.source}  ${r.id}\n`);
  }
  if (out.truncated) process.stdout.write("Showing the oldest 500 entries. Filter by repository for a narrower view.\n");
}

export async function cmdReviewRuns(fullName: string | undefined, options: ScopeOptions): Promise<void> {
  const company = await resolveScope(options);
  const out = await apiFetch<ReviewList>(`/api/v5/review${scopeQuery(company)}`);
  let runs = out.runs ?? [];
  if (fullName) {
    const repo = out.repositories.find((r) => r.fullName.toLowerCase() === fullName.trim().toLowerCase());
    if (!repo) throw new Error(`${fullName} is not set up in this workspace`);
    runs = runs.filter((r) => r.repositoryId === repo.id);
  }
  if (isJSON(options)) return writeJSON({ runs });
  const names = new Map(out.repositories.map((r) => [r.id, r.fullName]));
  if (!runs.length) process.stdout.write("No recent review runs in this workspace.\n");
  for (const r of runs) process.stdout.write(`${r.id}  ${r.status}  ${names.get(r.repositoryId) ?? r.repositoryId} #${r.prNumber}  ${r.headSha.slice(0, 7)}\n`);
}

export async function cmdReviewPulls(fullName: string, options: ScopeOptions): Promise<void> {
  const company = await resolveScope(options);
  const repo = await findReviewRepository(fullName, company);
  const out = await apiFetch<{ pulls: { number: number; title: string; draft: boolean; url: string }[] }>(
    `/api/v5/review/repositories/${encodeURIComponent(repo.id)}/pulls${scopeQuery(company)}`,
  );
  if (isJSON(options)) return writeJSON(out);
  if (!out.pulls.length) process.stdout.write(`No open pull requests in ${repo.fullName}.\n`);
  for (const p of out.pulls) process.stdout.write(`#${p.number}${p.draft ? " (draft)" : ""}  ${p.title}\n  ${p.url}\n`);
}

export async function cmdReviewStatus(id: string, options: ScopeOptions): Promise<void> {
  const route = runPath(id);
  const company = await resolveScope(options);
  printRun(await apiFetch<ReviewDetail>(`${route}${scopeQuery(company)}`), options);
}

function watchLimits(options: WatchOptions): { intervalMs: number; timeoutMs: number } {
  return {
    intervalMs: intFlag("--interval", options.interval ?? "10", 1, 60) * 1000,
    timeoutMs: intFlag("--timeout", options.timeout ?? "3600", 1, 86400) * 1000,
  };
}

async function watchReview(id: string, company: Company | undefined, options: WatchOptions): Promise<void> {
  const route = runPath(id);
  const { intervalMs, timeoutMs } = watchLimits(options);
  const deadline = performance.now() + timeoutMs;
  let prior = "";
  for (;;) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error(`timed out waiting for review ${id}; the review continues on the server`);
    let detail: ReviewDetail;
    try {
      detail = await apiFetch<ReviewDetail>(`${route}${scopeQuery(company)}`, { signal: AbortSignal.timeout(Math.ceil(remaining)) });
    } catch (error) {
      if (performance.now() >= deadline) throw new Error(`timed out waiting for review ${id}; the review continues on the server`);
      throw error;
    }
    const status = detail.run.status;
    if (status !== prior) {
      process.stderr.write(`Review ${id}: ${status}\n`);
      prior = status;
    }
    if (TERMINAL_REVIEW_STATUSES.has(status)) {
      printRun(detail, options);
      if (status === "failed") process.exitCode = 1;
      return;
    }
    if (!ACTIVE_REVIEW_STATUSES.has(status)) throw new Error(`unknown review status: ${status}`);
    await delay(Math.max(1, Math.min(intervalMs, deadline - performance.now())));
  }
}

export async function cmdReviewWatch(id: string, options: WatchOptions): Promise<void> {
  runPath(id);
  watchLimits(options);
  const company = await resolveScope(options);
  await watchReview(id, company, options);
}

export async function cmdReviewStart(fullName: string, prNumber: string, options: WatchOptions): Promise<void> {
  const number = intFlag("pr-number", prNumber, 1, 2_147_483_647);
  if (options.watch) watchLimits(options);
  const company = await resolveScope(options);
  const repo = await findReviewRepository(fullName, company);
  const out = await apiFetch<{ runId: string; status: string; alreadyReviewed?: unknown }>(
    `/api/v5/review/repositories/${encodeURIComponent(repo.id)}/pulls/${number}/review${scopeQuery(company)}`,
    { method: "POST" },
  );
  if (options.watch) {
    process.stderr.write(`Review requested for ${repo.fullName} #${number}: ${out.runId}\n`);
    if (out.alreadyReviewed) process.stderr.write("This head was already reviewed; this request starts a new attempt within the repository's budget.\n");
    return watchReview(out.runId, company, options);
  }
  if (isJSON(options)) return writeJSON(out);
  process.stdout.write(`${repo.fullName} #${number}: ${out.status}\nRun: ${out.runId}\n`);
  if (out.alreadyReviewed) process.stdout.write("This head was already reviewed; a new attempt was requested.\n");
}

export async function cmdReviewAction(id: string, action: "retry" | "cancel", options: ScopeOptions): Promise<void> {
  const route = runPath(id);
  const company = await resolveScope(options);
  const out = await apiFetch<{ status: string; cancelRequested?: boolean; reusedResult?: boolean; watchCancelled?: boolean }>(
    `${route}/${action}${scopeQuery(company)}`, { method: "POST" },
  );
  if (isJSON(options)) return writeJSON(out);
  process.stdout.write(`${id}: ${out.status}${out.cancelRequested ? " (cancellation requested)" : ""}${out.reusedResult ? " (reusing stored result)" : ""}${out.watchCancelled ? " (CI watch cancelled)" : ""}\n`);
}

const SKIP_LISTS = ["headBranches", "baseBranches", "titles", "authors", "labels"] as const;
function normalizeSkipRules(value: ReviewSkipRules | null | undefined): ReviewSkipRules | null {
  if (value == null) return null;
  return Object.fromEntries([...SKIP_LISTS.map(key => [key, value[key] ?? []]), ["bots", value.bots ?? false]]);
}
export function parseSkipRules(text: string): ReviewSkipRules {
  const rules: unknown = JSON.parse(text);
  if (!rules || typeof rules !== "object" || Array.isArray(rules)) throw new Error("Skip rules must be a JSON object");
  for (const [key, value] of Object.entries(rules)) {
    if (key === "bots") { if (typeof value !== "boolean") throw new Error("bots must be a boolean"); continue; }
    if (!(SKIP_LISTS as readonly string[]).includes(key)) throw new Error(`Unknown skip rule field: ${key}`);
    if (!Array.isArray(value) || value.length > 50 || value.some(v => typeof v !== "string" || !v.trim() || v !== v.trim() || Buffer.byteLength(v) > 200 || /[\p{Cc}]/u.test(v))) {
      throw new Error(`${key} must contain at most 50 nonempty patterns of at most 200 bytes without surrounding whitespace or control characters`);
    }
  }
  return rules as ReviewSkipRules;
}

function money(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export async function cmdReviewRepos(options: ScopeOptions): Promise<void> {
  const company = await resolveScope(options);
  const repos = await listReviewRepositories(company);
  if (isJSON(options)) {
    process.stdout.write(`${JSON.stringify({ repositories: repos }, null, 2)}\n`);
    return;
  }
  if (repos.length === 0) {
    process.stdout.write(`No repositories are set up for Ditto Review${company ? ` in ${company.slug}` : ""}.\n`);
    return;
  }
  const rows = repos.map((r) => [
    r.fullName,
    r.enabled ? "on" : "off",
    `${r.maxMinutes} min`,
    money(r.budgetCents),
    r.mode,
    r.trigger,
  ]);
  const header = ["REPOSITORY", "ENABLED", "TIME LIMIT", "BUDGET/RUN", "MODE", "TRIGGER"];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i]!.length)));
  for (const row of [header, ...rows]) {
    process.stdout.write(`${row.map((c, i) => (i === row.length - 1 ? c : c.padEnd(widths[i]!))).join("  ")}\n`);
  }
}

/** The PUT body that saves `repo` exactly as read, guarded by its revision. */
export function reviewRepositoryInput(repo: ReviewRepository): Record<string, unknown> {
  return {
    ifRevision: repo.revision,
    ...(repo.skipRules !== undefined ? { skipRules: repo.skipRules } : {}),
    ...(repo.efficientMode !== undefined ? { efficientMode: repo.efficientMode } : {}),
    fullName: repo.fullName,
    endpointId: repo.endpointId,
    enabled: repo.enabled,
    verify: repo.verify,
    reviewDrafts: repo.reviewDrafts,
    postSummary: repo.postSummary,
    autofixCi: repo.autofixCi,
    allowFixCommand: repo.allowFixCommand,
    resolveFixedThreads: repo.resolveFixedThreads,
    reviewVerdicts: repo.reviewVerdicts,
    blockingSeverity: repo.blockingSeverity,
    instructions: repo.instructions,
    mode: repo.mode,
    trigger: repo.trigger,
    minSeverity: repo.minSeverity,
    pathFilters: repo.pathFilters ?? [],
    pathInstructions: repo.pathInstructions ?? [],
    budgetCents: repo.budgetCents,
    maxMinutes: repo.maxMinutes,
    minConfidence: repo.minConfidence,
    maxComments: repo.maxComments,
    autofixMaxPushes: repo.autofixMaxPushes,
    monthlyBudgetUsd: repo.monthlyBudgetUsd,
  };
}

export function intFlag(flag: string, value: string, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${flag} must be a whole number from ${min} to ${max}`);
  return n;
}

export async function cmdReviewSet(fullName: string, options: SetOptions): Promise<void> {
  const changes: Record<string, unknown> = {};
  if (options.skipRulesFile && options.clearSkipRules) throw new Error("Use --skip-rules-file or --clear-skip-rules, not both");
  if (options.skipRulesFile) changes.skipRules = parseSkipRules(await readFile(options.skipRulesFile, "utf8"));
  if (options.clearSkipRules) changes.skipRules = {};
  if (options.maxMinutes !== undefined) changes.maxMinutes = intFlag("--max-minutes", options.maxMinutes, MIN_MAX_MINUTES, MAX_MAX_MINUTES);
  if (options.budgetCents !== undefined) changes.budgetCents = intFlag("--budget-cents", options.budgetCents, 1, MAX_BUDGET_CENTS);
  if (options.enabled !== undefined) {
    if (options.enabled !== "on" && options.enabled !== "off") throw new Error("--enabled must be on or off");
    changes.enabled = options.enabled === "on";
  }
  if (options.fast !== undefined) {
    if (options.fast !== "on" && options.fast !== "off") throw new Error("--fast must be on or off");
    changes.fastMode = options.fast === "on";
  }
  if (options.efficient !== undefined) {
    if (options.efficient !== "on" && options.efficient !== "off") throw new Error("--efficient must be on or off");
    changes.efficientMode = options.efficient === "on";
  }
  if (options.mode !== undefined) {
    const mode = options.mode.trim().toLowerCase();
    if (!(REVIEW_MODES as readonly string[]).includes(mode)) throw new Error("--mode must be suggest or autofix");
    changes.mode = mode;
  }
  if (options.autofixMaxPushes !== undefined) changes.autofixMaxPushes = intFlag("--autofix-max-pushes", options.autofixMaxPushes, 1, MAX_AUTOFIX_PUSHES);
  if (Object.keys(changes).length === 0) {
    throw new Error("nothing to change; pass at least one --flag (see `heyditto review set --help`)");
  }
  const company = await resolveScope(options);
  const repos = await listReviewRepositories(company);
  const repo = repos.find((r) => r.fullName.toLowerCase() === fullName.trim().toLowerCase());
  if (!repo) {
    const known = repos.map((r) => r.fullName).join(", ");
    throw new Error(
      `${fullName} is not set up for Ditto Review${company ? ` in ${company.slug}` : " in your personal workspace (pass --org?)"}.` +
        (known ? `\n\nRepositories here: ${known}` : ""),
    );
  }
  const saved = await apiFetch<ReviewRepository>(`/api/v5/review/repositories${scopeQuery(company)}`, {
    method: "PUT",
    body: { ...reviewRepositoryInput(repo), ...changes },
  });
  if ("skipRules" in changes && JSON.stringify(saved.skipRules ?? null) !== JSON.stringify(changes.skipRules)) {
    // Key ordering may differ on a jsonb response; compare normalized values.
    if (JSON.stringify(normalizeSkipRules(saved.skipRules)) !== JSON.stringify(normalizeSkipRules(changes.skipRules as ReviewSkipRules))) {
      throw new Error("Skip rules were not saved by this backend. Update the backend and retry.");
    }
  }
  if ("mode" in changes && saved.mode !== changes.mode) {
    throw new Error(`Mode was not saved (the backend kept ${saved.mode}). Update the backend and retry.`);
  }
  if ("autofixMaxPushes" in changes && saved.autofixMaxPushes !== changes.autofixMaxPushes) {
    throw new Error(`Push limit was not saved (the backend kept ${saved.autofixMaxPushes}). Update the backend and retry.`);
  }
  if (isJSON(options)) return writeJSON(saved);
  const after = { ...repo, ...changes } as ReviewRepository;
  const lines = [`Saved ${repo.fullName}:`];
  if ("skipRules" in changes) lines.push(`  PR skip rules  ${JSON.stringify(saved.skipRules)}`);
  if ("maxMinutes" in changes) lines.push(`  time limit  ${repo.maxMinutes} → ${after.maxMinutes} min`);
  if ("budgetCents" in changes) lines.push(`  budget/run  ${money(repo.budgetCents)} → ${money(after.budgetCents)}`);
  if ("enabled" in changes) lines.push(`  enabled     ${repo.enabled ? "on" : "off"} → ${after.enabled ? "on" : "off"}`);
  if ("mode" in changes) {
    lines.push(`  mode        ${repo.mode} → ${saved.mode}${saved.mode === "suggest" ? " (comments only; Ditto pushes no fix commits)" : " (Ditto may push fix commits to pull requests)"}`);
  }
  if ("autofixMaxPushes" in changes) lines.push(`  push limit  ${repo.autofixMaxPushes} → ${saved.autofixMaxPushes} per PR${saved.mode === "suggest" ? " (applies to `@ditto fix` while the mode is suggest)" : ""}`);
  if ("fastMode" in changes) {
    if (saved.fastMode === undefined) {
      lines.push("  fast mode   not saved: this Ditto backend does not support fast mode yet");
    } else {
      lines.push(`  fast mode   ${repo.fastMode ? "on" : "off"} → ${saved.fastMode ? "on" : "off"}${saved.fastMode ? " (GLM-5.3-FlashX: faster, about 2.5× the per-token cost)" : ""}`);
    }
  }
  if ("efficientMode" in changes) {
    if (saved.efficientMode === undefined) {
      lines.push("  efficient   not saved: this Ditto backend does not support token efficiency mode yet");
    } else {
      lines.push(`  efficient   ${(repo.efficientMode ?? true) ? "on" : "off"} → ${saved.efficientMode ? "on" : "off"}${saved.efficientMode ? " (fewer lenses, lower round cap, final-only PR updates)" : " (all lenses, live progress comment updates)"}`);
    }
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

function formatPRGate(report: PRGateReport): string {
  const short = (sha?: string) => (sha ? sha.slice(0, 7) : "");
  const latest = report.review.latestState
    ? `${report.review.latestState}${report.review.latestCommit ? `@${short(report.review.latestCommit)}` : ""}`
    : "none";
  const runInfo = report.review.runStatus
    ? `  run=${report.review.runStatus}${report.review.runId ? `(${report.review.runId.slice(0, 8)})` : ""}`
    : "";
  const reqSummary = report.checks.required.length ? String(report.checks.required.length) : "none";
  const lines = [
    `STATUS: ${report.status}  head=${report.headSha}  base=${report.baseRef}  state=${report.state} draft=${report.draft} mergeable=${report.mergeable} autoMerge=${report.autoMerge}`,
    `MERGE:  methods=${report.merge.methods.join(",") || "none"}  deleteBranchOnMerge=${report.merge.deleteBranchOnMerge}`,
    `REVIEW: exactHeadApproved=${report.review.exactHeadApproved}  inProgress=${report.review.inProgress}  latest=${latest}${runInfo}`,
    `CHECKS: required=${reqSummary}  passed=${report.checks.passed}  pending=[${report.checks.pending.join(",")}]  failed=[${report.checks.failed.join(",")}]  missing=[${report.checks.missing.join(",")}]  (allRuns=${report.checks.allRuns}, nonTerminal=${report.checks.nonTerminal}, failedAny=[${report.checks.failedAny.join(",")}])`,
    `THREADS: unresolved=${report.threads.unresolved}/${report.threads.total} (complete=${report.threads.complete})`,
  ];
  if (report.branchRules.warning) lines.push(`RULES_WARNING: ${report.branchRules.warning}`);
  for (const b of report.blocking) lines.push(`BLOCKING: ${b}`);
  for (const w of report.waiting) lines.push(`WAITING: ${w}`);
  return `${lines.join("\n")}\n`;
}

/** The repository a command is about: --repository, or the checkout's origin. */
export async function checkoutRepository(options: { repository?: string; directory?: string }): Promise<string> {
  let repo = options.repository?.trim();
  if (!repo) {
    const cwd = path.resolve(options.directory ?? ".");
    repo = repositoryFromRemote((await reviewGit(cwd, ["remote", "get-url", "origin"])).toString("utf8"));
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error(`${repo} is not a repository; pass --repository owner/name`);
  }
  return repo;
}

export async function cmdReviewGate(prArg: string, options: GateOptions): Promise<void> {
  const pr = intFlag("<pr-number>", prArg, 1, 1_000_000_000);
  const repo = await checkoutRepository(options);
  const company = await resolveScope(options);
  const params = new URLSearchParams({ repository: repo, pr: String(pr) });
  if (company) params.set("company", company.id);
  const report = await apiFetch<PRGateReport>(`/api/v5/review/pr-gate?${params.toString()}`);
  if (isJSON(options)) writeJSON(report);
  else process.stdout.write(formatPRGate(report));
  if (report.status === "WAITING") process.exitCode = 2;
  else if (report.status !== "READY") process.exitCode = 1;
}

interface AddOptions extends ScopeOptions {
  endpoint?: string;
  maxMinutes?: string;
  budgetCents?: string;
  fast?: string;
  efficient?: string;
  verdicts?: string;
  open?: boolean;
}

/** What a new repository starts with when a flag does not say (the Omni Aura repositories' baseline). */
const ADD_DEFAULT_MAX_MINUTES = 30;
const ADD_DEFAULT_BUDGET_CENTS = 100;
/**
 * Verdicts are on unless --verdicts off: Ditto approves a clean head and
 * requests changes on a blocking finding. Sent rather than left to the
 * backend, so an older backend's default (off) does not apply.
 */
const ADD_DEFAULT_VERDICTS = true;

function onOff(flag: string, value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  if (value !== "on" && value !== "off") throw new Error(`${flag} must be on or off`);
  return value === "on";
}

/**
 * Sets a GitHub repository up for Ditto Review in the workspace, as the
 * console's "Add repository" does: one PUT of its settings. The backend
 * links the repository through your GitHub connection (you must be an admin
 * of it, with the Ditto Code app installed on it). Without --endpoint the
 * review endpoint the workspace's repositories already use is reused.
 */
export async function cmdReviewAdd(fullName: string, options: AddOptions): Promise<void> {
  const name = fullName.trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name)) throw new Error(`${fullName} is not a repository; pass owner/name`);
  const maxMinutes =
    options.maxMinutes === undefined ? ADD_DEFAULT_MAX_MINUTES : intFlag("--max-minutes", options.maxMinutes, MIN_MAX_MINUTES, MAX_MAX_MINUTES);
  const budgetCents =
    options.budgetCents === undefined ? ADD_DEFAULT_BUDGET_CENTS : intFlag("--budget-cents", options.budgetCents, 1, MAX_BUDGET_CENTS);
  const fast = onOff("--fast", options.fast);
  const efficient = onOff("--efficient", options.efficient);
  const verdicts = onOff("--verdicts", options.verdicts) ?? ADD_DEFAULT_VERDICTS;
  const company = await resolveScope(options);
  const repos = await listReviewRepositories(company);
  const where = company ? ` in ${company.slug}` : " in your personal workspace";
  if (repos.some((r) => r.fullName.toLowerCase() === name.toLowerCase())) {
    throw new Error(`${name} is already set up for Ditto Review${where}; change it with \`heyditto review set ${name} …\``);
  }
  let endpointId = options.endpoint?.trim();
  if (!endpointId) {
    const used = [...new Set(repos.map((r) => r.endpointId).filter(Boolean))];
    if (used.length !== 1) {
      throw new Error(
        used.length === 0
          ? `no repository${where} has a review endpoint to reuse; pass --endpoint <id>, or add the first repository from the console (developer.heyditto.ai/review)`
          : `this workspace's repositories use ${used.length} review endpoints (${used.join(", ")}); pass --endpoint <id> to choose one`,
      );
    }
    endpointId = used[0]!;
  }
  const body: Record<string, unknown> = {
    fullName: name,
    endpointId,
    enabled: true,
    verify: true,
    reviewDrafts: false,
    instructions: "",
    budgetCents,
    maxMinutes,
    ...(fast !== undefined ? { fastMode: fast } : {}),
    ...(efficient !== undefined ? { efficientMode: efficient } : {}),
    reviewVerdicts: verdicts,
  };
  const put = () => apiFetch<ReviewRepository>(`/api/v5/review/repositories${scopeQuery(company)}`, { method: "PUT", body });
  let saved: ReviewRepository;
  try {
    saved = await put();
  } catch (error) {
    // GitHub refused the link: if the Ditto Code app cannot reach the
    // repository, say so and point at the page that grants it; after the
    // person returns with access granted, retry the add once.
    const access = await diagnoseLinkRefusal(name, error);
    if (!access) throw error;
    if (!(await guideAccessForAdd(access, { open: options.open, json: isJSON(options) }))) {
      process.exitCode = 2;
      return;
    }
    saved = await put();
  }
  if (isJSON(options)) {
    process.stdout.write(`${JSON.stringify(saved, null, 2)}\n`);
    return;
  }
  const lines = [
    `Added ${saved.fullName ?? name} to Ditto Review${where}:`,
    `  reviews     ${saved.enabled === false ? "off" : "on"} (${saved.trigger ?? "auto"}, ${saved.mode ?? "suggest"})`,
    `  time limit  ${saved.maxMinutes ?? maxMinutes} min`,
    `  budget/run  ${money(saved.budgetCents ?? budgetCents)}`,
    `  endpoint    ${saved.endpointId ?? endpointId}`,
  ];
  if (saved.reviewVerdicts !== undefined) lines.push(`  verdicts    ${saved.reviewVerdicts ? "on (approve or request changes)" : "off (comments only)"}`);
  if (saved.fastMode !== undefined) lines.push(`  fast mode   ${saved.fastMode ? "on" : "off"}`);
  if (saved.efficientMode !== undefined) lines.push(`  efficient   ${saved.efficientMode ? "on" : "off"}`);
  lines.push(`Change any setting: heyditto review set ${saved.fullName ?? name} --help`);
  process.stdout.write(`${lines.join("\n")}\n`);
}

export function registerReviewCommands(
  program: Command,
  addExamples: (c: Command, ex: string) => Command,
  outputOption: () => Option,
  orgOption: () => Option,
): void {
  const review = program
    .command("review")
    .description("Ditto Review repositories, settings, and review runs")
    .summary("manage and follow Ditto Review");
  addExamples(
    review
      .command("repos", { isDefault: true })
      .description("list the repositories set up for Ditto Review")
      .addOption(orgOption())
      .addOption(outputOption())
      .action(cmdReviewRepos),
    `  heyditto review repos --org acme
  heyditto review repos --output json`,
  );
  const scoped = (command: Command): Command => command.addOption(orgOption()).addOption(outputOption());
  addExamples(scoped(review.command("local")
    .description("review a working diff before a PR; uploads selected changes and bounded tracked source context to Ditto Review")
    .option("--staged", "review index bytes only, excluding unstaged and untracked changes")
    .option("--base <ref>", "review branch and working changes since merge-base(ref, HEAD); conflicts with --staged")
    .option("--profile <profile>", "quick, standard or deep (default quick)", "quick")
    .option("--context-file <file>", "read task context from a UTF-8 file (maximum 16000 bytes)")
    .option("--repository <owner/name>", "Review repository (default: current checkout's GitHub origin)")
    .option("--directory <directory>", "checkout to review (default: current directory)")
    .option("--preview", "inspect selected paths and upload size locally; no auth, upload or inference")
    .option("--timeout <seconds>", `cancel after this many seconds including capture and queue time (1-${LOCAL_MAX_TIMEOUT_SECONDS}; default 1200, ${LOCAL_DEEP_DEFAULT_TIMEOUT_SECONDS} for deep)`)
    .option("--request-id <uuid>", "recover an uncertain admission with exactly the same source, profile and context")
    .option("--gate", "exit 0 only on an approve recommendation, 2 on changes requested, 1 when there is no recommendation; a timeout (124) or interrupt (130/143) keeps its own code and is never approval")
    .option("--trace <file>", "the coding agent's session (Claude Code or Codex JSONL): its prompt and steps become review input, and its linked issue's written requirements are checked; read only, never deleted")
    .option("--issue <key>", "the Jira issue this change delivers (default: a [KEY-1] tag or tracker link in the trace prompt or context)"))
    .action(cmdReviewLocal),
    `  heyditto review local --preview\n  heyditto review local --staged --profile quick --org acme\n  heyditto review local --base main --context-file .tmp/task.md --output json\n  heyditto review local --base main --trace ~/.claude/projects/<project>/<session>.jsonl --issue DITTO-2434\n\nExit status: 0 approved or no blocking issue, 1 incomplete or failed, ${REQUEST_CHANGES_EXIT} changes requested.`);
  scoped(review.command("local-status").description("inspect a pre-PR review run without starting or retrying it")
    .argument("<run-id>", "local review run UUID")
    .option("--gate", "exit 0 only on approve (never, since status cannot verify the working tree), 2 on changes, 1 otherwise")).action(cmdReviewLocalStatus);
  scoped(review.command("local-cancel").description("cancel a queued or running pre-PR review")
    .argument("<run-id>", "local review run UUID")).action(cmdReviewLocalCancel);
  const watched = (command: Command): Command => command
    .option("--interval <seconds>", "poll interval (1-60 seconds)", "10")
    .option("--timeout <seconds>", "stop waiting after this many seconds (review continues)", "3600");
  scoped(review.command("queue").description("show queued and active code reviews and visible Security Review runs")
    .argument("[repository]", "filter by owner/name")).action(cmdReviewQueue);
  scoped(review.command("runs").description("list recent review runs in this workspace")
    .argument("[repository]", "filter by owner/name")).action(cmdReviewRuns);
  scoped(review.command("pulls").description("list open pull requests available to review")
    .argument("<repository>", "owner/name")).action(cmdReviewPulls);
  addExamples(
    scoped(review.command("gate").description("check exact-head merge readiness for a PR (checks, rules, ditto-code approval, active run, threads) in one call")
      .argument("<pr-number>", "pull request number")
      .option("--repository <owner/name>", "GitHub repository (default: current checkout's origin remote)")
      .option("--directory <directory>", "checkout directory for origin auto-detection (default: current directory)")),
    `  heyditto review gate 303 --org omniaura
  heyditto review gate 303 --repository acme/api --org acme --output json

Exit status: 0 READY, 2 WAITING, 1 BLOCKED.`,
  ).action(cmdReviewGate);
  addExamples(
    watched(scoped(review.command("start").description("request a review of the current PR head (uses the repository's budget; re-reviews cost a new attempt)")
      .argument("<repository>", "owner/name").argument("<pr-number>", "open pull request number")
      .option("--watch", "follow the requested run until it finishes"))).action(cmdReviewStart),
    `  heyditto review start acme/api 88 --org acme --watch`,
  );
  scoped(review.command("status").description("show run status; JSON includes results and prior attempts")
    .argument("<run-id>", "review run UUID")).action(cmdReviewStatus);
  watched(scoped(review.command("watch").description("follow a review until it finishes; does not start or retry it")
    .argument("<run-id>", "review run UUID"))).action(cmdReviewWatch);
  for (const action of ["retry", "cancel"] as const) {
    scoped(review.command(action).description(action === "retry"
      ? "retry an eligible run (may spend a new budget; publication retries reuse stored results)"
      : "request cancellation of a queued/running review or its CI watch")
      .argument("<run-id>", "review run UUID")).action((id: string, options: ScopeOptions) => cmdReviewAction(id, action, options));
  }
  addExamples(
    review
      .command("access")
      .description("check whether the Ditto Code GitHub App can access repositories, and open the GitHub page that grants it (GitHub App access only; not Review setup)")
      .argument("[repositories...]", "owner/name (default: current checkout's GitHub origin)")
      .option("--all", "you intend to grant every repository of the owner: print \"All repositories\" instead of a selection")
      .option("--open", "open the GitHub install or configure page in your browser")
      .option("--wait", "re-check until access is granted (for agents and scripts)")
      .option("--interval <seconds>", "re-check interval with --wait (1-60, default 5)")
      .option("--timeout <seconds>", "stop waiting after this many seconds (1-3600, default 600)")
      .addOption(outputOption())
      .action(cmdReviewAccess),
    `  heyditto review access
  heyditto review access acme/homebrew-tap --open
  heyditto review access acme/api acme/web --wait --output json
  heyditto review access acme/api --all --open`,
  );
  addExamples(
    review
      .command("add")
      .description("set a GitHub repository up for Ditto Review (you must be an admin of it, with the Ditto Code app installed)")
      .argument("<repository>", "owner/name")
      .option("--endpoint <id>", "review endpoint to bill to (default: the one this workspace's repositories use)")
      .option("--max-minutes <n>", `time limit of one review (${MIN_MAX_MINUTES}-${MAX_MAX_MINUTES}, default ${ADD_DEFAULT_MAX_MINUTES})`)
      .option("--budget-cents <n>", `spend limit of one review, in cents (1-10000, default ${ADD_DEFAULT_BUDGET_CENTS})`)
      .option("--verdicts <on|off>", "approve or request changes after each review (default on)")
      .option("--fast <on|off>", "fast mode: review on GLM-5.3-FlashX (faster, about 2.5x the per-token cost)")
      .option("--efficient <on|off>", "token efficiency mode: fewer lenses, lower round cap, final-only PR updates (default on)")
      .option("--open", "if the Ditto Code app cannot access the repository, open the GitHub page that grants it")
      .addOption(orgOption())
      .addOption(outputOption())
      .action(cmdReviewAdd),
    `  heyditto review add acme/api --org acme
  heyditto review add acme/docs --verdicts off
  heyditto review add acme/api --budget-cents 300 --max-minutes 20 --endpoint 44444444-…`,
  );
  addExamples(
    review
      .command("set")
      .description("change a repository's review settings (the rest are kept as saved)")
      .argument("<repository>", "owner/name")
      .option("--max-minutes <n>", `time limit of one review (${MIN_MAX_MINUTES}-${MAX_MAX_MINUTES})`)
      .option("--budget-cents <n>", "spend limit of one review, in cents (1-10000)")
      .option("--enabled <on|off>", "review this repository's pull requests")
      .option("--skip-rules-file <file>", "replace PR skip rules from a JSON file (headBranches, baseBranches, titles, authors, labels, bots)")
      .option("--clear-skip-rules", "remove all PR skip rules")
      .option("--fast <on|off>", "fast mode: review on GLM-5.3-FlashX (faster, about 2.5x the per-token cost)")
      .option("--efficient <on|off>", "token efficiency mode: fewer lenses, lower round cap, final-only PR updates (default on)")
      .addOption(new Option("--mode <mode>", "suggest: comment only; autofix: Ditto also pushes fix commits to the PR").choices([...REVIEW_MODES]))
      .option("--autofix-max-pushes <n>", `most fix commits and repair PRs Ditto makes per PR (1-${MAX_AUTOFIX_PUSHES}); to stop automatic ones use --mode suggest`)
      .addOption(orgOption())
      .addOption(outputOption())
      .action(cmdReviewSet),
    `  heyditto review set acme/api --max-minutes 20 --org acme
  heyditto review set acme/api --budget-cents 300 --enabled on
  heyditto review set acme/api --fast on --org acme
  heyditto review set acme/api --mode suggest --org acme   # turn autofix off
  heyditto review set acme/api --mode autofix --org acme   # let Ditto push fix commits
  heyditto review set acme/api --autofix-max-pushes 1 --org acme`,
  );
  registerReviewFindingCommands(review, addExamples, outputOption, orgOption);
  registerReviewSecurityCommands(review, addExamples, outputOption, orgOption);
}
