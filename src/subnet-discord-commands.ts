/**
 * `heyditto subnet-discord`: connect and manage Bittensor Subnet Discord
 * Gateway channels and bound Ditto agents.
 *
 * Wraps the 9 native Ditto MCP tools on `/mcp`:
 *   - `subnet_discord_connect`
 *   - `subnet_discord_confirm`
 *   - `subnet_discord_status`
 *   - `subnet_discord_configure_webhook`
 *   - `subnet_discord_disconnect`
 *   - `subnet_discord_list_channels`
 *   - `subnet_discord_read`
 *   - `subnet_discord_post`
 *   - `subnet_discord_create_thread`
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { type Command, Option } from "commander";
import type { MCPAgentSummary } from "./commands.js";
import type { WithMcp } from "./dittoconfig/commands.js";
import type { McpCall } from "./dittoconfig/workflows.js";
import { terminalSafe, terminalSafeJSON } from "./terminal-text.js";

export const MIN_NETUID = 0;
export const MAX_NETUID = 65535;
export const MAX_DEBOUNCE_MS = 10_000;
export const MAX_INSTRUCTIONS_LEN = 4000;
export const MAX_IDEMPOTENCY_KEY_LEN = 128;
export const MAX_THREAD_NAME_LEN = 100;
export const MIN_POLL_INTERVAL_MS = 4000;
export const DEFAULT_WAIT_TIMEOUT_SECONDS = 900;
export const MAX_WAIT_TIMEOUT_SECONDS = 3600;
export const AUTO_ARCHIVE_MINUTES = [60, 1440, 4320, 10080] as const;

export const SUBNET_DISCORD_MCP_TOOLS = [
  "subnet_discord_connect",
  "subnet_discord_confirm",
  "subnet_discord_status",
  "subnet_discord_configure_webhook",
  "subnet_discord_disconnect",
  "subnet_discord_list_channels",
  "subnet_discord_read",
  "subnet_discord_post",
  "subnet_discord_create_thread",
] as const;

export type OutputMode = "text" | "json";

export interface SigningCommands {
  netuid?: number;
  remark?: string;
  ownerColdkeyBtcli?: string;
  ownerProxyNote?: string;
  ownerProxyPython?: string;
  ownerProxyBtcli?: string;
  hardwareLedgerBtcli?: string;
  hardwareExtensionBtcli?: string;
  pythonSdkDirect?: string;
}

export interface GatewayWebhookState {
  url?: string;
  mention_role_id?: string;
  mention_role_name?: string;
  only_when_mentioned?: boolean;
  include_threads?: boolean;
  debounce_ms?: number;
  total_delivered?: number;
  total_failed?: number;
  consecutive_failures?: number;
  pending_debounced_messages?: number;
  last_delivery_at?: string | null;
  last_status_code?: number | null;
  last_error?: string | null;
}

export interface ConnectionView {
  id: string;
  netuid: number;
  status: string;
  agentId: string;
  kgId?: string;
  subnetName?: string;
  channelId?: string;
  channelName?: string;
  guildId?: string;
  mentionRoleName?: string;
  mentionRoleId?: string;
  onlyWhenMentioned?: boolean;
  includeThreads?: boolean;
  debounceMs?: number;
  instructions?: string;
  webhookUrl?: string;
  challengeId?: string;
  challengeRemark?: string;
  challengeExpiresAt?: string;
  lastWebhookTestOk?: boolean;
  lastWebhookTestAt?: string;
  lastEventAt?: string;
  lastError?: string;
  webhookHealth?: GatewayWebhookState;
  signingCommands?: SigningCommands;
}

export interface StartChallengeResult {
  connection: ConnectionView;
  challengeId: string;
  netuid: number;
  remark: string;
  expiresAt: string;
  ttlSeconds: number;
  signingCommands?: SigningCommands;
}

export interface TestWebhookResponse {
  ok: boolean;
  status_code?: number;
  latency_ms?: number;
  event_id?: string;
  error?: string;
}

export interface ConfirmResult {
  status: string;
  connection: ConnectionView;
  webhookSynced?: boolean;
  webhookWarning?: string;
  webhookTest?: TestWebhookResponse;
  webhookHealth?: GatewayWebhookState;
}

export interface StatusResult {
  connection?: ConnectionView;
  connections?: ConnectionView[];
}

export interface ConfigureWebhookResult {
  connection: ConnectionView;
}

export interface DisconnectResult {
  disconnected: boolean;
  webhookDeleted?: boolean;
  tokenRevoked?: boolean;
  warning?: string;
}

export interface GatewayChannelInfo {
  id?: string;
  channel_id?: string;
  name?: string;
  netuid?: number;
  guild_id?: string;
  parent_id?: string;
  topic?: string;
}

export interface ListChannelsResult {
  channels?: GatewayChannelInfo[];
  count?: number;
}

export interface WebhookAuthor {
  id?: string;
  username?: string;
  display_name?: string;
  global_name?: string;
  bot?: boolean;
}

export interface WebhookAttachment {
  id?: string;
  filename?: string;
  content_type?: string;
  url?: string;
  size?: number;
}

export interface WebhookMessage {
  id: string;
  channel_id?: string;
  thread_id?: string;
  content: string;
  timestamp?: string;
  edited_timestamp?: string;
  reply_to?: string;
  mentioned_subnet?: boolean;
  author?: WebhookAuthor;
  attachments?: WebhookAttachment[];
}

export interface GatewayThread {
  id: string;
  name: string;
  parent_id?: string;
  message_count?: number;
  archived?: boolean;
  auto_archive_duration?: number;
}

export interface ReadMessagesResult {
  netuid?: number;
  channelId?: string;
  messages?: WebhookMessage[];
  threads?: GatewayThread[];
}

export interface SanitizeReport {
  NeutralizedEveryoneHere?: number;
  NeutralizedRoleMentions?: number;
  TrimmedUserMentions?: number;
}

export interface PostMessageResult {
  netuid: number;
  messageIds?: string[];
  chunksPosted?: number;
  sanitizeNotes?: SanitizeReport;
}

export interface ResolvedAgent {
  id: string;
  name?: string;
}

export interface SpaceSummary {
  alias: string;
  kgId?: string;
  kind?: string;
  isMain?: boolean;
  canRead?: boolean;
  canWrite?: boolean;
}

export interface ResolvedSpace {
  /** Raw kgId to send to subnet_discord_* (`""` for personal main). */
  kgId: string;
  /** Space alias or kgId passed to `list_agents` (`undefined` for personal main). */
  agentSpace?: string;
  /** Human-readable alias when known (e.g. `"omniaura/ditto/subnet"` or `"main"`). */
  alias?: string;
}

export interface SubnetDiscordDeps {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  readStdin?: () => Promise<string>;
  isInteractive?: () => boolean;
  confirmPrompt?: (message: string) => Promise<boolean>;
  randomUUID?: () => string;
  setExitCode?: (code: number) => void;
}

interface ResolvedDeps {
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  readStdin: () => Promise<string>;
  isInteractive: () => boolean;
  confirmPrompt: (message: string) => Promise<boolean>;
  randomUUID: () => string;
  setExitCode: (code: number) => void;
}

function defaultDeps(overrides?: SubnetDiscordDeps): ResolvedDeps {
  return {
    sleep: overrides?.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    now: overrides?.now ?? (() => Date.now()),
    stdout: overrides?.stdout ?? ((text) => { process.stdout.write(text); }),
    stderr: overrides?.stderr ?? ((text) => { process.stderr.write(text); }),
    readStdin: overrides?.readStdin ?? readAllStdin,
    isInteractive: overrides?.isInteractive ?? (() => Boolean(process.stdin.isTTY && process.stderr.isTTY)),
    confirmPrompt: overrides?.confirmPrompt ?? promptYesNo,
    randomUUID: overrides?.randomUUID ?? randomUUID,
    setExitCode: overrides?.setExitCode ?? ((code) => { process.exitCode = code; }),
  };
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
}

async function promptYesNo(message: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = (await rl.question(message)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

async function readUtf8File(filePath: string, label: string): Promise<string> {
  try {
    const buf = await readFile(filePath);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
  } catch (err) {
    throw new Error(`failed to read ${label} at ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function outputModeOption(): Option {
  return new Option("--output <format>", "output format")
    .choices(["text", "json"])
    .default("text");
}

function parseOutputMode(raw: string | undefined): OutputMode {
  if (!raw || raw === "text") return "text";
  if (raw === "json") return "json";
  throw new Error("--output must be text or json");
}

export function parseNetuid(raw: string, label = "netuid"): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${label} must be an integer between ${MIN_NETUID} and ${MAX_NETUID}`);
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < MIN_NETUID || n > MAX_NETUID) {
    throw new Error(`${label} must be an integer between ${MIN_NETUID} and ${MAX_NETUID}`);
  }
  return n;
}

function parseOptionalNetuid(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  return parseNetuid(raw);
}

function parseBoundedInt(raw: string | undefined, flag: string, min: number, max: number): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${flag} must be an integer between ${min} and ${max}`);
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${flag} must be an integer between ${min} and ${max}`);
  }
  return n;
}

function parseAutoArchive(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`--auto-archive must be one of: ${AUTO_ARCHIVE_MINUTES.join(", ")}`);
  }
  const n = Number(trimmed);
  if (!(AUTO_ARCHIVE_MINUTES as readonly number[]).includes(n)) {
    throw new Error(`--auto-archive must be one of: ${AUTO_ARCHIVE_MINUTES.join(", ")}`);
  }
  return n;
}

function parseNonEmptyFlag(raw: string | undefined, flag: string): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`${flag} must not be empty`);
  return trimmed;
}

function validateSpaceFlagPair(options: { space?: string; kg?: string }): { space?: string; kg?: string } {
  const space = parseNonEmptyFlag(options.space, "--space");
  const kg = parseNonEmptyFlag(options.kg, "--kg");
  if (space !== undefined && kg !== undefined) {
    throw new Error("use either --space or --kg, not both");
  }
  return { space, kg };
}

/**
 * Resolves `--space <alias>` or `--kg <kgId>` to the backend `kg_id` and the
 * `space` argument to pass to `list_agents`.
 *
 * - `"main"` (case-insensitive) -> `{ kgId: "", alias: "main" }` (personal space)
 * - `--kg <kgId>` -> `{ kgId, agentSpace: kgId }` (or `""` if `"main"`)
 * - `--space <alias>` -> looks up `list_spaces` by exact alias (or case-insensitive
 *   alias, or matching `kgId` if a raw `kgId` was supplied), returning its `kgId`.
 */
export async function resolveSpaceKgId(
  call: McpCall,
  options: { space?: string; kg?: string },
): Promise<ResolvedSpace | undefined> {
  const { space, kg } = validateSpaceFlagPair(options);
  if (space === undefined && kg === undefined) {
    return undefined;
  }

  if (kg !== undefined) {
    if (kg.toLowerCase() === "main") {
      return { kgId: "", alias: "main" };
    }
    return { kgId: kg, agentSpace: kg };
  }

  const wanted = space!;
  if (wanted.toLowerCase() === "main") {
    return { kgId: "", alias: "main" };
  }

  const listed = await callMcpToolJson<{ spaces?: SpaceSummary[] }>(call, "list_spaces", {});
  const spaces = Array.isArray(listed.spaces) ? listed.spaces : [];

  const matchRow = (rows: SpaceSummary[]): SpaceSummary | undefined => {
    const exactAlias = rows.find((s) => s.alias === wanted);
    if (exactAlias) return exactAlias;
    const exactKg = rows.find((s) => s.kgId === wanted);
    if (exactKg) return exactKg;
    const lower = wanted.toLowerCase();
    const ciMatches = rows.filter((s) => s.alias.toLowerCase() === lower);
    if (ciMatches.length === 1) return ciMatches[0];
    if (ciMatches.length > 1) {
      const choices = ciMatches.map((s) => terminalSafe(s.alias)).join(", ");
      throw new Error(`ambiguous space alias "${terminalSafe(wanted)}": matches ${choices}`);
    }
    return undefined;
  };

  const row = matchRow(spaces);
  if (!row) {
    const available = spaces.map((s) => terminalSafe(s.alias)).filter(Boolean).join(", ");
    throw new Error(
      available
        ? `no Space matching "${terminalSafe(wanted)}". Available spaces: ${available}`
        : `no Space matching "${terminalSafe(wanted)}". Run \`heyditto spaces available\` to inspect available spaces.`,
    );
  }
  if (row.isMain || row.alias.toLowerCase() === "main") {
    return { kgId: "", alias: "main" };
  }
  const kgId = row.kgId?.trim();
  if (!kgId) {
    throw new Error(`space "${terminalSafe(row.alias)}" did not return a kgId from list_spaces`);
  }
  return { kgId, agentSpace: row.alias, alias: row.alias };
}

function parseMentionMode(options: { onlyWhenMentioned?: boolean; allMessages?: boolean }): boolean | undefined {
  if (options.onlyWhenMentioned && options.allMessages) {
    throw new Error("use either --only-when-mentioned or --all-messages, not both");
  }
  if (options.onlyWhenMentioned) return true;
  if (options.allMessages) return false;
  return undefined;
}

async function resolveInstructionsOption(options: {
  instructions?: string;
  instructionsFile?: string;
}): Promise<string | undefined> {
  if (options.instructions !== undefined && options.instructionsFile !== undefined) {
    throw new Error("use either --instructions or --instructions-file, not both");
  }
  let text: string | undefined;
  if (options.instructionsFile !== undefined) {
    const file = parseNonEmptyFlag(options.instructionsFile, "--instructions-file")!;
    text = (await readUtf8File(file, "--instructions-file")).trim();
  } else if (options.instructions !== undefined) {
    text = options.instructions.trim();
  }
  if (text !== undefined && text.length > MAX_INSTRUCTIONS_LEN) {
    throw new Error(`instructions must be at most ${MAX_INSTRUCTIONS_LEN} characters`);
  }
  return text;
}

/**
 * Parses positional arguments for `heyditto subnet-discord post [netuid] [content...]`.
 * Supports:
 *   - `post 118 "Hello subnet"` -> netuid 118, content "Hello subnet"
 *   - `post "Hello subnet"` -> netuid undefined, content "Hello subnet"
 *   - `post 118 --stdin` / `post 118 --file msg.txt` -> netuid 118
 *   - `post --stdin` / `post --file msg.txt` -> netuid undefined
 */
export function parsePostArgs(
  positionals: string[],
  options: { stdin?: boolean; file?: string },
): { netuid?: number; positionalContent?: string } {
  const hasExternalInput = Boolean(options.stdin) || options.file !== undefined;
  if (options.stdin && options.file !== undefined) {
    throw new Error("use only one of positional content, --stdin, or --file");
  }

  if (positionals.length === 0) {
    if (!hasExternalInput) {
      throw new Error("provide message content, --stdin, or --file");
    }
    return {};
  }

  const [first, ...rest] = positionals;
  const looksInteger = /^-?\d+$/.test(first.trim());

  if (hasExternalInput) {
    if (rest.length > 0 || !looksInteger) {
      throw new Error("use only one of positional content, --stdin, or --file");
    }
    return { netuid: parseNetuid(first) };
  }

  if (looksInteger) {
    const netuid = parseNetuid(first);
    if (rest.length === 0) {
      throw new Error("provide message content, --stdin, or --file");
    }
    return { netuid, positionalContent: rest.join(" ") };
  }

  return { positionalContent: positionals.join(" ") };
}

/**
 * Calls a native Ditto MCP tool and parses its JSON response.
 */
export async function callMcpToolJson<T>(
  call: McpCall,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const clean = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
  const result = await call(name, clean);
  if (result.isError) {
    throw new Error(terminalSafe(result.text) || `${name} failed`);
  }
  try {
    return JSON.parse(result.text) as T;
  } catch {
    throw new Error(`invalid JSON response from ${name}`);
  }
}

/**
 * Resolves `--agent <id-or-name>` against Ditto's `list_agents` MCP tool.
 *
 * Matching precedence:
 *   1. `"main"` (case-insensitive) -> `{ id: "main", name: "Main Agent" }` without a network round-trip
 *   2. Exact agent `id` match
 *   3. Exact agent `name` match (case-sensitive; errors on ambiguity)
 *   4. Case-insensitive agent `name` match (errors on ambiguity)
 *   5. Clear not-found error listing available agents
 */
export async function resolveAgentReference(
  call: McpCall,
  rawAgent: string,
  space?: string,
): Promise<ResolvedAgent> {
  const wanted = rawAgent.trim();
  if (!wanted) {
    throw new Error("--agent must not be empty");
  }
  if (wanted.toLowerCase() === "main") {
    return { id: "main", name: "Main Agent" };
  }

  const listArgs: Record<string, unknown> = {};
  if (space?.trim()) {
    listArgs.space = space.trim();
  }
  const listed = await callMcpToolJson<{ agents?: MCPAgentSummary[] }>(call, "list_agents", listArgs);
  const agents = Array.isArray(listed.agents) ? listed.agents : [];

  const exactId = agents.find((a) => a.id === wanted);
  if (exactId) {
    return { id: exactId.id, name: exactId.name };
  }

  const exactNames = agents.filter((a) => a.name === wanted);
  if (exactNames.length === 1) {
    return { id: exactNames[0].id, name: exactNames[0].name };
  }
  if (exactNames.length > 1) {
    const choices = exactNames.map((a) => `${terminalSafe(a.name)} (${terminalSafe(a.id)})`).join(", ");
    throw new Error(`ambiguous agent name "${terminalSafe(wanted)}": matches ${choices}. Pass the exact --agent <id>.`);
  }

  const wantedLower = wanted.toLowerCase();
  const ciNames = agents.filter((a) => a.name.toLowerCase() === wantedLower);
  if (ciNames.length === 1) {
    return { id: ciNames[0].id, name: ciNames[0].name };
  }
  if (ciNames.length > 1) {
    const choices = ciNames.map((a) => `${terminalSafe(a.name)} (${terminalSafe(a.id)})`).join(", ");
    throw new Error(`ambiguous agent name "${terminalSafe(wanted)}": matches ${choices}. Pass the exact --agent <id>.`);
  }

  const available = agents
    .map((a) => `${terminalSafe(a.name)} (${terminalSafe(a.id)})`)
    .join(", ");
  const inSpace = space?.trim() ? ` in space "${terminalSafe(space.trim())}"` : "";
  const hintCmd = space?.trim() ? `heyditto agents --space ${terminalSafe(space.trim())}` : "heyditto agents";
  throw new Error(
    available
      ? `no Ditto agent matching "${terminalSafe(wanted)}"${inSpace}. Available agents: ${available}`
      : `no Ditto agent matching "${terminalSafe(wanted)}"${inSpace}. Run \`${hintCmd}\` to inspect available agents.`,
  );
}

async function loadAgentNamesBestEffort(
  call: McpCall,
  spaces?: Iterable<string>,
): Promise<Map<string, string>> {
  const names = new Map<string, string>([["main", "Main Agent"]]);
  const targets = new Set<string>([""]);
  if (spaces) {
    for (const s of spaces) {
      const trimmed = s.trim();
      if (trimmed) targets.add(trimmed);
    }
  }
  for (const space of targets) {
    try {
      const listed = await callMcpToolJson<{ agents?: MCPAgentSummary[] }>(
        call,
        "list_agents",
        space ? { space } : {},
      );
      for (const agent of listed.agents ?? []) {
        if (agent?.id && agent?.name) {
          names.set(agent.id, agent.name);
        }
      }
    } catch {
      // Best-effort name enrichment: never fail status/confirm if list_agents is unavailable.
    }
  }
  return names;
}

async function loadSpaceAliasesBestEffort(call: McpCall): Promise<Map<string, string>> {
  const aliases = new Map<string, string>();
  try {
    const listed = await callMcpToolJson<{ spaces?: SpaceSummary[] }>(call, "list_spaces", {});
    for (const space of listed.spaces ?? []) {
      const kgId = space?.kgId?.trim();
      const alias = space?.alias?.trim();
      if (kgId && alias) {
        aliases.set(kgId, alias);
      }
    }
  } catch {
    // Best-effort alias enrichment: fall back to raw kgId when list_spaces is unavailable.
  }
  return aliases;
}

function formatSpaceLabel(kgId: string | undefined, spaceAliases?: Map<string, string>): string | undefined {
  const trimmed = kgId?.trim();
  if (!trimmed) return undefined;
  const alias = spaceAliases?.get(trimmed);
  if (alias && alias !== trimmed) {
    return `${terminalSafe(alias)} (${terminalSafe(trimmed)})`;
  }
  return terminalSafe(trimmed);
}

function formatAgentLabel(agentId: string | undefined, agentNames?: Map<string, string>): string {
  const id = agentId?.trim() || "main";
  const name = agentNames?.get(id);
  if (name && name !== id) {
    return `${terminalSafe(name)} (${terminalSafe(id)})`;
  }
  return terminalSafe(id);
}

function formatDurationSeconds(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  if (mins === 0) return `${secs}s`;
  return `${mins}m ${secs}s`;
}

function formatAuthorLabel(author: WebhookAuthor | undefined): string {
  if (!author) return "unknown";
  const display = (author.display_name || author.global_name || "").trim();
  const user = (author.username || "").trim();
  let label: string;
  if (display && user && display.toLowerCase() !== user.toLowerCase()) {
    label = `${display} (@${user})`;
  } else if (display) {
    label = display;
  } else if (user) {
    label = `@${user}`;
  } else if (author.id) {
    label = `user:${author.id}`;
  } else {
    label = "unknown";
  }
  return `${terminalSafe(label)}${author.bot ? " [bot]" : ""}`;
}

function renderTable(header: string[], rows: string[][]): string {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const fmtRow = (r: string[]) =>
    r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]))).join("  ");
  return [fmtRow(header), ...rows.map(fmtRow)].join("\n") + "\n";
}

export function formatChallengeText(
  res: StartChallengeResult,
  agent?: ResolvedAgent,
  nowMs = Date.now(),
  spaceAliases?: Map<string, string>,
): string {
  const lines: string[] = [];
  const conn = res.connection;
  const expiresMs = Date.parse(res.expiresAt);
  const remainingSec = Number.isFinite(expiresMs)
    ? Math.max(0, Math.ceil((expiresMs - nowMs) / 1000))
    : Math.max(0, res.ttlSeconds ?? 0);

  const agentMap = new Map<string, string>([["main", "Main Agent"]]);
  if (agent?.name) agentMap.set(agent.id, agent.name);

  lines.push(`Bittensor Subnet Discord challenge started for SN${res.netuid}`);
  lines.push(`  Connection:    ${terminalSafe(conn?.id ?? "")}`);
  lines.push(`  Challenge ID:  ${terminalSafe(res.challengeId)}`);
  lines.push(`  Status:        ${terminalSafe(conn?.status ?? "pending")}`);
  lines.push(`  Ditto Agent:   ${formatAgentLabel(conn?.agentId ?? agent?.id, agentMap)}`);
  const spaceLabel = formatSpaceLabel(conn?.kgId, spaceAliases);
  if (spaceLabel) {
    lines.push(`  Space:         ${spaceLabel}`);
  }
  if (conn?.mentionRoleName) {
    lines.push(`  Mention Role:  @${terminalSafe(conn.mentionRoleName)}`);
  }
  if (conn) {
    lines.push(
      `  Routing:       only_when_mentioned=${conn.onlyWhenMentioned ? "yes" : "no"}, include_threads=${conn.includeThreads === false ? "no" : "yes"}, debounce_ms=${conn.debounceMs ?? 1500}ms`,
    );
  }
  lines.push(`  Expires:       ${terminalSafe(res.expiresAt)} (${formatDurationSeconds(remainingSec)} remaining)`);
  lines.push("");
  lines.push("Finney Remark (submit on-chain before expiry):");
  lines.push(`  ${terminalSafe(res.remark)}`);

  const cmds = res.signingCommands ?? conn?.signingCommands;
  if (cmds) {
    lines.push("");
    lines.push("Signing Commands (SubtensorModule.subnet_owner_remark):");
    if (cmds.ownerColdkeyBtcli) {
      lines.push("");
      lines.push("  1. Direct Owner Coldkey (btcli):");
      for (const l of cmds.ownerColdkeyBtcli.split("\n")) lines.push(`     ${terminalSafe(l)}`);
    }
    if (cmds.ownerProxyNote || cmds.ownerProxyPython || cmds.ownerProxyBtcli) {
      lines.push("");
      lines.push("  2. Owner Proxy (ProxyType::Owner via SubtensorModule.subnet_owner_remark):");
      if (cmds.ownerProxyNote) {
        lines.push(`     Note: ${terminalSafe(cmds.ownerProxyNote)}`);
      }
      if (cmds.ownerProxyBtcli) {
        for (const l of cmds.ownerProxyBtcli.split("\n")) lines.push(`     ${terminalSafe(l)}`);
      }
      if (cmds.ownerProxyPython) {
        lines.push("");
        lines.push("     Python SDK (ProxyType::Owner -> SubtensorModule.subnet_owner_remark):");
        for (const l of cmds.ownerProxyPython.split("\n")) lines.push(`     ${terminalSafe(l)}`);
      }
    }
    if (cmds.hardwareLedgerBtcli || cmds.hardwareExtensionBtcli) {
      lines.push("");
      lines.push("  3. Hardware Wallet / Extension:");
      if (cmds.hardwareLedgerBtcli) lines.push(`     Ledger:    ${terminalSafe(cmds.hardwareLedgerBtcli)}`);
      if (cmds.hardwareExtensionBtcli) lines.push(`     Extension: ${terminalSafe(cmds.hardwareExtensionBtcli)}`);
    }
    if (cmds.pythonSdkDirect) {
      lines.push("");
      lines.push("  4. Direct Owner Coldkey (Python SDK -> SubtensorModule.subnet_owner_remark):");
      for (const l of cmds.pythonSdkDirect.split("\n")) lines.push(`     ${terminalSafe(l)}`);
    }
  }

  lines.push("");
  lines.push("Next step:");
  lines.push(`  heyditto subnet-discord confirm ${res.netuid}`);
  lines.push(`  heyditto subnet-discord confirm ${res.netuid} --wait`);

  return lines.join("\n") + "\n";
}

export function formatConfirmText(
  res: ConfirmResult,
  agentNames?: Map<string, string>,
  spaceAliases?: Map<string, string>,
): string {
  const lines: string[] = [];
  const conn = res.connection;
  const label = conn?.subnetName ? `SN${conn.netuid} (${terminalSafe(conn.subnetName)})` : `SN${conn?.netuid ?? "?"}`;

  if (res.status === "confirmed") {
    lines.push(`Confirmed Bittensor Subnet Discord connection for ${label}`);
  } else {
    lines.push(`Bittensor Subnet Discord confirmation still pending for ${label}`);
  }

  lines.push(`  Status:        ${terminalSafe(res.status)}`);
  if (conn?.id) lines.push(`  Connection:    ${terminalSafe(conn.id)}`);
  lines.push(`  Ditto Agent:   ${formatAgentLabel(conn?.agentId, agentNames)}`);
  const spaceLabel = formatSpaceLabel(conn?.kgId, spaceAliases);
  if (spaceLabel) {
    lines.push(`  Space:         ${spaceLabel}`);
  }

  if (conn?.channelName || conn?.channelId) {
    const chName = conn.channelName ? `#${terminalSafe(conn.channelName)}` : "";
    const chId = conn.channelId ? `(${terminalSafe(conn.channelId)})` : "";
    const guild = conn.guildId ? `  guild ${terminalSafe(conn.guildId)}` : "";
    lines.push(`  Channel:       ${[chName, chId].filter(Boolean).join(" ")}${guild}`);
  }
  if (conn?.mentionRoleName || conn?.mentionRoleId) {
    const roleName = conn.mentionRoleName ? `@${terminalSafe(conn.mentionRoleName)}` : "@Agent";
    const roleId = conn.mentionRoleId ? ` (${terminalSafe(conn.mentionRoleId)})` : "";
    lines.push(`  Mention Role:  ${roleName}${roleId}`);
  }
  if (res.webhookSynced !== undefined) {
    lines.push(`  Webhook Sync:  ${res.webhookSynced ? "synced" : "not synced"}`);
  }
  if (res.webhookTest) {
    const t = res.webhookTest;
    const parts = [t.ok ? "ok" : "failed"];
    if (t.status_code !== undefined) parts.push(`HTTP ${t.status_code}`);
    if (t.latency_ms !== undefined) parts.push(`${Math.round(t.latency_ms)}ms`);
    if (t.event_id) parts.push(`event ${terminalSafe(t.event_id)}`);
    if (t.error) parts.push(`error: ${terminalSafe(t.error)}`);
    lines.push(`  Webhook Test:  ${parts.join(" · ")}`);
  }
  if (res.webhookWarning) {
    lines.push(`  Warning:       ${terminalSafe(res.webhookWarning)}`);
  }
  if (res.status !== "confirmed") {
    if (conn?.challengeExpiresAt) {
      lines.push(`  Expires:       ${terminalSafe(conn.challengeExpiresAt)}`);
    }
    lines.push("");
    lines.push(`Wait for Finney finalization and run: heyditto subnet-discord confirm ${conn?.netuid ?? ""} --wait`.trim());
  }

  return lines.join("\n") + "\n";
}

export function formatConnectionBlock(
  conn: ConnectionView,
  agentNames?: Map<string, string>,
  spaceAliases?: Map<string, string>,
): string {
  const lines: string[] = [];
  const header = conn.subnetName
    ? `SN${conn.netuid} — ${terminalSafe(conn.subnetName)} [${terminalSafe(conn.status)}]`
    : `SN${conn.netuid} [${terminalSafe(conn.status)}]`;
  lines.push(header);
  lines.push(`  Connection:    ${terminalSafe(conn.id)}`);
  lines.push(`  Ditto Agent:   ${formatAgentLabel(conn.agentId, agentNames)}`);
  const spaceLabel = formatSpaceLabel(conn.kgId, spaceAliases);
  if (spaceLabel) {
    lines.push(`  Space:         ${spaceLabel}`);
  }

  if (conn.channelName || conn.channelId) {
    const ch = [
      conn.channelName ? `#${terminalSafe(conn.channelName)}` : "",
      conn.channelId ? `(${terminalSafe(conn.channelId)})` : "",
    ].filter(Boolean).join(" ");
    const guild = conn.guildId ? `  guild ${terminalSafe(conn.guildId)}` : "";
    lines.push(`  Channel:       ${ch}${guild}`);
  }
  if (conn.mentionRoleName || conn.mentionRoleId) {
    const role = conn.mentionRoleName ? `@${terminalSafe(conn.mentionRoleName)}` : "@Agent";
    const id = conn.mentionRoleId ? ` (${terminalSafe(conn.mentionRoleId)})` : "";
    lines.push(`  Mention Role:  ${role}${id}`);
  }
  lines.push(
    `  Routing:       only_when_mentioned=${conn.onlyWhenMentioned ? "yes" : "no"}, include_threads=${conn.includeThreads === false ? "no" : "yes"}, debounce_ms=${conn.debounceMs ?? 1500}ms`,
  );
  if (conn.instructions) {
    const preview = terminalSafe(conn.instructions.replace(/\s+/g, " "), 160);
    const suffix = conn.instructions.length > 160 ? "…" : "";
    lines.push(`  Instructions:  ${preview}${suffix}`);
  }

  const health = conn.webhookHealth;
  if (health) {
    const delivered = health.total_delivered ?? 0;
    const failed = health.total_failed ?? 0;
    const consecutive = health.consecutive_failures ?? 0;
    const pending = health.pending_debounced_messages ?? 0;
    const statusDesc = consecutive > 0 ? `degraded (${consecutive} consecutive failures)` : "healthy";
    lines.push(`  Webhook:       ${statusDesc}`);
    lines.push(`  Deliveries:    delivered=${delivered}, failed=${failed}, consecutive_failures=${consecutive}, pending=${pending}`);
    if (health.last_delivery_at || health.last_status_code != null) {
      const parts = [
        health.last_status_code != null ? `HTTP ${health.last_status_code}` : "",
        health.last_delivery_at ? terminalSafe(health.last_delivery_at) : "",
      ].filter(Boolean);
      lines.push(`  Last Delivery: ${parts.join(" at ")}`);
    }
    if (health.last_error) {
      lines.push(`  Webhook Error: ${terminalSafe(health.last_error)}`);
    }
  } else if (conn.lastWebhookTestOk !== undefined) {
    const at = conn.lastWebhookTestAt ? ` at ${terminalSafe(conn.lastWebhookTestAt)}` : "";
    lines.push(`  Last Test:     ${conn.lastWebhookTestOk ? "ok" : "failed"}${at}`);
  }

  if (conn.lastError) {
    lines.push(`  Last Error:    ${terminalSafe(conn.lastError)}`);
  }
  if (conn.status === "pending" && conn.challengeExpiresAt) {
    lines.push(`  Expires:       ${terminalSafe(conn.challengeExpiresAt)}`);
  }

  return lines.join("\n");
}

export function formatStatusText(
  res: StatusResult,
  agentNames?: Map<string, string>,
  spaceAliases?: Map<string, string>,
): string {
  const conns = res.connection ? [res.connection] : (res.connections ?? []);
  if (conns.length === 0) {
    return "No Bittensor Subnet Discord connections configured. Run `heyditto subnet-discord connect <netuid>` to connect a subnet.\n";
  }
  return conns.map((c) => formatConnectionBlock(c, agentNames, spaceAliases)).join("\n\n") + "\n";
}

export function formatChannelsText(res: ListChannelsResult): string {
  const channels = res.channels ?? [];
  if (channels.length === 0) {
    return "No readable Bittensor Discord channels found.\n";
  }
  const rows = channels.map((c) => {
    const id = terminalSafe(c.id || c.channel_id || "");
    const name = c.name ? `#${terminalSafe(c.name)}` : "";
    const netuid = c.netuid !== undefined && c.netuid !== null ? `SN${c.netuid}` : "";
    const topic = c.topic ? terminalSafe(c.topic.replace(/\s+/g, " "), 80) : "";
    return [id, name, netuid, topic];
  });
  return `${renderTable(["ID", "NAME", "NETUID", "TOPIC"], rows)}${channels.length} channel(s)\n`;
}

export function formatReadText(res: ReadMessagesResult): string {
  const lines: string[] = [];
  const headerParts: string[] = [];
  if (res.netuid !== undefined && res.netuid !== null) headerParts.push(`SN${res.netuid}`);
  if (res.channelId) headerParts.push(`channel ${terminalSafe(res.channelId)}`);
  const messages = res.messages ?? [];
  lines.push(`${headerParts.length ? headerParts.join(" · ") : "Bittensor Discord"} (${messages.length} message(s))`);

  if (messages.length === 0) {
    lines.push("  No messages found.");
  } else {
    for (const msg of messages) {
      const meta: string[] = [];
      if (msg.timestamp) meta.push(terminalSafe(msg.timestamp));
      meta.push(formatAuthorLabel(msg.author));
      meta.push(`[${terminalSafe(msg.id)}]`);
      if (msg.reply_to) meta.push(`reply:${terminalSafe(msg.reply_to)}`);
      if (msg.thread_id) meta.push(`thread:${terminalSafe(msg.thread_id)}`);
      if (msg.mentioned_subnet) meta.push("@mentioned");
      lines.push("");
      lines.push(meta.join(" "));
      if (msg.content) {
        for (const contentLine of terminalSafe(msg.content).split("\n")) {
          lines.push(`  ${contentLine}`);
        }
      }
      if (msg.attachments && msg.attachments.length > 0) {
        const names = msg.attachments.map((a) => terminalSafe(a.filename || a.url || a.id || "attachment")).join(", ");
        lines.push(`  Attachments: ${names}`);
      }
    }
  }

  if (res.threads && res.threads.length > 0) {
    lines.push("");
    lines.push(`Active Threads (${res.threads.length}):`);
    for (const th of res.threads) {
      const details = [
        th.message_count !== undefined ? `${th.message_count} msg(s)` : "",
        th.archived ? "archived" : "",
      ].filter(Boolean).join(", ");
      lines.push(`  ${terminalSafe(th.id)}  ${terminalSafe(th.name)}${details ? ` (${details})` : ""}`);
    }
  }

  return lines.join("\n") + "\n";
}

export function formatPostText(res: PostMessageResult, idempotencyKey: string): string {
  const lines: string[] = [];
  const ids = res.messageIds ?? [];
  const chunks = res.chunksPosted ?? ids.length;
  lines.push(`Posted to SN${res.netuid} (${chunks} chunk(s))`);
  if (ids.length > 0) {
    lines.push(`  Message IDs:     ${ids.map((id) => terminalSafe(id)).join(", ")}`);
  }
  lines.push(`  Idempotency Key: ${terminalSafe(idempotencyKey)}`);
  const notes = res.sanitizeNotes;
  if (notes) {
    const applied: string[] = [];
    if (notes.NeutralizedEveryoneHere) applied.push(`neutralized ${notes.NeutralizedEveryoneHere} @everyone/@here`);
    if (notes.NeutralizedRoleMentions) applied.push(`neutralized ${notes.NeutralizedRoleMentions} role mention(s)`);
    if (notes.TrimmedUserMentions) applied.push(`trimmed ${notes.TrimmedUserMentions} excess user mention(s)`);
    if (applied.length > 0) {
      lines.push(`  Guardrails:      ${applied.join("; ")}`);
    }
  }
  return lines.join("\n") + "\n";
}

export function formatThreadText(thread: GatewayThread, netuid: number): string {
  const lines = [
    `Created Discord thread in SN${netuid}`,
    `  ID:      ${terminalSafe(thread.id)}`,
    `  Name:    ${terminalSafe(thread.name)}`,
  ];
  if (thread.parent_id) lines.push(`  Parent:  ${terminalSafe(thread.parent_id)}`);
  if (thread.auto_archive_duration) lines.push(`  Archive: ${thread.auto_archive_duration} min`);
  return lines.join("\n") + "\n";
}

export function formatDisconnectText(res: DisconnectResult, label: string): string {
  const lines = [
    res.disconnected
      ? `Disconnected Bittensor Subnet Discord (${label})`
      : `Bittensor Subnet Discord disconnect incomplete (${label})`,
    `  Webhook Deleted: ${res.webhookDeleted ? "yes" : "no"}`,
    `  Token Revoked:   ${res.tokenRevoked ? "yes" : "no"}`,
  ];
  if (res.warning) {
    lines.push(`  Warning:         ${terminalSafe(res.warning)}`);
  }
  return lines.join("\n") + "\n";
}

function parseRetryAfterMs(message: string): number | undefined {
  const match = /retry after\s+(\d+(?:\.\d+)?)\s*s/i.exec(message);
  if (!match) return undefined;
  const secs = Number(match[1]);
  return Number.isFinite(secs) && secs > 0 ? Math.ceil(secs * 1000) : undefined;
}

function isFatalConfirmError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("expired") ||
    lower.includes("already used") ||
    lower.includes("consumed") ||
    lower.includes("not found") ||
    lower.includes("unauthorized") ||
    lower.includes("permission denied") ||
    lower.includes("423") ||
    lower.includes("locked")
  );
}

async function pollConfirmUntilDone(
  call: McpCall,
  confirmArgs: { netuid?: number; connection_id?: string },
  opts: {
    timeoutSeconds: number;
    expiresAtIso?: string;
    deps: ResolvedDeps;
    alreadyCheckedFirst?: ConfirmResult;
    waitBeforeFirstPoll?: boolean;
  },
): Promise<ConfirmResult> {
  const { deps } = opts;
  const deadlineMs = deps.now() + opts.timeoutSeconds * 1000;
  let expiresAtMs = opts.expiresAtIso ? Date.parse(opts.expiresAtIso) : Number.NaN;
  let attempt = 0;

  if (opts.alreadyCheckedFirst) {
    if (opts.alreadyCheckedFirst.status === "confirmed") return opts.alreadyCheckedFirst;
    if (opts.alreadyCheckedFirst.connection?.challengeExpiresAt && !Number.isFinite(expiresAtMs)) {
      expiresAtMs = Date.parse(opts.alreadyCheckedFirst.connection.challengeExpiresAt);
    }
    attempt = 1;
  }

  while (true) {
    const nowMs = deps.now();
    if (Number.isFinite(expiresAtMs) && nowMs >= expiresAtMs) {
      throw new Error(
        "the verification challenge expired before confirmation; run `heyditto subnet-discord connect <netuid>` to start a fresh challenge",
      );
    }
    if (nowMs >= deadlineMs) {
      const target = confirmArgs.netuid !== undefined ? ` ${confirmArgs.netuid}` : "";
      throw new Error(
        `timed out after ${opts.timeoutSeconds}s waiting for Finney confirmation; keep checking with \`heyditto subnet-discord confirm${target} --wait\``,
      );
    }

    if (attempt > 0 || opts.waitBeforeFirstPoll) {
      const remainingToDeadline = deadlineMs - nowMs;
      const waitMs = Math.min(MIN_POLL_INTERVAL_MS, Math.max(0, remainingToDeadline));
      if (waitMs > 0) await deps.sleep(waitMs);
      const afterSleepMs = deps.now();
      if (Number.isFinite(expiresAtMs) && afterSleepMs >= expiresAtMs) {
        throw new Error(
          "the verification challenge expired before confirmation; run `heyditto subnet-discord connect <netuid>` to start a fresh challenge",
        );
      }
      if (afterSleepMs >= deadlineMs) {
        const target = confirmArgs.netuid !== undefined ? ` ${confirmArgs.netuid}` : "";
        throw new Error(
          `timed out after ${opts.timeoutSeconds}s waiting for Finney confirmation; keep checking with \`heyditto subnet-discord confirm${target} --wait\``,
        );
      }
    }

    attempt++;
    try {
      const res = await callMcpToolJson<ConfirmResult>(call, "subnet_discord_confirm", confirmArgs);
      if (res.status === "confirmed") {
        return res;
      }
      if (res.connection?.challengeExpiresAt && !Number.isFinite(expiresAtMs)) {
        expiresAtMs = Date.parse(res.connection.challengeExpiresAt);
      }
      deps.stderr(`Waiting for Finney remark finalization (poll #${attempt}, status: ${terminalSafe(res.status)})...\n`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const retryMs = parseRetryAfterMs(msg);
      if (retryMs !== undefined && !isFatalConfirmError(msg)) {
        const waitMs = Math.max(MIN_POLL_INTERVAL_MS, retryMs);
        deps.stderr(`Gateway rate-limited confirm check; backing off ${Math.ceil(waitMs / 1000)}s...\n`);
        const remaining = deadlineMs - deps.now();
        if (remaining <= 0) {
          throw new Error(`timed out after ${opts.timeoutSeconds}s waiting for Finney confirmation`);
        }
        await deps.sleep(Math.min(waitMs, remaining));
        continue;
      }
      throw err;
    }
  }
}

interface ConnectOptions {
  agent?: string;
  space?: string;
  kg?: string;
  mentionRole?: string;
  onlyWhenMentioned?: boolean;
  allMessages?: boolean;
  includeThreads?: boolean;
  debounceMs?: string;
  instructions?: string;
  instructionsFile?: string;
  wait?: boolean;
  timeout?: string;
  output?: string;
}

interface ConfirmOptions {
  connection?: string;
  wait?: boolean;
  timeout?: string;
  output?: string;
}

interface StatusOptions {
  connection?: string;
  output?: string;
}

interface ConfigureOptions {
  connection?: string;
  agent?: string;
  space?: string;
  kg?: string;
  mentionRole?: string;
  onlyWhenMentioned?: boolean;
  allMessages?: boolean;
  includeThreads?: boolean;
  debounceMs?: string;
  instructions?: string;
  instructionsFile?: string;
  output?: string;
}

interface ChannelsOptions {
  output?: string;
}

interface ReadOptions {
  channel?: string;
  thread?: string;
  limit?: string;
  before?: string;
  after?: string;
  includeThreads?: boolean;
  output?: string;
}

interface PostOptions {
  replyTo?: string;
  thread?: string;
  idempotencyKey?: string;
  stdin?: boolean;
  file?: string;
  output?: string;
}

interface ThreadOptions {
  messageId?: string;
  autoArchive?: string;
  output?: string;
}

interface DisconnectOptions {
  connection?: string;
  keepMentionRole?: boolean;
  yes?: boolean;
  output?: string;
}

export function registerSubnetDiscordCommands(
  program: Command,
  addExamples: (c: Command, ex: string) => Command,
  withMcp: WithMcp,
  depsOverrides?: SubnetDiscordDeps,
): void {
  const deps = defaultDeps(depsOverrides);

  const group = program
    .command("subnet-discord")
    .description("connect and manage Bittensor Subnet Discord Gateway channels and bound Ditto agents")
    .summary("manage Bittensor Subnet Discord Gateway connections")
    .showHelpAfterError()
    .addHelpText(
      "after",
      `
All 9 Bittensor Subnet Discord Gateway tools are also available directly via
Ditto's native MCP server (\`https://api.heyditto.ai/mcp\`, see \`heyditto config\`):
  ${SUBNET_DISCORD_MCP_TOOLS.join(", ")}`,
    );

  // 1. connect <netuid>
  addExamples(
    group
      .command("connect")
      .description("start a 15-minute Finney owner-remark challenge to connect a subnet Discord channel")
      .argument("<netuid>", "Bittensor subnet netuid (0-65535, e.g. 118)")
      .option("--agent <id-or-name>", "Ditto agent id or name to route inbound messages to (default: main)")
      .option("--space <alias>", "Space alias (e.g. omniaura/ditto/subnet, or main for personal space)")
      .option("--kg <kgId>", "raw Space kgId (e.g. app_..., or main for personal space)")
      .option("--mention-role <name>", "display name for the auto-created Discord @mention role (e.g. 'SN118 Agent')")
      .option("--only-when-mentioned", "deliver webhook events only when someone mentions the subnet role or replies")
      .option("--all-messages", "deliver all channel messages (only_when_mentioned=false)")
      .option("--include-threads", "include messages posted in threads under the subnet channel")
      .option("--no-include-threads", "exclude messages posted in threads under the subnet channel")
      .option("--debounce-ms <ms>", `message batching window in ms (0-${MAX_DEBOUNCE_MS}, default 1500)`)
      .option("--instructions <text>", "standing instructions for how the bound Ditto agent responds")
      .option("--instructions-file <path>", "read standing instructions from a UTF-8 file")
      .option("--wait", "after printing the remark and signing commands, poll confirm every 4s until confirmed")
      .option("--timeout <seconds>", `max seconds to wait with --wait (default: challenge TTL or ${DEFAULT_WAIT_TIMEOUT_SECONDS})`)
      .addOption(outputModeOption())
      .action(async (netuidArg: string, options: ConnectOptions) => {
        const format = parseOutputMode(options.output);
        const netuid = parseNetuid(netuidArg);
        const spaceFlags = validateSpaceFlagPair(options);
        const onlyWhenMentioned = parseMentionMode(options);
        const debounceMs = parseBoundedInt(options.debounceMs, "--debounce-ms", 0, MAX_DEBOUNCE_MS);
        const timeoutSeconds = parseBoundedInt(options.timeout, "--timeout", 1, MAX_WAIT_TIMEOUT_SECONDS);
        const mentionRoleName = parseNonEmptyFlag(options.mentionRole, "--mention-role");
        const instructions = await resolveInstructionsOption(options);

        await withMcp(async (call) => {
          const resolvedSpace = await resolveSpaceKgId(call, spaceFlags);
          const resolvedAgent = options.agent !== undefined
            ? await resolveAgentReference(call, options.agent, resolvedSpace?.agentSpace)
            : undefined;

          const res = await callMcpToolJson<StartChallengeResult>(call, "subnet_discord_connect", {
            netuid,
            agent_id: resolvedAgent?.id,
            kg_id: resolvedSpace?.kgId,
            mention_role_name: mentionRoleName,
            only_when_mentioned: onlyWhenMentioned,
            include_threads: options.includeThreads,
            debounce_ms: debounceMs,
            instructions,
          });

          const spaceAliases = new Map<string, string>();
          if (resolvedSpace?.kgId && resolvedSpace.alias) {
            spaceAliases.set(resolvedSpace.kgId, resolvedSpace.alias);
          }

          if (!options.wait) {
            if (format === "json") {
              deps.stdout(`${terminalSafeJSON(res)}\n`);
            } else {
              deps.stdout(formatChallengeText(res, resolvedAgent, deps.now(), spaceAliases));
            }
            return;
          }

          if (format === "json") {
            deps.stderr(`SN${res.netuid} Finney remark: ${terminalSafe(res.remark)} (expires ${terminalSafe(res.expiresAt)})\n`);
            deps.stderr("Waiting for on-chain confirmation...\n");
          } else {
            deps.stdout(formatChallengeText(res, resolvedAgent, deps.now(), spaceAliases));
            deps.stderr("\nPolling gateway every 4s for Finney finalization...\n");
          }

          const effectiveTimeout = timeoutSeconds ?? Math.max(1, Math.min(MAX_WAIT_TIMEOUT_SECONDS, res.ttlSeconds || DEFAULT_WAIT_TIMEOUT_SECONDS));
          const confirmation = await pollConfirmUntilDone(
            call,
            { netuid: res.netuid, connection_id: res.connection?.id },
            { timeoutSeconds: effectiveTimeout, expiresAtIso: res.expiresAt, deps, waitBeforeFirstPoll: true },
          );

          if (format === "json") {
            deps.stdout(`${terminalSafeJSON({ challenge: res, confirmation })}\n`);
          } else {
            const spaces = [resolvedSpace?.agentSpace, confirmation.connection?.kgId].filter((s): s is string => Boolean(s));
            const agentNames = await loadAgentNamesBestEffort(call, spaces);
            if (resolvedAgent?.name) agentNames.set(resolvedAgent.id, resolvedAgent.name);
            const confirmAliases = confirmation.connection?.kgId && !spaceAliases.has(confirmation.connection.kgId)
              ? await loadSpaceAliasesBestEffort(call)
              : spaceAliases;
            deps.stdout(`\n${formatConfirmText(confirmation, agentNames, confirmAliases)}`);
          }
        });
      }),
    `  heyditto subnet-discord connect 118 --agent "SN118 Bot" --mention-role "SN118 Agent"
  heyditto subnet-discord connect 118 --space omniaura/ditto/subnet --agent subnet --only-when-mentioned
  heyditto subnet-discord connect 118 --agent main --only-when-mentioned --instructions-file ./sn118-prompt.md --wait`,
  );

  // 2. confirm [netuid]
  addExamples(
    group
      .command("confirm")
      .description("confirm a pending Finney remark challenge, register Ditto's signed webhook, and run a test ping")
      .argument("[netuid]", "optional Bittensor subnet netuid (0-65535)")
      .option("--connection <id>", "connection id (optional if netuid is given or only one connection exists)")
      .option("--wait", "poll every 4s until confirmed, expired, or timed out")
      .option("--no-wait", "perform a single check without polling (default)")
      .option("--timeout <seconds>", `max seconds to wait with --wait (default ${DEFAULT_WAIT_TIMEOUT_SECONDS})`)
      .addOption(outputModeOption())
      .action(async (netuidArg: string | undefined, options: ConfirmOptions) => {
        const format = parseOutputMode(options.output);
        const netuid = parseOptionalNetuid(netuidArg);
        const connectionId = parseNonEmptyFlag(options.connection, "--connection");
        const timeoutSeconds = parseBoundedInt(options.timeout, "--timeout", 1, MAX_WAIT_TIMEOUT_SECONDS) ?? DEFAULT_WAIT_TIMEOUT_SECONDS;

        await withMcp(async (call) => {
          const args = { netuid, connection_id: connectionId };
          let res = await callMcpToolJson<ConfirmResult>(call, "subnet_discord_confirm", args);

          if (options.wait && res.status !== "confirmed") {
            deps.stderr(`Status is "${terminalSafe(res.status)}"; polling every 4s for Finney finalization...\n`);
            res = await pollConfirmUntilDone(call, args, {
              timeoutSeconds,
              expiresAtIso: res.connection?.challengeExpiresAt,
              deps,
              alreadyCheckedFirst: res,
            });
          }

          if (format === "json") {
            deps.stdout(`${terminalSafeJSON(res)}\n`);
          } else {
            const kgId = res.connection?.kgId?.trim();
            const spaceAliases = kgId ? await loadSpaceAliasesBestEffort(call) : undefined;
            const agentNames = await loadAgentNamesBestEffort(call, kgId ? [spaceAliases?.get(kgId) ?? kgId] : undefined);
            deps.stdout(formatConfirmText(res, agentNames, spaceAliases));
          }
        });
      }),
    `  heyditto subnet-discord confirm 118
  heyditto subnet-discord confirm 118 --wait --timeout 600`,
  );

  // 3. status [netuid]
  addExamples(
    group
      .command("status")
      .description("show connected Bittensor subnets, bound Ditto agents, routing settings, and live webhook health")
      .argument("[netuid]", "optional Bittensor subnet netuid (0-65535)")
      .option("--connection <id>", "filter by connection id")
      .addOption(outputModeOption())
      .action(async (netuidArg: string | undefined, options: StatusOptions) => {
        const format = parseOutputMode(options.output);
        const netuid = parseOptionalNetuid(netuidArg);
        const connectionId = parseNonEmptyFlag(options.connection, "--connection");

        await withMcp(async (call) => {
          const res = await callMcpToolJson<StatusResult>(call, "subnet_discord_status", {
            netuid,
            connection_id: connectionId,
          });
          if (format === "json") {
            deps.stdout(`${terminalSafeJSON(res)}\n`);
          } else {
            const conns = res.connection ? [res.connection] : (res.connections ?? []);
            const kgIds = conns.map((c) => c.kgId?.trim()).filter((k): k is string => Boolean(k));
            const spaceAliases = kgIds.length > 0 ? await loadSpaceAliasesBestEffort(call) : undefined;
            const agentSpaces = kgIds.map((k) => spaceAliases?.get(k) ?? k);
            const agentNames = await loadAgentNamesBestEffort(call, agentSpaces);
            deps.stdout(formatStatusText(res, agentNames, spaceAliases));
          }
        });
      }),
    `  heyditto subnet-discord status
  heyditto subnet-discord status 118 --output json`,
  );

  // 4. configure [netuid] (alias: bind)
  addExamples(
    group
      .command("configure")
      .alias("bind")
      .description("bind or switch the Ditto agent, Space, standing instructions, or webhook routing settings")
      .argument("[netuid]", "optional Bittensor subnet netuid (0-65535)")
      .option("--connection <id>", "connection id")
      .option("--agent <id-or-name>", "Ditto agent id or name to bind")
      .option("--space <alias>", "Space alias (e.g. omniaura/ditto/subnet, or main for personal space)")
      .option("--kg <kgId>", "raw Space kgId (e.g. app_..., or main for personal space)")
      .option("--mention-role <name>", "display name for the Discord @mention role")
      .option("--only-when-mentioned", "deliver webhook events only when mentioned or replied to")
      .option("--all-messages", "deliver all channel messages (only_when_mentioned=false)")
      .option("--include-threads", "include messages posted in threads")
      .option("--no-include-threads", "exclude messages posted in threads")
      .option("--debounce-ms <ms>", `message batching window in ms (0-${MAX_DEBOUNCE_MS})`)
      .option("--instructions <text>", "standing instructions for the bound Ditto agent")
      .option("--instructions-file <path>", "read standing instructions from a UTF-8 file")
      .addOption(outputModeOption())
      .action(async (netuidArg: string | undefined, options: ConfigureOptions) => {
        const format = parseOutputMode(options.output);
        const netuid = parseOptionalNetuid(netuidArg);
        const connectionId = parseNonEmptyFlag(options.connection, "--connection");
        const spaceFlags = validateSpaceFlagPair(options);
        const onlyWhenMentioned = parseMentionMode(options);
        const debounceMs = parseBoundedInt(options.debounceMs, "--debounce-ms", 0, MAX_DEBOUNCE_MS);
        const mentionRoleName = parseNonEmptyFlag(options.mentionRole, "--mention-role");
        const instructions = await resolveInstructionsOption(options);

        const hasUpdate =
          options.agent !== undefined ||
          spaceFlags.space !== undefined ||
          spaceFlags.kg !== undefined ||
          mentionRoleName !== undefined ||
          onlyWhenMentioned !== undefined ||
          options.includeThreads !== undefined ||
          debounceMs !== undefined ||
          instructions !== undefined;
        if (!hasUpdate) {
          throw new Error(
            "provide at least one setting to update (--agent, --space/--kg, --mention-role, --only-when-mentioned/--all-messages, --include-threads/--no-include-threads, --debounce-ms, --instructions, or --instructions-file)",
          );
        }

        await withMcp(async (call) => {
          const resolvedSpace = await resolveSpaceKgId(call, spaceFlags);
          const resolvedAgent = options.agent !== undefined
            ? await resolveAgentReference(call, options.agent, resolvedSpace?.agentSpace)
            : undefined;

          const res = await callMcpToolJson<ConfigureWebhookResult>(call, "subnet_discord_configure_webhook", {
            netuid,
            connection_id: connectionId,
            agent_id: resolvedAgent?.id,
            kg_id: resolvedSpace?.kgId,
            mention_role_name: mentionRoleName,
            only_when_mentioned: onlyWhenMentioned,
            include_threads: options.includeThreads,
            debounce_ms: debounceMs,
            instructions,
          });

          if (format === "json") {
            deps.stdout(`${terminalSafeJSON(res)}\n`);
          } else {
            const spaceAliases = new Map<string, string>();
            if (resolvedSpace?.kgId && resolvedSpace.alias) {
              spaceAliases.set(resolvedSpace.kgId, resolvedSpace.alias);
            }
            const connKg = res.connection?.kgId?.trim();
            if (connKg && !spaceAliases.has(connKg)) {
              for (const [k, v] of await loadSpaceAliasesBestEffort(call)) {
                spaceAliases.set(k, v);
              }
            }
            const agentSpaces = [resolvedSpace?.agentSpace, connKg ? (spaceAliases.get(connKg) ?? connKg) : undefined]
              .filter((s): s is string => Boolean(s));
            const agentNames = await loadAgentNamesBestEffort(call, agentSpaces);
            if (resolvedAgent?.name) agentNames.set(resolvedAgent.id, resolvedAgent.name);
            deps.stdout(`Updated Bittensor Subnet Discord configuration:\n${formatConnectionBlock(res.connection, agentNames, spaceAliases)}\n`);
          }
        });
      }),
    `  heyditto subnet-discord bind 118 --agent "SN118 Bot"
  heyditto subnet-discord bind 118 --space omniaura/ditto/subnet --agent subnet
  heyditto subnet-discord bind 118 --space main
  heyditto subnet-discord configure 118 --only-when-mentioned --debounce-ms 2000 --instructions-file ./instructions.md`,
  );

  // 5. channels [netuid]
  addExamples(
    group
      .command("channels")
      .description("list readable Bittensor Discord channels (#owners and all public subnet channels)")
      .argument("[netuid]", "optional Bittensor subnet netuid whose token to authenticate with")
      .addOption(outputModeOption())
      .action(async (netuidArg: string | undefined, options: ChannelsOptions) => {
        const format = parseOutputMode(options.output);
        const netuid = parseOptionalNetuid(netuidArg);

        await withMcp(async (call) => {
          const res = await callMcpToolJson<ListChannelsResult>(call, "subnet_discord_list_channels", { netuid });
          if (format === "json") {
            deps.stdout(`${terminalSafeJSON(res)}\n`);
          } else {
            deps.stdout(formatChannelsText(res));
          }
        });
      }),
    `  heyditto subnet-discord channels
  heyditto subnet-discord channels 118 --output json`,
  );

  // 6. read [netuid]
  addExamples(
    group
      .command("read")
      .description("read recent messages and threads from your subnet channel or any readable channel by --channel")
      .argument("[netuid]", "optional Bittensor subnet netuid (0-65535)")
      .option("--channel <id>", "Discord channel snowflake id (from `heyditto subnet-discord channels`, e.g. #owners)")
      .option("--thread <id>", "Discord thread snowflake id")
      .option("--limit <n>", "number of messages to fetch (1-100, default 25)")
      .option("--before <id>", "message snowflake cursor for older messages")
      .option("--after <id>", "message snowflake cursor for newer messages")
      .option("--include-threads", "also list active threads in the channel")
      .addOption(outputModeOption())
      .action(async (netuidArg: string | undefined, options: ReadOptions) => {
        const format = parseOutputMode(options.output);
        const netuid = parseOptionalNetuid(netuidArg);
        const limit = parseBoundedInt(options.limit, "--limit", 1, 100);
        const channelId = parseNonEmptyFlag(options.channel, "--channel");
        const threadId = parseNonEmptyFlag(options.thread, "--thread");
        const before = parseNonEmptyFlag(options.before, "--before");
        const after = parseNonEmptyFlag(options.after, "--after");

        await withMcp(async (call) => {
          const res = await callMcpToolJson<ReadMessagesResult>(call, "subnet_discord_read", {
            netuid,
            channel_id: channelId,
            thread_id: threadId,
            limit,
            before,
            after,
            include_threads: options.includeThreads ? true : undefined,
          });
          if (format === "json") {
            deps.stdout(`${terminalSafeJSON(res)}\n`);
          } else {
            deps.stdout(formatReadText(res));
          }
        });
      }),
    `  heyditto subnet-discord read 118 --limit 20 --include-threads
  heyditto subnet-discord read --channel 123456789012345678 --limit 50 --output json`,
  );

  // 7. post [netuid] [content...]
  addExamples(
    group
      .command("post")
      .description("post a message or reply into your subnet Discord channel or thread (auto-chunked with idempotency key)")
      .argument("[netuid-or-content...]", "optional netuid followed by message text (or omit text with --stdin / --file)")
      .option("--reply-to <id>", "Discord message snowflake id to quote-reply to")
      .option("--thread <id>", "Discord thread snowflake id to post inside")
      .option("--idempotency-key <key>", `unique idempotency key (<= ${MAX_IDEMPOTENCY_KEY_LEN} chars; auto-generated UUID if omitted)`)
      .option("--stdin", "read message content from stdin")
      .option("--file <path>", "read message content from a UTF-8 file")
      .addOption(outputModeOption())
      .action(async (positionals: string[], options: PostOptions) => {
        const format = parseOutputMode(options.output);
        const { netuid, positionalContent } = parsePostArgs(positionals, options);
        const replyTo = parseNonEmptyFlag(options.replyTo, "--reply-to");
        const threadId = parseNonEmptyFlag(options.thread, "--thread");

        let idempotencyKey = options.idempotencyKey !== undefined
          ? parseNonEmptyFlag(options.idempotencyKey, "--idempotency-key")!
          : `cli-${deps.randomUUID()}`;
        if (idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LEN) {
          throw new Error(`--idempotency-key must be at most ${MAX_IDEMPOTENCY_KEY_LEN} characters`);
        }

        let content: string;
        if (options.stdin) {
          content = await deps.readStdin();
        } else if (options.file !== undefined) {
          const filePath = parseNonEmptyFlag(options.file, "--file")!;
          content = await readUtf8File(filePath, "--file");
        } else {
          content = positionalContent ?? "";
        }
        if (!content.trim()) {
          throw new Error("message content cannot be empty");
        }

        await withMcp(async (call) => {
          try {
            const res = await callMcpToolJson<PostMessageResult>(call, "subnet_discord_post", {
              netuid,
              content,
              reply_to: replyTo,
              thread_id: threadId,
              idempotency_key: idempotencyKey,
            });
            if (format === "json") {
              deps.stdout(`${terminalSafeJSON({ ...res, idempotencyKey })}\n`);
            } else {
              deps.stdout(formatPostText(res, idempotencyKey));
            }
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            throw new Error(
              `${detail}\nIdempotency key: ${idempotencyKey} (re-run with --idempotency-key ${idempotencyKey} to retry safely without duplicate posts)`,
            );
          }
        });
      }),
    `  heyditto subnet-discord post 118 "Validator upgrade v2.4 is live!"
  heyditto subnet-discord post 118 --reply-to 1499448472246419608 --file ./announcement.md
  cat release-notes.md | heyditto subnet-discord post 118 --stdin`,
  );

  // 8. thread <netuid> <name>
  addExamples(
    group
      .command("thread")
      .description("create a Discord thread in your connected subnet channel")
      .argument("<netuid>", "Bittensor subnet netuid (0-65535)")
      .argument("<name>", `thread title (1-${MAX_THREAD_NAME_LEN} characters)`)
      .option("--message-id <id>", "optional Discord message snowflake id to branch the thread from")
      .option("--auto-archive <minutes>", `minutes before inactivity auto-archives (${AUTO_ARCHIVE_MINUTES.join("|")})`)
      .addOption(outputModeOption())
      .action(async (netuidArg: string, nameArg: string, options: ThreadOptions) => {
        const format = parseOutputMode(options.output);
        const netuid = parseNetuid(netuidArg);
        const name = nameArg.trim();
        if (!name || name.length > MAX_THREAD_NAME_LEN) {
          throw new Error(`thread name must be between 1 and ${MAX_THREAD_NAME_LEN} characters`);
        }
        const messageId = parseNonEmptyFlag(options.messageId, "--message-id");
        const autoArchiveDuration = parseAutoArchive(options.autoArchive);

        await withMcp(async (call) => {
          const res = await callMcpToolJson<GatewayThread>(call, "subnet_discord_create_thread", {
            netuid,
            name,
            message_id: messageId,
            auto_archive_duration: autoArchiveDuration,
          });
          if (format === "json") {
            deps.stdout(`${terminalSafeJSON(res)}\n`);
          } else {
            deps.stdout(formatThreadText(res, netuid));
          }
        });
      }),
    `  heyditto subnet-discord thread 118 "SN118 v2.4 Upgrade Q&A" --auto-archive 1440
  heyditto subnet-discord thread 118 "Issue Triage" --message-id 1499448472246419608`,
  );

  // 9. disconnect [netuid]
  addExamples(
    group
      .command("disconnect")
      .description("delete the gateway webhook, revoke the bearer token, and disconnect a subnet Discord channel")
      .argument("[netuid]", "optional Bittensor subnet netuid (0-65535)")
      .option("--connection <id>", "connection id")
      .option("--keep-mention-role", "keep the auto-created Discord @mention role instead of deleting it")
      .option("--yes", "skip interactive confirmation prompt")
      .addOption(outputModeOption())
      .action(async (netuidArg: string | undefined, options: DisconnectOptions) => {
        const format = parseOutputMode(options.output);
        const netuid = parseOptionalNetuid(netuidArg);
        const connectionId = parseNonEmptyFlag(options.connection, "--connection");
        const label = netuid !== undefined
          ? `SN${netuid}`
          : connectionId
            ? `connection ${connectionId}`
            : "active subnet connection";

        if (!options.yes && deps.isInteractive()) {
          const ok = await deps.confirmPrompt(
            `Disconnect Bittensor Subnet Discord (${label})? This deletes the webhook and revokes the gateway token. [y/N] `,
          );
          if (!ok) {
            throw new Error("disconnect aborted");
          }
        }

        await withMcp(async (call) => {
          const res = await callMcpToolJson<DisconnectResult>(call, "subnet_discord_disconnect", {
            netuid,
            connection_id: connectionId,
            delete_mention_role: !options.keepMentionRole,
          });
          if (format === "json") {
            deps.stdout(`${terminalSafeJSON(res)}\n`);
          } else {
            deps.stdout(formatDisconnectText(res, label));
          }
          if (!res.disconnected) {
            deps.setExitCode(1);
          }
        });
      }),
    `  heyditto subnet-discord disconnect 118 --yes
  heyditto subnet-discord disconnect 118 --keep-mention-role`,
  );
}
