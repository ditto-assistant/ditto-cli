import path from "node:path";
import { type Command, Option } from "commander";
import { ApiError, NO_KEY_MESSAGE, apiBase, apiFetch, noteUpgradeNotice, resolveCompany } from "./api.js";
import { printTable } from "./commands.js";
import { clientHeaders, packageName, packageVersion, resolveApiKey } from "./config.js";
import { planLimitSuffix } from "./plan-limit.js";
import { startLocalPortForward } from "./vm-forward.js";
import { buildCleanTarGz, listGitSyncFiles } from "./vm-tar.js";

/**
 * `heyditto vm` (alias `sandbox`): Boat-style remote build/dev VMs backed by
 * Ditto's Compute Router (`/api/v5/compute/vms`).
 */

export interface ComputeVMHealth {
  freeGiB: number;
  totalGiB?: number;
  load1: number;
  loadPerCpu: number;
  nproc: number;
  probedAt: string;
}

export interface ComputeVMOpenPort {
  port: number;
  proxyPath: string;
  openedAt: string;
  expiresAt?: string;
}

export interface ComputeVM {
  id: string;
  userId: string;
  companyId?: string;
  visibility: "private" | "org";
  name: string;
  size: "small" | "default" | "large" | "xlarge";
  provider: string;
  providerSandboxId?: string;
  workDir: string;
  image?: string;
  state: "provisioning" | "running" | "stopped" | "deleted" | "error";
  snapshotId?: string;
  hasPortableSnapshot?: boolean;
  labels?: Record<string, string>;
  openPorts?: Record<string, ComputeVMOpenPort>;
  ttlSeconds: number;
  idleTimeoutSeconds: number;
  expiresAt: string;
  lastActiveAt: string;
  startedAt: string;
  stoppedAt?: string;
  totalActiveSeconds: number;
  estimatedCostMicroUsd: number;
  estimatedCostUsd: number;
  health?: ComputeVMHealth;
  createdAt: string;
  updatedAt: string;
}

export interface PickVMResponse {
  vm: ComputeVM;
  action: "reused" | "resumed" | "spawned";
  otherRunning: number;
  otherStopped: number;
  skippedReasons?: string[];
}

export interface SyncWorkspaceResponse {
  remotePath: string;
  workspaceName: string;
  files: number;
  compressedBytes: number;
  uncompressedBytes: number;
  durationMs: number;
}

export interface ExecVMResponse {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  timedOut?: boolean;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
}

export interface ExecStreamEvent {
  type: "started" | "stdout" | "stderr" | "heartbeat" | "exit" | "error";
  data?: string;
  message?: string;
  execId?: string;
  exitCode?: number;
  durationMs?: number;
  timedOut?: boolean;
}

export interface CleanupWorkspaceResponse {
  removedPath: string;
  containersInspected: number;
  containersRemoved: number;
  containersSpared: number;
  removedContainers?: string[];
}

export interface PruneBucket {
  inspected: number;
  pruned: number;
  spared: number;
  wouldPrune: number;
  prunedNames?: string[];
  sparedReasons?: Record<string, string>;
  details?: string[];
}

export interface PruneVMResponse {
  vmId: string;
  apply: boolean;
  beforeFreeGiB: number;
  afterFreeGiB: number;
  workspaces: PruneBucket;
  containers: PruneBucket;
  volumes: PruneBucket;
  caches: PruneBucket;
  tmpGoBuild: PruneBucket;
  totalInspected: number;
  totalPruned: number;
  totalSpared: number;
  wouldPrune: number;
  errors?: string[];
}

export interface IdleStopDecision {
  vmId: string;
  name: string;
  action: "stopped" | "would_stop" | "spared" | "failed";
  reason: string;
}

export interface IdleStopResponse {
  apply: boolean;
  inspected: number;
  stopped: number;
  spared: number;
  failed: number;
  decisions: IdleStopDecision[];
}

export interface VMCommandRecord {
  id: string;
  vmId: string;
  userId: string;
  kind: string;
  summary: string;
  cwd?: string;
  exitCode?: number;
  durationMs: number;
  maintenance?: boolean;
  startedAt: string;
  finishedAt?: string;
}

export interface VMUsageResponse {
  days: number;
  runningCount: number;
  stoppedCount: number;
  totalActiveSeconds: number;
  estimatedCostMicroUsd: number;
  estimatedCostUsd: number;
  vms: ComputeVM[];
}

export interface SnapshotVMResponse {
  vmId: string;
  snapshotId?: string;
  hasPortableSnapshot?: boolean;
  portableKey?: string;
  portableSha256?: string;
  portableSize?: number;
}

type AddExamples = (cmd: Command, examples: string) => Command;
type OutputOptionFactory = () => Option;
type OrgOptionFactory = () => Option;

function isJSON(options: { output?: string; json?: boolean }): boolean {
  return Boolean(options.json) || options.output === "json" || options.output === "raw";
}

function jsonAlias(): Option {
  return new Option("--json", "shorthand for --output json");
}

function collect(value: string, prev: string[] = []): string[] {
  return [...prev, value];
}

/**
 * Parses a duration string (`30m`, `4h`, `12h`, `90s`, `1d`) or integer
 * seconds (`14400`) into whole seconds.
 */
export function parseDurationSeconds(raw: string, flagName: string): number {
  const s = raw.trim().toLowerCase();
  if (/^\d+$/.test(s)) {
    return Number.parseInt(s, 10);
  }
  const m = /^(\d+(?:\.\d+)?)(s|m|h|d)$/.exec(s);
  if (!m) {
    throw new Error(`${flagName} must be seconds or a duration like 30m, 4h, 1d (got ${JSON.stringify(raw)})`);
  }
  const num = Number.parseFloat(m[1]!);
  const unit = m[2]!;
  const mult = unit === "s" ? 1 : unit === "m" ? 60 : unit === "h" ? 3600 : 86400;
  return Math.round(num * mult);
}

export function parseKeyValueArgs(items: readonly string[] | undefined, flagName: string): Record<string, string> | undefined {
  if (!items || items.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const item of items) {
    const eq = item.indexOf("=");
    if (eq === -1) {
      if (flagName === "--env") {
        const name = item.trim();
        if (!name) throw new Error(`${flagName} name cannot be empty`);
        const val = process.env[name];
        if (val === undefined) throw new Error(`${flagName} ${name} is not set in local environment`);
        out[name] = val;
        continue;
      }
      throw new Error(`${flagName} expects KEY=VALUE (got ${JSON.stringify(item)})`);
    }
    const k = item.slice(0, eq).trim();
    const v = item.slice(eq + 1);
    if (!k) throw new Error(`${flagName} key cannot be empty`);
    out[k] = v;
  }
  return out;
}

async function resolveOptionalCompanyId(org?: string): Promise<string | undefined> {
  const wanted = org?.trim() || process.env.DITTO_VM_ORG?.trim();
  if (!wanted) return undefined;
  const company = await resolveCompany(wanted);
  return company.id;
}

async function requireAPIKey(): Promise<string> {
  const { key } = await resolveApiKey();
  if (!key) throw new Error(NO_KEY_MESSAGE);
  return key;
}

function formatDurationShort(sec: number): string {
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m${sec % 60}s`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${h}h${m}m`;
}

function formatUSD(usd: number): string {
  return `$${usd.toFixed(4)}`;
}

function parseNonNegativeNumber(raw: string | undefined, fallback: string, flagName: string): number {
  const s = (raw ?? fallback).trim();
  const n = s === "" ? Number.NaN : Number(s);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`${flagName} must be a non-negative number (got ${JSON.stringify(raw)})`);
  }
  return n;
}

function parsePositiveInt(raw: string | undefined, fallback: string, flagName: string): number {
  const s = (raw ?? fallback).trim();
  if (!/^\d+$/.test(s)) {
    throw new Error(`${flagName} must be a positive integer (got ${JSON.stringify(raw)})`);
  }
  const n = Number.parseInt(s, 10);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`${flagName} must be a positive integer (got ${JSON.stringify(raw)})`);
  }
  return n;
}

/**
 * Streams SSE frames from `POST /api/v5/compute/vms/:id/exec` and returns the
 * aggregated result. Writes live stdout/stderr when `streamToTerminal` is true.
 */
export async function streamVMExec(
  vmId: string,
  body: Record<string, unknown>,
  options: { streamToTerminal: boolean; signal?: AbortSignal; timeoutMs?: number },
): Promise<ExecVMResponse> {
  const key = await requireAPIKey();
  const pathUrl = `/api/v5/compute/vms/${encodeURIComponent(vmId)}/exec`;

  // Bound the entire fetch + SSE read by a client-side deadline derived from
  // body.timeoutSeconds (plus a grace margin for server finalization) so a
  // blackholed or stalled SSE stream never hangs forever.
  const hasExplicitTimeout = typeof body.timeoutSeconds === "number" && Number.isFinite(body.timeoutSeconds);
  const rawTimeoutSec = hasExplicitTimeout ? (body.timeoutSeconds as number) : 600;
  const graceMs = (() => {
    const envRaw = process.env.DITTO_VM_EXEC_STREAM_GRACE_MS?.trim();
    if (envRaw && /^\d+$/.test(envRaw)) return Number.parseInt(envRaw, 10);
    return 30_000;
  })();
  // Preserve explicit timeoutSeconds <= 0 as an unbounded stream deadline.
  const deadlineMs =
    options.timeoutMs !== undefined ? options.timeoutMs : rawTimeoutSec <= 0 ? 0 : rawTimeoutSec * 1000 + graceMs;

  const ac = new AbortController();
  let timedOutLocally = false;
  let stdout = "";
  let stderr = "";
  let exitCode: number | undefined;
  let durationMs = 0;
  let timedOut = false;
  const currentCompletedResult = (): ExecVMResponse | undefined =>
    exitCode === undefined ? undefined : { stdout, stderr, exitCode, durationMs, timedOut };
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let onCallerAbort: (() => void) | undefined;
  if (options.signal) {
    if (options.signal.aborted) {
      ac.abort(options.signal.reason);
    } else {
      onCallerAbort = () => {
        ac.abort(options.signal?.reason);
        void reader?.cancel().catch(() => undefined);
      };
      options.signal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }
  const timer =
    deadlineMs > 0
      ? setTimeout(() => {
          timedOutLocally = true;
          ac.abort();
          void reader?.cancel().catch(() => undefined);
        }, deadlineMs)
      : undefined;
  timer?.unref?.();

  try {
    const response = await fetch(`${apiBase()}${pathUrl}`, {
      method: "POST",
      headers: {
        Accept: "text/event-stream",
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
        "User-Agent": `${packageName}/${packageVersion}`,
        ...clientHeaders(),
      },
      body: JSON.stringify({ ...body, stream: true }),
      signal: ac.signal,
    });
    noteUpgradeNotice(response);

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let detail = text;
      try {
        const parsed = JSON.parse(text) as { message?: string; error?: string };
        detail = parsed.message || parsed.error || text;
      } catch {
        /* raw */
      }
      throw new ApiError(
        `POST ${pathUrl} failed: HTTP ${response.status}${detail ? ` - ${detail.slice(0, 300)}` : ""}${await planLimitSuffix(text, response.status)}`,
        response.status,
        text,
      );
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const res = (await response.json()) as ExecVMResponse;
      if (options.streamToTerminal) {
        if (res.stdout) process.stdout.write(res.stdout);
        if (res.stderr) process.stderr.write(res.stderr);
      }
      return res;
    }

    if (!response.body) {
      throw new Error("streaming exec response had no body");
    }

    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const processLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return;
      const raw = trimmed.slice(5).trim();
      if (!raw) return;
      let ev: ExecStreamEvent;
      try {
        ev = JSON.parse(raw) as ExecStreamEvent;
      } catch {
        return;
      }
      switch (ev.type) {
        case "stdout":
          if (ev.data) {
            if (options.streamToTerminal) process.stdout.write(ev.data);
            else stdout += ev.data;
          }
          break;
        case "stderr":
          if (ev.data) {
            if (options.streamToTerminal) process.stderr.write(ev.data);
            else stderr += ev.data;
          }
          break;
        case "exit":
          exitCode = typeof ev.exitCode === "number" ? ev.exitCode : 1;
          durationMs = ev.durationMs ?? 0;
          timedOut = Boolean(ev.timedOut);
          break;
        case "error":
          if (ev.message && options.streamToTerminal) {
            process.stderr.write(`error: ${ev.message}\n`);
          }
          break;
        case "started":
        case "heartbeat":
          break;
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        processLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
      }
    }
    if (buffer.trim()) processLine(buffer);

    const completed = currentCompletedResult();
    if (completed) {
      return completed;
    }
    if (timedOutLocally) {
      throw new Error(`exec stream timed out after ${Math.ceil(deadlineMs / 1000)}s waiting for command completion`);
    }
    if (options.signal?.aborted) {
      const abortErr = new Error("exec stream aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    throw new Error("exec stream ended without an exit event (connection closed before the command finished)");
  } catch (error) {
    const completed = currentCompletedResult();
    if (completed && (timedOutLocally || options.signal?.aborted)) {
      return completed;
    }
    if (timedOutLocally) {
      throw new Error(`exec stream timed out after ${Math.ceil(deadlineMs / 1000)}s waiting for command completion`);
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    if (options.signal && onCallerAbort) {
      options.signal.removeEventListener("abort", onCallerAbort);
    }
  }
}

/** Uploads a gzipped tarball to `POST /api/v5/compute/vms/:id/sync`. */
async function uploadSyncArchive(
  vmId: string,
  archive: Buffer,
  params: URLSearchParams,
): Promise<SyncWorkspaceResponse> {
  const key = await requireAPIKey();
  const qs = params.toString();
  const pathUrl = `/api/v5/compute/vms/${encodeURIComponent(vmId)}/sync${qs ? `?${qs}` : ""}`;
  const response = await fetch(`${apiBase()}${pathUrl}`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/gzip",
      Authorization: `Bearer ${key}`,
      "User-Agent": `${packageName}/${packageVersion}`,
      ...clientHeaders(),
    },
    body: new Uint8Array(archive),
  });
  noteUpgradeNotice(response);
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    let detail = text;
    try {
      const parsed = JSON.parse(text) as { message?: string; error?: string };
      detail = parsed.message || parsed.error || text;
    } catch {
      /* raw */
    }
    throw new ApiError(
      `POST ${pathUrl} failed: HTTP ${response.status}${detail ? ` - ${detail.slice(0, 300)}` : ""}${await planLimitSuffix(text, response.status)}`,
      response.status,
      text,
    );
  }
  return (await response.json()) as SyncWorkspaceResponse;
}

export function registerVMCommands(
  program: Command,
  addExamples: AddExamples,
  outputOption: OutputOptionFactory,
  orgOption: OrgOptionFactory,
): void {
  const vm = program
    .command("vm")
    .alias("sandbox")
    .description("Manage Boat-style remote build/dev VMs backed by Ditto's Compute Router");

  // ── new / create ──────────────────────────────────────────────────────────
  addExamples(
    vm
      .command("new")
      .alias("create")
      .description("Create a new Compute Router VM")
      .option("--name <name>", "VM name (lowercase slug)")
      .option("--size <size>", "VM size: small | default | large | xlarge", "default")
      .option("--type <size>", "alias for --size")
      .option("--ttl <duration>", "wall-clock TTL (e.g. 4h, 12h, 14400)", "4h")
      .option("--idle-timeout <duration>", "auto-idle-stop window (e.g. 30m; 0 disables)", "30m")
      .option("--image <ref>", "optional custom OCI image reference")
      .option("--provider <name>", "pin a specific compute provider (cathedral, boat, e2b, hippius)")
      .option("--from <snapshot-id>", "boot from an existing snapshot")
      .option("--visibility <mode>", "private | org (default: org when --org is set, else private)")
      .option("--label <k=v>", "attach label (repeatable)", collect, [])
      .addOption(orgOption())
      .addOption(outputOption())
      .addOption(jsonAlias())
      .action(
        async (options: {
          name?: string;
          size?: string;
          type?: string;
          ttl?: string;
          idleTimeout?: string;
          image?: string;
          provider?: string;
          from?: string;
          visibility?: string;
          label?: string[];
          org?: string;
          output?: string;
          json?: boolean;
        }) => {
          const companyId = await resolveOptionalCompanyId(options.org);
          const ttlSeconds = parseDurationSeconds(options.ttl ?? "4h", "--ttl");
          const idleTimeoutSeconds = parseDurationSeconds(options.idleTimeout ?? "30m", "--idle-timeout");
          const labels = parseKeyValueArgs(options.label, "--label");
          const data = await apiFetch<{ vm: ComputeVM }>("/api/v5/compute/vms", {
            method: "POST",
            body: {
              name: options.name?.trim() || undefined,
              size: (options.type ?? options.size ?? "default").trim(),
              ttlSeconds,
              idleTimeoutSeconds,
              image: options.image?.trim() || undefined,
              provider: options.provider?.trim() || undefined,
              fromSnapshot: options.from?.trim() || undefined,
              visibility: options.visibility?.trim() || undefined,
              labels,
              companyId,
            },
          });
          if (isJSON(options)) {
            process.stdout.write(`${JSON.stringify(data.vm, null, 2)}\n`);
            return;
          }
          const created = data.vm;
          process.stderr.write(
            `created ${created.name} (${created.size}, ${created.provider}, ttl=${formatDurationShort(created.ttlSeconds)})\n`,
          );
          process.stdout.write(`${created.id}\n`);
        },
      ),
    "  heyditto vm new --name ditto-build-dev --size large --ttl 4h\n  heyditto vm new --org omniaura --size large --output json",
  );

  // ── list / ls ─────────────────────────────────────────────────────────────
  addExamples(
    vm
      .command("list")
      .alias("ls")
      .description("List Compute Router VMs")
      .option("--all", "include deleted VMs")
      .option("--state <state>", "filter by state (running, stopped, deleted)")
      .option("--prefix <prefix>", "filter by name prefix")
      .addOption(orgOption())
      .addOption(outputOption())
      .addOption(jsonAlias())
      .action(
        async (options: {
          all?: boolean;
          state?: string;
          prefix?: string;
          org?: string;
          output?: string;
          json?: boolean;
        }) => {
          const companyId = await resolveOptionalCompanyId(options.org);
          const qs = new URLSearchParams();
          if (companyId) qs.set("companyId", companyId);
          if (options.all) qs.set("all", "1");
          if (options.state?.trim()) qs.set("state", options.state.trim());
          if (options.prefix?.trim()) qs.set("prefix", options.prefix.trim());
          const data = await apiFetch<{ vms: ComputeVM[] }>(`/api/v5/compute/vms${qs.toString() ? `?${qs}` : ""}`);
          if (isJSON(options)) {
            process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
            return;
          }
          if (!data.vms.length) {
            process.stdout.write("No compute VMs found.\n");
            return;
          }
          printTable(
            ["ID", "NAME", "STATE", "SIZE", "PROVIDER", "ACTIVE", "EST COST", "EXPIRES"],
            data.vms.map((item) => [
              item.id,
              item.name,
              item.state,
              item.size,
              item.provider,
              formatDurationShort(item.totalActiveSeconds),
              formatUSD(item.estimatedCostUsd),
              item.expiresAt.slice(0, 19).replace("T", " "),
            ]),
          );
        },
      ),
    "  heyditto vm list\n  heyditto vm ls --org omniaura --all --output json",
  );

  // ── info / status / get ───────────────────────────────────────────────────
  addExamples(
    vm
      .command("info <id>")
      .alias("status")
      .alias("get")
      .description("Show Compute Router VM details, lease, usage, and optional live health")
      .option("--probe", "probe live free disk space and CPU load inside the VM")
      .addOption(outputOption())
      .addOption(jsonAlias())
      .action(async (id: string, options: { probe?: boolean; output?: string; json?: boolean }) => {
        const qs = options.probe ? "?probe=1" : "";
        const data = await apiFetch<{ vm: ComputeVM }>(`/api/v5/compute/vms/${encodeURIComponent(id)}${qs}`);
        if (isJSON(options)) {
          process.stdout.write(`${JSON.stringify(data.vm, null, 2)}\n`);
          return;
        }
        const v = data.vm;
        process.stdout.write(
          `VM ${v.id} (${v.name})\n` +
            `  State:        ${v.state}\n` +
            `  Size:         ${v.size}\n` +
            `  Provider:     ${v.provider}${v.providerSandboxId ? ` (${v.providerSandboxId})` : ""}\n` +
            `  Visibility:   ${v.visibility}${v.companyId ? ` (org ${v.companyId})` : ""}\n` +
            `  WorkDir:      ${v.workDir}\n` +
            `  Expires:      ${v.expiresAt}\n` +
            `  Last active:  ${v.lastActiveAt}\n` +
            `  Idle timeout: ${v.idleTimeoutSeconds > 0 ? formatDurationShort(v.idleTimeoutSeconds) : "disabled"}\n` +
            `  Usage:        ${formatDurationShort(v.totalActiveSeconds)} (${formatUSD(v.estimatedCostUsd)})\n`,
        );
        if (v.snapshotId || v.hasPortableSnapshot) {
          process.stdout.write(
            `  Snapshot:     ${[v.snapshotId, v.hasPortableSnapshot ? "portable" : ""].filter(Boolean).join(", ")}\n`,
          );
        }
        if (v.health) {
          process.stdout.write(
            `  Health:       ${v.health.freeGiB.toFixed(1)} GiB free, load ${v.health.load1.toFixed(2)}/${v.health.nproc} vCPU\n`,
          );
        }
      }),
    "  heyditto vm info <id> --probe\n  heyditto vm info <id> --output json",
  );

  // ── pick ──────────────────────────────────────────────────────────────────
  addExamples(
    vm
      .command("pick")
      .description("Pick a healthy warm VM (reuses least-loaded, prunes low-disk, resumes stopped, or spawns)")
      .option("--prefix <prefix>", "builder name prefix", "ditto-build")
      .option("--size <size>", "require VM size: small | default | large | xlarge")
      .option("--type <size>", "alias for --size")
      .option("--provider <name>", "restrict to a specific compute provider")
      .option("--min-free-gib <n>", "minimum free disk GiB (0 disables)", "25")
      .option("--max-load-per-cpu <n>", "max 1-min CPU load per vCPU (0 disables)", "1.0")
      .option("--max-builders <n>", "cap concurrent running builders before auto-spawn", "8")
      .option("--ttl <duration>", "TTL for resumed or newly spawned builders", "12h")
      .option("--stale-hours <n>", "stale workspace threshold for auto-prune", "4")
      .option("--go-cache-max-gib <n>", "Go/xgo cache ceiling for auto-prune", "10")
      .option("--no-resume", "do not resume stopped builders")
      .option("--no-spawn", "do not auto-spawn a new builder")
      .option("--no-prune", "do not auto-prune low-disk builders")
      .addOption(orgOption())
      .addOption(outputOption())
      .addOption(jsonAlias())
      .action(
        async (options: {
          prefix?: string;
          size?: string;
          type?: string;
          provider?: string;
          minFreeGib?: string;
          maxLoadPerCpu?: string;
          maxBuilders?: string;
          ttl?: string;
          staleHours?: string;
          goCacheMaxGib?: string;
          resume?: boolean;
          spawn?: boolean;
          prune?: boolean;
          org?: string;
          output?: string;
          json?: boolean;
        }) => {
          const companyId = await resolveOptionalCompanyId(options.org);
          const minFreeGiB = parseNonNegativeNumber(options.minFreeGib, "25", "--min-free-gib");
          const maxLoadPerCpu = parseNonNegativeNumber(options.maxLoadPerCpu, "1.0", "--max-load-per-cpu");
          const maxBuilders = parsePositiveInt(options.maxBuilders, "8", "--max-builders");
          const ttlSeconds = parseDurationSeconds(options.ttl ?? "12h", "--ttl");
          const staleHours = parseNonNegativeNumber(options.staleHours, "4", "--stale-hours");
          const goCacheMaxGiB = parseNonNegativeNumber(options.goCacheMaxGib, "10", "--go-cache-max-gib");

          const data = await apiFetch<PickVMResponse>("/api/v5/compute/vms/pick", {
            method: "POST",
            body: {
              prefix: options.prefix?.trim() || "ditto-build",
              size: (options.type ?? options.size)?.trim() || undefined,
              provider: options.provider?.trim() || undefined,
              minFreeGiB,
              skipDiskGuard: minFreeGiB <= 0,
              maxLoadPerCpu,
              skipLoadGuard: maxLoadPerCpu <= 0,
              maxBuilders,
              ttlSeconds,
              staleHours,
              goCacheMaxGiB,
              noResume: options.resume === false,
              noSpawn: options.spawn === false,
              noPrune: options.prune === false,
              companyId,
            },
          });
          if (isJSON(options)) {
            process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
            return;
          }
          const picked = data.vm;
          const healthNote = picked.health
            ? `, ${picked.health.freeGiB.toFixed(1)} GiB free, load ${picked.health.load1.toFixed(2)}/${picked.health.nproc} vCPU`
            : "";
          process.stderr.write(
            `pick: ${data.action} ${picked.id} (${picked.name}, ${picked.size}, ${picked.provider}${healthNote}; ${data.otherRunning} other running, ${data.otherStopped} stopped)\n`,
          );
          process.stdout.write(`${picked.id}\n`);
        },
      ),
    "  id=$(heyditto vm pick --size large --org omniaura)\n  heyditto vm pick --size default --output json",
  );

  // ── push ──────────────────────────────────────────────────────────────────
  addExamples(
    vm
      .command("push <id> [dir]")
      .description("Sync the git index of a local repo cleanly into <workDir>/ws/<slug>-<stamp> (no macOS xattr noise)")
      .option("--slug <name>", "workspace slug (default: directory basename)")
      .option("--subdir <name>", "exact directory name under ws/ instead of timestamped slug")
      .option("--untracked", "also include non-ignored untracked files (nested repos are never sent)")
      .option("--min-free-gib <n>", "minimum free disk GiB before upload (0 disables)", "25")
      .option("--stale-hours <n>", "stale workspace threshold for auto-prune", "4")
      .option("--go-cache-max-gib <n>", "Go/xgo cache ceiling for auto-prune", "10")
      .option("--no-prune", "do not auto-prune if disk is low")
      .addOption(outputOption())
      .addOption(jsonAlias())
      .action(
        async (
          id: string,
          dirArg: string | undefined,
          options: {
            slug?: string;
            subdir?: string;
            untracked?: boolean;
            minFreeGib?: string;
            staleHours?: string;
            goCacheMaxGib?: string;
            prune?: boolean;
            output?: string;
            json?: boolean;
          },
        ) => {
          const localDir = path.resolve(dirArg ?? ".");
          const listing = listGitSyncFiles(localDir, Boolean(options.untracked));
          if (listing.files.length === 0) {
            throw new Error("push: nothing to send; stage files with `git add` or pass --untracked");
          }
          if (!isJSON(options)) {
            for (const nested of listing.nestedRepos) {
              process.stderr.write(`push: nested repository ${nested.replace(/\/+$/, "")}/ is NOT sent\n`);
            }
            if (listing.untrackedFiles.length > 0 && !options.untracked) {
              const tops = [...new Set(listing.untrackedFiles.map((f) => f.split("/")[0]!))].sort();
              process.stderr.write(
                `push: ${listing.untrackedFiles.length} untracked files NOT sent (${tops.slice(0, 8).join(", ")}${tops.length > 8 ? ", ..." : ""}); \`git add\` them or pass --untracked\n`,
              );
            }
            process.stderr.write(
              `push: packing ${listing.files.length} files (${(listing.totalBytes / 1e6).toFixed(1)} MB) from ${localDir}...\n`,
            );
          }

          const archive = await buildCleanTarGz(localDir, listing.files);
          const slug =
            options.slug?.trim() ||
            path
              .basename(localDir)
              .toLowerCase()
              .replace(/[^a-z0-9._-]+/g, "-")
              .replace(/^-+|-+$/g, "") ||
            "workspace";

          const qs = new URLSearchParams();
          if (options.subdir?.trim()) qs.set("subdir", options.subdir.trim());
          else qs.set("slug", slug);
          if (options.minFreeGib) qs.set("minFreeGiB", options.minFreeGib);
          if (options.staleHours) qs.set("staleHours", options.staleHours);
          if (options.goCacheMaxGib) qs.set("goCacheMaxGiB", options.goCacheMaxGib);
          if (options.prune === false) qs.set("noPrune", "1");

          const res = await uploadSyncArchive(id, archive, qs);
          if (isJSON(options)) {
            process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
            return;
          }
          process.stderr.write(
            `push: synced ${res.files} files (${(res.compressedBytes / 1e6).toFixed(2)} MB gz) -> ${id}:${res.remotePath} in ${res.durationMs}ms\n`,
          );
          process.stdout.write(`${res.remotePath}\n`);
        },
      ),
    "  ws=$(heyditto vm push \"$id\" ./backend --slug my-task)\n  heyditto vm push \"$id\" . --untracked --output json",
  );

  // ── run / exec ────────────────────────────────────────────────────────────
  addExamples(
    vm
      .command("run <id> <command...>")
      .alias("exec")
      .description("Run a command in a VM with live streaming stdout/stderr and exact remote exit code")
      .option("--cwd <dir>", "working directory inside the VM (e.g. ws/<slug>)")
      .option("--timeout <duration>", "command timeout (e.g. 10m, 30m, 600)", "10m")
      .option("--env <k=v>", "environment variable (repeatable; KEY reads local env)", collect, [])
      .option("--no-stream", "buffer output and return one JSON response instead of streaming SSE")
      .option("--min-free-gib <n>", "minimum free disk GiB before running (0 disables)", "0")
      .option("--stale-hours <n>", "stale workspace threshold for auto-prune", "4")
      .option("--go-cache-max-gib <n>", "Go/xgo cache ceiling for auto-prune", "10")
      .option("--no-prune", "do not auto-prune if disk is low")
      .addOption(outputOption())
      .addOption(jsonAlias())
      .action(
        async (
          id: string,
          command: string[],
          options: {
            cwd?: string;
            timeout?: string;
            env?: string[];
            stream?: boolean;
            minFreeGib?: string;
            staleHours?: string;
            goCacheMaxGib?: string;
            prune?: boolean;
            output?: string;
            json?: boolean;
          },
        ) => {
          const timeoutSeconds = parseDurationSeconds(options.timeout ?? "10m", "--timeout");
          const env = parseKeyValueArgs(options.env, "--env");
          const minFreeGiB = parseNonNegativeNumber(options.minFreeGib, "0", "--min-free-gib");
          const staleHours = parseNonNegativeNumber(options.staleHours, "4", "--stale-hours");
          const goCacheMaxGiB = parseNonNegativeNumber(options.goCacheMaxGib, "10", "--go-cache-max-gib");

          const body: Record<string, unknown> = {
            command,
            cwd: options.cwd?.trim() || undefined,
            timeoutSeconds,
            env,
            minFreeGiB: minFreeGiB > 0 ? minFreeGiB : undefined,
            staleHours: minFreeGiB > 0 ? staleHours : undefined,
            goCacheMaxGiB: minFreeGiB > 0 ? goCacheMaxGiB : undefined,
            noPrune: options.prune === false ? true : undefined,
          };

          const jsonOut = isJSON(options);
          let res: ExecVMResponse;
          if (options.stream === false) {
            res = await apiFetch<ExecVMResponse>(`/api/v5/compute/vms/${encodeURIComponent(id)}/exec`, {
              method: "POST",
              body: { ...body, stream: false },
            });
            if (!jsonOut) {
              if (res.stdout) process.stdout.write(res.stdout);
              if (res.stderr) process.stderr.write(res.stderr);
            }
          } else {
            const ac = new AbortController();
            const onSigInt = () => ac.abort();
            process.once("SIGINT", onSigInt);
            try {
              res = await streamVMExec(id, body, { streamToTerminal: !jsonOut, signal: ac.signal });
            } catch (error) {
              if (ac.signal.aborted) {
                process.stderr.write("vm run: interrupted\n");
                process.exitCode = 130;
                return;
              }
              throw error;
            } finally {
              process.off("SIGINT", onSigInt);
            }
          }

          if (jsonOut) {
            process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
          }
          if (res.exitCode !== 0) {
            process.exitCode = res.exitCode;
          }
        },
      ),
    "  heyditto vm run \"$id\" --cwd \"ws/$(basename \"$ws\")\" -- go test ./pkg/...\n  heyditto vm exec \"$id\" --timeout 30m -- bash -lc 'bun run verify'",
  );

  // ── stop ──────────────────────────────────────────────────────────────────
  addExamples(
    vm
      .command("stop <id>")
      .description("Snapshot and stop a running VM to end billing")
      .option("--no-snapshot", "stop without taking a snapshot first")
      .addOption(outputOption())
      .addOption(jsonAlias())
      .action(async (id: string, options: { snapshot?: boolean; output?: string; json?: boolean }) => {
        const data = await apiFetch<{ vm: ComputeVM }>(`/api/v5/compute/vms/${encodeURIComponent(id)}/stop`, {
          method: "POST",
          body: { snapshot: options.snapshot !== false },
        });
        if (isJSON(options)) {
          process.stdout.write(`${JSON.stringify(data.vm, null, 2)}\n`);
          return;
        }
        const v = data.vm;
        process.stdout.write(
          `Stopped ${v.id} (${v.name}) — active ${formatDurationShort(v.totalActiveSeconds)}, est ${formatUSD(v.estimatedCostUsd)}${v.snapshotId ? `, snapshot ${v.snapshotId}` : ""}\n`,
        );
      }),
    "  heyditto vm stop <id>",
  );

  // ── resume / start ────────────────────────────────────────────────────────
  addExamples(
    vm
      .command("resume <id>")
      .alias("start")
      .description("Resume a stopped VM (or restore from its latest snapshot)")
      .option("--ttl <duration>", "new lease TTL (e.g. 4h, 12h)")
      .addOption(outputOption())
      .addOption(jsonAlias())
      .action(async (id: string, options: { ttl?: string; output?: string; json?: boolean }) => {
        const ttlSeconds = options.ttl ? parseDurationSeconds(options.ttl, "--ttl") : undefined;
        const data = await apiFetch<{ vm: ComputeVM }>(`/api/v5/compute/vms/${encodeURIComponent(id)}/resume`, {
          method: "POST",
          body: ttlSeconds ? { ttlSeconds } : {},
        });
        if (isJSON(options)) {
          process.stdout.write(`${JSON.stringify(data.vm, null, 2)}\n`);
          return;
        }
        const v = data.vm;
        process.stdout.write(`Resumed ${v.id} (${v.name}) on ${v.provider} (expires ${v.expiresAt})\n`);
      }),
    "  heyditto vm resume <id> --ttl 4h",
  );

  // ── extend / lease ────────────────────────────────────────────────────────
  addExamples(
    vm
      .command("extend <id>")
      .alias("lease")
      .description("Extend a VM's lease without ever shortening an existing longer TTL")
      .option("--hours <n>", "minimum remaining hours from now", "4")
      .option("--ttl <duration>", "minimum remaining duration from now (overrides --hours)")
      .addOption(outputOption())
      .addOption(jsonAlias())
      .action(async (id: string, options: { hours?: string; ttl?: string; output?: string; json?: boolean }) => {
        const ttlSeconds = options.ttl
          ? parseDurationSeconds(options.ttl, "--ttl")
          : (() => {
              const raw = (options.hours ?? "4").trim();
              const hours = raw === "" ? Number.NaN : Number(raw);
              if (!Number.isFinite(hours) || hours <= 0) {
                throw new Error(`--hours must be a positive number (got ${JSON.stringify(options.hours)})`);
              }
              return Math.round(hours * 3600);
            })();
        const data = await apiFetch<{ vm: ComputeVM }>(`/api/v5/compute/vms/${encodeURIComponent(id)}/extend`, {
          method: "POST",
          body: { ttlSeconds },
        });
        if (isJSON(options)) {
          process.stdout.write(`${JSON.stringify(data.vm, null, 2)}\n`);
          return;
        }
        process.stdout.write(`Lease for ${data.vm.id} valid until ${data.vm.expiresAt}\n`);
      }),
    "  heyditto vm extend <id> --hours 6",
  );

  // ── snapshot ──────────────────────────────────────────────────────────────
  addExamples(
    vm
      .command("snapshot <id>")
      .description("Snapshot a running VM (native provider snapshot and/or portable encrypted archive)")
      .option("--portable", "also archive and encrypt WorkDir into Ditto object storage for cross-provider restore")
      .addOption(outputOption())
      .addOption(jsonAlias())
      .action(async (id: string, options: { portable?: boolean; output?: string; json?: boolean }) => {
        const data = await apiFetch<SnapshotVMResponse>(`/api/v5/compute/vms/${encodeURIComponent(id)}/snapshot`, {
          method: "POST",
          body: { portable: Boolean(options.portable) },
        });
        if (isJSON(options)) {
          process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
          return;
        }
        const parts: string[] = [];
        if (data.snapshotId) parts.push(`snapshot=${data.snapshotId}`);
        if (data.hasPortableSnapshot) parts.push(`portable=${data.portableKey ?? "saved"} (${data.portableSize ?? 0} B)`);
        process.stdout.write(`Snapshot saved for ${data.vmId}: ${parts.join(", ") || "ok"}\n`);
      }),
    "  heyditto vm snapshot <id>\n  heyditto vm snapshot <id> --portable",
  );

  // ── rm / delete ───────────────────────────────────────────────────────────
  addExamples(
    vm
      .command("rm <id>")
      .alias("delete")
      .description("Permanently delete a VM and end its billing")
      .addOption(outputOption())
      .addOption(jsonAlias())
      .action(async (id: string, options: { output?: string; json?: boolean }) => {
        const data = await apiFetch<{ vm: ComputeVM }>(`/api/v5/compute/vms/${encodeURIComponent(id)}`, {
          method: "DELETE",
        });
        if (isJSON(options)) {
          process.stdout.write(`${JSON.stringify(data.vm, null, 2)}\n`);
          return;
        }
        process.stdout.write(
          `Deleted ${data.vm.id} (${data.vm.name}) — total active ${formatDurationShort(data.vm.totalActiveSeconds)}, est ${formatUSD(data.vm.estimatedCostUsd)}\n`,
        );
      }),
    "  heyditto vm rm <id>",
  );

  // ── cleanup ───────────────────────────────────────────────────────────────
  addExamples(
    vm
      .command("cleanup <id> <workspacePath>")
      .description("Remove one exact workspace directory (<workDir>/ws/<name>) and its pg-<name> container + volumes")
      .option("--container <name>", "extra exact Docker container name to remove (repeatable)", collect, [])
      .option("--no-pg", "skip default pg-<name> container removal")
      .addOption(outputOption())
      .addOption(jsonAlias())
      .action(
        async (
          id: string,
          workspacePath: string,
          options: { container?: string[]; pg?: boolean; output?: string; json?: boolean },
        ) => {
          const data = await apiFetch<CleanupWorkspaceResponse>(
            `/api/v5/compute/vms/${encodeURIComponent(id)}/cleanup`,
            {
              method: "POST",
              body: {
                workspacePath,
                containers: options.container?.length ? options.container : undefined,
                noPg: options.pg === false,
              },
            },
          );
          if (isJSON(options)) {
            process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
            return;
          }
          process.stdout.write(
            `cleanup: removed ${data.removedPath}; containers inspected=${data.containersInspected} removed=${data.containersRemoved} spared=${data.containersSpared}\n`,
          );
        },
      ),
    "  heyditto vm cleanup \"$id\" \"$ws\"",
  );

  // ── prune ─────────────────────────────────────────────────────────────────
  addExamples(
    vm
      .command("prune <id>")
      .description("Safely prune stale inactive workspaces, orphaned pg containers, dangling volumes, and Go/xgo caches")
      .option("--apply", "delete verified stale state (default: dry run)")
      .option("--stale-hours <n>", "untouched age threshold in hours", "4")
      .option("--go-cache-max-gib <n>", "Go/xgo build cache ceiling in GiB", "10")
      .option("--protect <name>", "workspace name to protect (repeatable)", collect, [])
      .addOption(outputOption())
      .addOption(jsonAlias())
      .action(
        async (
          id: string,
          options: {
            apply?: boolean;
            staleHours?: string;
            goCacheMaxGib?: string;
            protect?: string[];
            output?: string;
            json?: boolean;
          },
        ) => {
          const data = await apiFetch<PruneVMResponse>(`/api/v5/compute/vms/${encodeURIComponent(id)}/prune`, {
            method: "POST",
            body: {
              apply: Boolean(options.apply),
              staleHours: Number.parseFloat(options.staleHours ?? "4"),
              goCacheMaxGiB: Number.parseFloat(options.goCacheMaxGib ?? "10"),
              protectNames: options.protect?.length ? options.protect : undefined,
            },
          });
          if (isJSON(options)) {
            process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
            return;
          }
          const suffix = data.apply ? "" : ` would_prune=${data.wouldPrune} (dry run)`;
          process.stdout.write(
            `prune: ${data.vmId} inspected=${data.totalInspected} pruned=${data.totalPruned} spared=${data.totalSpared}${suffix} ` +
              `(ws=${data.workspaces.pruned}/${data.workspaces.inspected} pg=${data.containers.pruned}/${data.containers.inspected} ` +
              `vol=${data.volumes.pruned}/${data.volumes.inspected} cache=${data.caches.pruned}/${data.caches.inspected} ` +
              `tmp=${data.tmpGoBuild.pruned}/${data.tmpGoBuild.inspected}; free ${data.beforeFreeGiB.toFixed(1)} -> ${data.afterFreeGiB.toFixed(1)} GiB)\n`,
          );
          if (data.errors && data.errors.length > 0) {
            for (const err of data.errors) process.stderr.write(`  error: ${err}\n`);
            process.exitCode = 1;
          }
        },
      ),
    "  heyditto vm prune <id>\n  heyditto vm prune <id> --apply",
  );

  // ── idle-stop ─────────────────────────────────────────────────────────────
  addExamples(
    vm
      .command("idle-stop")
      .description("Inspect running VMs, prune idle ones, and stop them with snapshots (dry run by default)")
      .option("--minutes <n>", "idle threshold in minutes", "30")
      .option("--prefix <prefix>", "only consider VMs whose name starts with prefix", "ditto-build")
      .option("--apply", "stop verified idle VMs (default: dry run)")
      .addOption(orgOption())
      .addOption(outputOption())
      .addOption(jsonAlias())
      .action(
        async (options: {
          minutes?: string;
          prefix?: string;
          apply?: boolean;
          org?: string;
          output?: string;
          json?: boolean;
        }) => {
          const companyId = await resolveOptionalCompanyId(options.org);
          const data = await apiFetch<IdleStopResponse>("/api/v5/compute/vms/idle-stop", {
            method: "POST",
            body: {
              idleMinutes: Number.parseFloat(options.minutes ?? "30"),
              prefix: options.prefix?.trim() || "",
              apply: Boolean(options.apply),
              companyId,
            },
          });
          if (isJSON(options)) {
            process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
            return;
          }
          for (const d of data.decisions) {
            process.stderr.write(`  ${d.action.padEnd(10)} ${d.vmId} (${d.name}): ${d.reason}\n`);
          }
          process.stdout.write(
            `idle-stop: inspected=${data.inspected} stopped=${data.stopped} spared=${data.spared} failed=${data.failed}${data.apply ? "" : " (dry run)"}\n`,
          );
          if (data.failed > 0) process.exitCode = 1;
        },
      ),
    "  heyditto vm idle-stop --minutes 30\n  heyditto vm idle-stop --minutes 30 --apply --org omniaura",
  );

  // ── history ───────────────────────────────────────────────────────────────
  addExamples(
    vm
      .command("history <id>")
      .description("List recent command and lifecycle history for a VM")
      .option("--limit <n>", "max entries (1-200)", "20")
      .addOption(outputOption())
      .addOption(jsonAlias())
      .action(async (id: string, options: { limit?: string; output?: string; json?: boolean }) => {
        const limit = Number.parseInt(options.limit ?? "20", 10);
        const data = await apiFetch<{ commands: VMCommandRecord[] }>(
          `/api/v5/compute/vms/${encodeURIComponent(id)}/history?limit=${limit}`,
        );
        if (isJSON(options)) {
          process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
          return;
        }
        if (!data.commands.length) {
          process.stdout.write("No recorded history for this VM.\n");
          return;
        }
        printTable(
          ["TIME", "KIND", "EXIT", "DURATION", "SUMMARY"],
          data.commands.map((c) => [
            c.startedAt.slice(0, 19).replace("T", " "),
            c.maintenance ? `${c.kind}*` : c.kind,
            c.exitCode === undefined ? "-" : String(c.exitCode),
            `${c.durationMs}ms`,
            c.summary,
          ]),
        );
      }),
    "  heyditto vm history <id> --limit 20",
  );

  // ── usage ─────────────────────────────────────────────────────────────────
  addExamples(
    vm
      .command("usage")
      .description("Show active runtime and estimated USD usage across Compute Router VMs")
      .option("--days <n>", "lookback window in days (1-365)", "30")
      .addOption(orgOption())
      .addOption(outputOption())
      .addOption(jsonAlias())
      .action(async (options: { days?: string; org?: string; output?: string; json?: boolean }) => {
        const companyId = await resolveOptionalCompanyId(options.org);
        const qs = new URLSearchParams({ days: String(Number.parseInt(options.days ?? "30", 10)) });
        if (companyId) qs.set("companyId", companyId);
        const data = await apiFetch<VMUsageResponse>(`/api/v5/compute/vms/usage?${qs}`);
        if (isJSON(options)) {
          process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
          return;
        }
        process.stdout.write(
          `Compute Router VM usage (last ${data.days}d): ${data.runningCount} running, ${data.stoppedCount} stopped, ` +
            `${formatDurationShort(data.totalActiveSeconds)} active, est ${formatUSD(data.estimatedCostUsd)}\n`,
        );
        if (data.vms.length > 0) {
          process.stdout.write("\n");
          printTable(
            ["ID", "NAME", "STATE", "SIZE", "PROVIDER", "ACTIVE", "EST COST"],
            data.vms.map((v) => [
              v.id,
              v.name,
              v.state,
              v.size,
              v.provider,
              formatDurationShort(v.totalActiveSeconds),
              formatUSD(v.estimatedCostUsd),
            ]),
          );
        }
      }),
    "  heyditto vm usage\n  heyditto vm usage --org omniaura --days 7 --output json",
  );

  // ── port open|close|list ──────────────────────────────────────────────────
  const portCmd = vm
    .command("port")
    .alias("host")
    .description("Manage authenticated proxied ports on a VM (provider port tokens never leave Ditto)");

  addExamples(
    portCmd
      .command("open <id> <port>")
      .description("Open an authenticated proxied port on a running VM")
      .option("--ttl <duration>", "port tunnel TTL (e.g. 1h)", "1h")
      .addOption(outputOption())
      .addOption(jsonAlias())
      .action(async (id: string, portStr: string, options: { ttl?: string; output?: string; json?: boolean }) => {
        const port = Number.parseInt(portStr, 10);
        if (!Number.isFinite(port) || port < 1 || port > 65535) {
          throw new Error("port must be an integer between 1 and 65535");
        }
        const ttlSeconds = parseDurationSeconds(options.ttl ?? "1h", "--ttl");
        const data = await apiFetch<{ port: ComputeVMOpenPort }>(
          `/api/v5/compute/vms/${encodeURIComponent(id)}/ports`,
          { method: "POST", body: { port, ttlSeconds } },
        );
        if (isJSON(options)) {
          process.stdout.write(`${JSON.stringify(data.port, null, 2)}\n`);
          return;
        }
        const proxyUrl = `${apiBase()}${data.port.proxyPath}`;
        process.stdout.write(`${proxyUrl}\n`);
        process.stderr.write(
          `port ${data.port.port} open (authenticated via Ditto bearer token; run \`heyditto vm forward ${id} --remote ${port}\` for localhost access)\n`,
        );
      }),
    "  heyditto vm port open <id> 5173",
  );

  addExamples(
    portCmd
      .command("close <id> <port>")
      .description("Close an exposed port on a VM")
      .addOption(outputOption())
      .addOption(jsonAlias())
      .action(async (id: string, portStr: string, options: { output?: string; json?: boolean }) => {
        const port = Number.parseInt(portStr, 10);
        if (!Number.isFinite(port) || port < 1 || port > 65535) {
          throw new Error("port must be an integer between 1 and 65535");
        }
        const data = await apiFetch<{ closed: boolean; port: number }>(
          `/api/v5/compute/vms/${encodeURIComponent(id)}/ports/${port}`,
          { method: "DELETE" },
        );
        if (isJSON(options)) {
          process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
          return;
        }
        if (data.closed) {
          process.stdout.write(`Closed port ${port} on ${id}\n`);
        } else {
          process.stdout.write(`Port ${port} on ${id} was not open (nothing to close)\n`);
        }
      }),
    "  heyditto vm port close <id> 5173",
  );

  addExamples(
    portCmd
      .command("list <id>")
      .alias("ls")
      .description("List open ports on a VM")
      .addOption(outputOption())
      .addOption(jsonAlias())
      .action(async (id: string, options: { output?: string; json?: boolean }) => {
        const data = await apiFetch<{ ports: ComputeVMOpenPort[] }>(
          `/api/v5/compute/vms/${encodeURIComponent(id)}/ports`,
        );
        if (isJSON(options)) {
          process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
          return;
        }
        if (!data.ports.length) {
          process.stdout.write("No open ports on this VM.\n");
          return;
        }
        printTable(
          ["PORT", "PROXY URL", "EXPIRES"],
          data.ports.map((p) => [
            String(p.port),
            `${apiBase()}${p.proxyPath}`,
            (p.expiresAt ?? "").slice(0, 19).replace("T", " "),
          ]),
        );
      }),
    "  heyditto vm port list <id>",
  );

  // ── forward ───────────────────────────────────────────────────────────────
  addExamples(
    vm
      .command("forward <id>")
      .description("Forward a remote VM port to 127.0.0.1:<local> over Ditto's authenticated proxy (HTTP + WebSocket)")
      .requiredOption("--remote <port>", "remote port inside the VM")
      .option("--local <port>", "local loopback port (default: same as --remote)")
      .option("--ttl <duration>", "port tunnel TTL", "1h")
      .action(async (id: string, options: { remote: string; local?: string; ttl?: string }) => {
        const remotePort = Number.parseInt(options.remote, 10);
        const localPort = options.local ? Number.parseInt(options.local, 10) : remotePort;
        if (!Number.isFinite(remotePort) || remotePort < 1 || remotePort > 65535) {
          throw new Error("--remote must be an integer between 1 and 65535");
        }
        if (!Number.isFinite(localPort) || localPort < 0 || localPort > 65535) {
          throw new Error("--local must be an integer between 0 and 65535");
        }
        const ttlSeconds = parseDurationSeconds(options.ttl ?? "1h", "--ttl");
        await apiFetch<{ port: ComputeVMOpenPort }>(`/api/v5/compute/vms/${encodeURIComponent(id)}/ports`, {
          method: "POST",
          body: { port: remotePort, ttlSeconds },
        });
        const apiKey = await requireAPIKey();
        let handle: Awaited<ReturnType<typeof startLocalPortForward>>;
        try {
          handle = await startLocalPortForward({
            apiBaseUrl: apiBase(),
            apiKey,
            vmId: id,
            remotePort,
            localPort,
          });
        } catch (error) {
          await apiFetch(`/api/v5/compute/vms/${encodeURIComponent(id)}/ports/${remotePort}`, {
            method: "DELETE",
          }).catch(() => undefined);
          throw error;
        }
        process.stdout.write(
          `Forwarding ${handle.url} -> vm ${id}:${remotePort} (Ctrl+C to stop)\n` +
            `  Browser URL: ${handle.authUrl}\n` +
            `  API header:  X-Ditto-Forward-Token: ${handle.token}\n`,
        );
        await new Promise<void>((resolve) => {
          const stop = () => {
            void handle.close().finally(resolve);
          };
          process.once("SIGINT", stop);
          process.once("SIGTERM", stop);
        });
      }),
    "  heyditto vm forward <id> --remote 5173 --local 5173",
  );
}
