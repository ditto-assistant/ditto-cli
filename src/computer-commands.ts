import { type Command, type Option } from "commander";
import { apiFetch } from "./api.js";

/**
 * Manage and drive Ditto computers (Cloud computer + enrolled local Macs) from
 * the shell (DITTO-1064 / DITTO-3261). Every action routes through the backend
 * `/api/v5/computers*` API and the exact same computerpolicy approval,
 * kill-switch, and audit pipeline as chat agents — never bypassing policy.
 */

export interface ComputerCapabilities {
  screen?: boolean;
  input?: boolean;
  browserCdp?: boolean;
  shell?: boolean;
  permissions?: {
    screenRecording?: boolean;
    accessibility?: boolean;
  };
  apps?: string[];
  harnesses?: string[];
}

export interface ComputerSummary {
  id: string;
  hostId?: string;
  kind: "cloud" | "local";
  name: string;
  displayName: string;
  platform?: string;
  presence: string;
  online: boolean;
  enabled: boolean;
  selected: boolean;
  isPrimary?: boolean;
  controlState?: string;
  activeGrantCount?: number;
  capabilities?: ComputerCapabilities;
}

export interface ComputersListResponse {
  threadId: string;
  kgId?: string;
  selectedComputerId: string;
  primaryComputerId?: string;
  defaultComputerId: string;
  computers: ComputerSummary[];
}

export interface PrimaryComputerResponse {
  primaryComputerId: string;
  defaultComputerId: string;
}

export interface ComputerActionRecord {
  id: string;
  computerId: string;
  computerName?: string;
  computerKind?: "cloud" | "local";
  chatId?: string;
  toolName: string;
  actionClass: string;
  summary?: string;
  decision: string;
  outcome?: string;
  error?: string;
  createdAt: string;
}

export interface ComputerActionsResponse {
  actions: ComputerActionRecord[];
  nextBefore?: string;
}

export interface RunComputerActionResponse {
  ok: boolean;
  computerId: string;
  computerName: string;
  computerKind: "cloud" | "local";
  toolName: string;
  actionId?: string;
  approvalId?: string;
  grantId?: string;
  decision?: string;
  outcome?: string;
  result?: unknown;
  imageUrl?: string;
  error?: string;
  errorCode?: string;
  refusedLocally?: boolean;
  localRefusalCode?: string;
}

export interface StopComputerResponse {
  computerId: string;
  kind: string;
  stopped: boolean;
  revokedGrantsCount?: number;
  cancelledApprovalsCount?: number;
}

export interface StopAllComputersResponse {
  disabledHostIds: string[];
  disabledCount: number;
  revokedGrantsCount: number;
  cancelledApprovalsCount: number;
  cloudPaused: boolean;
}

export interface ControlStateResponse {
  computerId: string;
  state: string;
  pausedReason?: string;
  handbackNote?: string;
}

type AddExamples = (cmd: Command, examples: string) => Command;
type OutputOptionFactory = () => Option;

function isJSON(options: { output?: string }): boolean {
  return options.output === "json" || options.output === "raw";
}

function formatCapabilities(caps?: ComputerCapabilities): string {
  if (!caps) return "-";
  const tags: string[] = [];
  if (caps.screen) tags.push("screen");
  if (caps.input) tags.push("input");
  if (caps.browserCdp) tags.push("browser");
  if (caps.shell) tags.push("shell");
  return tags.length > 0 ? tags.join(",") : "-";
}

function resolveTargetComputerId(target: string, list: ComputersListResponse): string {
  const trimmed = target.trim();
  if (!trimmed) {
    throw new Error("computer target cannot be empty");
  }
  if (trimmed.toLowerCase() === "cloud" || trimmed.toLowerCase() === "cloud computer") {
    return list.defaultComputerId;
  }
  const exactId = list.computers.find((c) => c.id === trimmed);
  if (exactId) return exactId.id;
  const byHostId = list.computers.find((c) => c.hostId === trimmed);
  if (byHostId) return byHostId.id;
  const matches = list.computers.filter(
    (c) =>
      c.displayName.toLowerCase() === trimmed.toLowerCase() ||
      c.name.toLowerCase() === trimmed.toLowerCase(),
  );
  if (matches.length === 1) return matches[0]!.id;
  if (matches.length > 1) {
    throw new Error(`multiple computers match ${JSON.stringify(trimmed)}; specify the canonical ID (host:<uuid>)`);
  }
  return trimmed;
}

export function registerComputerCommands(
  program: Command,
  addExamples: AddExamples,
  outputOption: OutputOptionFactory,
): void {
  const computers = program
    .command("computers")
    .description("List, target, run actions on, and control your Ditto computers (Cloud + enrolled Macs)");

  addExamples(
    computers
      .command("list")
      .alias("ls")
      .description("List your Cloud computer and enrolled local Macs with presence, primary status, and capabilities")
      .option("--thread <id>", "chat thread ID for per-chat selection context", "main")
      .addOption(outputOption())
      .action(async (options: { thread?: string; output?: string }) => {
        const qs = new URLSearchParams({ threadId: options.thread?.trim() || "main" });
        const data = await apiFetch<ComputersListResponse>(`/api/v5/computers?${qs.toString()}`);
        if (isJSON(options)) {
          process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
          return;
        }
        if (!data.computers.length) {
          process.stdout.write("No computers available.\n");
          return;
        }
        for (const c of data.computers) {
          const flags: string[] = [];
          if (c.isPrimary || c.id === data.primaryComputerId) flags.push("default");
          if (c.selected || c.id === data.selectedComputerId) flags.push("selected");
          if (c.controlState && c.controlState !== "agent") flags.push(`control:${c.controlState}`);
          const badge = flags.length ? ` [${flags.join(", ")}]` : "";
          process.stdout.write(
            `${c.displayName} (${c.kind}) — ${c.presence}${badge}\n` +
            `  id: ${c.id}  caps: ${formatCapabilities(c.capabilities)}\n`,
          );
        }
      }),
    "  heyditto computers list\n  heyditto computers list --output json",
  );

  addExamples(
    computers
      .command("primary <computer>")
      .description("Set your account-level primary/default computer (cloud, host:<uuid>, or Mac name)")
      .addOption(outputOption())
      .action(async (computer: string, options: { output?: string }) => {
        let computerId = computer.trim();
        if (!computerId) {
          throw new Error("computer target cannot be empty");
        }
        if (computerId.toLowerCase() !== "cloud" && !computerId.includes(":")) {
          const list = await apiFetch<ComputersListResponse>("/api/v5/computers?threadId=main");
          computerId = resolveTargetComputerId(computerId, list);
        }
        const data = await apiFetch<PrimaryComputerResponse>("/api/v5/computers/primary", {
          method: "PUT",
          body: { computerId },
        });
        if (isJSON(options)) {
          process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
          return;
        }
        process.stdout.write(`Primary computer set to ${data.primaryComputerId}\n`);
      }),
    '  heyditto computers primary "MacBook Pro"\n  heyditto computers primary cloud',
  );

  addExamples(
    computers
      .command("activity")
      .description("Read audited computer actions across your computers (or filtered by computer / thread)")
      .option("--computer <target>", "filter to one computer (cloud, host:<uuid>, or Mac name)")
      .option("--thread <id>", "filter to one chat thread ID")
      .option("--limit <n>", "max entries (1-200)", "30")
      .option("--before <cursor>", "pagination cursor (nextBefore)")
      .addOption(outputOption())
      .action(async (options: { computer?: string; thread?: string; limit?: string; before?: string; output?: string }) => {
        const params = new URLSearchParams();
        if (options.computer?.trim()) {
          let computerId = options.computer.trim();
          if (!computerId.includes(":")) {
            const list = await apiFetch<ComputersListResponse>("/api/v5/computers?threadId=main");
            computerId = resolveTargetComputerId(computerId, list);
          }
          params.set("computerId", computerId);
        }
        if (options.thread?.trim()) params.set("threadId", options.thread.trim());
        if (options.limit?.trim()) params.set("limit", options.limit.trim());
        if (options.before?.trim()) params.set("before", options.before.trim());
        const qs = params.toString();
        const data = await apiFetch<ComputerActionsResponse>(`/api/v5/computers/actions${qs ? `?${qs}` : ""}`);
        if (isJSON(options)) {
          process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
          return;
        }
        if (!data.actions.length) {
          process.stdout.write("No recorded computer activity.\n");
          return;
        }
        for (const a of data.actions) {
          const where = a.computerName || a.computerId;
          const status = [a.decision, a.outcome].filter(Boolean).join("/");
          process.stdout.write(`[${a.createdAt}] [${where}] ${a.summary || a.toolName} (${status})\n`);
        }
      }),
    '  heyditto computers activity --limit 20\n  heyditto computers activity --computer "MacBook Pro" --output json',
  );

  addExamples(
    computers
      .command("run <computer> <action>")
      .description("Run one computer action on a named Cloud computer or enrolled Mac (policy + phone approval enforced)")
      .option("--args <json>", "JSON object of action arguments", "{}")
      .option("--thread <id>", "chat thread ID for Activity attribution", "main")
      .option("--timeout <seconds>", "timeout in seconds (max 300)", "120")
      .addOption(outputOption())
      .action(async (computer: string, action: string, options: { args?: string; thread?: string; timeout?: string; output?: string }) => {
        const target = computer.trim();
        if (!target) {
          throw new Error("computer target cannot be empty");
        }
        const actionName = action.trim();
        if (!actionName) {
          throw new Error("action name cannot be empty");
        }
        let parsedArgs: unknown = {};
        if (options.args?.trim()) {
          try {
            parsedArgs = JSON.parse(options.args);
          } catch (err) {
            throw new Error(`--args must be valid JSON: ${err instanceof Error ? err.message : String(err)}`);
          }
          if (typeof parsedArgs !== "object" || parsedArgs === null || Array.isArray(parsedArgs)) {
            throw new Error("--args must be a JSON object");
          }
        }
        const rawTimeout = (options.timeout ?? "120").trim();
        if (!/^\d+$/.test(rawTimeout)) {
          throw new Error("--timeout must be an integer between 1 and 300");
        }
        const timeoutSeconds = Number.parseInt(rawTimeout, 10);
        if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300) {
          throw new Error("--timeout must be an integer between 1 and 300");
        }
        const data = await apiFetch<RunComputerActionResponse>("/api/v5/computers/run", {
          method: "POST",
          body: {
            computer: target,
            action: actionName,
            arguments: parsedArgs,
            threadId: options.thread?.trim() || "main",
            timeoutSeconds,
          },
        });
        if (isJSON(options)) {
          process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
        } else {
          process.stdout.write(
            `${data.toolName} on ${data.computerName} (${data.computerKind}): ${data.outcome || (data.ok ? "succeeded" : "failed")}\n`,
          );
          if (data.error) process.stderr.write(`error: ${data.error}\n`);
          if (data.result !== undefined) {
            process.stdout.write(`${typeof data.result === "string" ? data.result : JSON.stringify(data.result, null, 2)}\n`);
          }
        }
        if (!data.ok) {
          process.exitCode = 1;
        }
      }),
    '  heyditto computers run cloud computer_browser --args \'{"action":"snapshot"}\'\n  heyditto computers run "MacBook Pro" computer_get_desktop_state --output json',
  );

  addExamples(
    computers
      .command("control <computer> <mode>")
      .description("Manage human control arbitration on a computer: status or take-over (hand-back and resume are human-only in the Ditto app)")
      .option("--note <text>", "optional reason recorded on take-over")
      .option("--thread <id>", "optional chat thread ID for lifecycle attribution")
      .addOption(outputOption())
      .action(async (computer: string, mode: string, options: { note?: string; thread?: string; output?: string }) => {
        const normalizedMode = mode.trim().toLowerCase();
        if (normalizedMode === "hand-back" || normalizedMode === "resume") {
          throw new Error(
            `${normalizedMode} is human-only and cannot be triggered with a CLI API key; hand control back or resume from the Ditto app.`,
          );
        }
        if (!["status", "take-over"].includes(normalizedMode)) {
          throw new Error("mode must be one of: status, take-over");
        }
        let computerId = computer.trim();
        if (!computerId) {
          throw new Error("computer target cannot be empty");
        }
        if (!computerId.includes(":")) {
          const list = await apiFetch<ComputersListResponse>("/api/v5/computers?threadId=main");
          computerId = resolveTargetComputerId(computerId, list);
        }
        const encoded = encodeURIComponent(computerId);
        let data: ControlStateResponse;
        if (normalizedMode === "status") {
          data = await apiFetch<ControlStateResponse>(`/api/v5/computers/${encoded}/control`);
        } else {
          const body: Record<string, string> = {};
          if (options.thread?.trim()) body.chatId = options.thread.trim();
          if (options.note?.trim()) body.reason = options.note.trim();
          data = await apiFetch<ControlStateResponse>(`/api/v5/computers/${encoded}/control/take-over`, {
            method: "POST",
            body,
          });
        }
        if (isJSON(options)) {
          process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
          return;
        }
        process.stdout.write(`${data.computerId}: control state is ${data.state}${data.pausedReason ? ` (${data.pausedReason})` : ""}\n`);
      }),
    '  heyditto computers control "MacBook Pro" status\n  heyditto computers control "MacBook Pro" take-over --note "Pause agent"',
  );

  addExamples(
    computers
      .command("stop [computer]")
      .description("Kill switch: stop one named computer, or pass --all to stop every computer")
      .option("--all", "stop all enrolled Macs, revoke all grants, cancel pending approvals, and checkpoint Cloud computer")
      .option("--thread <id>", "optional chat thread ID for Cloud checkpointing", "main")
      .addOption(outputOption())
      .action(async (computer: string | undefined, options: { all?: boolean; thread?: string; output?: string }) => {
        if (options.all && computer !== undefined) {
          throw new Error("cannot combine a computer target with --all; omit the target to stop all computers");
        }
        if (options.all) {
          const data = await apiFetch<StopAllComputersResponse>("/api/v5/computers/stop-all", {
            method: "POST",
            body: { threadId: options.thread?.trim() || "main" },
          });
          if (isJSON(options)) {
            process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
            return;
          }
          process.stdout.write(
            `Stopped all computers: ${data.disabledCount} Mac(s) disabled, ${data.revokedGrantsCount} grant(s) revoked, ${data.cancelledApprovalsCount} approval(s) cancelled${data.cloudPaused ? ", Cloud computer checkpointed" : ""}.\n`,
          );
          return;
        }
        if (!computer?.trim()) {
          throw new Error("specify a computer name/ID to stop, or pass --all to stop all computers");
        }
        let computerId = computer.trim();
        if (!computerId) {
          throw new Error("computer target cannot be empty");
        }
        if (!computerId.includes(":")) {
          const list = await apiFetch<ComputersListResponse>("/api/v5/computers?threadId=main");
          computerId = resolveTargetComputerId(computerId, list);
        }
        const data = await apiFetch<StopComputerResponse>(`/api/v5/computers/${encodeURIComponent(computerId)}/stop`, {
          method: "POST",
          body: {},
        });
        if (isJSON(options)) {
          process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
          return;
        }
        process.stdout.write(
          `Stopped ${data.computerId} (${data.kind}): revoked ${data.revokedGrantsCount ?? 0} grant(s), cancelled ${data.cancelledApprovalsCount ?? 0} pending approval(s).\n`,
        );
      }),
    '  heyditto computers stop "MacBook Pro"\n  heyditto computers stop --all',
  );
}
