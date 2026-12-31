import os from "node:os";
import { clientHeaders, packageName, packageVersion, resolveApiKey } from "./config.js";
import { planLimitSuffix } from "./plan-limit.js";

/** Minimal authenticated REST client for the Ditto management API. */

export class ApiError extends Error {
  status: number;
  body: string;
  constructor(message: string, status: number, body: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

export function apiBase(): string {
  return (process.env.DITTO_API_BASE || "https://api.heyditto.ai").replace(/\/+$/, "");
}

function userAgent(): string {
  return `${packageName}/${packageVersion}`;
}

/** Response header Ditto sets when this CLI version should be upgraded. */
export const UPGRADE_HEADER = "X-Heyditto-Upgrade";

let upgradeNoticeShown = false;

/**
 * Prints Ditto's upgrade notice once per process, on stderr so JSON output
 * stays parseable. The notice never blocks the command. Only printable ASCII
 * is kept and the text is capped, since it comes from a response header.
 */
export function noteUpgradeNotice(response: { headers: { get(name: string): string | null } }, write: (text: string) => void = (t) => process.stderr.write(t)): void {
  if (upgradeNoticeShown) return;
  const notice = (response.headers.get(UPGRADE_HEADER) ?? "").replace(/[^\x20-\x7e]/g, "").trim().slice(0, 300);
  if (!notice) return;
  upgradeNoticeShown = true;
  write(`warning: ${notice}\n`);
}

/** Shared "not logged in" message: browser login first, then the alternatives. */
export const NO_KEY_MESSAGE =
  "no Ditto API key configured.\n\n" +
  "  Run: heyditto login                 (opens your browser)\n" +
  "  Or:  heyditto login <key>           (save an existing key)\n" +
  "  Or:  heyditto init --json           (create a claimable agent account, no browser)\n" +
  "  Or:  heyditto login --hotkey <wallet>/<hotkey>   (a Bittensor hotkey; search, fetch, chat, claude and codex)\n";

async function requireKey(): Promise<string> {
  const { key } = await resolveApiKey();
  if (!key) throw new Error(NO_KEY_MESSAGE);
  return key;
}

async function throwApiError(method: string, path: string, response: Response): Promise<never> {
  const text = await response.text().catch(() => "");
  let detail = text;
  let explained = false;
  try {
    const parsed = JSON.parse(text) as { message?: unknown; error?: unknown; code?: unknown };
    // Only string fields are prose; a malformed body (an object or number in
    // `error`) must not crash error reporting and hide the HTTP status.
    const nested = parsed.error && typeof parsed.error === "object" ? (parsed.error as { message?: unknown }).message : undefined;
    const prose = [parsed.message, parsed.error, nested].find((v): v is string => typeof v === "string" && v.length > 0);
    detail = prose ?? text;
    // A coded refusal (api_key_limited, a Review permission or billing refusal)
    // carries its own next step; a generic hint would contradict it.
    explained = typeof parsed.code === "string" && prose !== undefined;
  } catch {
    /* raw body */
  }
  const hint =
    response.status === 401
      ? " (is the saved key valid? run `heyditto login`)"
      : response.status === 403 && !explained
        ? " (your account or key is not allowed to perform this action)"
        : "";
  throw new ApiError(
    `${method} ${path} failed: HTTP ${response.status}${detail ? ` - ${detail.slice(0, 300)}` : ""}${hint}${await planLimitSuffix(text, response.status)}`,
    response.status,
    text,
  );
}

export async function apiFetch<T>(
  path: string,
  init: { method?: string; body?: unknown; form?: FormData; auth?: boolean; signal?: AbortSignal; base?: string } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": userAgent(),
    ...clientHeaders(),
  };
  if (init.body !== undefined && init.form !== undefined) throw new Error("apiFetch: pass body or form, not both");
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  if (init.auth !== false) headers.Authorization = `Bearer ${await requireKey()}`;
  const method = init.method ?? "GET";
  // `base` sends one request to another Ditto origin the API advertised (the
  // DNS-only upload host), with the same key and error handling.
  const response = await fetch(`${(init.base ?? apiBase()).replace(/\/+$/, "")}${path}`, {
    method,
    headers,
    // A FormData body sets its own multipart boundary header.
    body: init.form ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
    signal: init.signal,
  });
  noteUpgradeNotice(response);
  if (!response.ok) await throwApiError(method, path, response);
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export interface BinaryFetchResult {
  bytes: Buffer;
  contentType: string;
  filename?: string;
  revision?: number;
}

function parseContentDispositionFilename(header: string | null): string | undefined {
  if (!header) return undefined;
  const quoted = /filename="([^"]+)"/i.exec(header);
  if (quoted?.[1]) return quoted[1];
  const bare = /filename=([^;\s]+)/i.exec(header);
  return bare?.[1];
}

export async function apiFetchBytes(
  path: string,
  init: { auth?: boolean; signal?: AbortSignal; base?: string } = {},
): Promise<BinaryFetchResult> {
  const headers: Record<string, string> = {
    Accept: "*/*",
    "User-Agent": userAgent(),
    ...clientHeaders(),
  };
  if (init.auth !== false) headers.Authorization = `Bearer ${await requireKey()}`;
  const response = await fetch(`${(init.base ?? apiBase()).replace(/\/+$/, "")}${path}`, {
    method: "GET",
    headers,
    signal: init.signal,
  });
  noteUpgradeNotice(response);
  if (!response.ok) await throwApiError("GET", path, response);
  const bytes = Buffer.from(await response.arrayBuffer());
  const revHeader = response.headers.get("X-Artifact-Revision");
  const parsedRev = revHeader && /^\d+$/.test(revHeader) ? Number(revHeader) : undefined;
  return {
    bytes,
    contentType: response.headers.get("Content-Type") || "application/octet-stream",
    filename: parseContentDispositionFilename(response.headers.get("Content-Disposition")),
    revision: parsedRev && Number.isSafeInteger(parsedRev) ? parsedRev : undefined,
  };
}

// ===== Inference endpoints =====

export type EndpointStatus = "active" | "pending_plan";

/** Backend-controlled copy explaining why an endpoint cannot serve requests yet. */
export interface EndpointActivation {
  state: string;
  reason: "agent_unclaimed" | "plan_required" | string;
  requiredTier?: number;
  requiredTierName?: string;
  priceHint?: string;
  message: string;
  /** Link to hand to the user; for agent accounts the CLI adds the claim token (see mergeActivationURL). */
  url?: string;
}

export interface RouterFailover { enabled: boolean; model: string; maxCostUsd: number }

export interface OpenRouterProviderPrefs {
  order?: string[];
  ignore?: string[];
  sort?: string;
  allowFallbacks?: boolean;
}

export interface UpstreamPoolConcurrency {
  initial: number;
  ceiling: number;
}

export interface UpstreamPoolLeg {
  id?: string;
  provider: string;
  billing?: "byok" | "ditto";
  weight: number;
  tier?: number;
  fallbackOnly?: boolean;
  keyStrategy?: "drain" | "weighted";
  keyIds?: string[];
  keyLabels?: string[];
  model?: string;
  models?: Record<string, string>;
  requestsPerMinute?: number;
  concurrency?: UpstreamPoolConcurrency;
  overflow?: boolean;
  batchWaitSeconds?: number;
  openRouterProvider?: OpenRouterProviderPrefs;
}

export interface UpstreamPool {
  enabled: boolean;
  keyStrategy?: "drain" | "weighted";
  fallbackToDitto?: boolean;
  legs?: UpstreamPoolLeg[];
}

export interface InferenceEndpoint {
  failover?: RouterFailover;
  upstreamPool?: UpstreamPool;
  id: string;
  slug: string;
  name: string;
  model: string;
  /** The organization the endpoint is filed under; empty for a personal one. */
  companyId?: string;
  /** RFC3339 time the endpoint was archived; present only on archived endpoints. */
  archivedAt?: string;
  systemPrompt?: string;
  spendPeriod?: string;
  spendLimitTokens?: number | null;
  spentTokens?: number;
  memoryDepth?: number;
  maxToolRounds?: number;
  recordTrace?: boolean;
  recordAttachments?: boolean;
  recallEnabled?: boolean;
  recordEnabled?: boolean;
  /** Free-form per-provider settings, including the coding-agent keys. */
  providerOptions?: Record<string, unknown>;
  tools?: string[];
  /** Router tools this endpoint never runs: names, globs, or class:<tier>. */
  toolDeny?: string[];
  /** Native MCP surface: Claude Code's own prompts replace Ditto's approval queue. Manager-only on an org endpoint. */
  clientApprovals?: boolean;
  modelMode?: string;
  billingMode?: string;
  providerKeyIds?: string[];
  routingMode?: string;
  streamGranularity?: string;
  contextCompaction?: string;
  resultCompression?: string;
  toolCompression?: boolean;
  precompactAtTokens?: number;
  traceRetentionDays?: number;
  batchEnabled?: boolean;
  batchMaxRequests?: number;
  /** Request archetype (chat, tool_round, aside, …) → provider model id. */
  kindRoutes?: Record<string, string>;
  /** Requested model id, exactly as a harness sends it → provider model id. */
  modelRoutes?: Record<string, string>;
  /** Friendly alias name → provider model id. */
  aliases?: Record<string, string>;
  status?: EndpointStatus | string;
  activation?: EndpointActivation;
  createdAt?: string;
  updatedAt?: string;
}

/** Partial body for POST / PATCH /api/v5/inference/endpoints. */
export interface EndpointInput {
  failover?: Partial<RouterFailover>;
  upstreamPool?: UpstreamPool;
  name?: string;
  slug?: string;
  model?: string;
  systemPrompt?: string;
  spendLimitTokens?: number | null;
  spendPeriod?: string;
  recordTrace?: boolean;
  recordAttachments?: boolean;
  recallEnabled?: boolean;
  recordEnabled?: boolean;
  memoryDepth?: number;
  maxToolRounds?: number;
  modelMode?: string;
  billingMode?: string;
  providerKeyIds?: string[];
  routingMode?: string;
  streamGranularity?: string;
  contextCompaction?: string;
  resultCompression?: string;
  toolCompression?: boolean;
  precompactAtTokens?: number;
  traceRetentionDays?: number;
  batchEnabled?: boolean;
  batchMaxRequests?: number;
  /**
   * Route and alias maps are whole-map replacements on the server: whatever
   * is sent becomes the stored map. The CLI therefore merges onto the
   * endpoint's current map before sending (see cmdEndpointSet).
   */
  kindRoutes?: Record<string, string>;
  modelRoutes?: Record<string, string>;
  aliases?: Record<string, string>;
  providerOptions?: Record<string, unknown>;
  /** Whole-list replacement; needs endpoint policy authority on org endpoints. */
  toolDeny?: string[];
  /** Native MCP surface: Claude Code's own prompts replace Ditto's approval queue. Manager-only on an org endpoint. */
  clientApprovals?: boolean;
  /**
   * Organization the endpoint is filed under; the organization owns and pays
   * for it. On create it files the new endpoint there; on PATCH it moves the
   * endpoint, and "" moves it back to the caller's personal context. The
   * server checks manager rights on both sides of a move.
   */
  companyId?: string;
}

/**
 * Enums and bounds mirrored from the backend (pkg/services/inference), so the
 * CLI can reject a typo locally instead of spending a round trip on a 400.
 * Keep them in step with inference.Valid* — the server remains the authority.
 */
export const CONTEXT_COMPACTION_LEVELS = ["off", "light", "balanced", "aggressive"] as const;
export const RESULT_COMPRESSION_LEVELS = ["off", "conservative", "grouped"] as const;
export const ROUTING_MODES = ["cheap", "fast", "balanced"] as const;
export const MODEL_MODES = ["default", "passthrough"] as const;
export const BILLING_MODES = ["ditto", "byok", "both"] as const;
export const STREAM_GRANULARITIES = ["final", "tool", "full"] as const;
export const SPEND_PERIODS = ["daily", "weekly", "monthly", "yearly", "never"] as const;
/** Archetypes an endpoint may pin to a model (inference.RoutableKinds). */
export const ROUTABLE_KINDS = ["chat", "tool_round", "aside", "compaction", "structured_output", "probe"] as const;

export const MAX_MEMORY_DEPTH = 25;
export const MAX_TOOL_ROUNDS = 32;
export const MAX_BATCH_MAX_REQUESTS = 50_000;
export const MAX_MODEL_ROUTES = 64;
export const MAX_MODEL_ROUTE_LEN = 200;
export const MAX_ALIASES = 32;
export const MAX_ALIAS_TARGET_LEN = 200;
/** precompact_at_tokens is an int32 column; keep a request inside it. */
export const MAX_PRECOMPACT_AT_TOKENS = 2_147_483_647;
/** inference.traceRetentionMaxDays — the absolute ceiling, before plan clamping. */
export const MAX_TRACE_RETENTION_DAYS = 3650;

/**
 * providerOptions keys that configure a coding agent on this endpoint. The
 * gateway reads them per harness: `codex_models` puts the endpoint's models in
 * Codex's `/model` picker, and the prompt keys decide what system prompt the
 * agent runs on. `<harness>_system_prompt` replaces the vendored baseline
 * (the harness's own prompt); an empty string means "send no prompt".
 * Auto-update is on by default so an endpoint tracks the harness's current
 * prompt; turning it off pins the endpoint where it is.
 */
export const CODING_AGENT_OPTION_KEYS = [
  "prompt_enhancement",
  "codex_models",
  "codex_catalog",
  "codex_catalog_limit",
  "codex_system_prompt",
  "codex_prompt_autoupdate",
  "codex_prompt_version",
  "claude_system_prompt",
  "claude_prompt_autoupdate",
  "claude_prompt_version",
] as const;

export function isEndpointPending(e: InferenceEndpoint): boolean {
  return e.status === "pending_plan" || (e.status !== undefined && e.status !== "active");
}

export interface InferenceEndpointsResponse {
  baseUrl: string;
  endpoints: InferenceEndpoint[];
  limit?: number;
  used?: number;
}

/**
 * Every endpoint the caller may act on: their own endpoints plus each
 * organization's catalog. The bare route lists only caller-created endpoints
 * (backend ListInferenceEndpointsByUser), so an org endpoint created by a
 * colleague is invisible here until its organization is listed with
 * `?company=<id>` — the query the developer console also uses. Endpoints are
 * deduped by id (an org endpoint the caller personally created appears in
 * both listings) and personal ones first.
 *
 * Failures propagate rather than degrade to a personal-only list: an
 * incomplete catalog reads as "the endpoint does not exist", which is the
 * bug this fixes, not an acceptable fallback.
 */
export async function listEndpoints(): Promise<InferenceEndpointsResponse> {
  const res = await apiFetch<InferenceEndpointsResponse>("/api/v5/inference/endpoints");
  const endpoints = [...(res.endpoints ?? [])];
  for (const company of await listCompanies()) {
    const orgRes = await apiFetch<InferenceEndpointsResponse>(
      `/api/v5/inference/endpoints?company=${encodeURIComponent(company.id)}`,
    );
    for (const orgEndpoint of orgRes.endpoints ?? []) {
      if (!endpoints.some((e) => e.id === orgEndpoint.id)) endpoints.push(orgEndpoint);
    }
  }
  return {
    baseUrl: (res.baseUrl || `${apiBase()}/v1`).replace(/\/+$/, ""),
    endpoints,
    limit: res.limit,
    used: res.used,
  };
}

export const endpointsPath = "/api/v5/inference/endpoints";

export type ToolApprovalMode = "off" | "warn" | "park";

export const TOOL_APPROVAL_MODES: readonly ToolApprovalMode[] = ["off", "warn", "park"] as const;

export interface PersonalMcpPolicy {
  toolApprovalMode: ToolApprovalMode;
  autoApproveTools: string[];
  toolDeny: string[];
  clientApprovals: boolean;
  updatedAt?: string;
}

export interface UpdatePersonalMcpPolicyInput {
  toolApprovalMode?: ToolApprovalMode;
  autoApproveTools?: string[];
  addAutoApproveTools?: string[];
  removeAutoApproveTools?: string[];
  toolDeny?: string[];
  addToolDeny?: string[];
  removeToolDeny?: string[];
  clientApprovals?: boolean;
}

const personalMcpPolicyPath = "/api/v5/inference/personal-mcp/policy";

export async function getPersonalMcpPolicy(): Promise<PersonalMcpPolicy> {
  return apiFetch<PersonalMcpPolicy>(personalMcpPolicyPath);
}

export async function updatePersonalMcpPolicy(patch: UpdatePersonalMcpPolicyInput): Promise<PersonalMcpPolicy> {
  return apiFetch<PersonalMcpPolicy>(personalMcpPolicyPath, { method: "PATCH", body: patch });
}

function endpointPath(id: string): string {
  return `${endpointsPath}/${encodeURIComponent(id)}`;
}

export async function createEndpoint(input: EndpointInput = {}): Promise<InferenceEndpoint> {
  return apiFetch<InferenceEndpoint>(endpointsPath, { method: "POST", body: input });
}

export async function updateEndpoint(id: string, patch: EndpointInput): Promise<InferenceEndpoint> {
  const body = { ...patch };
  if (body.providerOptions) {
    body.providerOptions = { ...body.providerOptions };
    // The server preserves the latest typed policy under its row lock.
    // Replaying an options snapshot could undo a concurrent opt-out.
    delete body.providerOptions.ditto_failover;
  }
  return apiFetch<InferenceEndpoint>(endpointPath(id), { method: "PATCH", body });
}

/**
 * Archives an endpoint (the wire route is still DELETE): it stops serving and
 * its keys stop authenticating while archived; threads, traces, usage and keys
 * are kept, and `unarchiveEndpoint` brings it back.
 */
export async function deleteEndpoint(id: string): Promise<void> {
  await apiFetch<void>(endpointPath(id), { method: "DELETE" });
}

/**
 * Archived endpoints the caller may restore: their own personal ones plus each
 * organization's archived catalog (`?archived=true&company=<id>`), deduped by
 * id. `limit`/`used` are the caller's live slot numbers.
 */
export async function listArchivedEndpoints(): Promise<InferenceEndpointsResponse> {
  const res = await apiFetch<InferenceEndpointsResponse>(`${endpointsPath}?archived=true`);
  const endpoints = [...(res.endpoints ?? [])];
  for (const company of await listCompanies()) {
    const orgRes = await apiFetch<InferenceEndpointsResponse>(
      `${endpointsPath}?archived=true&company=${encodeURIComponent(company.id)}`,
    );
    for (const orgEndpoint of orgRes.endpoints ?? []) {
      if (!endpoints.some((e) => e.id === orgEndpoint.id)) endpoints.push(orgEndpoint);
    }
  }
  return {
    baseUrl: (res.baseUrl || `${apiBase()}/v1`).replace(/\/+$/, ""),
    endpoints,
    limit: res.limit,
    used: res.used,
  };
}

/** Restores an archived endpoint; 409 endpoint_slug_taken when a live endpoint now has its slug. */
export async function unarchiveEndpoint(id: string): Promise<InferenceEndpoint> {
  return apiFetch<InferenceEndpoint>(`${endpointPath(id)}/unarchive`, { method: "POST" });
}

/** Finds one endpoint by slug, id, or unique display name from the catalog (there is no GET-by-id route). */
export function findEndpoint(endpoints: InferenceEndpoint[], ref: string): InferenceEndpoint | undefined {
  const wanted = ref.trim();
  if (!wanted) return undefined;
  const exact = endpoints.find((e) => e.slug === wanted || e.id === wanted);
  if (exact) return exact;
  const lower = wanted.toLowerCase();
  const bySlugOrId = endpoints.filter((e) => e.slug.toLowerCase() === lower || e.id.toLowerCase() === lower);
  if (bySlugOrId.length === 1) return bySlugOrId[0];
  const byName = endpoints.filter((e) => (e.name ?? "").trim().toLowerCase() === lower);
  if (byName.length === 1) return byName[0];
  return undefined;
}

export async function getEndpoint(ref: string): Promise<{ endpoint: InferenceEndpoint; catalog: InferenceEndpointsResponse }> {
  const catalog = await listEndpoints();
  const endpoint = findEndpoint(catalog.endpoints, ref);
  if (!endpoint) {
    throw new Error(
      `no endpoint named "${ref.trim()}". Available: ${catalog.endpoints.map((e) => e.slug).join(", ") || "(none — create one with `heyditto endpoints create`)"}`,
    );
  }
  return { endpoint, catalog };
}

export async function listKeys(endpointId: string): Promise<InferenceKey[]> {
  const res = await apiFetch<{ keys?: InferenceKey[] } | InferenceKey[]>(`${endpointPath(endpointId)}/keys`);
  return Array.isArray(res) ? res : (res.keys ?? []);
}

export interface InferenceKey {
  id: string;
  endpointId: string;
  name: string;
  keyHint: string;
  key?: string;
  expiresAt?: string | null;
  spendLimitTokens?: number | null;
  spendPeriod?: string;
  spentTokens?: number;
  createdAt?: string;
  lastUsedAt?: string | null;
  revokedAt?: string | null;
}

export interface CreateKeyInput {
  name: string;
  expiresIn: string;
  spendLimitTokens?: number;
  spendPeriod?: string;
}

export async function createKey(endpointId: string, input: CreateKeyInput): Promise<InferenceKey> {
  const key = await apiFetch<InferenceKey>(
    `/api/v5/inference/endpoints/${encodeURIComponent(endpointId)}/keys`,
    { method: "POST", body: input },
  );
  if (!key.key) throw new Error("key creation succeeded but no plaintext key was returned");
  return key;
}

export async function revokeKey(endpointId: string, keyId: string): Promise<void> {
  await apiFetch<void>(
    `/api/v5/inference/endpoints/${encodeURIComponent(endpointId)}/keys/${encodeURIComponent(keyId)}`,
    { method: "DELETE" },
  );
}

/** Usage windows accepted by GET /api/v5/inference/endpoints/{id}/usage. */
export const USAGE_WINDOWS = ["7d", "30d", "month"] as const;
export type UsageWindow = (typeof USAGE_WINDOWS)[number];

export interface EndpointUsageLine {
  requests: number;
  failedRequests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** Ditto tokens the gateway billed (1 USD = tokensPerUsd). */
  spendTokens: number;
  spendUsd: number;
}

export interface EndpointUsageTotals extends EndpointUsageLine {
  /** Rows recorded before the ledger carried the billed amount; estimated from provider cost. */
  estimatedRequests?: number;
}

export interface EndpointUsageDay extends EndpointUsageLine {
  /** UTC calendar day, YYYY-MM-DD. */
  day: string;
}

export interface EndpointUsageModel extends EndpointUsageLine {
  provider: string;
  model: string;
}

/** The endpoint's live spend cap, independent of the requested window. */
export interface EndpointUsageSpend {
  limitTokens: number | null;
  limitUsd: number | null;
  period: string;
  spentTokens: number;
  spentUsd: number;
  remainingTokens: number | null;
  remainingUsd: number | null;
  windowStart: string;
}

export interface EndpointUsage {
  endpointId: string;
  window: UsageWindow | string;
  since: string;
  until: string;
  tokensPerUsd: number;
  totals: EndpointUsageTotals;
  days: EndpointUsageDay[];
  models: EndpointUsageModel[];
  spend: EndpointUsageSpend;
}

export async function getEndpointUsage(endpointId: string, window?: string): Promise<EndpointUsage> {
  const query = window ? `?window=${encodeURIComponent(window)}` : "";
  const res = await apiFetch<EndpointUsage>(`${endpointPath(endpointId)}/usage${query}`);
  return { ...res, days: res.days ?? [], models: res.models ?? [] };
}

export interface InferenceSession {
  id: string;
  endpointId: string;
  sessionKey: string;
  threadId?: string;
  harness?: string;
  model?: string;
  turnCount?: number;
  firstSeenAt?: string;
  lastSeenAt?: string;
}

export async function listRemoteSessions(endpointId: string): Promise<InferenceSession[]> {
  const res = await apiFetch<{ sessions?: InferenceSession[] }>(
    `/api/v5/inference/endpoints/${encodeURIComponent(endpointId)}/sessions`,
  );
  return res.sessions ?? [];
}

// ===== Device login (RFC 8628 style) =====

/** What the CLI was asked to do; the web page specializes its onboarding on it. */
/** "keys" is a login whose key may also manage the user's provider keys. */
export type DeviceIntent = "login" | "claude" | "codex" | "grok" | "keys";

export const DEVICE_CLIENT = "heyditto-cli";

export interface DeviceCode {
  device_code: string;
  user_code: string;
  verification_url: string;
  /** Backend-built URL carrying the code and the intent (RFC 8628 §3.3.1). */
  verification_uri_complete?: string;
  expires_in: number;
  interval: number;
}

/**
 * Grouped CLI permission scopes (DITTO-3976, DITTO-4008), mirroring
 * backend `pkg/cliperm`. The browser consent screen lists requested scopes by
 * group and the person approves each one; only approved scopes are granted to
 * the minted key.
 */
export const CLI_PERMISSION_GROUPS = [
  {
    id: "files",
    title: "Files",
    scopes: ["files:read", "files:write", "files:organize", "files:trash", "files:purge"],
  },
  {
    id: "memories",
    title: "Memories",
    scopes: ["memories:read", "memories:write", "memories:import_todos", "memories:delete"],
  },
  {
    id: "spaces",
    title: "Spaces & Organizations",
    scopes: ["spaces:read", "spaces:write", "spaces:admin"],
  },
  {
    id: "agents",
    title: "Agents & Conversations",
    scopes: ["agents:read", "agents:chat", "agents:manage"],
  },
  {
    id: "endpoints",
    title: "Endpoints & Keys",
    scopes: ["endpoints:read", "endpoints:write", "endpoints:keys"],
  },
  {
    id: "inference",
    title: "Inference & Compute",
    scopes: ["inference:read", "inference:run", "inference:compute"],
  },
  {
    id: "connectors",
    title: "Messaging & Connectors",
    scopes: ["connectors:read", "connectors:use", "connectors:manage"],
  },
  {
    id: "automations",
    title: "Automations",
    scopes: ["automations:read", "automations:run", "automations:write"],
  },
  {
    id: "billing",
    title: "Billing & Spending",
    scopes: ["billing:read", "billing:spend"],
  },
] as const;

export type CLIPermissionGroup = (typeof CLI_PERMISSION_GROUPS)[number]["id"];
export type CLIPermission = (typeof CLI_PERMISSION_GROUPS)[number]["scopes"][number];

export const CLI_PERMISSIONS: readonly CLIPermission[] = CLI_PERMISSION_GROUPS.flatMap((g) => g.scopes);

/** Formats the permission groups block appended to `heyditto login --help`. */
export function formatCLIPermissionHelp(): string {
  const lines = [
    "",
    "Permission groups for --permission <scope> (pass a scope or <group>:*):",
  ];
  for (const group of CLI_PERMISSION_GROUPS) {
    lines.push(`  ${`${group.id}:*`.padEnd(15)} ${group.title} (${group.scopes.join(", ")})`);
  }
  return lines.join("\n") + "\n";
}

/**
 * Validates and expands --permission values against the CLI permission catalog.
 * Accepts concrete scopes (`files:trash`) and group wildcards (`files:*`),
 * returning deduplicated concrete scopes in catalog order.
 */
export function parseCLIPermissions(raw: string[] | undefined): CLIPermission[] | undefined {
  if (!raw?.length) return undefined;
  const want = new Set<CLIPermission>();
  const knownGroups = CLI_PERMISSION_GROUPS.map((g) => `${g.id}:*`).join(", ");
  for (const value of raw) {
    const id = value.trim().toLowerCase();
    if (!id) continue;
    if (id.endsWith(":*")) {
      const groupID = id.slice(0, -2);
      const group = CLI_PERMISSION_GROUPS.find((g) => g.id === groupID);
      if (!group) {
        throw new Error(`unknown --permission group ${JSON.stringify(value)}; known groups: ${knownGroups}`);
      }
      for (const scope of group.scopes) want.add(scope);
      continue;
    }
    if (!(CLI_PERMISSIONS as readonly string[]).includes(id)) {
      throw new Error(
        `unknown --permission ${JSON.stringify(value)}; use a scope or group wildcard (${knownGroups}). Run 'heyditto login --help' to list all scopes.`,
      );
    }
    want.add(id as CLIPermission);
  }
  if (want.size === 0) return undefined;
  return CLI_PERMISSIONS.filter((scope) => want.has(scope));
}


export async function requestDeviceCode(input: { intent: DeviceIntent; permissions?: CLIPermission[] }): Promise<DeviceCode> {
  const res = await apiFetch<DeviceCode>("/api/v2/mcp/device-code", {
    method: "POST",
    body: {
      client: DEVICE_CLIENT,
      client_version: packageVersion,
      intent: input.intent,
      hostname: os.hostname().slice(0, 128),
      ...(input.permissions?.length ? { permissions: input.permissions } : {}),
    },
    auth: false,
  });
  if (!res.device_code || !res.user_code || !res.verification_url) {
    throw new Error("device login is not available on this API (malformed device-code response)");
  }
  return res;
}

/** Endpoint the browser picked for the CLI during the device flow. */
export interface SelectedEndpoint {
  id: string;
  slug: string;
  name?: string;
  model?: string;
}

export type DeviceTokenResult =
  | { status: "ok"; accessToken: string; endpoint?: SelectedEndpoint; setDefault?: boolean }
  | { status: "pending" }
  | { status: "slow_down" }
  | { status: "denied" }
  | { status: "expired" };

export async function pollDeviceToken(deviceCode: string): Promise<DeviceTokenResult> {
  const res = await apiFetch<{
    access_token?: string;
    token_type?: string;
    error?: string;
    endpoint?: SelectedEndpoint | null;
    set_default?: boolean;
  }>("/api/v2/mcp/device-token", {
    method: "POST",
    auth: false,
    body: { device_code: deviceCode, grant_type: "urn:ietf:params:oauth:grant-type:device_code" },
  });
  if (res.access_token) {
    const endpoint = res.endpoint && res.endpoint.id && res.endpoint.slug ? res.endpoint : undefined;
    return { status: "ok", accessToken: res.access_token, endpoint, setDefault: Boolean(res.set_default) };
  }
  switch (res.error) {
    case "authorization_pending":
      return { status: "pending" };
    case "slow_down":
      return { status: "slow_down" };
    case "access_denied":
      return { status: "denied" };
    default:
      return { status: "expired" };
  }
}

// ===== Developer apps (Sign in with Ditto clients) =====

/** A developer app as GET /api/v5/admin/apps returns it. */
export interface DeveloperApp {
  appID: string;
  name: string;
  slug?: string;
  kind?: string;
  enabled: boolean;
  archived: boolean;
  createdAt: string;
  /** Returned ONLY by create and rotate-secret; never on reads. */
  appSecret?: string;
  metadata?: {
    description?: string;
    landingURL?: string;
    appURL?: string;
    xURL?: string;
    youtubeURL?: string;
    instagramURL?: string;
    linkedinURL?: string;
  };
  consentRationale?: Record<string, string>;
  /** Who may sign in and how the app authenticates (absent on old backends). */
  access?: AppAccess;
}

/** internal: owning org's members only; shared: plus the people and orgs it is
 * shared with; public: anyone with a Ditto account. */
export type AppVisibility = "internal" | "shared" | "public";
/** server: keeps the app secret and sends it to /token; public: PKCE only. */
export type AppClientType = "server" | "public";

export interface AppAccess {
  visibility: AppVisibility;
  clientType: AppClientType;
  trusted: boolean;
  trustedAt?: string;
}

export interface AppShare {
  subjectType: "user" | "company";
  subjectId: string;
  email?: string;
  companyName?: string;
  /** Outside the owning organization. */
  external: boolean;
  createdAt: string;
}

export interface AppShares {
  visibility: AppVisibility;
  externalCount: number;
  shares: AppShare[];
}

/** The 409 a share outside the owning organization gets until acknowledged. */
export const EXTERNAL_SHARE_CODE = "app_share_external_unacknowledged";

/** The machine-readable `code` of a failed request, when the body has one. */
export function apiErrorCode(err: unknown): string | undefined {
  if (!(err instanceof ApiError)) return undefined;
  try {
    const parsed = JSON.parse(err.body) as { code?: unknown };
    return typeof parsed.code === "string" ? parsed.code : undefined;
  } catch {
    return undefined;
  }
}

export interface AppEndpoint extends InferenceEndpoint {
  appBilling: "user" | "sponsor";
}

export interface ConsentProfile {
  appID: string;
  name: string;
  iconUrl?: string;
  description?: string;
  landingURL?: string;
  appURL?: string;
  ownerName?: string;
  enabled: boolean;
  rationale: Record<string, string>;
  endpoints: { slug: string; name: string; model?: string; billing?: string }[];
  callbackOrigins: string[];
}

const APPS = "/api/v5/admin/apps";

export async function listApps(companyId?: string): Promise<DeveloperApp[]> {
  const query = companyId ? `?company=${encodeURIComponent(companyId)}` : "";
  const out = await apiFetch<{ apps?: DeveloperApp[] }>(`${APPS}${query}`);
  return out.apps ?? [];
}

/** Resolves an app by app id, slug or (unique) name. */
export async function findApp(ref: string, companyId?: string): Promise<DeveloperApp> {
  const apps = await listApps(companyId);
  const wanted = ref.trim().toLowerCase();
  const matches = apps.filter(
    (a) => a.appID.toLowerCase() === wanted || (a.slug ?? "").toLowerCase() === wanted || a.name.toLowerCase() === wanted,
  );
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) {
    const known = apps.map((a) => a.appID).join(", ") || "(none)";
    throw new Error(`no app "${ref}". Known apps: ${known}`);
  }
  throw new Error(`"${ref}" matches several apps (${matches.map((a) => a.appID).join(", ")}); pass the app id`);
}

export function createApp(name: string, companyId?: string): Promise<DeveloperApp> {
  return apiFetch<DeveloperApp>(APPS, { method: "POST", body: { name, ...(companyId ? { companyId } : {}) } });
}

export interface AppProvisioning {
  sponsorMemory: boolean;
  allowMemoryLinks: boolean;
}

export async function appProvisioning(appID: string, policy?: AppProvisioning): Promise<AppProvisioning> {
  const path = `${APPS}/${encodeURIComponent(appID)}/provisioning`;
  const state = await apiFetch<AppProvisioning>(path, policy && { method: "PUT", body: policy });
  if (typeof state?.sponsorMemory !== "boolean" || typeof state.allowMemoryLinks !== "boolean") {
    throw new Error("Invalid app provisioning response. Check your app settings before retrying.");
  }
  return { sponsorMemory: state.sponsorMemory, allowMemoryLinks: state.allowMemoryLinks };
}

interface AdminKeyMetadata {
  id: number;
  name: string;
  scopes: string[];
  createdAt: string;
  revoked: boolean;
  lastUsedAt?: string;
  revokedAt?: string;
}

function adminKeyPath(appID: string): string {
  return `${APPS}/${encodeURIComponent(appID)}/keys`;
}

export async function listAppAdminKeys(appID: string): Promise<AdminKeyMetadata[]> {
  const response = await apiFetch<{ keys: AdminKeyMetadata[] }>(adminKeyPath(appID));
  if (response === undefined) return []; // HTTP 204
  if (!Array.isArray(response?.keys)) throw new Error("Could not verify the list of admin keys.");
  // Keep a strict allowlist even when a server adds fields to the response.
  return response.keys.map(({ id, name, scopes, createdAt, revoked, lastUsedAt, revokedAt }) =>
    ({ id, name, scopes, createdAt, revoked, lastUsedAt, revokedAt }));
}

export async function createAppAdminKey(appID: string, name: string, scopes: string[]): Promise<{ id: number; key: string }> {
  // Minting is not idempotent. Reconcile by the operator's stable label
  // before every attempt. Never revoke a key without a confirmed mint ID.
  const matchingIDs = async () => (await listAppAdminKeys(appID))
    .filter(k => !k.revoked && k.name === name).map(k => k.id);
  const existing = await matchingIDs();
  if (existing.length) {
    throw new Error(`An active admin key already uses this name (ID ${existing.join(", ")}). Check its secret store or choose a distinct name for rotation.`);
  }
  let detail = "";
  try {
    const issued = await apiFetch<{ id: number; key: string }>(adminKeyPath(appID), { method: "POST", body: { name, scopes } });
    if (Number.isSafeInteger(issued?.id) && issued.id > 0) return issued;
  } catch (err) {
    // Error bodies and JSON parser diagnostics can contain one-time secrets.
    if (err instanceof ApiError) detail = ` (HTTP ${err.status})`;
  }
  const candidates = await matchingIDs().catch(() => []);
  const recovery = candidates.length
    ? `Matching active key IDs: ${candidates.join(", ")}. Review and revoke any undelivered key.`
    : "Check the owner permissions, scopes and list of app admin keys before retrying.";
  throw new Error(`Could not confirm admin key creation${detail}. ${recovery}`);
}

export async function revokeAppAdminKey(appID: string, id: number): Promise<void> {
  const result = await apiFetch<{ id: number; revoked: boolean }>(`${adminKeyPath(appID)}/${id}/revoke`, { method: "POST" });
  if (result?.id !== id || result.revoked !== true) throw new Error(`Could not verify revocation of key ${id}.`);
}

export interface AppPatch {
  name?: string;
  enabled?: boolean;
  archived?: boolean;
  description?: string;
  landingURL?: string;
  appURL?: string;
  xURL?: string;
  youtubeURL?: string;
  instagramURL?: string;
  linkedinURL?: string;
  consentRationale?: Record<string, string>;
  visibility?: AppVisibility;
  clientType?: AppClientType;
  trusted?: boolean;
}

export function updateApp(appId: string, patch: AppPatch): Promise<DeveloperApp> {
  return apiFetch<DeveloperApp>(`${APPS}/${encodeURIComponent(appId)}`, { method: "PATCH", body: patch });
}

export function listAppShares(appId: string): Promise<AppShares> {
  return apiFetch<AppShares>(`${APPS}/${encodeURIComponent(appId)}/shares`);
}

/** Share by email (a person) or organization handle (every active member). */
export function shareApp(appId: string, target: { email: string } | { companySlug: string }, acknowledgeExternal: boolean): Promise<AppShares> {
  return apiFetch<AppShares>(`${APPS}/${encodeURIComponent(appId)}/shares`, {
    method: "POST",
    body: { ...target, ...(acknowledgeExternal ? { acknowledgeExternal: true } : {}) },
  });
}

export function revokeAppShare(appId: string, subjectType: AppShare["subjectType"], subjectId: string): Promise<void> {
  return apiFetch<void>(`${APPS}/${encodeURIComponent(appId)}/shares/${subjectType}/${encodeURIComponent(subjectId)}`, { method: "DELETE" });
}

/** Mints a fresh app secret. The response is the ONLY copy. */
export function rotateAppSecret(appId: string): Promise<{ appID: string; appSecret: string }> {
  return apiFetch(`${APPS}/${encodeURIComponent(appId)}/rotate-secret`, { method: "POST", body: {} });
}

export interface OriginChallenge {
  origin: string;
  token?: string;
  wellKnown?: string;
  verified: boolean;
  callbackOrigins?: string[];
}

export function verifyCallbackOrigin(appId: string, origin: string, confirm: boolean): Promise<OriginChallenge> {
  return apiFetch<OriginChallenge>(`${APPS}/${encodeURIComponent(appId)}/verify-callback-origin`, {
    method: "POST",
    body: { origin, confirm },
  });
}

export function uploadAppIcon(appId: string, contentType: string, dataBase64: string): Promise<{ iconURL?: string; iconUrl?: string }> {
  return apiFetch(`${APPS}/${encodeURIComponent(appId)}/icon`, { method: "POST", body: { contentType, dataBase64 } });
}

export async function listAppEndpoints(appId: string): Promise<{ endpoints: AppEndpoint[]; baseUrl: string; onBehalfOfHeader: string }> {
  const out = await apiFetch<{ endpoints?: AppEndpoint[]; baseUrl?: string; onBehalfOfHeader?: string }>(
    `${APPS}/${encodeURIComponent(appId)}/endpoints`,
  );
  return { endpoints: out.endpoints ?? [], baseUrl: out.baseUrl ?? "", onBehalfOfHeader: out.onBehalfOfHeader ?? "X-Ditto-On-Behalf-Of" };
}

export function attachAppEndpoint(appId: string, endpointId: string, billing: "user" | "sponsor"): Promise<AppEndpoint> {
  return apiFetch<AppEndpoint>(`${APPS}/${encodeURIComponent(appId)}/endpoints`, { method: "POST", body: { endpointId, billing } });
}

export function setAppEndpointBilling(appId: string, endpointId: string, billing: "user" | "sponsor"): Promise<AppEndpoint> {
  return apiFetch<AppEndpoint>(`${APPS}/${encodeURIComponent(appId)}/endpoints/${encodeURIComponent(endpointId)}`, {
    method: "PATCH",
    body: { billing },
  });
}

export function detachAppEndpoint(appId: string, endpointId: string): Promise<void> {
  return apiFetch<void>(`${APPS}/${encodeURIComponent(appId)}/endpoints/${encodeURIComponent(endpointId)}`, { method: "DELETE" });
}

/** Public: what the consent screen shows for an app. */
export function getConsentProfile(appId: string): Promise<ConsentProfile> {
  return apiFetch<ConsentProfile>(`/api/v5/consent-profile/${encodeURIComponent(appId)}`, { auth: false });
}

// ===== Receipts =====

export interface Receipt {
  id: number;
  timestamp: string;
  leg: string;
  category?: string;
  serviceName?: string;
  appID?: string;
  model?: string;
  provider?: string;
  billing?: string;
  machineSize?: string;
  vcpu?: number;
  memoryGiB?: number;
  durationSeconds?: number;
  hourlyRateMicroUsd?: number;
  dittoTokens: number;
  estimatedTokens: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ReceiptSummaryLine {
  leg: string;
  appID?: string;
  appName?: string;
  calls: number;
  dittoTokens: number;
  estimatedTokens: number;
}

export interface ReceiptsResponse {
  since?: string;
  receipts: Receipt[];
  summary: ReceiptSummaryLine[];
}

export function listReceipts(input: { leg?: string; app?: string; days?: number; limit?: number }): Promise<ReceiptsResponse> {
  const params = new URLSearchParams();
  if (input.leg) params.set("leg", input.leg);
  if (input.app) params.set("app", input.app);
  if (input.days) params.set("days", String(input.days));
  if (input.limit) params.set("limit", String(input.limit));
  const qs = params.toString();
  return apiFetch<ReceiptsResponse>(`/api/v5/me/receipts${qs ? `?${qs}` : ""}`);
}

// ---------------------------------------------------------------------------
// Organizations
//
// The CLI had no concept of one. Identity was "whoever the API key belongs to",
// which is fine until the thing you are managing belongs to a team: an
// organization's MCP connections and its endpoints' approvals are not yours,
// they are the organization's, and the server decides what your role lets you
// do with them.
//
// The CLI never re-implements that decision. It passes the scope and renders
// whatever the server says, including its refusals.
// ---------------------------------------------------------------------------

export interface Company {
  id: string;
  slug: string;
  name: string;
  kind: string;
  /** The caller's role: owner, admin, member or viewer. */
  role: string;
}

export async function listCompanies(): Promise<Company[]> {
  const out = await apiFetch<{ companies?: Company[] }>("/api/v5/companies");
  return out.companies ?? [];
}

export interface CompanyMember {
  id: string;
  userUid: string;
  email?: string;
  name?: string;
  handle?: string;
  role: string;
  status: string;
}

export async function listCompanyMembers(companyId: string): Promise<CompanyMember[]> {
  // The API caps this directory at 2000; callers must treat a full page as possibly incomplete.
  const out = await apiFetch<{ members: CompanyMember[] }>(`/api/v5/companies/${encodeURIComponent(companyId)}/members?limit=2000`);
  return out.members;
}

export function setCompanyMemberRole(companyId: string, memberId: string, role: string): Promise<CompanyMember> {
  return apiFetch(`/api/v5/companies/${encodeURIComponent(companyId)}/members/${encodeURIComponent(memberId)}`, {
    method: "PATCH", body: { role },
  });
}

/**
 * Resolve a slug, id or `@handle` to one organization the caller belongs to.
 *
 * Matching happens here rather than server-side because the error is much
 * better: naming the organizations you ARE in beats a 404 that leaves you
 * guessing whether you typed it wrong or were never a member.
 */
export async function resolveCompany(wanted: string): Promise<Company> {
  const needle = wanted.trim().replace(/^@/, "").toLowerCase();
  if (!needle) throw new Error("--org needs an organization slug or id");
  const companies = await listCompanies();
  const match = companies.find(
    (c) => c.id.toLowerCase() === needle || c.slug.toLowerCase() === needle,
  );
  if (match) return match;
  const known = companies.map((c) => c.slug).join(", ");
  throw new Error(
    `you are not a member of an organization called "${wanted}".` +
      (known ? `\n\nOrganizations you belong to: ${known}` : "\n\nYou are not in any organization."),
  );
}

// ---------------------------------------------------------------------------
// MCP connections an organization owns
// ---------------------------------------------------------------------------

export interface MCPConnectionConfig {
  url: string;
  authType: string;
  /** Names only. Values are stored encrypted and never returned. */
  headerNames?: string[];
}

export interface MCPConnection {
  id: string;
  companyId: string;
  name: string;
  description?: string;
  transport: string;
  /** The stable tool namespace: tools dispatch as `<prefix>__<tool>`. */
  prefix: string;
  connectedByUid?: string;
  /** "not_connected" | "connected" | "expired" for OAuth; "" otherwise. */
  oauthStatus?: string;
  enabled: boolean;
  createdAt?: string;
  updatedAt?: string;
  lastUsedAt?: string | null;
  toolCount?: number;
  toolsRefreshedAt?: string | null;
  config: MCPConnectionConfig;
}

export interface PersonalMCPConnection {
  id: string;
  name: string;
  description?: string;
  transport: string;
  prefix: string;
  oauthStatus?: string;
  enabled: boolean;
  createdAt?: string;
  updatedAt?: string;
  lastUsedAt?: string | null;
  toolCount?: number;
  toolsRefreshedAt?: string | null;
  config: MCPConnectionConfig;
}

export interface MCPToolRefreshResult {
  serverId: string;
  serverName: string;
  prefix: string;
  scope: "personal" | "organization";
  companyId?: string;
  added: string[];
  updated: string[];
  removed: string[];
  total: number;
  refreshedAt: string;
}

export interface MCPConnectionList {
  servers: MCPConnection[];
  canManage: boolean;
}

export interface MCPConnectionInput {
  name?: string;
  description?: string;
  transport?: string;
  enabled?: boolean;
  config?: { url?: string; authType?: string; headers?: Record<string, string> };
}

export async function listMCPConnections(companyId: string): Promise<MCPConnectionList> {
  const out = await apiFetch<Partial<MCPConnectionList>>(
    `/api/v5/companies/${encodeURIComponent(companyId)}/mcp-servers`,
  );
  return { servers: out.servers ?? [], canManage: out.canManage ?? false };
}

export async function createMCPConnection(
  companyId: string,
  input: MCPConnectionInput,
): Promise<MCPConnection> {
  return apiFetch<MCPConnection>(`/api/v5/companies/${encodeURIComponent(companyId)}/mcp-servers`, {
    method: "POST",
    body: input,
  });
}

export async function updateMCPConnection(
  companyId: string,
  serverId: string,
  input: MCPConnectionInput,
): Promise<MCPConnection> {
  return apiFetch<MCPConnection>(
    `/api/v5/companies/${encodeURIComponent(companyId)}/mcp-servers/${encodeURIComponent(serverId)}`,
    { method: "PATCH", body: input },
  );
}

export async function deleteMCPConnection(companyId: string, serverId: string): Promise<void> {
  await apiFetch<void>(
    `/api/v5/companies/${encodeURIComponent(companyId)}/mcp-servers/${encodeURIComponent(serverId)}`,
    { method: "DELETE" },
  );
}

export async function refreshCompanyMCPConnection(
  companyId: string,
  serverId: string,
): Promise<MCPToolRefreshResult> {
  return apiFetch<MCPToolRefreshResult>(
    `/api/v5/companies/${encodeURIComponent(companyId)}/mcp-servers/${encodeURIComponent(serverId)}/refresh`,
    { method: "POST" },
  );
}

export async function listPersonalMCPConnections(): Promise<PersonalMCPConnection[]> {
  const out = await apiFetch<{ servers?: PersonalMCPConnection[] }>("/api/v5/mcp-servers");
  return out.servers ?? [];
}

export async function refreshPersonalMCPConnection(serverId: string): Promise<MCPToolRefreshResult> {
  return apiFetch<MCPToolRefreshResult>(
    `/api/v5/mcp-servers/${encodeURIComponent(serverId)}/refresh`,
    { method: "POST" },
  );
}

/**
 * How a started MCP OAuth flow returns: "web" (Ditto's own callback),
 * "loopback" (the authorization server redirects to the 127.0.0.1 port this
 * client offered, which relays it) or "paste" (loopback is required and no
 * port was offered: the person pastes the address the browser lands on).
 */
export type MCPOAuthRedirectMode = "web" | "loopback" | "paste";

export interface MCPOAuthStart {
  authorizationUrl: string;
  redirectMode: MCPOAuthRedirectMode;
  redirectUri?: string;
}

function companyQuery(companyId?: string): string {
  return companyId ? `?company_id=${encodeURIComponent(companyId)}` : "";
}

export async function startMCPOAuth(
  serverId: string,
  options: { loopbackPort?: number; companyId?: string } = {},
): Promise<MCPOAuthStart> {
  const out = await apiFetch<{ authorization_url?: string; redirect_mode?: string; redirect_uri?: string }>(
    `/api/v2/mcp/servers/${encodeURIComponent(serverId)}/oauth/start${companyQuery(options.companyId)}`,
    {
      method: "POST",
      body: options.loopbackPort ? { loopback_port: options.loopbackPort } : undefined,
    },
  );
  // Only an absent field means the legacy web callback: a mode this CLI does
  // not know needs handling it cannot give, so refuse rather than guess.
  const raw = out.redirect_mode;
  if (raw !== undefined && raw !== "web" && raw !== "loopback" && raw !== "paste") {
    throw new Error(`the server asked for an OAuth redirect mode this CLI does not support (${raw}); update heyditto and try again`);
  }
  const mode: MCPOAuthRedirectMode = raw === "loopback" || raw === "paste" ? raw : "web";
  return { authorizationUrl: out.authorization_url ?? "", redirectMode: mode, redirectUri: out.redirect_uri };
}

/** Finishes a "paste" flow with the address the browser landed on. */
export async function completeMCPOAuthPaste(
  pastedUrl: string,
  options: { companyId?: string } = {},
): Promise<{ success: boolean; message?: string }> {
  return apiFetch<{ success: boolean; message?: string }>(
    `/api/v2/mcp/oauth/complete${companyQuery(options.companyId)}`,
    { method: "POST", body: { url: pastedUrl } },
  );
}

export interface EndpointTool {
  name: string;
  title?: string;
  description?: string;
  kind?: string;
  group?: string;
  enabled?: boolean;
  requiresApproval?: boolean;
  mcpServerId?: string;
  tier?: string;
  tierSource?: string;
}

export interface EndpointToolCatalog {
  tools: EndpointTool[];
  selected: string[];
  toolApprovalMode: string;
  autoApproveTools: string[];
}

/** One endpoint's catalog, resolved from the ENDPOINT rather than the caller. */
export async function listEndpointTools(endpointId: string): Promise<EndpointToolCatalog> {
  const out = await apiFetch<Partial<EndpointToolCatalog>>(
    `/api/v5/inference/endpoints/${encodeURIComponent(endpointId)}/tools`,
  );
  return {
    tools: out.tools ?? [],
    selected: out.selected ?? [],
    toolApprovalMode: out.toolApprovalMode ?? "off",
    autoApproveTools: out.autoApproveTools ?? [],
  };
}

// ---------------------------------------------------------------------------
// Tool approvals
// ---------------------------------------------------------------------------

export interface ToolApproval {
  id: string;
  status: string;
  surface?: string;
  endpointId?: string;
  companyId?: string;
  sessionId?: string;
  /** Every call one inbound request parked shares this. */
  requestId: string;
  seq: number;
  toolName: string;
  toolTitle?: string;
  mcpServerId?: string;
  summary?: string;
  tier?: string;
  /** "annotations" (the server declared it) | "catalog" | "heuristic". */
  tierSource?: string;
  arguments?: unknown;
  result?: unknown;
  error?: string;
  createdAt?: string;
  expiresAt?: string;
  executedAt?: string | null;
}

export interface ToolApprovalList {
  approvals: ToolApproval[];
  /**
   * Whether the caller may decide what is listed.
   *
   * Only ever false for `--endpoint` on an organization endpoint: any active
   * member may READ that queue, while deciding is an owner/admin action. Worth
   * reporting rather than letting someone read a row and then take a 404 from
   * `approvals allow`.
   */
  canDecide: boolean;
}

export async function listToolApprovals(opts: {
  companyId?: string;
  endpointId?: string;
} = {}): Promise<ToolApprovalList> {
  const params = new URLSearchParams();
  if (opts.companyId) params.set("company", opts.companyId);
  if (opts.endpointId) params.set("endpoint", opts.endpointId);
  const query = params.toString();
  const out = await apiFetch<{ approvals?: ToolApproval[]; canDecide?: boolean }>(
    `/api/v5/tool-approvals${query ? `?${query}` : ""}`,
  );
  // A backend that predates the field only ever served queues the caller could
  // act on, so absent means yes.
  return { approvals: out.approvals ?? [], canDecide: out.canDecide ?? true };
}

/**
 * Run one held tool now.
 *
 * It does NOT resume the run that parked it: that request is over, and on a
 * Code Mode endpoint the sandboxed script and its workspace are gone. The
 * result is recorded on the approval.
 */
export async function approveToolApproval(id: string): Promise<ToolApproval> {
  return apiFetch<ToolApproval>(`/api/v5/tool-approvals/${encodeURIComponent(id)}/approve`, {
    method: "POST",
  });
}

export async function rejectToolApproval(id: string): Promise<ToolApproval> {
  return apiFetch<ToolApproval>(`/api/v5/tool-approvals/${encodeURIComponent(id)}/reject`, {
    method: "POST",
  });
}

// ---------------------------------------------------------------------------
// Chat agents
// ---------------------------------------------------------------------------

export interface ChatAgentMoveSummary {
  threads?: number;
  pairs?: number;
  artifacts?: number;
  jobs?: number;
  subjectsMoved?: number;
  subjectsCloned?: number;
  endpoints?: number;
  keys?: number;
  agents?: number;
}

export interface ChatAgentMoveResult {
  agent: {
    id: string;
    name?: string;
    kgId?: string;
    status?: string;
    mainThreadId?: string;
    threadCount?: number;
  };
  moved?: ChatAgentMoveSummary;
}

/**
 * Moves a custom Ditto chat agent between Spaces (`POST /api/v5/chat-agents/{agent_id}/move`).
 * `targetKg` may be `"main"` / `""` (personal space), a raw `kgId`, or a space alias/path.
 * Pass `sourceKg` when moving an agent out of a non-main Space (sent as `?kg=`).
 */
export async function moveChatAgent(
  agentId: string,
  targetKg: string,
  sourceKg?: string,
): Promise<ChatAgentMoveResult> {
  const id = agentId.trim();
  if (!id) throw new Error("agent id must not be empty");
  const qs = sourceKg?.trim() ? `?kg=${encodeURIComponent(sourceKg.trim())}` : "";
  return apiFetch<ChatAgentMoveResult>(
    `/api/v5/chat-agents/${encodeURIComponent(id)}/move${qs}`,
    {
      method: "POST",
      body: { targetKg },
    },
  );
}
