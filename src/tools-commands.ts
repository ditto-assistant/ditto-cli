import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Command, Option } from "commander";
import {
  type InferenceEndpoint,
  type PersonalMcpPolicy,
  type ToolApprovalMode,
  type UpdatePersonalMcpPolicyInput,
  NO_KEY_MESSAGE,
  TOOL_APPROVAL_MODES,
  apiBase,
  createKey,
  findEndpoint,
  getPersonalMcpPolicy,
  listEndpoints,
  revokeKey,
  updatePersonalMcpPolicy,
} from "./api.js";
import {
  type McpCatalog,
  type McpCatalogServer,
  type McpCatalogTool,
  claudeServerName,
  fetchMcpCatalog,
  mcpUnavailableLines,
} from "./agents/claude-mcp.js";
import { clientHeaders, packageName, packageVersion, personalToolsPolicyURL, resolveApiKey } from "./config.js";
import { describePlanLimit } from "./plan-limit.js";
import { ProfileError, findProfileEndpoint, repoDefaultProfile } from "./dittoconfig/profiles.js";
import { SESSION_ID_PATTERN, resolveActiveSession } from "./mcp-session.js";
import { cmdMCPRefresh } from "./mcp-refresh-command.js";
import { addProfileOption, explicitProfileEndpoint, readDefaultEndpoint, requestedProfile } from "./profiles.js";

const DEFAULT_CALL_TIMEOUT_SECONDS = 120;
const MAX_TOOL_LIST_PAGES = 50;

export interface ResolvedMcpEndpoint {
  endpoint: InferenceEndpoint;
  baseUrl: string;
}

export type ResolvedToolsTarget =
  | { mode: "personal"; baseUrl: string; explicitPersonal?: boolean }
  | { mode: "endpoint"; endpoint: InferenceEndpoint; baseUrl: string };

/**
 * Resolves the target for `heyditto tools` (`servers`, `list`, `describe`,
 * `call`, `read-resource`):
 *   1. `--personal` (errors with `--endpoint` or `--profile`; overrides `DITTO_PROFILE`
 *      and repository `.ditto/config.toml`)
 *   2. explicit `--endpoint <slug|name|id>`
 *   3. explicit `--profile <name>` or `DITTO_PROFILE=<name>`
 *   4. repository `.ditto/config.toml` `default_endpoint` (matches `heyditto claude`
 *      and `heyditto codex` inside configured repos)
 *   5. default: the signed-in user's personal Ditto account (not scoped to a
 *      global saved default endpoint)
 */
export async function resolveToolsTarget(
  options: { endpoint?: string; personal?: boolean; cwd?: string } = {},
): Promise<ResolvedToolsTarget> {
  const explicitEndpoint = options.endpoint?.trim();
  if (options.endpoint !== undefined && !explicitEndpoint) {
    throw new Error("--endpoint requires a non-empty endpoint slug (omit it to use your personal account)");
  }
  const profileReq = requestedProfile();
  if (options.personal) {
    if (explicitEndpoint) {
      throw new Error("cannot combine --personal with --endpoint");
    }
    if (profileReq?.source === "flag") {
      throw new Error("cannot combine --personal with --profile");
    }
    return { mode: "personal", baseUrl: `${apiBase()}/v1`, explicitPersonal: true };
  }

  const explicit = explicitEndpoint || (await explicitProfileEndpoint())?.endpoint;
  if (explicit) {
    const { endpoints, baseUrl } = await listEndpoints();
    const endpoint = findEndpoint(endpoints, explicit);
    if (!endpoint) {
      const available = endpoints.map((e) => e.slug).join(", ");
      throw new Error(
        `No endpoint named "${explicit}"${available ? `. Available: ${available}` : " (no endpoints configured; create one with `heyditto endpoints create`)"}`,
      );
    }
    return { mode: "endpoint", endpoint, baseUrl };
  }

  // Static inference endpoint keys (ditto_inf_...) already identify their own
  // endpoint on /v1/mcp and cannot call /api/v5/inference/endpoints.
  const resolvedKey = await resolveApiKey().catch(() => ({ key: undefined }));
  if (!resolvedKey.key?.startsWith("ditto_inf_")) {
    const repoProfile = await repoDefaultProfile(options.cwd ?? process.cwd());
    if (repoProfile) {
      const { endpoints, baseUrl } = await listEndpoints();
      let endpoint: InferenceEndpoint | undefined;
      try {
        endpoint = await findProfileEndpoint(repoProfile, endpoints);
      } catch (err) {
        if (err instanceof ProfileError) {
          const baseMsg = err.message.replace(/\. Pass --endpoint to use another\.$/, "");
          throw new ProfileError(
            `${baseMsg}. Pass --personal to use your personal account, or --endpoint to use another.`,
          );
        }
        throw err;
      }
      if (!endpoint) {
        throw new Error(
          `Repository .ditto profile "${repoProfile.name}" has no applied endpoint; run heyditto repo apply (or pass --personal)`,
        );
      }
      return { mode: "endpoint", endpoint, baseUrl };
    }
  }

  return { mode: "personal", baseUrl: `${apiBase()}/v1` };
}

/**
 * Resolves the active inference endpoint for Router-scoped MCP commands
 * (`mcp-config`, `org`, `msg`). Precedence matches `heyditto claude`:
 *   1. explicit `--endpoint <slug|name|id>`
 *   2. explicit `--profile <name>` / `DITTO_PROFILE`
 *   3. repository `.ditto` default endpoint profile
 *   4. active profile / saved default endpoint
 *   5. sole endpoint when the account has exactly one
 */
export async function resolveMcpEndpoint(
  options: { endpoint?: string; cwd?: string } = {},
): Promise<ResolvedMcpEndpoint> {
  const { endpoints, baseUrl } = await listEndpoints();
  const explicit = options.endpoint?.trim() || (await explicitProfileEndpoint())?.endpoint;
  let endpoint: InferenceEndpoint | undefined;
  if (explicit) {
    endpoint = findEndpoint(endpoints, explicit);
    if (!endpoint) {
      const available = endpoints.map((e) => e.slug).join(", ");
      throw new Error(
        `No endpoint named "${explicit}"${available ? `. Available: ${available}` : " (no endpoints configured; create one with `heyditto endpoints create`)"}`,
      );
    }
  } else {
    const profile = await repoDefaultProfile(options.cwd ?? process.cwd());
    if (profile) {
      endpoint = await findProfileEndpoint(profile, endpoints);
      if (!endpoint) throw new Error("Repository .ditto profile has no applied endpoint; run heyditto repo apply");
    } else {
      const saved = await readDefaultEndpoint();
      endpoint = saved ? findEndpoint(endpoints, saved) : endpoints.length === 1 ? endpoints[0] : undefined;
    }
  }
  if (!endpoint) {
    const available = endpoints.map((e) => e.slug).join(", ");
    throw new Error(
      `No unambiguous MCP endpoint; select one with --endpoint or heyditto endpoints use${available ? `. Available: ${available}` : ""}`,
    );
  }
  return { endpoint, baseUrl };
}

/**
 * Resolves the MCP session id: explicit `--session`, `T3CODE_THREAD_ID`, active
 * CLI session (`DITTO_SESSION_ID` or `heyditto session new`), or a fresh id.
 */
export async function resolveToolsSessionId(explicit?: string): Promise<string> {
  if (explicit !== undefined) {
    const trimmed = explicit.trim();
    if (!trimmed || !SESSION_ID_PATTERN.test(trimmed)) {
      throw new Error(`--session must match ${SESSION_ID_PATTERN}`);
    }
    return trimmed;
  }
  const t3 = process.env.T3CODE_THREAD_ID?.trim();
  if (t3 && SESSION_ID_PATTERN.test(t3)) return t3;
  const active = await resolveActiveSession();
  if (active?.id) return active.id;
  return `cli-tools-${randomUUID()}`;
}

/** Replaces any occurrence of a secret token before text reaches stdout or stderr. */
export function sanitizeSecret(text: string, secret: string): string {
  if (!secret) return text;
  return text.split(secret).join("[REDACTED]");
}

/**
 * Recursively replaces any occurrence of a secret token in strings, arrays,
 * and plain objects. Uses a WeakMap so shared references (e.g. a resolved
 * server object inside a catalog) and cyclic graphs return the sanitized copy
 * rather than leaking the original unsanitized object.
 */
export function sanitizeSecretValue<T>(value: T, secret: string, seen = new WeakMap<object, unknown>()): T {
  if (!secret || value === null || value === undefined) return value;
  if (typeof value === "string") return sanitizeSecret(value, secret) as T;
  if (typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value) as T;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (const item of value) {
      out.push(sanitizeSecretValue(item, secret, seen));
    }
    return out as T;
  }
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  for (const [k, v] of Object.entries(value)) {
    out[k] = sanitizeSecretValue(v, secret, seen);
  }
  return out as T;
}

function sanitizeError(error: unknown, secret: string): Error {
  if (!secret) return error instanceof Error ? error : new Error(String(error));
  if (error instanceof Error) {
    const cleaned = new Error(sanitizeSecret(error.message, secret));
    cleaned.name = error.name;
    if (error.stack) cleaned.stack = sanitizeSecret(error.stack, secret);
    return cleaned;
  }
  return new Error(sanitizeSecret(String(error), secret));
}

function redactUrlsInText(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>)]+/gi, (match) => redactUrl(match));
}

function redactSealedObjectUrlsInText(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>)]*\/api\/v5\/sealed-objects\/[^\s"'<>)]+/gi, (match) => redactUrl(match));
}

function sanitizeResourceReadError(error: unknown, uri: string): Error {
  const raw = error instanceof Error ? error.message : String(error);
  const withoutUri = uri && uri.includes("://") ? raw.split(uri).join(redactUrl(uri)) : raw;
  return new Error(redactUrlsInText(withoutUri));
}

/**
 * Strips query string, fragment, userinfo, and Ditto sealed-object capability
 * path tokens from a URL so presigned signatures and capability tokens are
 * never printed.
 */
export function redactUrl(rawUrl: string): string {
  const sealedPrefix = "/api/v5/sealed-objects/";
  try {
    const u = new URL(rawUrl);
    const idx = u.pathname.indexOf(sealedPrefix);
    const pathname = idx >= 0 ? `${u.pathname.slice(0, idx + sealedPrefix.length)}[REDACTED]` : u.pathname;
    const origin = u.origin === "null" ? `${u.protocol}//${u.host}` : u.origin;
    return `${origin}${pathname}`;
  } catch {
    const withoutQuery = rawUrl.split(/[?#]/, 1)[0] ?? rawUrl;
    const idx = withoutQuery.indexOf(sealedPrefix);
    return idx >= 0 ? `${withoutQuery.slice(0, idx + sealedPrefix.length)}[REDACTED]` : withoutQuery;
  }
}

/**
 * Mints a one-hour ephemeral key on `endpoint`, passes it to `fn`, and always
 * revokes the key in `finally` (and on SIGINT/SIGTERM). Never prints the key.
 */
export async function withEphemeralMcpKey<T>(
  endpoint: InferenceEndpoint,
  sessionId: string,
  fn: (apiKey: string) => Promise<T>,
): Promise<T> {
  const keyName = `cli-tools:${sessionId}`.slice(0, 128);
  const created = await createKey(endpoint.id, { name: keyName, expiresIn: "1h" });
  const secret = created.key;
  if (!secret) throw new Error("MCP key response did not contain a key");

  let revoked = false;
  const revokeOnce = async (): Promise<void> => {
    if (revoked) return;
    revoked = true;
    await revokeKey(endpoint.id, created.id).catch(() => {
      process.stderr.write(
        `warning: could not revoke ephemeral MCP key ${created.id}; it may remain valid until its one-hour expiry\n`,
      );
    });
  };

  const onSignal = (signal: NodeJS.Signals): void => {
    void revokeOnce().finally(() => {
      process.exit(signal === "SIGINT" ? 130 : 143);
    });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    return await fn(secret);
  } catch (error) {
    throw sanitizeError(error, secret);
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await revokeOnce();
  }
}

/**
 * Authenticates a `heyditto tools` operation against `target`:
 * - `personal` mode calls `/v1/mcp` directly with the signed-in user's Ditto
 *   API key (never printed; scrubbed from errors and output).
 * - `endpoint` mode mints a one-hour ephemeral key on the attached Router
 *   endpoint and revokes it in `finally` / on signal.
 */
export async function withToolsAuth<T>(
  target: ResolvedToolsTarget,
  sessionId: string,
  fn: (apiKey: string) => Promise<T>,
): Promise<T> {
  if (target.mode === "endpoint") {
    return withEphemeralMcpKey(target.endpoint, sessionId, async (ephemeralKey) =>
      sanitizeSecretValue(await fn(ephemeralKey), ephemeralKey),
    );
  }
  const { key } = await resolveApiKey();
  if (!key) throw new Error(NO_KEY_MESSAGE);
  if (target.explicitPersonal && key.startsWith("ditto_inf_")) {
    throw new Error("--personal requires a personal Ditto API key (ditto_mcp_...), not an endpoint key (ditto_inf_...)");
  }
  try {
    return sanitizeSecretValue(await fn(key), key);
  } catch (error) {
    throw sanitizeError(error, key);
  }
}

function normalizeServerToken(value: string): string {
  return value.trim().toLowerCase().replace(/^ditto[-_]/, "").replace(/[-_\s]+/g, "");
}

export interface ResolvedCatalogServer {
  server: McpCatalogServer;
  /** Harness-facing server name: "ditto" or "ditto-<source>". */
  displayName: string;
  /** Raw catalog alias: "ditto", "googledrive", "gmail", etc. */
  alias: string;
}

/**
 * Resolves a user-supplied server name against the endpoint's MCP catalog.
 * Accepts canonical names (`ditto-googledrive`), short aliases (`googledrive`),
 * and separator variants (`google-drive`, `google_drive`).
 */
export function resolveCatalogServer(catalog: McpCatalog, wanted: string): ResolvedCatalogServer {
  const raw = wanted.trim();
  if (!raw) throw new Error("provide a server name (run `heyditto tools` to list available servers)");
  const active = catalog.servers.filter((s) => s.tools.length > 0);
  const wrap = (server: McpCatalogServer): ResolvedCatalogServer => ({
    server,
    displayName: claudeServerName(server.name),
    alias: server.name,
  });

  // 1. Exact canonical or raw name.
  const exact = active.find((s) => claudeServerName(s.name) === raw || s.name === raw);
  if (exact) return wrap(exact);

  // 2. Case-insensitive canonical or raw name.
  const lower = raw.toLowerCase();
  const ci = active.filter(
    (s) => claudeServerName(s.name).toLowerCase() === lower || s.name.toLowerCase() === lower,
  );
  if (ci.length === 1) return wrap(ci[0]);

  // 3. Normalized separator / optional ditto- prefix match.
  const norm = normalizeServerToken(raw);
  if (norm) {
    const fuzzy = active.filter((s) => normalizeServerToken(s.name) === norm);
    if (fuzzy.length === 1) return wrap(fuzzy[0]);
    if (fuzzy.length > 1) {
      throw new Error(
        `server "${raw}" is ambiguous. Matches: ${fuzzy.map((s) => claudeServerName(s.name)).join(", ")}`,
      );
    }
  }

  // 4. Helpful message if the server is currently disconnected.
  const unavailable = Array.isArray(catalog.unavailable) ? catalog.unavailable : [];
  const dropped = unavailable.find((u) => {
    const candidates = [u.prefix, claudeServerName(u.prefix), u.name].filter(Boolean);
    return candidates.some(
      (c) => c.toLowerCase() === lower || (norm.length > 0 && normalizeServerToken(c) === norm),
    );
  });
  if (dropped) {
    const [line] = mcpUnavailableLines({ unavailable: [dropped] });
    throw new Error(line ?? `server "${raw}" is disconnected`);
  }

  const available = active
    .map((s) => {
      const display = claudeServerName(s.name);
      return display === s.name ? display : `${display} (${s.name})`;
    })
    .join(", ");
  const emptyScopeMsg =
    catalog.scope === "personal" || (catalog.scope !== "endpoint" && !catalog.endpoint?.trim())
      ? " Your personal account has no connected MCP servers."
      : " This endpoint has no connected MCP servers.";
  throw new Error(
    `no connected MCP server named "${raw}".${available ? ` Available: ${available}` : emptyScopeMsg}`,
  );
}

/**
 * Resolves a tool name on a catalog server. Accepts exact names,
 * case-insensitive names, and unprefixed shorthands (e.g. `send_message` on
 * `discord` → `discord_send_message`, `list_conversations` on `googlemessages`
 * → `google_messages_list_conversations`) when unambiguous.
 */
export function resolveCatalogToolName(resolved: ResolvedCatalogServer, wanted: string): string {
  const raw = wanted.trim();
  if (!raw) return raw;
  const tools = resolved.server.tools ?? [];
  if (tools.length === 0) return raw;

  const exact = tools.find((t) => t.name === raw);
  if (exact) return exact.name;

  const lower = raw.toLowerCase();
  const ci = tools.filter((t) => t.name.toLowerCase() === lower);
  if (ci.length === 1) return ci[0].name;

  // Try matching `<server-prefix>_<shorthand>` using normalized server token
  // (handles `googlemessages` -> `google_messages_`, `discord` -> `discord_`, etc.).
  const serverNorm = normalizeServerToken(resolved.alias);
  const suffixNorm = `_${lower}`;
  const prefixed = tools.filter((t) => {
    const tLower = t.name.toLowerCase();
    if (!tLower.endsWith(suffixNorm)) return false;
    const prefix = tLower.slice(0, tLower.length - suffixNorm.length);
    return prefix.length > 0 && normalizeServerToken(prefix) === serverNorm;
  });
  if (prefixed.length === 1) return prefixed[0].name;

  return raw;
}

/**
 * Resolves a `(serverArg, toolArg)` pair, allowing callers to omit `<server>`
 * when `<tool>` uniquely identifies a tool across the endpoint's MCP catalog
 * (e.g. `heyditto tools call discord_send_message ...`).
 */
export function resolveServerAndTool(
  catalog: McpCatalog,
  serverOrTool: string,
  maybeTool: string | undefined,
): { resolved: ResolvedCatalogServer; toolName: string } {
  const first = serverOrTool.trim();
  const second = maybeTool?.trim();
  if (second) {
    const resolved = resolveCatalogServer(catalog, first);
    return { resolved, toolName: resolveCatalogToolName(resolved, second) };
  }
  if (!first) {
    throw new Error("provide a server and tool name (or a unique tool name)");
  }
  const active = catalog.servers.filter((s) => s.tools.length > 0);
  const lower = first.toLowerCase();
  const exactMatches: Array<{ server: McpCatalogServer; toolName: string }> = [];
  for (const s of active) {
    const hit = s.tools.find((t) => t.name === first) ?? s.tools.find((t) => t.name.toLowerCase() === lower);
    if (hit) exactMatches.push({ server: s, toolName: hit.name });
  }
  if (exactMatches.length === 1) {
    const match = exactMatches[0];
    return {
      resolved: {
        server: match.server,
        displayName: claudeServerName(match.server.name),
        alias: match.server.name,
      },
      toolName: match.toolName,
    };
  }
  if (exactMatches.length > 1) {
    const servers = exactMatches.map((m) => claudeServerName(m.server.name)).join(", ");
    throw new Error(`tool "${first}" exists on multiple servers (${servers}); specify the server explicitly`);
  }
  throw new Error(
    `provide both <server> and <tool> (no single connected server advertises a tool named "${first}")`,
  );
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Whether a catalog server URL may receive the caller's Ditto credential:
 * the catalog's own origin, any https Ditto host (the backend serves MCP from
 * its inference origin, e.g. router.heyditto.ai, which differs from the API
 * origin), or — only when the catalog itself came from loopback — another
 * loopback origin for local development.
 */
export function isTrustedCatalogOrigin(target: URL, base: URL): boolean {
  if (target.origin === base.origin) return true;
  const host = target.hostname.toLowerCase();
  if (target.protocol === "https:" && (host === "heyditto.ai" || host.endsWith(".heyditto.ai"))) return true;
  return LOOPBACK_HOSTS.has(base.hostname.toLowerCase()) && LOOPBACK_HOSTS.has(host);
}

/** Opens a Streamable HTTP MCP client session against one catalog server. */
export async function connectCatalogServer(
  server: McpCatalogServer,
  baseUrl: string,
  apiKey: string,
  sessionId: string,
): Promise<Client> {
  const base = new URL(`${baseUrl.replace(/\/+$/, "")}/`);
  const resolvedUrl = new URL(server.url, base);
  // The bearer credential is only ever sent to a Ditto-operated origin; a
  // catalog entry pointing elsewhere is refused before any request is made.
  if (!isTrustedCatalogOrigin(resolvedUrl, base)) {
    throw new Error(
      `refusing to send Ditto credentials to MCP server "${server.name}" at ${redactUrl(resolvedUrl.href)}: ` +
        `catalog URLs must be on ${base.origin} or an https://*.heyditto.ai host`,
    );
  }
  const client = new Client({ name: packageName, version: packageVersion });
  const transport = new StreamableHTTPClientTransport(resolvedUrl, {
    requestInit: {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "X-Ditto-Session-Id": sessionId,
        ...clientHeaders(),
      },
    },
  });
  await client.connect(transport);
  return client;
}

export interface McpListedTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

/** Fetches all tools from an MCP server, following `nextCursor` pagination. */
export async function listAllServerTools(client: Client): Promise<McpListedTool[]> {
  const all: McpListedTool[] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  for (let page = 0; page < MAX_TOOL_LIST_PAGES; page += 1) {
    const res = await client.listTools(cursor ? { cursor } : undefined);
    for (const tool of res.tools ?? []) {
      all.push(tool as McpListedTool);
    }
    if (!res.nextCursor || seenCursors.has(res.nextCursor)) break;
    seenCursors.add(res.nextCursor);
    cursor = res.nextCursor;
  }
  return all;
}

// ---------------------------------------------------------------------------
// Argument parsing for `tools call`
// ---------------------------------------------------------------------------

/**
 * Parses a single `--arg key=value` value: JSON booleans, null, strict safe
 * finite numbers, quoted strings, arrays and objects parse as JSON; everything
 * else stays a plain string. Integers outside `Number.MAX_SAFE_INTEGER` (such
 * as 64-bit Discord snowflakes) stay strings to avoid silent precision loss.
 */
export function parseArgValue(raw: string): unknown {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null") return null;
  if (/^-?(?:0|[1-9]\d*)$/.test(raw)) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && String(n) === raw) return n;
    return raw;
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw)) {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  if (
    (raw.startsWith("{") && raw.endsWith("}")) ||
    (raw.startsWith("[") && raw.endsWith("]")) ||
    (raw.startsWith('"') && raw.endsWith('"'))
  ) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

function schemaPropertyExpectsStringOnly(prop: unknown): boolean {
  if (!isPlainObject(prop)) return false;
  if (prop.type === "string") return true;
  if (Array.isArray(prop.type)) {
    const nonNull = prop.type.filter((t) => t !== "null");
    return nonNull.length > 0 && nonNull.every((t) => t === "string");
  }
  return false;
}

/**
 * Re-coerces `--arg` values against the tool's JSON `inputSchema` so string
 * identifiers that happen to look numeric or boolean (e.g. `group_id=12345`,
 * `channel_id=1499448472246419608`, `text=true`) are preserved as strings
 * without requiring `--raw-arg`.
 */
export function applySchemaArgCoercion(
  args: Record<string, unknown>,
  rawArgPairs: readonly [string, string][],
  inputSchema: Record<string, unknown> | undefined,
): void {
  if (!inputSchema || !isPlainObject(inputSchema.properties)) return;
  const props = inputSchema.properties;
  const lastByKey = new Map<string, string>();
  for (const [key, rawValue] of rawArgPairs) {
    lastByKey.set(key, rawValue);
  }
  for (const [key, rawValue] of lastByKey) {
    const val = args[key];
    const lostStringness = typeof val === "number" || typeof val === "boolean" || val === null;
    if (schemaPropertyExpectsStringOnly(props[key]) && lostStringness) {
      args[key] = rawValue;
    }
  }
}

/**
 * Auto-populates a lowercase UUIDv4 `operation_id` whenever the tool's schema
 * declares a string-only `operation_id` property (required or optional) and
 * the caller omitted it. Preserves any caller-supplied value (including empty
 * or non-string) so invalid input fails loudly instead of being overwritten.
 */
export function applyAutoOperationId(
  args: Record<string, unknown>,
  inputSchema: Record<string, unknown> | undefined,
  generateId: () => string = randomUUID,
): string | undefined {
  if (!inputSchema || !isPlainObject(inputSchema.properties)) return undefined;
  if (!schemaPropertyExpectsStringOnly(inputSchema.properties.operation_id)) return undefined;
  if (args.operation_id !== undefined) return undefined;
  const generated = generateId().toLowerCase();
  args.operation_id = generated;
  return generated;
}

function splitKeyValue(pair: string, flagName: string): [string, string] {
  const idx = pair.indexOf("=");
  if (idx <= 0) {
    throw new Error(`${flagName} must be "key=value", got "${pair}"`);
  }
  const key = pair.slice(0, idx).trim();
  if (!key) throw new Error(`${flagName} key cannot be empty`);
  return [key, pair.slice(idx + 1)];
}

async function readAllStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new Error("reading tool arguments from stdin requires piped input (stdin is a TTY)");
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseJsonObject(raw: string, source: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${source} must be valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${source} must be a JSON object (e.g. '{"key":"value"}')`);
  }
  return parsed as Record<string, unknown>;
}

async function loadJsonSource(spec: string, label: string): Promise<Record<string, unknown>> {
  if (spec === "-") {
    const raw = await readAllStdin();
    if (!raw.trim()) return {};
    return parseJsonObject(raw, "stdin");
  }
  if (spec.startsWith("@")) {
    const filePath = spec.slice(1);
    if (!filePath) throw new Error(`${label} "@" must be followed by a file path`);
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (err) {
      throw new Error(`failed to read ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return parseJsonObject(raw, filePath);
  }
  return parseJsonObject(spec, label);
}

export interface ToolCallInputOptions {
  json?: string;
  stdin?: boolean;
  arg?: string[];
  rawArg?: string[];
  argStdin?: string;
  argFile?: string[];
}

export interface ParsedToolCallArgs {
  args: Record<string, unknown>;
  /** Raw `--arg key=value` pairs retained so schema-aware coercion can recover string IDs. */
  argPairs: Array<[string, string]>;
}

export async function parseToolCallArgsDetailed(
  positionalInput: string | undefined,
  options: ToolCallInputOptions,
): Promise<ParsedToolCallArgs> {
  const baseSources = [
    positionalInput !== undefined ? "positional input" : undefined,
    options.json !== undefined ? "--json" : undefined,
    options.stdin ? "--stdin" : undefined,
  ].filter(Boolean);
  if (baseSources.length > 1) {
    throw new Error(`use only one JSON payload source (got ${baseSources.join(" and ")})`);
  }

  const stdinUsedForJson = Boolean(options.stdin) || options.json === "-" || positionalInput === "-";
  const argStdinKey = options.argStdin?.trim();
  if (options.argStdin !== undefined && !argStdinKey) {
    throw new Error("--arg-stdin requires an argument key name (e.g. --arg-stdin text)");
  }
  if (argStdinKey && stdinUsedForJson) {
    throw new Error("cannot combine --arg-stdin with --stdin or '-' JSON input (both consume stdin)");
  }

  let args: Record<string, unknown> = {};
  if (options.stdin) {
    const raw = await readAllStdin();
    if (raw.trim()) args = parseJsonObject(raw, "--stdin");
  } else if (options.json !== undefined) {
    args = await loadJsonSource(options.json, "--json");
  } else if (positionalInput !== undefined) {
    args = await loadJsonSource(positionalInput, "input");
  }

  const argPairs: Array<[string, string]> = [];
  for (const pair of options.arg ?? []) {
    const [key, value] = splitKeyValue(pair, "--arg");
    argPairs.push([key, value]);
    args[key] = parseArgValue(value);
  }
  for (const pair of options.rawArg ?? []) {
    const [key, value] = splitKeyValue(pair, "--raw-arg");
    args[key] = value;
  }
  for (const pair of options.argFile ?? []) {
    const [key, filePath] = splitKeyValue(pair, "--arg-file");
    if (!filePath.trim()) {
      throw new Error(`--arg-file "${pair}" must include a file path after "="`);
    }
    try {
      args[key] = await readFile(filePath, "utf8");
    } catch (err) {
      throw new Error(`failed to read ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (argStdinKey) {
    args[argStdinKey] = await readAllStdin();
  }

  return { args, argPairs };
}

export async function parseToolCallArgs(
  positionalInput: string | undefined,
  options: ToolCallInputOptions,
): Promise<Record<string, unknown>> {
  const { args } = await parseToolCallArgsDetailed(positionalInput, options);
  return args;
}

// ---------------------------------------------------------------------------
// Download extraction & streaming for `--download <path-or-dir>`
// ---------------------------------------------------------------------------

export type DownloadTarget =
  | { kind: "url"; url: string; filename?: string; mimeType?: string }
  | { kind: "base64"; data: string; filename?: string; mimeType?: string }
  | { kind: "resource_link"; uri: string; filename?: string; mimeType?: string };

const PRESIGNED_URL_KEYS = [
  "s3url",
  "s3_url",
  "download_url",
  "downloadUrl",
  "presigned_url",
  "presignedUrl",
] as const;

const FILENAME_KEYS = ["name", "filename", "fileName", "file_name"] as const;
const MIMETYPE_KEYS = ["mimetype", "mime_type", "mimeType", "contentType", "content_type"] as const;

function firstString(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isHttpUrl(v: string): boolean {
  try {
    const u = new URL(v);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

function findUrlInObject(
  value: unknown,
  depth = 0,
  parentFilename?: string,
  parentMime?: string,
): DownloadTarget | undefined {
  if (depth > 6 || value === null || value === undefined) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findUrlInObject(item, depth + 1, parentFilename, parentMime);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!isPlainObject(value)) return undefined;

  const ownFilename = firstString(value, FILENAME_KEYS) ?? parentFilename;
  const ownMime = firstString(value, MIMETYPE_KEYS) ?? parentMime;

  // Priority 1: `downloaded_file_content` object (e.g. Google Drive download_file).
  const dfc = value.downloaded_file_content;
  if (isPlainObject(dfc)) {
    const url = firstString(dfc, [...PRESIGNED_URL_KEYS, "url"]);
    if (url && isHttpUrl(url)) {
      return {
        kind: "url",
        url,
        filename: firstString(dfc, FILENAME_KEYS) ?? ownFilename,
        mimeType: firstString(dfc, MIMETYPE_KEYS) ?? ownMime,
      };
    }
  }

  // Priority 2: explicit presigned/download URL key on this object.
  const direct = firstString(value, PRESIGNED_URL_KEYS);
  if (direct && isHttpUrl(direct)) {
    return { kind: "url", url: direct, filename: ownFilename, mimeType: ownMime };
  }

  // Recurse into nested objects.
  for (const child of Object.values(value)) {
    if (isPlainObject(child) || Array.isArray(child)) {
      const hit = findUrlInObject(child, depth + 1, ownFilename, ownMime);
      if (hit) return hit;
    }
  }
  return undefined;
}

function filenameFromUri(rawUri: string): string | undefined {
  let cleanPath: string;
  try {
    cleanPath = new URL(rawUri).pathname;
  } catch {
    cleanPath = rawUri.split(/[?#]/, 1)[0] ?? rawUri;
  }
  const base = path.posix.basename(cleanPath);
  if (!base || base === "/" || base === ".") return undefined;
  try {
    return decodeURIComponent(base);
  } catch {
    return base;
  }
}

/**
 * Extracts a downloadable file payload (presigned URL or embedded binary blob)
 * from an MCP `CallToolResult`.
 */
export function extractDownloadTarget(result: unknown): DownloadTarget | undefined {
  if (!isPlainObject(result)) return undefined;

  // Check structuredContent first if present.
  if (result.structuredContent !== undefined) {
    const hit = findUrlInObject(result.structuredContent);
    if (hit) return hit;
  }

  const content = Array.isArray(result.content) ? result.content : [];
  // Check JSON inside text blocks for presigned download payloads.
  for (const block of content) {
    if (!isPlainObject(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      try {
        const parsed = JSON.parse(block.text) as unknown;
        const hit = findUrlInObject(parsed);
        if (hit) return hit;
      } catch {
        // Non-JSON text block; ignore.
      }
    }
  }

  // Fall back to embedded binary resource / image / audio blocks.
  for (const block of content) {
    if (!isPlainObject(block)) continue;
    if (block.type === "resource" && isPlainObject(block.resource)) {
      const res = block.resource;
      if (typeof res.blob === "string" && res.blob.length > 0) {
        const uriName = typeof res.uri === "string" ? filenameFromUri(res.uri) : undefined;
        return {
          kind: "base64",
          data: res.blob,
          filename: firstString(res, FILENAME_KEYS) ?? uriName,
          mimeType: firstString(res, MIMETYPE_KEYS),
        };
      }
    }
    if ((block.type === "image" || block.type === "audio") && typeof block.data === "string" && block.data.length > 0) {
      return {
        kind: "base64",
        data: block.data,
        mimeType: firstString(block, MIMETYPE_KEYS),
      };
    }
  }

  // Fall back to MCP 2025-06-18 resource_link blocks (resolved via resources/read).
  for (const block of content) {
    if (!isPlainObject(block)) continue;
    if (block.type === "resource_link" && typeof block.uri === "string" && block.uri.trim()) {
      const uri = block.uri.trim();
      const uriName = filenameFromUri(uri);
      return {
        kind: "resource_link",
        uri,
        filename: firstString(block, FILENAME_KEYS) ?? uriName,
        mimeType: firstString(block, MIMETYPE_KEYS),
      };
    }
  }

  return undefined;
}

/** Extracts an actionable refusal reason when a tool returns downloadable=false / refused. */
function extractDownloadRefusal(result: unknown): string | undefined {
  if (!isPlainObject(result)) return undefined;
  const check = (obj: unknown, depth = 0): string | undefined => {
    if (depth > 6) return undefined;
    if (Array.isArray(obj)) {
      for (const child of obj) {
        const hit = check(child, depth + 1);
        if (hit) return hit;
      }
      return undefined;
    }
    if (!isPlainObject(obj)) return undefined;
    if (typeof obj.refused === "string" && obj.refused.trim()) return obj.refused.trim();
    if (obj.downloadable === false) {
      for (const value of [obj.reason, obj.error]) {
        if (typeof value === "string" && value.trim()) return value.trim();
      }
    }
    for (const child of Object.values(obj)) {
      const hit = check(child, depth + 1);
      if (hit) return hit;
    }
    return undefined;
  };
  const fromStructured = check(result.structuredContent);
  if (fromStructured) return fromStructured;
  const content = Array.isArray(result.content) ? result.content : [];
  for (const block of content) {
    if (!isPlainObject(block) || block.type !== "text" || typeof block.text !== "string") continue;
    try {
      const hit = check(JSON.parse(block.text) as unknown);
      if (hit) return hit;
    } catch {
      // Ignore non-JSON text.
    }
  }
  return undefined;
}

/** Converts an MCP resources/read result into a downloadable base64 target. */
export function extractResourceReadTarget(
  readResult: unknown,
  fallback?: { filename?: string; mimeType?: string },
): Exclude<DownloadTarget, { kind: "resource_link" }> | undefined {
  if (!isPlainObject(readResult) || !Array.isArray(readResult.contents)) return undefined;
  for (const item of readResult.contents) {
    if (!isPlainObject(item)) continue;
    const uriName = typeof item.uri === "string" ? filenameFromUri(item.uri) : undefined;
    const filename = fallback?.filename ?? firstString(item, FILENAME_KEYS) ?? uriName;
    const mimeType = firstString(item, MIMETYPE_KEYS) ?? fallback?.mimeType;
    if (typeof item.blob === "string" && item.blob.length > 0) {
      return { kind: "base64", data: item.blob, filename, mimeType };
    }
    if (typeof item.text === "string" && item.text.length > 0) {
      return {
        kind: "base64",
        data: Buffer.from(item.text, "utf8").toString("base64"),
        filename,
        mimeType: mimeType ?? "text/plain",
      };
    }
  }
  return undefined;
}

/** Sanitizes a remote filename so it can never escape a destination directory. */
export function sanitizeFilename(raw: string | undefined): string {
  if (!raw) return "download.bin";
  // Split on both POSIX and Windows separators and take the final segment.
  const segments = raw.split(/[\\/]+/).filter(Boolean);
  const last = (segments.at(-1) ?? "").replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!last || last === "." || last === "..") return "download.bin";
  return last;
}

function filenameFromContentDisposition(header: string | null): string | undefined {
  if (!header) return undefined;
  const star = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(header);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ""));
    } catch {
      return star[1].trim().replace(/^"|"$/g, "");
    }
  }
  const plain = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\r\n]+)/i.exec(header);
  return (plain?.[1] ?? plain?.[2])?.trim();
}

function filenameFromUrl(rawUrl: string): string | undefined {
  try {
    const base = path.posix.basename(new URL(rawUrl).pathname);
    return base && base !== "/" ? decodeURIComponent(base) : undefined;
  } catch {
    return undefined;
  }
}

export interface DownloadResult {
  downloaded: true;
  path: string;
  filename: string;
  bytes: number;
  contentType?: string;
  sha256: string;
}

async function resolveDownloadPath(destArg: string, suggestedFilename: string): Promise<string> {
  const trimmed = destArg.trim();
  if (!trimmed) throw new Error("--download requires a file or directory path");
  const endsWithSep = trimmed.endsWith("/") || trimmed.endsWith(path.sep);
  let isDir = endsWithSep;
  if (!isDir) {
    try {
      isDir = (await stat(trimmed)).isDirectory();
    } catch {
      isDir = false;
    }
  }
  if (isDir) {
    await mkdir(trimmed, { recursive: true });
    return path.join(trimmed, sanitizeFilename(suggestedFilename));
  }
  await mkdir(path.dirname(path.resolve(trimmed)), { recursive: true });
  return trimmed;
}

/**
 * Streams a `DownloadTarget` to disk without sending Ditto auth headers to
 * presigned URLs and without returning or logging any presigned URL.
 */
export async function downloadToolPayload(
  target: Exclude<DownloadTarget, { kind: "resource_link" }>,
  destArg: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<DownloadResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CALL_TIMEOUT_SECONDS * 1000;

  if (target.kind === "base64") {
    const buf = Buffer.from(target.data, "base64");
    const destPath = await resolveDownloadPath(destArg, target.filename ?? "download.bin");
    const tmpPath = `${destPath}.ditto-dl-${randomUUID()}.tmp`;
    try {
      const hash = createHash("sha256").update(buf).digest("hex");
      const out = createWriteStream(tmpPath, { mode: 0o600 });
      out.end(buf);
      await once(out, "finish");
      await rename(tmpPath, destPath);
      return {
        downloaded: true,
        path: destPath,
        filename: path.basename(destPath),
        bytes: buf.length,
        ...(target.mimeType ? { contentType: target.mimeType } : {}),
        sha256: hash,
      };
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  if (!isHttpUrl(target.url)) {
    throw new Error("download payload URL must use http or https");
  }

  // Deliberately send NO Authorization header to presigned storage URLs.
  const response = await fetchImpl(target.url, {
    method: "GET",
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`download failed: HTTP ${response.status} from ${redactUrl(target.url)}`);
  }

  const suggested =
    target.filename ??
    filenameFromContentDisposition(response.headers.get("content-disposition")) ??
    filenameFromUrl(target.url) ??
    "download.bin";
  const contentType = target.mimeType ?? response.headers.get("content-type")?.split(";")[0]?.trim() ?? undefined;
  const destPath = await resolveDownloadPath(destArg, suggested);
  const tmpPath = `${destPath}.ditto-dl-${randomUUID()}.tmp`;

  const hash = createHash("sha256");
  let bytes = 0;
  const out = createWriteStream(tmpPath);
  const streamError = new Promise<never>((_resolve, reject) => {
    out.once("error", reject);
  });

  try {
    if (response.body) {
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          hash.update(chunk);
          bytes += chunk.byteLength;
          if (!out.write(chunk)) {
            await Promise.race([once(out, "drain"), streamError]);
          }
        }
      } finally {
        reader.releaseLock();
      }
    }
    out.end();
    await Promise.race([once(out, "finish"), streamError]);
    await rename(tmpPath, destPath);
  } catch (err) {
    out.destroy();
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }

  return {
    downloaded: true,
    path: destPath,
    filename: path.basename(destPath),
    bytes,
    ...(contentType ? { contentType } : {}),
    sha256: hash.digest("hex"),
  };
}

// ---------------------------------------------------------------------------
// Output formatting helpers
// ---------------------------------------------------------------------------

function pad(value: string, width: number): string {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

function printTable(header: string[], rows: string[][]): void {
  if (rows.length === 0) return;
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (r: string[]) =>
    r.map((c, i) => (i === r.length - 1 ? c : pad(c ?? "", widths[i] ?? 0))).join("  ");
  process.stdout.write(`${line(header)}\n`);
  for (const r of rows) process.stdout.write(`${line(r)}\n`);
}

function writeJSON(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function wantsJSON(options: { output?: string; json?: boolean }): boolean {
  return options.json === true || options.output === "json" || options.output === "raw";
}

function oneLine(text: string | undefined, max = 96): string {
  if (!text) return "";
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function extractTextBlocks(result: unknown): string[] {
  if (!isPlainObject(result) || !Array.isArray(result.content)) return [];
  const texts: string[] = [];
  for (const block of result.content) {
    if (isPlainObject(block) && block.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    }
  }
  return texts;
}

function formatCallOutput(result: unknown, outputFormat: string): string {
  if (outputFormat === "raw") return JSON.stringify(result, null, 2);
  const texts = extractTextBlocks(result);
  if (outputFormat === "json") {
    if (isPlainObject(result) && result.structuredContent !== undefined) {
      return JSON.stringify(result.structuredContent, null, 2);
    }
    if (texts.length === 1) {
      try {
        return JSON.stringify(JSON.parse(texts[0]), null, 2);
      } catch {
        return JSON.stringify({ text: texts[0] }, null, 2);
      }
    }
    if (texts.length > 1) {
      const parsed = texts.map((t) => {
        try {
          return JSON.parse(t) as unknown;
        } catch {
          return t;
        }
      });
      return JSON.stringify({ content: parsed }, null, 2);
    }
    return JSON.stringify(result, null, 2);
  }
  if (texts.length > 0) return texts.join("\n");
  if (isPlainObject(result) && result.structuredContent !== undefined) {
    return JSON.stringify(result.structuredContent, null, 2);
  }
  return JSON.stringify(result, null, 2);
}

function formatSchemaType(prop: unknown): string {
  if (!isPlainObject(prop)) return "any";
  if (Array.isArray(prop.enum) && prop.enum.length > 0) {
    return prop.enum.map((v) => JSON.stringify(v)).join(" | ");
  }
  if (typeof prop.type === "string") {
    if (prop.type === "array" && isPlainObject(prop.items) && typeof prop.items.type === "string") {
      return `${prop.items.type}[]`;
    }
    return prop.type;
  }
  if (Array.isArray(prop.type)) return prop.type.join(" | ");
  if (Array.isArray(prop.anyOf)) return prop.anyOf.map(formatSchemaType).join(" | ");
  if (Array.isArray(prop.oneOf)) return prop.oneOf.map(formatSchemaType).join(" | ");
  return "any";
}

function parseTimeoutSeconds(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_CALL_TIMEOUT_SECONDS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 3600) {
    throw new Error("--timeout must be a positive number of seconds (up to 3600)");
  }
  return n;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

interface ToolsBaseOptions {
  endpoint?: string;
  personal?: boolean;
  session?: string;
  output?: string;
  json?: boolean;
}

interface ToolsScopeSummary {
  scope: "personal" | "endpoint";
  endpoint: { id?: string; slug: string; name?: string } | null;
  label: string;
  endpointFlagHint: string;
}

function describeToolsScope(
  target: ResolvedToolsTarget,
  catalog?: Pick<McpCatalog, "scope" | "endpoint">,
  includeName = false,
): ToolsScopeSummary {
  if (target.mode === "endpoint") {
    const slug = target.endpoint.slug;
    return {
      scope: "endpoint",
      endpoint: includeName
        ? { id: target.endpoint.id, slug, name: target.endpoint.name }
        : { id: target.endpoint.id, slug },
      label: `endpoint "${slug}"`,
      endpointFlagHint: ` --endpoint ${slug}`,
    };
  }
  // If the caller invoked `heyditto tools` without --personal while holding an
  // endpoint-bound key (DITTO_API_KEY=ditto_inf_...), the backend serves that
  // endpoint's catalog (`scope: "endpoint"`, `endpoint: "<slug>"`). Report that
  // truthful server scope rather than falsely claiming personal scope; when
  // `scope === "personal"`, always report personal even if `endpoint` is set.
  const catalogSlug = catalog?.endpoint?.trim();
  if (!target.explicitPersonal && (catalog?.scope === "endpoint" || (!catalog?.scope && Boolean(catalogSlug)))) {
    return {
      scope: "endpoint",
      endpoint: catalogSlug ? { slug: catalogSlug } : null,
      label: catalogSlug ? `endpoint "${catalogSlug}"` : "endpoint",
      endpointFlagHint: catalogSlug ? ` --endpoint ${catalogSlug}` : "",
    };
  }
  return {
    scope: "personal",
    endpoint: null,
    label: "personal account",
    endpointFlagHint: "",
  };
}

export async function cmdToolsServers(options: ToolsBaseOptions): Promise<void> {
  const target = await resolveToolsTarget({ endpoint: options.endpoint, personal: options.personal });
  const sessionId = await resolveToolsSessionId(options.session);
  const catalog = await withToolsAuth(target, sessionId, (apiKey) =>
    fetchMcpCatalog(target.baseUrl, apiKey, sessionId),
  );
  const scopeInfo = describeToolsScope(target, catalog, true);
  const active = catalog.servers.filter((s) => s.tools.length > 0);
  const unavailable = Array.isArray(catalog.unavailable) ? catalog.unavailable : [];

  if (wantsJSON(options)) {
    writeJSON({
      scope: scopeInfo.scope,
      endpoint: scopeInfo.endpoint,
      sessionId,
      approvalMode: catalog.approvalMode,
      clientApprovals: catalog.clientApprovals,
      servers: active.map((s) => ({
        name: claudeServerName(s.name),
        alias: s.name,
        url: s.url,
        toolCount: s.tools.length,
        gatedCount: s.tools.filter((t) => t.approval).length,
        tools: s.tools,
      })),
      unavailable,
    });
    return;
  }

  for (const line of mcpUnavailableLines(catalog)) {
    process.stderr.write(`warning: ${line}\n`);
  }
  if (active.length === 0) {
    process.stdout.write(
      scopeInfo.scope === "personal"
        ? "No connected MCP servers on your personal account.\n"
        : `No connected MCP servers on ${scopeInfo.label}.\n`,
    );
    return;
  }
  printTable(
    ["SERVER", "ALIAS", "TOOLS", "GATED"],
    active.map((s) => [
      claudeServerName(s.name),
      s.name,
      String(s.tools.length),
      String(s.tools.filter((t) => t.approval).length),
    ]),
  );
  if (scopeInfo.scope === "personal") {
    process.stderr.write(
      "\nScope: personal account  (inspect tools with `heyditto tools list <server>`, or attach an endpoint with `--endpoint <slug>`)\n",
    );
  } else {
    process.stderr.write(
      `\nScope: ${scopeInfo.label}  (inspect tools with \`heyditto tools list <server>${scopeInfo.endpointFlagHint}\`)\n`,
    );
  }
}

export async function cmdToolsList(
  serverArg: string | undefined,
  options: ToolsBaseOptions & { search?: string },
): Promise<void> {
  const target = await resolveToolsTarget({ endpoint: options.endpoint, personal: options.personal });
  const sessionId = await resolveToolsSessionId(options.session);
  const search = options.search?.trim().toLowerCase() ?? "";

  if (!serverArg) {
    const catalog = await withToolsAuth(target, sessionId, (apiKey) =>
      fetchMcpCatalog(target.baseUrl, apiKey, sessionId),
    );
    const scopeInfo = describeToolsScope(target, catalog);
    const entries: Array<{
      server: string;
      alias: string;
      name: string;
      tier: string;
      approval: boolean;
    }> = [];
    for (const s of catalog.servers) {
      if (s.tools.length === 0) continue;
      const display = claudeServerName(s.name);
      for (const t of s.tools) {
        if (
          search &&
          !t.name.toLowerCase().includes(search) &&
          !s.name.toLowerCase().includes(search) &&
          !display.toLowerCase().includes(search)
        ) {
          continue;
        }
        entries.push({ server: display, alias: s.name, name: t.name, tier: t.tier, approval: t.approval });
      }
    }
    if (wantsJSON(options)) {
      writeJSON({
        scope: scopeInfo.scope,
        endpoint: scopeInfo.endpoint,
        sessionId,
        ...(search ? { search } : {}),
        tools: entries,
      });
      return;
    }
    for (const line of mcpUnavailableLines(catalog)) {
      process.stderr.write(`warning: ${line}\n`);
    }
    if (entries.length === 0) {
      const targetPhrase = scopeInfo.scope === "personal" ? "your personal account" : scopeInfo.label;
      process.stdout.write(
        search ? `No tools matching "${options.search}" on ${targetPhrase}.\n` : `No tools available on ${targetPhrase}.\n`,
      );
      return;
    }
    printTable(
      ["SERVER", "TOOL", "TIER", "APPROVAL"],
      entries.map((e) => [e.server, e.name, e.tier, e.approval ? "gated" : "auto"]),
    );
    return;
  }

  const { catalog, resolved, tools } = await withToolsAuth(target, sessionId, async (apiKey) => {
    const fetched = await fetchMcpCatalog(target.baseUrl, apiKey, sessionId);
    const resolvedServer = resolveCatalogServer(fetched, serverArg);
    const client = await connectCatalogServer(resolvedServer.server, target.baseUrl, apiKey, sessionId);
    try {
      const listed = await listAllServerTools(client);
      return { catalog: fetched, resolved: resolvedServer, tools: listed };
    } finally {
      await client.close().catch(() => undefined);
    }
  });
  const scopeInfo = describeToolsScope(target, catalog);

  const catalogByName = new Map<string, McpCatalogTool>(
    resolved.server.tools.map((t) => [t.name, t]),
  );

  const merged = tools
    .map((t) => {
      const meta = catalogByName.get(t.name);
      return {
        name: t.name,
        ...(t.title ? { title: t.title } : {}),
        ...(t.description ? { description: t.description } : {}),
        ...(meta ? { tier: meta.tier, approval: meta.approval } : {}),
        ...(t.inputSchema ? { inputSchema: t.inputSchema } : {}),
        ...(t.annotations ? { annotations: t.annotations } : {}),
      };
    })
    .filter((t) => {
      if (!search) return true;
      return (
        t.name.toLowerCase().includes(search) ||
        (t.title ?? "").toLowerCase().includes(search) ||
        (t.description ?? "").toLowerCase().includes(search)
      );
    });

  if (wantsJSON(options)) {
    writeJSON({
      scope: scopeInfo.scope,
      endpoint: scopeInfo.endpoint,
      sessionId,
      server: resolved.displayName,
      alias: resolved.alias,
      ...(search ? { search } : {}),
      tools: merged,
    });
    return;
  }

  if (merged.length === 0) {
    process.stdout.write(
      search
        ? `No tools matching "${options.search}" on ${resolved.displayName}.\n`
        : `No tools advertised by ${resolved.displayName}.\n`,
    );
    return;
  }
  printTable(
    ["TOOL", "APPROVAL", "DESCRIPTION"],
    merged.map((t) => [
      t.name,
      t.approval === undefined ? "" : t.approval ? "gated" : "auto",
      oneLine(t.description ?? t.title),
    ]),
  );
  process.stderr.write(
    `\nInspect one tool: \`heyditto tools describe ${resolved.alias} <tool>${scopeInfo.endpointFlagHint}\`\n`,
  );
}

export async function cmdToolsDescribe(
  serverArg: string,
  toolArg: string | undefined,
  options: ToolsBaseOptions,
): Promise<void> {
  const target = await resolveToolsTarget({ endpoint: options.endpoint, personal: options.personal });
  const sessionId = await resolveToolsSessionId(options.session);

  const { catalog, resolved, wantedTool, listed } = await withToolsAuth(target, sessionId, async (apiKey) => {
    const fetched = await fetchMcpCatalog(target.baseUrl, apiKey, sessionId);
    const { resolved: resolvedServer, toolName } = resolveServerAndTool(fetched, serverArg, toolArg);
    const client = await connectCatalogServer(resolvedServer.server, target.baseUrl, apiKey, sessionId);
    try {
      const tools = await listAllServerTools(client);
      return { catalog: fetched, resolved: resolvedServer, wantedTool: toolName, listed: tools };
    } finally {
      await client.close().catch(() => undefined);
    }
  });
  const scopeInfo = describeToolsScope(target, catalog);

  const match =
    listed.find((t) => t.name === wantedTool) ??
    listed.find((t) => t.name.toLowerCase() === wantedTool.toLowerCase());
  if (!match) {
    const needle = wantedTool.toLowerCase();
    const similar = listed
      .map((t) => t.name)
      .filter((n) => n.toLowerCase().includes(needle))
      .slice(0, 8);
    const hint = similar.length
      ? ` Matching tools: ${similar.join(", ")}`
      : listed.length > 0
        ? ` Available: ${listed.slice(0, 12).map((t) => t.name).join(", ")}${listed.length > 12 ? ` (+${listed.length - 12} more)` : ""}`
        : "";
    throw new Error(`tool "${wantedTool}" not found on ${resolved.displayName}.${hint}`);
  }

  const meta = resolved.server.tools.find((t) => t.name === match.name);
  if (options.output === "raw") {
    writeJSON(match);
    return;
  }
  if (wantsJSON(options)) {
    writeJSON({
      scope: scopeInfo.scope,
      endpoint: scopeInfo.endpoint,
      sessionId,
      server: resolved.displayName,
      alias: resolved.alias,
      tool: {
        name: match.name,
        ...(match.title ? { title: match.title } : {}),
        ...(match.description ? { description: match.description } : {}),
        ...(meta ? { tier: meta.tier, approval: meta.approval } : {}),
        inputSchema: match.inputSchema ?? { type: "object", properties: {} },
        ...(match.annotations ? { annotations: match.annotations } : {}),
      },
    });
    return;
  }

  process.stdout.write(`${resolved.displayName} / ${match.name}\n`);
  if (meta) {
    process.stdout.write(`tier: ${meta.tier}  approval: ${meta.approval ? "gated" : "auto"}\n`);
  }
  if (match.description) {
    process.stdout.write(`\n${match.description.trim()}\n`);
  }
  const schema = isPlainObject(match.inputSchema) ? match.inputSchema : undefined;
  const props = schema && isPlainObject(schema.properties) ? schema.properties : undefined;
  const required = new Set(
    schema && Array.isArray(schema.required)
      ? schema.required.filter((r): r is string => typeof r === "string")
      : [],
  );
  if (props && Object.keys(props).length > 0) {
    process.stdout.write("\nParameters:\n");
    printTable(
      ["NAME", "TYPE", "REQUIRED", "DESCRIPTION"],
      Object.entries(props).map(([key, def]) => [
        key,
        formatSchemaType(def),
        required.has(key) ? "yes" : "no",
        isPlainObject(def) && typeof def.description === "string" ? oneLine(def.description, 120) : "",
      ]),
    );
  }
  if (schema) {
    process.stdout.write(`\nInput schema:\n${JSON.stringify(schema, null, 2)}\n`);
  }
}

export interface ToolsCallOptions extends ToolCallInputOptions {
  endpoint?: string;
  personal?: boolean;
  session?: string;
  output?: string;
  timeout?: string;
  download?: string;
}

function looksLikePositionalJsonInput(token: string | undefined): boolean {
  if (!token) return false;
  const t = token.trim();
  return t === "-" || t.startsWith("@") || t.startsWith("{");
}

function shouldInspectSchemaForCall(
  resolved: ResolvedCatalogServer,
  toolName: string,
  args: Record<string, unknown>,
  argPairs: ReadonlyArray<[string, string]>,
): boolean {
  // Inspect schema when any `--arg` parsed as a non-string scalar (number,
  // boolean, null) so string IDs like `group_id=12345` stay strings.
  for (const [key] of argPairs) {
    const val = args[key];
    if (typeof val === "number" || typeof val === "boolean" || val === null) {
      return true;
    }
  }
  // Inspect schema when `operation_id` was omitted on a gated write or
  // download tool so the CLI can auto-mint a lowercase UUIDv4 when required.
  if (args.operation_id === undefined) {
    const meta = resolved.server.tools.find((t) => t.name === toolName);
    if (meta?.tier === "gated" || meta?.approval) return true;
    if (/(?:^|_)(?:send|reply|edit|delete|react|unlike|pin|unpin|create|vote|rsvp|add|download_attachment)(?:_|$)/i.test(toolName)) {
      return true;
    }
  }
  return false;
}

export async function cmdToolsCall(
  serverArg: string,
  toolArg: string | undefined,
  positionalInput: string | undefined,
  options: ToolsCallOptions,
): Promise<void> {
  const outputFormat = options.output ?? "text";
  const timeoutSeconds = parseTimeoutSeconds(options.timeout);
  const timeoutMs = timeoutSeconds * 1000;

  // Allow `heyditto tools call <unique_tool> [json-input]` without repeating the server name.
  let effectiveToolArg = toolArg;
  let effectiveInput = positionalInput;
  if (effectiveInput === undefined && looksLikePositionalJsonInput(effectiveToolArg)) {
    effectiveInput = effectiveToolArg;
    effectiveToolArg = undefined;
  }

  // Parse and validate local arguments BEFORE authenticating or minting an ephemeral key.
  const { args, argPairs } = await parseToolCallArgsDetailed(effectiveInput, options);

  const target = await resolveToolsTarget({ endpoint: options.endpoint, personal: options.personal });
  const sessionId = await resolveToolsSessionId(options.session);

  let resolvedToolName = effectiveToolArg?.trim() || serverArg.trim();

  const { resolvedTarget, downloadRefusal, renderedOutput } = await withToolsAuth(target, sessionId, async (apiKey) => {
    const catalog = await fetchMcpCatalog(target.baseUrl, apiKey, sessionId);
    const { resolved, toolName } = resolveServerAndTool(catalog, serverArg, effectiveToolArg);
    resolvedToolName = toolName;
    const client = await connectCatalogServer(resolved.server, target.baseUrl, apiKey, sessionId);
    let callResult: Awaited<ReturnType<Client["callTool"]>>;
    let downloadTarget: Exclude<DownloadTarget, { kind: "resource_link" }> | undefined;
    try {
      if (shouldInspectSchemaForCall(resolved, toolName, args, argPairs)) {
        try {
          const listed = await listAllServerTools(client);
          const match = listed.find((t) => t.name === toolName);
          if (match?.inputSchema) {
            applySchemaArgCoercion(args, argPairs, match.inputSchema);
            const generatedOperationId = applyAutoOperationId(args, match.inputSchema);
            if (generatedOperationId) {
              process.stderr.write(
                `note: auto-generated operation_id=${generatedOperationId} (re-run with --arg operation_id=${generatedOperationId} to retry safely)\n`,
              );
            }
          }
        } catch {
          // Best-effort schema inspection: older/minimal MCP servers may not serve tools/list.
        }
      }
      callResult = await client.callTool(
        { name: toolName, arguments: args },
        undefined,
        { timeout: timeoutMs },
      );
      if (callResult.isError) {
        const message = formatCallOutput(callResult, "text");
        // A connected third-party server's own limits are not Ditto's to explain.
        const limit = resolved.server.name === "ditto" ? await describePlanLimit(message) : undefined;
        throw new Error(limit ?? (message || `tool "${toolName}" returned an error`));
      }
      if (options.download !== undefined) {
        const rawTarget = extractDownloadTarget(callResult);
        if (rawTarget?.kind === "resource_link") {
          const refusal = extractDownloadRefusal(callResult);
          try {
            const readRes = await client.readResource({ uri: rawTarget.uri }, { timeout: timeoutMs });
            downloadTarget = extractResourceReadTarget(readRes, {
              filename: rawTarget.filename,
              mimeType: rawTarget.mimeType,
            });
          } catch (error) {
            const readError = sanitizeResourceReadError(error, rawTarget.uri);
            if (!refusal) throw readError;
            throw new Error(
              `${sanitizeSecret(redactUrlsInText(refusal), apiKey)} (resources/read failed: ${sanitizeSecret(readError.message, apiKey)})`,
            );
          }
          if (!downloadTarget && !refusal) {
            throw new Error("resource link did not return downloadable content");
          }
        } else if (rawTarget) {
          downloadTarget = rawTarget;
        }
      }
    } finally {
      await client.close().catch(() => undefined);
    }
    const rawRefusal = options.download !== undefined && !downloadTarget ? extractDownloadRefusal(callResult) : undefined;
    return {
      resolvedTarget: downloadTarget,
      downloadRefusal: rawRefusal ? sanitizeSecret(redactUrlsInText(rawRefusal), apiKey) : undefined,
      renderedOutput: sanitizeSecret(formatCallOutput(callResult, outputFormat), apiKey),
    };
  });

  if (options.download !== undefined) {
    if (!resolvedTarget) {
      throw new Error(
        downloadRefusal ??
          `tool "${resolvedToolName}" did not return a downloadable file payload (expected downloaded_file_content.s3url, download_url, resource_link, or binary resource)`,
      );
    }
    const downloaded = await downloadToolPayload(resolvedTarget, options.download, { timeoutMs });
    if (outputFormat === "json" || outputFormat === "raw") {
      writeJSON(downloaded);
    } else {
      const mimeNote = downloaded.contentType ? ` (${downloaded.contentType})` : "";
      process.stdout.write(`Downloaded ${downloaded.bytes} bytes to ${downloaded.path}${mimeNote}\n`);
    }
    return;
  }

  process.stdout.write(`${renderedOutput}\n`);
}

export interface ToolsReadResourceOptions extends ToolsBaseOptions {
  timeout?: string;
  download?: string;
}

export async function cmdToolsReadResource(
  serverArg: string,
  uriArg: string,
  options: ToolsReadResourceOptions,
): Promise<void> {
  const outputFormat = options.output === "raw" ? "raw" : wantsJSON(options) ? "json" : "text";
  const timeoutSeconds = parseTimeoutSeconds(options.timeout);
  const timeoutMs = timeoutSeconds * 1000;
  const uri = uriArg.trim();
  if (!uri) throw new Error("provide a resource URI");

  const target = await resolveToolsTarget({ endpoint: options.endpoint, personal: options.personal });
  const sessionId = await resolveToolsSessionId(options.session);

  const readRes = await withToolsAuth(target, sessionId, async (apiKey) => {
    const catalog = await fetchMcpCatalog(target.baseUrl, apiKey, sessionId);
    const resolved = resolveCatalogServer(catalog, serverArg);
    const client = await connectCatalogServer(resolved.server, target.baseUrl, apiKey, sessionId);
    try {
      const res = await client.readResource({ uri }, { timeout: timeoutMs });
      return options.download === undefined
        ? (JSON.parse(redactSealedObjectUrlsInText(sanitizeSecret(JSON.stringify(res), apiKey))) as typeof res)
        : res;
    } catch (error) {
      throw sanitizeResourceReadError(error, uri);
    } finally {
      await client.close().catch(() => undefined);
    }
  });

  if (options.download !== undefined) {
    const target = extractResourceReadTarget(readRes);
    if (!target) {
      throw new Error("resource did not return downloadable content");
    }
    const downloaded = await downloadToolPayload(target, options.download, { timeoutMs });
    if (outputFormat === "json" || outputFormat === "raw") {
      writeJSON(downloaded);
    } else {
      const mimeNote = downloaded.contentType ? ` (${downloaded.contentType})` : "";
      process.stdout.write(`Downloaded ${downloaded.bytes} bytes to ${downloaded.path}${mimeNote}\n`);
    }
    return;
  }

  if (outputFormat === "raw" || outputFormat === "json") {
    writeJSON(readRes);
    return;
  }
  const contents = Array.isArray(readRes.contents) ? readRes.contents : [];
  for (const item of contents) {
    if ("text" in item && typeof item.text === "string") {
      process.stdout.write(`${item.text}\n`);
      return;
    }
    if ("blob" in item && typeof item.blob === "string") {
      const bytes = Buffer.from(item.blob, "base64").length;
      const mimeNote = typeof item.mimeType === "string" && item.mimeType ? ` (${item.mimeType})` : "";
      process.stdout.write(`Binary resource (${bytes} bytes${mimeNote}). Pass --download <path-or-dir> to save it to disk.\n`);
      return;
    }
  }
  writeJSON(readRes);
}

// ---------------------------------------------------------------------------
// Personal MCP policy commands (`heyditto tools policy`)
// ---------------------------------------------------------------------------

function parseRuleListFlags(values: string[] | undefined): string[] {
  if (!values || values.length === 0) return [];
  const out: string[] = [];
  for (const raw of values) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

const PERSONAL_POLICY_MODE_STRICTNESS: Record<ToolApprovalMode, number> = {
  off: 0,
  warn: 1,
  park: 2,
};

function canonicalRule(raw: string): string {
  const norm = raw.trim().toLowerCase();
  return norm.startsWith("mcp__ditto__") ? norm.slice("mcp__ditto__".length) : norm;
}

function normalizedRuleSet(rules: readonly string[] | undefined): Set<string> {
  const out = new Set<string>();
  for (const raw of rules ?? []) {
    const norm = canonicalRule(raw);
    if (norm) out.add(norm);
  }
  return out;
}

function applyRuleListPatch(
  current: readonly string[],
  replace: readonly string[] | undefined,
  add: readonly string[] | undefined,
  remove: readonly string[] | undefined,
): Set<string> {
  if (replace !== undefined) return normalizedRuleSet(replace);
  const next = normalizedRuleSet(current);
  // Match backend applyCaseInsensitiveRuleDelta semantics: add first, then remove
  // (remove overrides add when the same rule appears in both flags).
  for (const raw of add ?? []) {
    const norm = canonicalRule(raw);
    if (norm) next.add(norm);
  }
  for (const raw of remove ?? []) {
    const norm = canonicalRule(raw);
    if (norm) next.delete(norm);
  }
  return next;
}

/**
 * Reports whether `patch` loosens any approval control compared to `current`.
 * Tightening and no-op updates return false and stay on the CLI; loosening
 * directs the caller to the Developer Console.
 */
export function wouldLoosenPersonalPolicy(
  current: PersonalMcpPolicy,
  patch: UpdatePersonalMcpPolicyInput,
): boolean {
  const currentMode = current.toolApprovalMode ?? "park";
  const nextMode = patch.toolApprovalMode ?? currentMode;
  if (PERSONAL_POLICY_MODE_STRICTNESS[nextMode] < PERSONAL_POLICY_MODE_STRICTNESS[currentMode]) {
    return true;
  }

  const nextClientApprovals = patch.clientApprovals ?? current.clientApprovals;
  if (!current.clientApprovals && nextClientApprovals) {
    return true;
  }

  const currentAuto = normalizedRuleSet(current.autoApproveTools);
  const nextAuto = applyRuleListPatch(
    current.autoApproveTools,
    patch.autoApproveTools,
    patch.addAutoApproveTools,
    patch.removeAutoApproveTools,
  );
  for (const rule of nextAuto) {
    if (!currentAuto.has(rule)) return true;
  }

  const currentDeny = normalizedRuleSet(current.toolDeny);
  const nextDeny = applyRuleListPatch(
    current.toolDeny,
    patch.toolDeny,
    patch.addToolDeny,
    patch.removeToolDeny,
  );
  for (const rule of currentDeny) {
    if (!nextDeny.has(rule)) return true;
  }

  return false;
}

function formatPersonalPolicyText(policy: PersonalMcpPolicy): string {
  const lines = [
    `Scope:            personal account (/v1/mcp)`,
    `Approval mode:    ${policy.toolApprovalMode}`,
    `Client approvals: ${policy.clientApprovals ? "on" : "off"}`,
    `Auto-approve:     ${policy.autoApproveTools.length > 0 ? policy.autoApproveTools.join(", ") : "(none)"}`,
    `Deny rules:       ${policy.toolDeny.length > 0 ? policy.toolDeny.join(", ") : "(none)"}`,
  ];
  if (policy.updatedAt) {
    lines.push(`Updated:          ${policy.updatedAt}`);
  }
  return `${lines.join("\n")}\n`;
}

async function cmdToolsPolicyShow(options: { json?: boolean; output?: string }): Promise<void> {
  const { key } = await resolveApiKey().catch(() => ({ key: undefined }));
  let policy: PersonalMcpPolicy;
  try {
    policy = await getPersonalMcpPolicy();
  } catch (error) {
    throw sanitizeError(error, key ?? "");
  }
  if (wantsJSON(options)) {
    writeJSON(policy);
    return;
  }
  process.stdout.write(formatPersonalPolicyText(policy));
}

async function cmdToolsPolicySet(options: {
  approvalMode?: string;
  autoApprove?: string[];
  addAutoApprove?: string[];
  removeAutoApprove?: string[];
  clearAutoApprove?: boolean;
  deny?: string[];
  addDeny?: string[];
  removeDeny?: string[];
  clearDeny?: boolean;
  clientApprovals?: boolean;
  json?: boolean;
  output?: string;
}): Promise<void> {
  const patch: UpdatePersonalMcpPolicyInput = {};

  if (options.approvalMode !== undefined) {
    const mode = options.approvalMode.trim().toLowerCase() as ToolApprovalMode;
    if (!TOOL_APPROVAL_MODES.includes(mode)) {
      throw new Error(`--approval-mode must be one of: ${TOOL_APPROVAL_MODES.join(", ")}`);
    }
    patch.toolApprovalMode = mode;
  }

  const replaceAuto = parseRuleListFlags(options.autoApprove);
  const addAuto = parseRuleListFlags(options.addAutoApprove);
  const removeAuto = parseRuleListFlags(options.removeAutoApprove);
  const hasReplaceAuto = options.autoApprove !== undefined || options.clearAutoApprove === true;
  if (options.autoApprove !== undefined && options.clearAutoApprove) {
    throw new Error("cannot combine --auto-approve with --clear-auto-approve");
  }
  if (hasReplaceAuto && (addAuto.length > 0 || removeAuto.length > 0)) {
    throw new Error("cannot combine --auto-approve/--clear-auto-approve with --add-auto-approve or --remove-auto-approve");
  }
  if (options.clearAutoApprove) {
    patch.autoApproveTools = [];
  } else if (options.autoApprove !== undefined) {
    patch.autoApproveTools = replaceAuto;
  } else {
    if (addAuto.length > 0) patch.addAutoApproveTools = addAuto;
    if (removeAuto.length > 0) patch.removeAutoApproveTools = removeAuto;
  }

  const replaceDeny = parseRuleListFlags(options.deny);
  const addDeny = parseRuleListFlags(options.addDeny);
  const removeDeny = parseRuleListFlags(options.removeDeny);
  const hasReplaceDeny = options.deny !== undefined || options.clearDeny === true;
  if (options.deny !== undefined && options.clearDeny) {
    throw new Error("cannot combine --deny with --clear-deny");
  }
  if (hasReplaceDeny && (addDeny.length > 0 || removeDeny.length > 0)) {
    throw new Error("cannot combine --deny/--clear-deny with --add-deny or --remove-deny");
  }
  if (options.clearDeny) {
    patch.toolDeny = [];
  } else if (options.deny !== undefined) {
    patch.toolDeny = replaceDeny;
  } else {
    if (addDeny.length > 0) patch.addToolDeny = addDeny;
    if (removeDeny.length > 0) patch.removeToolDeny = removeDeny;
  }

  if (options.clientApprovals !== undefined) {
    patch.clientApprovals = options.clientApprovals;
  }

  if (Object.keys(patch).length === 0) {
    throw new Error(
      "specify at least one setting to update (e.g. --approval-mode park, --add-deny 'discord_delete_*', --remove-auto-approve 'discord_*', or --no-client-approvals)",
    );
  }

  const { key } = await resolveApiKey().catch(() => ({ key: undefined }));
  let current: PersonalMcpPolicy;
  try {
    current = await getPersonalMcpPolicy();
  } catch (error) {
    throw sanitizeError(error, key ?? "");
  }

  if (wouldLoosenPersonalPolicy(current, patch)) {
    const url = personalToolsPolicyURL();
    const message =
      "Changes that loosen your personal tools policy are saved in a signed-in browser session.";
    if (wantsJSON(options)) {
      writeJSON({
        error: "browser_confirmation_required",
        message,
        url,
      });
      process.exitCode = 1;
      return;
    }
    process.stderr.write(
      `${message}\n\nOpen in your browser to update your personal tools policy:\n  ${url}\n`,
    );
    process.exitCode = 1;
    return;
  }

  let updated: PersonalMcpPolicy;
  try {
    updated = await updatePersonalMcpPolicy(patch);
  } catch (error) {
    throw sanitizeError(error, key ?? "");
  }
  if (wantsJSON(options)) {
    writeJSON(updated);
    return;
  }
  process.stdout.write(formatPersonalPolicyText(updated));
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

function collectOption(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

export function registerToolsCommands(
  program: Command,
  addExamples: (c: Command, ex: string) => Command,
  outputOption: () => Option,
): void {
  const tools = program
    .command("tools")
    .description("discover, inspect, and invoke connected-app MCP tools from the shell")
    .summary("connected-app MCP tools")
    .showHelpAfterError()
    .addHelpText(
      "after",
      `
Inside a repository whose \`.ditto/config.toml\` sets \`default_endpoint\`,
\`heyditto tools\` attaches to that Router endpoint automatically (matching
\`heyditto claude\` and \`heyditto codex\`). Outside a configured repository,
\`heyditto tools\` defaults to your signed-in personal Ditto account (connected
apps, personal custom MCP servers, and personal chat connectors).

Inspect or tighten your personal account's approval rules with \`heyditto tools
policy\` (use the Developer Console to loosen rules or auto-approve tools).
Endpoint mode mints a one-hour ephemeral key, never prints it, and revokes it on
exit. Pass \`--personal\` to use your personal account even when inside a \`.ditto\`
repository or when \`DITTO_PROFILE\` is set.

Precedence: \`--personal\` (errors with \`--endpoint\` or \`--profile\`) >
\`--endpoint\` > \`--profile\` / \`DITTO_PROFILE\` > repo \`.ditto/config.toml\`
\`default_endpoint\` > personal account (default).

Server names accept both canonical names (\`ditto-googledrive\`) and short
aliases (\`googledrive\`, \`google-drive\`, \`gmail\`, \`ditto\`).

Note: native Ditto MCP tools on \`/mcp\` (such as memory, agents, workflows, and
\`subnet_discord_*\`) also have first-class CLI commands like \`heyditto subnet-discord\`
and are configured directly via \`heyditto config\`.`,
    );

  const serversCmd = addProfileOption(
    tools
      .command("servers", { isDefault: true })
      .description("list connected MCP servers (personal account by default, or on an attached endpoint)")
      .option("-e, --endpoint <endpoint>", "attach to a specific Router endpoint (slug, name, or id) instead of personal account tools")
      .option("--personal", "use personal account tools even if DITTO_PROFILE is set")
      .option("--session <id>", "MCP session id (default: T3CODE_THREAD_ID, active session, or auto-generated)")
      .option("--json", "print machine-readable JSON output")
      .addOption(outputOption())
      .action(cmdToolsServers),
  );
  addExamples(
    serversCmd,
    `  heyditto tools
  heyditto tools --personal --json
  heyditto tools --endpoint my-endpoint --json`,
  );

  const listCmd = addProfileOption(
    tools
      .command("list")
      .alias("ls")
      .description("list tools on one connected MCP server (or across all servers when omitted)")
      .argument("[server]", "MCP server name or alias (e.g. googledrive, ditto-googledrive, ditto)")
      .option("-s, --search <query>", "filter tools by substring match on name or description")
      .option("-e, --endpoint <endpoint>", "attach to a specific Router endpoint (slug, name, or id) instead of personal account tools")
      .option("--personal", "use personal account tools even if DITTO_PROFILE is set")
      .option("--session <id>", "MCP session id (default: T3CODE_THREAD_ID, active session, or auto-generated)")
      .option("--json", "print machine-readable JSON output")
      .addOption(outputOption())
      .action(cmdToolsList),
  );
  addExamples(
    listCmd,
    `  heyditto tools list googledrive
  heyditto tools list googledrive --search download
  heyditto tools list --search gmail --json
  heyditto tools list --endpoint my-endpoint`,
  );

  const describeCmd = addProfileOption(
    tools
      .command("describe")
      .alias("schema")
      .alias("inspect")
      .alias("show")
      .description("inspect one tool's description, required parameters, and JSON input schema")
      .argument("<server>", "MCP server name/alias (or a unique tool name across all servers)")
      .argument("[tool]", "tool name or unprefixed shorthand (e.g. send_message on discord)")
      .option("-e, --endpoint <endpoint>", "attach to a specific Router endpoint (slug, name, or id) instead of personal account tools")
      .option("--personal", "use personal account tools even if DITTO_PROFILE is set")
      .option("--session <id>", "MCP session id (default: T3CODE_THREAD_ID, active session, or auto-generated)")
      .option("--json", "print machine-readable JSON output")
      .addOption(outputOption())
      .action(cmdToolsDescribe),
  );
  addExamples(
    describeCmd,
    `  heyditto tools describe googledrive download_file
  heyditto tools describe discord send_message
  heyditto tools describe discord_send_message
  heyditto tools schema gmail search_messages --json`,
  );

  const callCmd = addProfileOption(
    tools
      .command("call")
      .alias("run")
      .alias("invoke")
      .description("call a tool on a connected MCP server over Streamable HTTP")
      .argument("<server>", "MCP server name/alias (or a unique tool name across all servers)")
      .argument("[tool]", "tool name or unprefixed shorthand (e.g. send_message on discord)")
      .argument("[input]", "optional JSON object, @file.json, or - for stdin")
      .option("--json <payload>", "tool arguments as a JSON object string, @file.json, or - for stdin")
      .option("--stdin", "read tool arguments JSON object from stdin")
      .option(
        "-a, --arg <key=value>",
        "set one tool argument (repeatable; schema-aware for strings/IDs, parses safe numbers/booleans/JSON)",
        collectOption,
      )
      .option(
        "--raw-arg <key=value>",
        "set one string tool argument without JSON parsing (repeatable)",
        collectOption,
      )
      .option(
        "--arg-stdin <key>",
        "read raw UTF-8 stdin into one string tool argument (e.g. --arg-stdin text for multiline messages)",
      )
      .option(
        "--arg-file <key=path>",
        "read a UTF-8 file verbatim into one string tool argument (repeatable; precedence: --arg < --raw-arg < --arg-file < --arg-stdin)",
        collectOption,
      )
      .option(
        "--download <path-or-dir>",
        "stream a returned presigned file (e.g. download_url, downloaded_file_content.s3url), MCP resource_link, or binary resource to disk without printing presigned URLs",
      )
      .option("--timeout <seconds>", `tool call timeout in seconds (default ${DEFAULT_CALL_TIMEOUT_SECONDS})`)
      .option("-e, --endpoint <endpoint>", "attach to a specific Router endpoint (slug, name, or id) instead of personal account tools")
      .option("--personal", "use personal account tools even if DITTO_PROFILE is set")
      .option("--session <id>", "MCP session id (default: T3CODE_THREAD_ID, active session, or auto-generated)")
      .addOption(outputOption())
      .action(cmdToolsCall),
  );
  addExamples(
    callCmd,
    `  heyditto tools call googledrive list_files --arg page_size=10 --output json
  heyditto tools call googledrive download_file --arg file_id=1abc --download ./downloads/
  heyditto tools call discord send_message -a channel_id=1499448472246419608 --arg-stdin text <<'EOF'
  heyditto tools call slack download_attachment -a source_id=F0123456789 --download ./downloads/
  heyditto tools call gmail search_messages --json '{"query":"from:alice"}' --output json
  echo '{"query":"roadmap"}' | heyditto tools call googledrive search_files --stdin --output json
  heyditto tools call jira create_issue @issue.json --output json
  heyditto tools call ditto search_instagram --arg hashtag=bittensor --arg num_results=5`,
  );

  const readResourceCmd = addProfileOption(
    tools
      .command("read-resource")
      .alias("resource")
      .description("read an MCP resource URI from a connected MCP server (supports --download)")
      .argument("<server>", "MCP server name or alias (e.g. slack, ditto-slack, ditto)")
      .argument("<uri>", "MCP resource URI (e.g. ditto-slack://attachments/...)")
      .option("--download <path-or-dir>", "write the returned resource bytes to disk")
      .option("--timeout <seconds>", `resource read timeout in seconds (default ${DEFAULT_CALL_TIMEOUT_SECONDS})`)
      .option("-e, --endpoint <endpoint>", "attach to a specific Router endpoint (slug, name, or id) instead of personal account tools")
      .option("--personal", "use personal account tools even if DITTO_PROFILE is set")
      .option("--session <id>", "MCP session id (default: T3CODE_THREAD_ID, active session, or auto-generated)")
      .option("--json", "print machine-readable JSON output")
      .addOption(outputOption())
      .action(cmdToolsReadResource),
  );
  addExamples(
    readResourceCmd,
    `  heyditto tools read-resource slack ditto-slack://attachments/<conn>/<binding>/<session>/<message>/<source_id> --download ./downloads/`,
  );

  const refreshCmd = addProfileOption(
    tools
      .command("refresh")
      .description("re-query tools/list on one or all custom MCP servers (personal or organization)")
      .argument("[server]", "custom MCP server name, prefix, or id (omit with --all)")
      .option("--all", "refresh all enabled custom MCP servers in scope")
      .option("--personal", "limit to your personal custom MCP servers")
      .option("--org <org>", "organization slug or id")
      .option("--json", "print machine-readable JSON output")
      .addOption(outputOption())
      .action(cmdMCPRefresh),
  );
  addExamples(
    refreshCmd,
    `  heyditto tools refresh linear
  heyditto tools refresh Linear --org acme
  heyditto tools refresh --all --json`,
  );

  const policyCmd = tools
    .command("policy")
    .description("view or update your personal account MCP approval policy (/v1/mcp)")
    .showHelpAfterError();

  const policyShowCmd = policyCmd
    .command("show", { isDefault: true })
    .description("show your current personal account MCP approval policy")
    .option("--json", "print machine-readable JSON output")
    .addOption(outputOption())
    .action(cmdToolsPolicyShow);
  addExamples(
    policyShowCmd,
    `  heyditto tools policy
  heyditto tools policy --json`,
  );

  const policySetCmd = policyCmd
    .command("set")
    .description("tighten your personal account MCP approval policy (loosening is done in the Developer Console)")
    .option("--approval-mode <mode>", `approval mode for gated tools (${TOOL_APPROVAL_MODES.join(" | ")})`)
    .option("--auto-approve <rules>", "replace auto-approve tool list (repeatable or comma-separated; subset only from CLI)", collectOption)
    .option("--add-auto-approve <rules>", "add auto-approve rules (opens Developer Console link)", collectOption)
    .option("--remove-auto-approve <rules>", "remove entries from auto-approve", collectOption)
    .option("--clear-auto-approve", "clear all auto-approve rules")
    .option("--deny <rules>", "replace deny rule list (repeatable or comma-separated)", collectOption)
    .option("--add-deny <rules>", "add deny rules (e.g. discord_delete_*)", collectOption)
    .option("--remove-deny <rules>", "remove deny rules (opens Developer Console link)", collectOption)
    .option("--clear-deny", "clear all deny rules (opens Developer Console link)")
    .option("--client-approvals", "let the client handle approval prompts (opens Developer Console link)")
    .option("--no-client-approvals", "keep Ditto's server-side approval gate on personal /v1/mcp")
    .option("--json", "print machine-readable JSON output")
    .addOption(outputOption())
    .action(cmdToolsPolicySet);
  addExamples(
    policySetCmd,
    `  heyditto tools policy set --approval-mode park
  heyditto tools policy set --add-deny 'discord_delete_*'
  heyditto tools policy set --remove-auto-approve 'discord_*'
  heyditto tools policy set --no-client-approvals`,
  );
}
