import type { Command, Option } from "commander";

import { apiFetch } from "./api.js";
import { checkoutRepository, intFlag, isJSON, resolveScope, writeJSON, type ScopeOptions } from "./review-commands.js";

interface MergeOptions extends ScopeOptions {
  repository?: string;
  directory?: string;
}

interface MergeAddOptions extends MergeOptions {
  urgent?: boolean;
  fixesBase?: boolean;
  head?: string;
}

export interface MergeEntry {
  pr: number;
  status: "queued" | "merging" | "merged" | "left";
  state?: "waiting" | "blocked" | "ready";
  reason?: string;
  head?: string;
  mergeCommit?: string;
  after?: string;
  numbers?: string[];
  position?: number;
  renumbers?: number;
  urgent?: boolean;
  fixesBase?: boolean;
}

interface MergeHold {
  since: string;
  reason: string;
  step: string;
  commit?: string;
}

interface MergeQueue {
  repository: string;
  hold?: MergeHold;
  problem?: string;
  line: MergeEntry[];
  recent: MergeEntry[];
}

const BASE = "/api/v5/review/merge-queue";

/** One line for one pull request: what it does now, and what it needs. */
export function formatMergeEntry(entry: MergeEntry): string {
  const parts = [`#${entry.pr}`];
  if (entry.status === "queued") parts.push(`${entry.position ? `${entry.position}. in line, ` : ""}${entry.state ?? "waiting"}`);
  else if (entry.status === "merged") {
    const after = entry.after === "pending" ? ", checks after the merge are running" : entry.after === "failed" ? ", a check after the merge failed" : "";
    parts.push(`merged${entry.mergeCommit ? ` as ${entry.mergeCommit.slice(0, 7)}` : ""}${after}`);
  } else parts.push(entry.status === "left" ? "not in line" : entry.status);
  if (entry.urgent) parts.push("urgent");
  if (entry.fixesBase) parts.push("fixes the default branch");
  const line = parts.join("  ");
  return entry.reason ? `${line}\n    ${entry.reason}` : line;
}

function formatHold(hold: MergeHold): string {
  return `HELD: ${hold.reason}\n    A pull request added with --fixes-base may still merge. \`heyditto merge resume --reason "..."\` lets the line go on.`;
}

async function target(options: MergeOptions): Promise<{ repository: string; query: URLSearchParams }> {
  const repository = await checkoutRepository(options);
  const company = await resolveScope(options);
  const query = new URLSearchParams();
  if (company) query.set("company", company.id);
  return { repository, query };
}

async function change(action: string, options: MergeOptions, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { repository, query } = await target(options);
  const scope = query.toString();
  return apiFetch(`${BASE}/${action}${scope ? `?${scope}` : ""}`, { method: "POST", body: { repository, ...body } });
}

function prNumber(value: string): number {
  return intFlag("<pr-number>", value.replace(/^#/, ""), 1, 2_147_483_647);
}

export async function cmdMergeAdd(prArg: string, options: MergeAddOptions): Promise<void> {
  const pr = prNumber(prArg);
  if (options.head && !/^[0-9a-f]{40}$/i.test(options.head)) throw new Error("--head takes the full 40-character commit id");
  const out = await change("entries", options, {
    pr,
    ...(options.urgent ? { urgent: true } : {}),
    ...(options.fixesBase ? { fixesBase: true } : {}),
    ...(options.head ? { head: options.head } : {}),
  });
  if (isJSON(options)) return writeJSON(out);
  process.stdout.write(`${formatMergeEntry(out.entry as MergeEntry)}\nDitto merges it when Ditto Review has approved it and its checks pass. You don't have to wait here.\n`);
}

export async function cmdMergeLeave(prArg: string, options: MergeOptions): Promise<void> {
  const pr = prNumber(prArg);
  const out = await change("leave", options, { pr });
  if (isJSON(options)) return writeJSON(out);
  process.stdout.write(`#${pr} is out of the merge queue.\n`);
}

export async function cmdMergeResume(options: MergeOptions & { reason: string }): Promise<void> {
  const out = await change("resume", options, { reason: options.reason });
  if (isJSON(options)) return writeJSON(out);
  process.stdout.write("The merge queue goes on.\n");
}

/** Exit codes for one pull request match `heyditto review gate`. */
function entryExitCode(entry: MergeEntry): number {
  if (entry.status === "merged") return entry.after === "failed" ? 1 : 0;
  if (entry.status === "left" || entry.state === "blocked") return 1;
  return 2;
}

export async function cmdMergeStatus(prArg: string | undefined, options: MergeOptions): Promise<void> {
  const pr = prArg === undefined ? undefined : prNumber(prArg);
  const { repository, query } = await target(options);
  query.set("repository", repository);
  if (pr !== undefined) {
    query.set("pr", String(pr));
    const out = await apiFetch<{ entry: MergeEntry; hold?: MergeHold; problem?: string }>(`${BASE}?${query.toString()}`);
    if (isJSON(options)) writeJSON(out);
    else {
      const lines = [formatMergeEntry(out.entry)];
      const waits = out.entry.status === "queued";
      if (waits && out.hold) lines.push(formatHold(out.hold));
      if (waits && out.problem) lines.push(`PROBLEM: ${out.problem}`);
      process.stdout.write(`${lines.join("\n")}\n`);
    }
    process.exitCode = entryExitCode(out.entry);
    return;
  }
  const queue = await apiFetch<MergeQueue>(`${BASE}?${query.toString()}`);
  if (isJSON(options)) return writeJSON(queue);
  const lines = [`Merge queue of ${queue.repository}`];
  if (queue.hold) lines.push(formatHold(queue.hold));
  if (queue.problem) lines.push(`PROBLEM: ${queue.problem}`);
  lines.push(...(queue.line.length ? queue.line.map(formatMergeEntry) : ["Nobody is in line."]));
  if (queue.recent.length) lines.push("", "Recently", ...queue.recent.slice(0, 5).map(formatMergeEntry));
  process.stdout.write(`${lines.join("\n")}\n`);
}

export function registerMergeCommands(
  program: Command,
  addExamples: (c: Command, ex: string) => Command,
  outputOption: () => Option,
  orgOption: () => Option,
): void {
  const merge = program
    .command("merge")
    .description("the merge queue: add a pull request once, and Ditto merges it when it is approved and its checks pass")
    .summary("add pull requests to the merge queue");
  const scoped = (command: Command): Command => command
    .option("--repository <owner/name>", "GitHub repository (default: current checkout's origin remote)")
    .option("--directory <directory>", "checkout directory for origin auto-detection (default: current directory)")
    .addOption(orgOption())
    .addOption(outputOption());
  addExamples(
    scoped(merge.command("add", { isDefault: true })
      .description("add a pull request to the merge queue, as early as you like")
      .argument("<pr-number>", "pull request number")
      .option("--urgent", "go ahead of the others and don't wait for the next batch")
      .option("--fixes-base", "it repairs the default branch: it may merge while the line is held")
      .option("--head <commit>", "merge only this commit; a later push takes the pull request out")),
    `  heyditto merge 303
  heyditto merge add 303 --urgent --org acme`,
  ).action(cmdMergeAdd);
  addExamples(
    scoped(merge.command("status")
      .description("show the whole line, or what one pull request waits for")
      .argument("[pr-number]", "pull request number")),
    `  heyditto merge status
  heyditto merge status 303 --output json

Exit status with a pull request: 0 merged, 2 waiting or ready, 1 blocked, not in line, or a check failed after the merge.`,
  ).action(cmdMergeStatus);
  scoped(merge.command("leave")
    .description("take a pull request out of the merge queue")
    .argument("<pr-number>", "pull request number")).action(cmdMergeLeave);
  scoped(merge.command("resume")
    .description("let a line go on that is held after a failed check")
    .requiredOption("--reason <text>", "why it may go on; the history keeps it")).action(cmdMergeResume);
}
