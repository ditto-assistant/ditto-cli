/** Device-local grants. No account names, file paths or management responses cross the wire. */
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import os from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import path from "node:path";
import { configDir } from "../config.js";
import { cliProxyBaseUrl } from "../agents/cliproxy.js";
import type { HostInventory } from "./protocol.js";

export interface FleetGrant {
  orgId: string;
  workflowId: string;
  projectPath: string;
}

export interface FleetOffer {
  orgId: string;
  workflowId: string;
  project: string;
  harness: "codex";
  inference: "cliproxy";
  quotaRemainingPercent: number;
  cpuFreePercent: number;
  memoryFreeMiB: number;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function parseFleetGrant(raw?: string): FleetGrant | undefined {
  if (raw === undefined) return;
  const orgId = raw.slice(0, 36);
  const workflowId = raw.slice(37, 73);
  const projectPath = raw.slice(74);
  if (!uuid.test(orgId) || !uuid.test(workflowId) || raw[36] !== ":" || raw[73] !== ":" || !path.isAbsolute(projectPath)) {
    throw new Error("--fleet requires org-uuid:workflow-uuid:absolute-project-path");
  }
  return { orgId, workflowId, projectPath };
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

// CLIProxyAPI v8 /management/credentials reports passive quota observations
// from provider headers. A mixed proxy could route to a paid fallback. Require
// a dedicated pool and take the lowest headroom across every eligible window.
export function codexHeadroom(data: unknown, now = Date.now()): number {
  if (!record(data) || !Array.isArray(data.files) || data.has_more) return 0;
  let minimum: number | undefined;
  for (const row of data.files) {
    if (!record(row)) return 0;
    if (row.disabled === true) continue;
    if (typeof row.provider !== "string" || !/^codex(?:-free|-plus|-team|-pro)?$/.test(row.provider)) return 0;
    if (row.disabled !== false || row.unavailable !== false || row.status !== "active") return 0;
    const quota = row.quota;
    if (!record(quota) || typeof quota.observed_at !== "string" || !record(quota.signals)) return 0;
    const age = now - Date.parse(quota.observed_at);
    if (!Number.isFinite(age) || age < 0 || age > 5 * 60_000) return 0;
    const signals = Object.fromEntries(Object.entries(quota.signals).map(([k, v]) => [k.toLowerCase(), v]));
    if (signals["x-codex-limit-reached"] === "true" || signals["x-codex-allowed"] === "false") return 0;
    const windows = Object.keys(signals).filter((key) => /^x-codex-(primary|secondary)-used-percent$/.test(key));
    if (!windows.length) return 0;
    for (const key of windows) {
      const used = signals[key];
      if (typeof used !== "string" || !/^\d{1,3}(?:\.\d+)?$/.test(used) || Number(used) >= 100) return 0;
      minimum = Math.min(minimum ?? 100, Math.floor(100 - Number(used)));
    }
  }
  return minimum ?? 0;
}

// Bind the locally provisioned secret to a single canonical loopback origin.
// Never put it in argv, environment, logs, inventory or a spawned harness.
async function quotaPercent(baseUrl: string): Promise<number> {
  const file = await open(path.join(configDir(), "fleet-cliproxy.json"), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 4096 || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) return 0;
    const settings: unknown = JSON.parse(await file.readFile("utf8"));
    if (!record(settings) || settings.baseUrl !== baseUrl || cliProxyBaseUrl(baseUrl) !== baseUrl ||
        typeof settings.managementKey !== "string" || !/^[!-~]+$/.test(settings.managementKey)) return 0;
    const response = await fetch(new URL("/v8/management/credentials", baseUrl), {
      headers: { Authorization: "Bearer " + settings.managementKey }, redirect: "error", signal: AbortSignal.timeout(3000),
    });
    if (!response.ok || !response.body) { await response.body?.cancel(); return 0; }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > 2 * 1024 * 1024) return 0;
      chunks.push(Buffer.from(chunk));
    }
    return codexHeadroom(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } finally {
    await file.close();
  }
}

// Load average counts jobs waiting for I/O and is always zero on Windows.
// Sample idle ticks over a short interval on the host instead.
function cpuTicks() {
  return os.cpus().reduce((total, { times }) => ({
    idle: total.idle + times.idle,
    ticks: total.ticks + times.idle + times.user + times.sys + times.nice + times.irq,
  }), { idle: 0, ticks: 0 });
}

async function cpuHeadroom(): Promise<number> {
  const before = cpuTicks();
  await sleep(200);
  const after = cpuTicks();
  const ticks = after.ticks - before.ticks;
  const idle = after.idle - before.idle;
  return ticks > 0 && idle <= ticks ? Math.floor(100 * idle / ticks) : 0;
}

export async function offerFleet(inventory: HostInventory, grant: FleetGrant, baseUrl: string, readQuota = quotaPercent): Promise<FleetOffer | undefined> {
  const project = inventory.projects.find(p => p.git && p.path === grant.projectPath);
  const codex = inventory.harnesses.find(h => h.id === "codex" && h.startable && h.inference.includes("cliproxy"));
  if (!project || !codex?.models.cliproxy?.length || !inventory.router.available || !inventory.router.endpoint) return;
  const [quotaRemainingPercent, cpuFreePercent] = await Promise.all([
    readQuota(baseUrl).catch(() => 0), cpuHeadroom().catch(() => 0),
  ]);
  const memoryFreeMiB = Math.floor(os.freemem() / 1024 ** 2);
  if (quotaRemainingPercent < 1 || cpuFreePercent < 1 || memoryFreeMiB < 512) return;
  return {
    orgId: grant.orgId, workflowId: grant.workflowId, project: project.name,
    harness: "codex", inference: "cliproxy", quotaRemainingPercent, cpuFreePercent, memoryFreeMiB,
  };
}
