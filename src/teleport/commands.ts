import { createInterface } from "node:readline/promises";
import path from "node:path";
import { Command, Option } from "commander";
import { configDir } from "../config.js";
import { type InferenceEndpoint, ApiError, listEndpoints } from "../api.js";
import { listSessions } from "../agents/sessions.js";
import type { Harness } from "../agents/types.js";
import { launchHarness } from "../agents/launch.js";
import * as tapi from "../teleport/api.js";
import { detectCommitter, pushCapsule } from "../teleport/push.js";
import { pullCapsule, readCachedManifest, writeCachedManifest } from "../teleport/pull.js";
import { assertRealDirectory, deleteLocalRoot, disposableNodeModules, unpushedRepos, waitForOffloadReady } from "../teleport/offload.js";
import * as storage from "../teleport/storage.js";
import { discoverRepos } from "../teleport/discover.js";
import { offloadBlockers, planCapture } from "../teleport/workspace.js";
import { formatCapturePlan } from "../dittoconfig/commands.js";
import { formatBytes, type HarnessKind, type Manifest } from "../teleport/types.js";
import { defaultArchiveSources, pushArchive, restoreArchive, type ArchiveSource } from "../teleport/archive.js";
import { stat } from "node:fs/promises";

function out(line: string): void {
  process.stdout.write(`${line}\n`);
}
function err(line: string): void {
  process.stderr.write(`${line}\n`);
}
interface OutputOptions {
  output?: string;
  json?: boolean;
}
function json(options: OutputOptions): boolean {
  return options.json === true || options.output === "json";
}
function pad(s: string, n: number): string {
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}
function harnessKindOf(h: string | undefined): HarnessKind {
  if (h === "claude") return "claude-code";
  if (h === "ditto-code") return "pi";
  if (h === "codex") return "codex";
  if (h === "grok") return "grok";
  if (h === "pi") return "pi";
  if (h === "claude-code" || h === "codex" || h === "grok" || h === "pi") return h;
  return "none";
}

async function requireTty(prompt: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new Error("this command needs an interactive terminal; pass the value as an argument instead");
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(prompt)).trim();
  } finally {
    rl.close();
  }
}

/** Finds or creates the capsule for a root path; `{capsule}` routes accept the name directly. */
async function resolveCapsule(
  root: string,
  opts: { name?: string; create: boolean; harness?: { kind: HarnessKind; sessionId?: string } },
): Promise<{ capsule: tapi.Capsule; previous?: Manifest }> {
  const discovery = await discoverRepos(root);
  const name = opts.name?.trim() || path.basename(path.resolve(root));
  let capsule: tapi.Capsule | undefined;
  try {
    capsule = await tapi.getCapsule(name);
  } catch (e) {
    if (!(e instanceof Error) || !/HTTP 404/.test(e.message)) throw e;
  }
  if (!capsule) {
    if (!opts.create) throw new Error(`no capsule named "${name}"; push it first with \`heyditto teleport push\``);
    capsule = await tapi.createCapsule({
      name,
      rootKind: discovery.kind,
      harnessKind: opts.harness?.kind === "none" ? undefined : opts.harness?.kind,
      harnessSessionId: opts.harness?.sessionId,
    });
  }
  const previous = (await readCachedManifest(configDir(), capsule.id)) as Manifest | undefined;
  return { capsule, previous };
}

/** Pull and cloud sessions need at least one committed generation. */
function requireGenerations(capsule: tapi.Capsule): void {
  if (capsule.headGeneration > 0) return;
  throw new Error(
    `capsule ${capsule.name} has no generations yet — push it first with \`heyditto teleport push\``,
  );
}

interface PushOptions extends OutputOptions {
  name?: string;
  mirror?: string;
  includeIgnored?: string[];
  dryRun?: boolean;
  session?: string;
  harness?: string;
  /** Skip the progress note ("Teleporting N repo(s)…") — for in-session checkpoints. */
  quiet?: boolean;
}

export async function cmdTeleportPush(pathArg: string | undefined, options: PushOptions): Promise<void> {
  const summary = await runPush(pathArg, options);
  if (!summary) return; // dry run already printed its plan
  if (json(options)) {
    out(JSON.stringify(summary, null, 2));
    return;
  }
  printPushSummary(summary);
}

/** The JSON shape of a push: capsule identity plus the PushOutput fields. */
export type PushSummary = { capsuleId: string; name: string } & Omit<Awaited<ReturnType<typeof pushCapsule>>, "manifest">;

/**
 * Discovers, pushes and caches the manifest. Prints the dry-run plan itself
 * (and returns null); otherwise returns the summary for the caller to print.
 */
async function runPush(pathArg: string | undefined, options: PushOptions): Promise<PushSummary | null> {
  const root = path.resolve(pathArg ?? process.cwd());
  const discovery = await discoverRepos(root);
  const harnessKind = harnessKindOf(options.harness);
  const harness = { kind: harnessKind, sessionId: options.session, cwd: harnessKind === "none" ? undefined : root };

  if (options.dryRun) {
    out(JSON.stringify({ root, rootKind: discovery.kind, repos: discovery.repos, harness, mirror: options.mirror ?? "all" }, null, 2));
    return null;
  }

  const { capsule, previous } = await resolveCapsule(root, { name: options.name, create: true, harness });
  if (options.mirror) await tapi.setMirrorPolicy(capsule.id, parsePolicy(options.mirror));

  if (!options.quiet) err(`Teleporting ${discovery.repos.length} repo(s) from ${root} → capsule ${capsule.name}…`);
  const { manifest, ...result } = await pushCapsule({
    root,
    capsuleId: capsule.id,
    parentGeneration: capsule.headGeneration || null,
    previousManifest: previous,
    harness,
    ignoredIncludes: options.includeIgnored ?? [],
    rootName: capsule.name,
    rootKind: discovery.kind,
    committedBy: detectCommitter(),
  });

  // Cache the committed manifest directly for the next thin push — do not call
  // /resolve here, which would presign every chunk and stamp last_pulled_at.
  await writeCachedManifest(configDir(), capsule.id, manifest);
  return { capsuleId: capsule.id, name: capsule.name, ...result };
}

function printPushSummary(s: PushSummary): void {
  const pct = `${(s.savingsRatio * 100).toFixed(s.savingsRatio > 0.999 ? 2 : 1)}% reused`;
  out(
    `Pushed generation ${s.generation}: ${formatBytes(s.uploadedBytes)} uploaded ` +
      `(${formatBytes(s.logicalBytes)} logical, ${pct}), ${s.chunkCount} chunks ` +
      `(${s.uploaded} uploaded, ${s.reused} reused).`,
  );
  out(`Pull elsewhere with: heyditto teleport pull ${s.name} <path>`);
}

function parsePolicy(raw: string): { mode: "all" | "some"; targets?: string[] } {
  if (raw === "all") return { mode: "all" };
  return { mode: "some", targets: raw.split(",").map((s) => s.trim()).filter(Boolean) };
}

interface PullOptions extends OutputOptions {
  capsule?: string;
  generation?: string;
  into?: string;
  restoreHarness?: boolean;
  resume?: boolean;
  /** With --resume: print the launch plan instead of starting the harness. */
  dryRun?: boolean;
}

export async function cmdTeleportPull(nameArg: string | undefined, pathArg: string | undefined, options: PullOptions): Promise<void> {
  const ref = options.capsule ?? nameArg;
  if (!ref) throw new Error("which capsule? pass a name/id argument or --capsule");
  const generation = options.generation === undefined ? undefined : Number(options.generation);
  if (generation !== undefined && (!Number.isInteger(generation) || generation < 1)) {
    throw new Error("--generation must be a positive integer");
  }
  const capsule = await tapi.getCapsule(ref);
  requireGenerations(capsule);
  const dest = path.resolve(options.into ?? pathArg ?? path.join(process.cwd(), capsule.name));
  err(`Pulling capsule ${capsule.name}${generation ? ` @${generation}` : ""} → ${dest}…`);
  const result = await pullCapsule(capsule.id, generation, dest, { restoreHarness: options.restoreHarness });
  await writeCachedManifest(configDir(), capsule.id, result.manifest);
  const harnessKind = result.manifest.harness.kind;

  if (options.resume && result.harnessSessionId && harnessKind === "pi") {
    throw new Error("resuming a Pi capsule locally via --resume is not supported yet; run without --resume or hand off with `heyditto teleport handoff`");
  }
  if (json(options)) {
    // Runner contract: the entrypoint reads cwd + harness ids from this line.
    out(JSON.stringify({ cwd: result.harnessCwd ?? result.root, harnessSessionId: result.harnessSessionId, harnessKind, root: result.root, repos: result.repos, generation: result.generation }));
  } else {
    out(`Restored ${result.repos.length} repo(s) into ${result.root} (generation ${result.generation}).`);
    if (result.harnessSessionId) out(`Harness session ${result.harnessSessionId} restored under ${result.harnessCwd}.`);
  }
  if (options.resume && result.harnessSessionId && harnessKind !== "none") {
    const harness = harnessKind === "claude-code" ? "claude" : harnessKind === "grok" ? "grok" : "codex";
    // Resume inside the restored tree, never the source cwd (which may still
    // exist on this machine): the transcript was placed under this slug.
    const resumeCwd = result.harnessCwd ?? result.root;
    err(`Resuming ${harness} in ${resumeCwd}…`);
    await launchHarness(harness as Harness, [], { resume: result.harnessSessionId, cwd: resumeCwd, dryRun: options.dryRun });
  }
}

export async function cmdTeleportList(options: OutputOptions): Promise<void> {
  const capsules = await tapi.listCapsules();
  if (json(options)) return out(JSON.stringify({ capsules }, null, 2));
  if (capsules.length === 0) return out("No capsules yet. Push one with `heyditto teleport push`.");
  const rows = capsules.map((c) => [c.name, c.rootKind, `gen ${c.headGeneration}`, formatBytes(c.bytesTotal ?? 0), c.status ?? "active"]);
  const header = ["NAME", "KIND", "HEAD", "SIZE", "STATUS"];
  const w = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  out(header.map((h, i) => pad(h, w[i])).join("  "));
  for (const r of rows) out(r.map((c, i) => pad(c, w[i])).join("  "));
}

function printMirrors(status: tapi.CapsuleStatus): void {
  for (const m of status.mirrors) {
    out(
      `  ${pad(m.target, 16)} gen ${m.generation}  ${pad(m.status, 9)}${m.required ? " required" : ""}` +
        `${m.verifiedAt ? `  verified ${m.verifiedAt.slice(0, 16)}` : ""}${m.error ? `  (${m.error})` : ""}`,
    );
  }
}

export async function cmdTeleportStatus(ref: string, options: OutputOptions): Promise<void> {
  const status = await tapi.capsuleStatus(ref);
  if (json(options)) return out(JSON.stringify(status, null, 2));
  out(`${status.capsule.name}: head generation ${status.headGeneration}, ${formatBytes(status.bytesTotal ?? 0)}, offload ${status.offloadReady ? "ready" : "not ready"}`);
  printMirrors(status);
}

export async function cmdTeleportVerify(ref: string, options: OutputOptions): Promise<void> {
  const status = await tapi.verifyCapsule(ref);
  if (json(options)) return out(JSON.stringify(status, null, 2));
  out(`${status.capsule.name}: verification ${status.offloadReady ? "complete" : "in progress"}`);
  printMirrors(status);
}

export async function cmdTeleportGenerations(ref: string, options: OutputOptions): Promise<void> {
  const gens = await tapi.listGenerations(ref);
  if (json(options)) return out(JSON.stringify({ generations: gens }, null, 2));
  if (gens.length === 0) return out("No generations yet.");
  for (const g of gens) out(`gen ${pad(String(g.generation), 4)} ${pad(formatBytes(g.bytes), 10)} ${pad(String(g.chunkCount), 6)} chunks  ${g.committedAt.slice(0, 16)}  ${g.committedBy}`);
}

export async function cmdTeleportTargets(options: OutputOptions): Promise<void> {
  const res = await tapi.listTargets();
  if (json(options)) return out(JSON.stringify(res, null, 2));
  out(`Quota: ${res.quotaGb} GB, capsule limit: ${res.capsuleLimit < 0 ? "unlimited" : res.capsuleLimit}`);
  for (const t of res.targets) {
    out(`  ${pad(t.target, 20)} ${pad(t.label, 24)} ${t.required ? "required" : "optional"}${t.available ? "" : "  (unavailable)"}`);
  }
}

export async function cmdTeleportRm(ref: string, options: OutputOptions & { yes?: boolean }): Promise<void> {
  const capsule = await tapi.getCapsule(ref);
  if (!options.yes) {
    const answer = await requireTty(`Delete capsule ${capsule.name} and all its generations? [y/N] `);
    if (answer.toLowerCase() !== "y") return err("Aborted.");
  }
  await tapi.deleteCapsule(capsule.id);
  out(`Deleted capsule ${capsule.name}.`);
}

interface TeleportOptions extends PushOptions {
  cloud?: boolean;
  cloudLocal?: boolean;
  host?: string;
  endpoint?: string;
  prompt?: string;
}

/** The bare `heyditto teleport` command: push the current dir, optionally launch a cloud or Cloud Local session. */
export async function cmdTeleport(pathArg: string | undefined, options: TeleportOptions): Promise<void> {
  if (options.cloud && options.cloudLocal) {
    throw new Error("--cloud and --cloud-local are mutually exclusive");
  }
  if (options.cloudLocal && !options.host?.trim()) {
    throw new Error("--host <hostId> is required with --cloud-local");
  }
  const root = path.resolve(pathArg ?? process.cwd());
  // Prefer a coding session whose worktree/cwd matches this root, so the harness travels too.
  const sessions = await listSessions();
  const match = sessions.find((s) => s.cwd === root || s.worktree === root);
  const push = await runPush(root, {
    ...options,
    session: match?.harnessSessionId ?? options.session,
    harness: match?.harness ?? options.harness,
  });
  if (!push) return; // dry run
  if (options.cloudLocal) {
    if (!json(options)) printPushSummary(push);
    const harnessKind = harnessKindOf(match?.harness ?? options.harness);
    const endpoint = await resolveEndpoint(options.endpoint);
    const handoff = await tapi.createTeleportHandoff({
      sourceKind: "capsule",
      sourceId: push.capsuleId,
      targetKind: "cloud_local",
      targetHostId: options.host?.trim() || undefined,
      endpointId: endpoint?.id,
      harness: harnessKind === "none" ? "pi" : harnessKind,
      prompt: options.prompt?.trim() || undefined,
    });
    if (json(options)) return out(JSON.stringify({ push, handoff }, null, 2));
    printHandoffSummary(handoff);
    return;
  }
  if (!options.cloud) {
    if (json(options)) return out(JSON.stringify(push, null, 2));
    return printPushSummary(push);
  }
  if (!json(options)) printPushSummary(push);

  const harnessKind = harnessKindOf(match?.harness ?? options.harness);
  const endpoint = await resolveEndpoint(options.endpoint);
  if (endpoint) err(`Using inference endpoint ${endpoint.slug} (${endpoint.name}).`);
  let session: tapi.CloudSessionResponse;
  try {
    session = await tapi.launchCloudSession(push.capsuleId, {
      prompt: options.prompt?.trim() || "Resume the teleported session and continue where it left off.",
      harness: harnessKind === "codex" ? "codex" : harnessKind === "grok" ? "grok" : harnessKind === "pi" ? "pi" : "claude-code",
      endpointId: endpoint?.id,
    });
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) {
      throw new Error("inference endpoint not found; run `heyditto endpoints` and pass --endpoint <slug>.");
    }
    if (e instanceof ApiError && e.status === 503) {
      throw new Error("cloud runner unavailable; try again shortly (the capsule is pushed, re-run `heyditto teleport --cloud`).");
    }
    throw e;
  }
  // One JSON document for scripts: the push result and the session together.
  if (json(options)) return out(JSON.stringify({ push, cloudSession: session }, null, 2));
  out(`Cloud session started: job ${session.jobId} (${session.harness}, generation ${session.generation}).`);
  // Newer backends return the absolute thread URL for their linked app base;
  // older ones only return ids, so compose the production link as a fallback.
  out(`Open it: ${session.threadUrl || tapi.appThreadUrl(session.threadId)}`);
}

export interface HandoffOptions extends OutputOptions {
  job?: string;
  thread?: string;
  capsule?: string;
  session?: string;
  target?: string;
  host?: string;
  endpoint?: string;
  harness?: string;
  prompt?: string;
  reason?: string;
  idempotencyKey?: string;
}

export function printHandoffSummary(h: tapi.TeleportHandoff): void {
  out(`Handoff ${h.id}: ${h.state} (${h.sourceKind} -> ${h.targetKind})`);
  if (h.capsuleId) out(`  Capsule:      ${h.capsuleId}${h.generation ? ` (gen ${h.generation})` : ""}`);
  if (h.workspaceId) out(`  Workspace:    ${h.workspaceId}`);
  if (h.projectFolder) out(`  Folder:       ${h.projectFolder}`);
  if (h.harness) out(`  Harness:      ${h.harness}${h.harnessSessionId ? ` (${h.harnessSessionId})` : ""}`);
  if (h.targetHostId) out(`  Target host:  ${h.targetHostId}`);
  if (h.targetJobId) out(`  Target job:   ${h.targetJobId}`);
  if (h.targetSessionId) out(`  Session:      ${h.targetSessionId}`);
  if (h.threadUrl || h.threadId) out(`  Thread:       ${h.threadUrl || tapi.appThreadUrl(h.threadId!)}`);
  if (h.errorMessage) out(`  Error:        ${h.errorMessage}`);
}

export async function cmdTeleportHandoff(options: HandoffOptions): Promise<void> {
  const target = (options.target?.trim() || "cloud") as tapi.TeleportHandoffTargetKind;
  if (target !== "host" && target !== "cloud" && target !== "cloud_local") {
    throw new Error(`--target must be host, cloud, or cloud_local (got "${options.target}")`);
  }
  if ((target === "host" || target === "cloud_local") && !options.host?.trim()) {
    throw new Error(`--host <hostId> is required for --target ${target}`);
  }
  const sources = [
    options.job && "--job",
    options.thread && "--thread",
    options.capsule && "--capsule",
    options.session && "--session",
  ].filter((source): source is string => Boolean(source));
  if (sources.length > 1) {
    throw new Error(`pass only one source (got ${sources.join(" and ")})`);
  }
  if (sources.length === 0) {
    throw new Error("pass one source: --job <id>, --thread <id>, --capsule <ref>, or --session <id>");
  }
  const endpoint = options.endpoint ? await resolveEndpoint(options.endpoint) : undefined;
  const harness = options.harness ? harnessKindOf(options.harness) : undefined;
  const harnessArg = harness && harness !== "none" ? harness : undefined;

  let handoff: tapi.TeleportHandoff;
  if (options.thread) {
    handoff = await tapi.teleportRemoteSession(options.thread.trim(), {
      targetKind: target,
      targetHostId: options.host?.trim() || undefined,
      endpointId: endpoint?.id,
      harness: harnessArg,
      prompt: options.prompt?.trim() || undefined,
      reason: options.reason?.trim() || undefined,
      idempotencyKey: options.idempotencyKey?.trim() || undefined,
    });
  } else {
    let sourceKind: tapi.TeleportHandoffSourceKind;
    let sourceId: string;
    if (options.job) {
      sourceKind = "cloud_job";
      sourceId = options.job.trim();
    } else if (options.capsule) {
      sourceKind = "capsule";
      sourceId = options.capsule.trim();
    } else {
      sourceKind = "host_session";
      sourceId = options.session!.trim();
    }
    handoff = await tapi.createTeleportHandoff({
      sourceKind,
      sourceId,
      targetKind: target,
      targetHostId: options.host?.trim() || undefined,
      endpointId: endpoint?.id,
      harness: harnessArg,
      prompt: options.prompt?.trim() || undefined,
      reason: options.reason?.trim() || undefined,
      idempotencyKey: options.idempotencyKey?.trim() || undefined,
    });
  }
  if (json(options)) return out(JSON.stringify(handoff, null, 2));
  printHandoffSummary(handoff);
}

export async function cmdTeleportHandoffs(options: OutputOptions & { limit?: string }): Promise<void> {
  const limit = options.limit === undefined ? 20 : Number(options.limit);
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`--limit must be a positive integer (got "${options.limit}")`);
  }
  const handoffs = await tapi.listTeleportHandoffs(limit);
  if (json(options)) return out(JSON.stringify({ handoffs }, null, 2));
  if (handoffs.length === 0) return out("No teleport handoffs yet.");
  const header = ["ID", "STATE", "ROUTE", "HARNESS", "WORKSPACE"];
  const rows = handoffs.map((h) => [
    h.id,
    h.state,
    `${h.sourceKind}->${h.targetKind}`,
    h.harness || "-",
    h.workspaceId || h.capsuleId || "-",
  ]);
  const w = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  out(header.map((h, i) => pad(h, w[i])).join("  "));
  for (const r of rows) out(r.map((c, i) => pad(c, w[i])).join("  "));
}

export async function cmdTeleportHandoffStatus(id: string, options: OutputOptions): Promise<void> {
  const handoff = await tapi.getTeleportHandoff(id.trim());
  if (json(options)) return out(JSON.stringify(handoff, null, 2));
  printHandoffSummary(handoff);
}

export async function cmdTeleportReconcile(id: string, options: OutputOptions): Promise<void> {
  const handoff = await tapi.reconcileTeleportHandoff(id.trim());
  if (json(options)) return out(JSON.stringify(handoff, null, 2));
  printHandoffSummary(handoff);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Turns `--endpoint <id|slug|name>` into the endpoint the backend expects by
 * UUID. Omitted: the user's only endpoint when exactly one exists, otherwise
 * the backend's default. Unknown values list what is available.
 */
export async function resolveEndpoint(option: string | undefined): Promise<InferenceEndpoint | undefined> {
  const { endpoints } = await listEndpoints();
  const wanted = option?.trim();
  if (!wanted) {
    return endpoints.length === 1 ? endpoints[0] : undefined;
  }
  const found =
    endpoints.find((e) => e.id === wanted) ??
    endpoints.find((e) => e.slug === wanted) ??
    endpoints.find((e) => e.name.toLowerCase() === wanted.toLowerCase());
  if (found) return found;
  if (UUID_RE.test(wanted)) {
    // Let the backend judge an id we cannot see (e.g. a shared endpoint).
    return { id: wanted, slug: wanted, name: wanted, model: "" };
  }
  const slugs = endpoints.map((e) => e.slug).join(", ") || "none";
  throw new Error(`no inference endpoint matches "${wanted}"; available: ${slugs}. Create one in Settings → Developer → Inference endpoints.`);
}

export async function cmdOffload(pathArg: string | undefined, options: { yes?: boolean; allowUnpushed?: boolean; keepDependencies?: boolean; name?: string }): Promise<void> {
  const root = path.resolve(pathArg ?? process.cwd());
  await assertRealDirectory(root);
  const risky = await unpushedRepos(root);
  // Anything beneath the deletion root that a capture would not preserve blocks
  // the offload outright: unselected projects, documents, unknown files,
  // symlinks leaving the workspace, or an incomplete scan.
  const plan = await planCapture(root);
  const blockers = await offloadBlockers(plan);
  if (blockers.length > 0) {
    err("Refusing to offload: these paths would be lost because no capture preserves them:");
    for (const b of blockers) err(`  ${b.path} (${b.reason})`);
    err("Move them out of the folder, add them to a project, or offload a single project instead.");
    process.exitCode = 1;
    return;
  }
  if (risky.length > 0 && !options.allowUnpushed) {
    err("Refusing to offload: these repos hold work no remote has:");
    for (const r of risky) err(`  ${r.relPath} (${r.reason})`);
    err("Push them to a remote, or re-run with --allow-unpushed to keep them only in the capsule.");
    process.exitCode = 1;
    return;
  }

  err("Pushing before offload…");
  const pushed = await runPush(root, { name: options.name });
  if (!pushed) return;
  printPushSummary(pushed);

  err("Waiting for redundant mirrors to verify…");
  const readiness = await waitForOffloadReady(pushed.capsuleId, {
    onPoll: (s) => err(`  mirrors: ${s.mirrors.map((m) => `${m.target}=${m.status}`).join(", ") || "(none)"}`),
  });
  if (!readiness.ready) {
    err("Mirrors are not all verified yet; not deleting anything. Check `heyditto teleport status`.");
    process.exitCode = 1;
    return;
  }
  const dependencies = options.keepDependencies ? [] : disposableNodeModules(plan);
  if (process.platform === "darwin" && dependencies.length > 0) {
    err(`After moving the project to Trash, deleting ${dependencies.length} confirmed node_modules director${dependencies.length === 1 ? "y" : "ies"}. Use --keep-dependencies to retain them in Trash.`);
  }
  if (!options.yes) {
    const answer = await requireTty(`Verified on ${readiness.mirrors.filter((m) => m.verifiedAt).length} mirror(s). Offload ${root}? [y/N] `);
    if (answer.toLowerCase() !== "y") return err("Aborted; capsule kept, local files untouched.");
  }
  const del = await deleteLocalRoot(root, dependencies);
  await tapi.updateCapsule(pushed.capsuleId, { status: "offloaded" });
  out(`Offloaded ${root}.${del.location ? ` Moved to ${del.location}.` : ""}`);
  if (del.deletedDependencies.length > 0) out(`Deleted ${del.deletedDependencies.length} node_modules director${del.deletedDependencies.length === 1 ? "y" : "ies"} from Trash.`);
  if (del.retainedDependencies.length > 0) err(`Could not delete ${del.retainedDependencies.join(", ")} from Trash; project files remain recoverable there.`);
  out(`Recover it with: heyditto teleport pull ${pushed.name} ${root}`);
  if (del.deletedDependencies.length > 0) out("Reinstall Node dependencies after pulling; they are not stored in the capsule.");
}

// ===== storage =====

interface StorageAddOptions extends OutputOptions {
  name?: string;
  endpoint?: string;
  region?: string;
  bucket?: string;
  accessKey?: string;
  secretKey?: string;
  default?: boolean;
  /** commander maps --no-mirror to mirror=false */
  mirror?: boolean;
}

export async function cmdStorageAdd(options: StorageAddOptions): Promise<void> {
  const endpoint = options.endpoint ?? (await requireTty("S3 endpoint URL: "));
  const bucket = options.bucket ?? (await requireTty("Bucket name: "));
  const accessKeyID = options.accessKey ?? (await requireTty("Access key id: "));
  const secretAccessKey = options.secretKey ?? (await requireTty("Secret access key: "));
  const input: storage.AddBucketInput = {
    name: options.name,
    accessKeyID,
    secretAccessKey,
    bucket,
    endpoint,
    region: options.region,
    default: options.default,
    teleportMirror: options.mirror !== false,
  };
  const probe = await storage.testDraft(input);
  if (!probe.ok) throw new Error(`could not connect to that bucket${probe.error ? `: ${probe.error}` : ""}`);
  const saved = await storage.addBucket(input);
  if (json(options)) return out(JSON.stringify(saved, null, 2));
  out(`Added bucket ${saved.name ?? saved.bucket} (${storage.bucketEndpointLabel(saved)}, ${saved.providerKind ?? "s3"}).`);
}

export async function cmdStorageList(options: OutputOptions): Promise<void> {
  const [buckets, targets] = await Promise.all([storage.listBuckets(), tapi.listTargets().catch(() => undefined)]);
  if (json(options)) return out(JSON.stringify({ buckets, targets: targets?.targets ?? [] }, null, 2));
  if (targets) {
    out("Mirror targets:");
    for (const t of targets.targets) out(`  ${pad(t.target, 20)} ${pad(t.label, 24)} ${t.required ? "required" : "optional"}${t.available ? "" : "  (unavailable)"}`);
  }
  if (buckets.length === 0) return out("No buckets of your own. Add one with `heyditto storage add`.");
  out("Your buckets:");
  for (const b of buckets) {
    const flags = [
      b.default ? "default" : "",
      b.enabled ? "" : "disabled",
      b.teleportMirror ? "mirror" : "",
      b.credentialState && b.credentialState !== "ready" ? b.credentialState : "",
    ]
      .filter(Boolean)
      .join(", ");
    out(`  ${b.id}  ${pad(b.name ?? b.bucket, 20)}  ${pad(storage.bucketEndpointLabel(b), 28)}${flags ? `  (${flags})` : ""}`);
  }
}

/** `<bucket>` is a friendly name or an id. */
export async function cmdStorageTest(ref: string, options: OutputOptions): Promise<void> {
  const bucket = await storage.resolveBucket(ref);
  const res = await storage.testBucket(bucket.id);
  const label = bucket.name ?? bucket.bucket;
  if (json(options)) return out(JSON.stringify({ id: bucket.id, ...res }, null, 2));
  out(res.ok ? `Bucket ${label}: connection ok.` : `Bucket ${label}: FAILED${res.error ? ` — ${res.error}` : ""}`);
  if (!res.ok) process.exitCode = 1;
}

export async function cmdStorageRemove(ref: string): Promise<void> {
  const bucket = await storage.resolveBucket(ref);
  await storage.removeBucket(bucket.id);
  out(`Removed bucket ${bucket.name ?? bucket.bucket}.`);
}

export async function cmdStorageMirror(ref: string, targetsArg: string): Promise<void> {
  const capsule = await tapi.setMirrorPolicy(ref, parsePolicy(targetsArg));
  out(`Mirror policy for ${capsule.name}: ${targetsArg}.`);
}

// ===== registration =====

function outputOption(): Option {
  return new Option("--output <format>", "output format").choices(["text", "json"]).default("text");
}
function jsonAlias(): Option {
  return new Option("--json", "shorthand for --output json");
}
function withOutput(c: Command): Command {
  return c.addOption(outputOption()).addOption(jsonAlias());
}

interface ArchiveOptions extends OutputOptions {
  name?: string;
  source?: string[];
}

/** Parses repeatable --source name=dir; defaults to agent history and infinite-disk recovery data. */
async function archiveSources(options: ArchiveOptions): Promise<ArchiveSource[]> {
  const names = new Set<string>();
  const sources = options.source?.length
    ? options.source.map((s) => {
        const at = s.indexOf("=");
        const dir = s.slice(at + 1);
        if (at <= 0 || !dir) throw new Error(`--source must be name=dir, got "${s}"`);
        const name = s.slice(0, at);
        if (names.has(name)) throw new Error(`duplicate --source name "${name}"`);
        names.add(name);
        return { name, dir: path.resolve(dir) };
      })
    : defaultArchiveSources();
  const present: ArchiveSource[] = [];
  for (const src of sources) {
    const info = await stat(src.dir).catch(() => undefined);
    if (info?.isDirectory()) present.push(src);
    else if (options.source?.length) throw new Error(`${src.dir} is not a directory`);
  }
  if (present.length === 0) throw new Error("nothing to archive: no source directory exists");
  return present;
}

export async function cmdTeleportArchive(options: ArchiveOptions): Promise<void> {
  const name = options.name ?? "agent-traces";
  const sources = await archiveSources(options);
  let capsule = (await tapi.listCapsules()).find((c) => c.name === name && c.status !== "deleted");
  if (capsule && capsule.rootKind !== "archive") {
    throw new Error(`capsule "${name}" is a ${capsule.rootKind} capsule; choose another --name for the archive`);
  }
  if (!capsule) capsule = await tapi.createCapsule({ name, rootKind: "archive" });
  if (!json(options)) {
    err(`Archiving ${sources.map((s) => s.name).join(", ")} into "${name}" (generation ${capsule.headGeneration + 1})…`);
  }
  const res = await pushArchive(capsule.id, name, sources, capsule.headGeneration);
  if (json(options)) {
    out(JSON.stringify({ capsule: capsule.id, ...res }));
    return;
  }
  for (const a of res.archives) out(`  ${pad(a.name, 24)} ${pad(String(a.entries), 7)} files  ${formatBytes(a.bytes)}`);
  out(`Generation ${res.generation}: ${formatBytes(res.logicalBytes)} archived, ${formatBytes(res.storedBytes)} stored compressed, ${formatBytes(res.uploadedBytes)} uploaded (${res.reused} chunks already stored).`);
  out("Billed as storage on your plan; restore with `heyditto teleport archive-restore`.");
}

export async function cmdTeleportArchiveRestore(archiveName: string, dest: string, options: { name?: string; generation?: string }): Promise<void> {
  const generation = options.generation === undefined ? undefined : Number(options.generation);
  if (generation !== undefined && (!Number.isInteger(generation) || generation < 1)) throw new Error("--generation must be a positive integer");
  const res = await restoreArchive(options.name ?? "agent-traces", archiveName, path.resolve(dest), generation);
  out(`Restored ${res.entries} files (${formatBytes(res.bytes)}) into ${path.resolve(dest)}.`);
}

export function registerTeleportCommands(program: Command, addExamples: (c: Command, ex: string) => Command): void {
  const teleport = withOutput(
    program
      .command("teleport")
      .description("move a coding session and its repos between this machine and Ditto Cloud")
      .summary("teleport repos + session to Ditto Cloud")
      .showHelpAfterError()
      .option("--cloud", "after pushing, resume the session in a Ditto Code cloud job")
      .option("--cloud-local", "after pushing, hand off into Cloud Local execution (local machine driven by Ditto Cloud)")
      .option("--host <hostId>", "target host id (with --cloud-local)")
      .option("-e, --endpoint <slug>", "inference endpoint for the cloud session (with --cloud or --cloud-local)")
      .option("--prompt <text>", "first instruction for the cloud session (with --cloud or --cloud-local)")
      .addOption(new Option("--harness <kind>", "harness to resume with").choices(["claude", "claude-code", "codex", "grok", "pi", "ditto-code", "none"]))
      .option("--name <name>", "capsule name (default: the directory name)")
      .option("--mirror <policy>", "all | <target>[,<target>…]")
      .option("--include-ignored <glob>", "also capture a git-ignored path (repeatable)", collect, [])
      .option("--dry-run", "print what would be captured, upload nothing")
      .argument("[path]", "root directory (default: current)")
      .action(cmdTeleport),
  );

  withOutput(
    teleport
      .command("push [path]")
      .description("snapshot a repo or folder of repos to a capsule")
      .option("--name <name>", "capsule name (default: the directory name)")
      .option("--mirror <policy>", "all | <target>[,…]")
      .option("--include-ignored <glob>", "also capture a git-ignored path (repeatable)", collect, [])
      .option("--session <id>", "harness session id to capture with the repos")
      .addOption(new Option("--harness <kind>", "harness whose session to capture").choices(["claude", "claude-code", "codex", "grok", "pi", "ditto-code", "none"]))
      .option("--dry-run", "print what would be captured, upload nothing")
      .action((pathArg: string | undefined, options: PushOptions, cmd: Command) => cmdTeleportPush(pathArg, { ...cmd.optsWithGlobals(), ...options })),
  );

  withOutput(
    teleport
      .command("handoff")
      .alias("move")
      .description("hand off a live job, thread, session, or capsule between cloud, local host, and Cloud Local while preserving workspace and context")
      .option("--job <jobId>", "source Ditto Code cloud job UUID (for cloud-to-local or cloud-to-cloud_local)")
      .option("--thread <threadId>", "source Remote Control or Ditto Code thread ID")
      .option("--capsule <ref>", "source capsule ID or name")
      .option("--session <sessionId>", "source local host session ID")
      .addOption(new Option("--target <kind>", "destination runtime").choices(["host", "cloud", "cloud_local"]).default("cloud"))
      .option("--host <hostId>", "target local host ID (required for --target host or cloud_local)")
      .option("-e, --endpoint <slug>", "inference endpoint for cloud resume")
      .addOption(new Option("--harness <kind>", "harness to resume with").choices(["claude", "claude-code", "codex", "pi", "ditto-code"]))
      .option("--prompt <text>", "optional resume instruction")
      .option("--reason <text>", "optional handoff reason")
      .option("--idempotency-key <key>", "idempotency key for safe retries")
      .action((options: HandoffOptions, cmd: Command) => cmdTeleportHandoff({ ...cmd.optsWithGlobals(), ...options })),
  );

  withOutput(
    teleport
      .command("handoffs")
      .description("list recent teleport handoffs")
      .option("--limit <n>", "max handoffs to return", "20")
      .action((options: OutputOptions & { limit?: string }, cmd: Command) => cmdTeleportHandoffs({ ...cmd.optsWithGlobals(), ...options })),
  );

  withOutput(
    teleport
      .command("handoff-status <handoffId>")
      .description("show state, workspace, and target job/session for a teleport handoff")
      .action((id: string, options: OutputOptions, cmd: Command) => cmdTeleportHandoffStatus(id, { ...cmd.optsWithGlobals(), ...options })),
  );

  withOutput(
    teleport
      .command("reconcile <handoffId>")
      .description("reconcile an in-flight or stalled teleport handoff")
      .action((id: string, options: OutputOptions, cmd: Command) => cmdTeleportReconcile(id, { ...cmd.optsWithGlobals(), ...options })),
  );

  withOutput(
    teleport
      .command("pull [name] [path]")
      .description("restore a capsule to a local directory")
      .option("--capsule <ref>", "capsule id or name (alternative to the positional)")
      .option("--generation <n>", "restore a specific generation (default: head)")
      .option("--into <dir>", "destination directory")
      .option("--restore-harness", "also restore the coding-harness session state")
      .option("--resume", "resume the harness after restoring")
      .option("--dry-run", "with --resume: print the launch plan instead of starting the harness")
      .action((name, pathArg, options) => cmdTeleportPull(name, pathArg, options)),
  );

  withOutput(teleport.command("list").description("list your capsules").action(cmdTeleportList));
  withOutput(teleport.command("status <capsule>").description("mirror + verification status").action(cmdTeleportStatus));
  withOutput(teleport.command("verify <capsule>").description("re-verify a capsule's mirrors").action(cmdTeleportVerify));
  withOutput(teleport.command("generations <capsule>").description("list a capsule's generations").action(cmdTeleportGenerations));
  withOutput(teleport.command("targets").description("mirror targets, quota and capsule limit for your plan").action(cmdTeleportTargets));
  withOutput(
    teleport
      .command("plan [path]")
      .description("show what a push would capture: discovered projects, per-language exclusions with byte estimates, .ditto overrides and conflicts; uploads nothing")
      .option("--depth <n>", "how deep to look for projects under a folder (default 4)")
      .action(async (pathArg: string | undefined, options: { depth?: string; output?: string; json?: boolean }) => {
        const plan = await planCapture(pathArg ?? process.cwd(), { maxDepth: options.depth ? Number(options.depth) : undefined });
        if (options.json || options.output === "json") {
          out(JSON.stringify(plan, null, 2));
          return;
        }
        for (const line of formatCapturePlan(plan)) out(line);
      }),
  );
  withOutput(
    teleport
      .command("archive")
      .description("back up agent session history and recovery data as storage (no capsule slot)")
      .option("--name <capsule>", "archive capsule name", "agent-traces")
      .option("--source <name=dir...>", "archive these directories instead of the defaults (~/.claude/projects, ~/.codex/sessions, infinite-disk recovery data)")
      .action(cmdTeleportArchive),
  );
  teleport
    .command("archive-restore <archive> <dest>")
    .description("restore one archive (e.g. claude-code) into a new directory; never overwrites")
    .option("--name <capsule>", "archive capsule name", "agent-traces")
    .option("--generation <n>", "generation to restore (default: latest)")
    .action(cmdTeleportArchiveRestore);
  withOutput(teleport.command("rm <capsule>").description("delete a capsule and its generations").option("--yes", "skip the confirmation").action(cmdTeleportRm));

  addExamples(
    teleport,
    `  heyditto teleport                       push the current directory
  heyditto teleport --cloud --endpoint work   push, then resume in Ditto Code
  heyditto teleport push ~/code/project --mirror all
  heyditto teleport pull project ~/code/project --restore-harness --resume
  heyditto teleport list`,
  );

  addExamples(
    program
      .command("offload [path]")
      .description("push a project, verify its mirrors, then delete the local copy")
      .summary("free disk: back up then remove a local project")
      .option("--yes", "skip the delete confirmation")
      .option("--allow-unpushed", "offload even when a repo has commits no remote has")
      .option("--keep-dependencies", "retain recognized node_modules directories in macOS Trash")
      .option("--name <name>", "capsule name (default: the directory name)")
      .action(cmdOffload),
    `  heyditto offload ~/code/old-project
  heyditto offload --yes`,
  );

  const store = program
    .command("storage")
    .description("manage S3-compatible buckets capsules can mirror to")
    .summary("storage mirrors (bring your own bucket)")
    .showHelpAfterError();
  withOutput(
    store
      .command("add")
      .description("add a bucket (prompts for anything not passed)")
      .option("--name <name>", "friendly label")
      .option("--endpoint <url>", "S3 endpoint URL (AWS, R2, B2, MinIO, Hippius)")
      .option("--no-mirror", "add the bucket without using it as a teleport mirror")
      .option("--region <region>", "region")
      .option("--bucket <bucket>", "bucket name")
      .option("--access-key <id>", "access key id")
      .option("--secret-key <secret>", "secret access key")
      .option("--default", "make this the default bucket")
      .action(cmdStorageAdd),
  );
  withOutput(store.command("list").description("list mirror targets and your buckets").action(cmdStorageList));
  withOutput(store.command("test <bucket>").description("test a bucket's connection (name or id)").action(cmdStorageTest));
  store.command("remove <bucket>").description("remove a bucket (name or id)").action(cmdStorageRemove);
  store.command("mirror <capsule> <targets>").description("set a capsule's mirror policy: all | <target>[,…]").action(cmdStorageMirror);
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/**
 * Remote Control checkpoint: push the session's root as a new generation and
 * return its number. Same code path as `heyditto teleport push`, without the
 * printing — a checkpoint runs while a harness owns the screen, and even one
 * stderr line pastes over its frame (issue #61).
 */
export async function checkpointPush(root: string, harness: string | undefined, sessionId: string | undefined): Promise<number> {
  const summary = await runPush(root, { harness, session: sessionId, quiet: true });
  if (!summary) throw new Error("checkpoint produced no generation");
  return summary.generation;
}
