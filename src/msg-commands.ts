import { readAttachments, uploadAttachments, uuidPattern } from "./msg-attachments.js";
import { readFile } from "node:fs/promises";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Command, Option } from "commander";
import { fetchMcpCatalog } from "./agents/claude-mcp.js";
import { addProfileOption } from "./profiles.js";
import {
  type DownloadTarget,
  type McpListedTool,
  applyAutoOperationId,
  connectCatalogServer,
  downloadToolPayload,
  extractDownloadTarget,
  extractResourceReadTarget,
  listAllServerTools,
  redactUrl,
  resolveCatalogServer,
  resolveMcpEndpoint,
  resolveToolsSessionId,
  sanitizeSecret,
  withEphemeralMcpKey,
} from "./tools-commands.js";

const DEFAULT_TIMEOUT_MS = 120_000;

export type ChatPlatformId = "discord" | "slack" | "telegram" | "whatsapp" | "googlemessages" | "groupme";

interface PlatformSpec {
  id: ChatPlatformId;
  serverAlias: string;
  listConnectionsTool: string;
  listChatsTool: string;
  listDmChatsTool?: string;
  readTool: string;
  searchChatTool: string;
  searchAllTool?: string;
  sendTool: string;
  reactTool?: string;
  unlikeTool?: string;
  editTool?: string;
  deleteTool?: string;
  downloadTool?: string;
  /** Uses live Desktop `channel_id` / `account_id` when desktop is online. */
  supportsDesktopRelay?: boolean;
}

const PLATFORMS: Record<ChatPlatformId, PlatformSpec> = {
  discord: {
    id: "discord",
    serverAlias: "discord",
    listConnectionsTool: "discord_list_connections",
    listChatsTool: "discord_list_channels",
    readTool: "discord_read_messages",
    searchChatTool: "discord_search_messages",
    searchAllTool: "discord_search_chats",
    sendTool: "discord_send_message",
    reactTool: "discord_react_message",
    editTool: "discord_edit_message",
    deleteTool: "discord_delete_message",
    supportsDesktopRelay: true,
  },
  slack: {
    id: "slack",
    serverAlias: "slack",
    listConnectionsTool: "slack_list_connections",
    listChatsTool: "slack_list_threads",
    readTool: "slack_read_messages",
    searchChatTool: "slack_search_messages",
    searchAllTool: "slack_search_chats",
    sendTool: "slack_send_message",
    downloadTool: "slack_download_attachment",
  },
  telegram: {
    id: "telegram",
    serverAlias: "telegram",
    listConnectionsTool: "telegram_list_connections",
    listChatsTool: "telegram_list_conversations",
    readTool: "telegram_read_messages",
    searchChatTool: "telegram_search_messages",
    searchAllTool: "telegram_search_chats",
    sendTool: "telegram_send_message",
    reactTool: "telegram_react_message",
    editTool: "telegram_edit_message",
    deleteTool: "telegram_delete_message",
    downloadTool: "telegram_read_attachment",
  },
  whatsapp: {
    id: "whatsapp",
    serverAlias: "whatsapp",
    listConnectionsTool: "whatsapp_list_connections",
    listChatsTool: "whatsapp_list_conversations",
    readTool: "whatsapp_read_messages",
    searchChatTool: "whatsapp_search_messages",
    searchAllTool: "whatsapp_search_chats",
    sendTool: "whatsapp_send_message",
    reactTool: "whatsapp_react_message",
  },
  googlemessages: {
    id: "googlemessages",
    serverAlias: "googlemessages",
    listConnectionsTool: "google_messages_list_connections",
    listChatsTool: "google_messages_list_conversations",
    readTool: "google_messages_read_messages",
    searchChatTool: "google_messages_search_messages",
    searchAllTool: "google_messages_search_chats",
    sendTool: "google_messages_send_message",
    supportsDesktopRelay: true,
  },
  groupme: {
    id: "groupme",
    serverAlias: "groupme",
    listConnectionsTool: "groupme_list_connections",
    listChatsTool: "groupme_list_groups",
    listDmChatsTool: "groupme_list_chats",
    readTool: "groupme_read_messages",
    searchChatTool: "groupme_search_messages",
    sendTool: "groupme_send_message",
    reactTool: "groupme_react_message",
    unlikeTool: "groupme_unlike_message",
    editTool: "groupme_edit_message",
    deleteTool: "groupme_delete_message",
    downloadTool: "groupme_download_attachment",
  },
};

const PLATFORM_ALIASES: Record<string, ChatPlatformId> = {
  discord: "discord",
  dc: "discord",
  "ditto-discord": "discord",
  slack: "slack",
  sl: "slack",
  "ditto-slack": "slack",
  telegram: "telegram",
  tg: "telegram",
  "ditto-telegram": "telegram",
  whatsapp: "whatsapp",
  wa: "whatsapp",
  "ditto-whatsapp": "whatsapp",
  googlemessages: "googlemessages",
  "google-messages": "googlemessages",
  google_messages: "googlemessages",
  "ditto-googlemessages": "googlemessages",
  sms: "googlemessages",
  rcs: "googlemessages",
  gm: "googlemessages",
  groupme: "groupme",
  "ditto-groupme": "groupme",
};

export function resolveChatPlatform(raw: string): PlatformSpec {
  const norm = raw.trim().toLowerCase();
  const id = PLATFORM_ALIASES[norm];
  if (!id) {
    throw new Error(
      `unknown chat platform "${raw}". Supported: discord, slack, telegram, whatsapp, googlemessages (sms), groupme`,
    );
  }
  return PLATFORMS[id];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseToolResultJson(res: unknown): unknown {
  if (!isRecord(res)) return res;
  if (res.structuredContent !== undefined) return res.structuredContent;
  const content = Array.isArray(res.content) ? res.content : [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      try {
        return JSON.parse(block.text) as unknown;
      } catch {
        return { text: block.text };
      }
    }
  }
  return res;
}

function extractErrorText(res: unknown): string {
  if (!isRecord(res)) return String(res);
  const content = Array.isArray(res.content) ? res.content : [];
  const texts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    }
  }
  return texts.join("\n") || JSON.stringify(res);
}

async function callMcpJson(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<{ raw: Awaited<ReturnType<Client["callTool"]>>; data: unknown }> {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs });
  if (res.isError) {
    throw new Error(extractErrorText(res) || `tool "${name}" returned an error`);
  }
  return { raw: res, data: parseToolResultJson(res) };
}

function schemaHasProp(tool: McpListedTool | undefined, key: string): boolean {
  const props = tool?.inputSchema && isRecord(tool.inputSchema.properties) ? tool.inputSchema.properties : undefined;
  return Boolean(props && key in props);
}

function schemaRequires(tool: McpListedTool | undefined, key: string): boolean {
  const req = tool?.inputSchema && Array.isArray(tool.inputSchema.required) ? tool.inputSchema.required : [];
  return req.includes(key);
}

export interface ResolvedAccountContext {
  mode: "desktop" | "cloud";
  accountId?: string;
  connectionId?: string;
  accountBinding?: string;
  explicit?: boolean;
}

export function pickAccountFromListResponse(
  platform: ChatPlatformId,
  payload: unknown,
  requestedAccount: string | undefined,
): ResolvedAccountContext {
  const wanted = requestedAccount?.trim().toLowerCase();

  // Desktop-capable platforms return `{ local_accounts: [...], connections: [...], desktop_relay_connected }`
  if (isRecord(payload) && (Array.isArray(payload.local_accounts) || Array.isArray(payload.connections))) {
    const locals = (Array.isArray(payload.local_accounts) ? payload.local_accounts : [])
      .filter((a): a is Record<string, unknown> => isRecord(a) && a.connected !== false);
    const clouds = (Array.isArray(payload.connections) ? payload.connections : [])
      .filter((c): c is Record<string, unknown> => isRecord(c));

    const matchLocal = (a: Record<string, unknown>) => {
      const id = String(a.account_id ?? a.accountId ?? "").toLowerCase();
      const handle = String(a.handle ?? "").toLowerCase();
      const name = String(a.displayName ?? a.display_name ?? "").toLowerCase();
      return wanted ? id === wanted || handle === wanted || `@${handle}` === wanted || name === wanted : true;
    };
    const matchCloud = (c: Record<string, unknown>) => {
      const id = String(c.connection_id ?? c.id ?? "").toLowerCase();
      const label = String(c.label ?? "").toLowerCase();
      return wanted ? id === wanted || label === wanted : true;
    };

    if (wanted) {
      if (locals.filter(matchLocal).length + clouds.filter(matchCloud).length > 1) {
        throw new Error(`ambiguous ${platform} account; pass a unique --account ID`);
      }
      const localHit = locals.find(matchLocal);
      if (localHit) {
        return { mode: "desktop", accountId: String(localHit.account_id ?? localHit.accountId), explicit: true };
      }
      const cloudHit = clouds.find(matchCloud);
      if (cloudHit) {
        return {
          mode: "cloud",
          connectionId: String(cloudHit.connection_id ?? cloudHit.id),
          accountBinding: typeof (cloudHit.account_binding ?? cloudHit.accountBinding) === "string"
            ? String(cloudHit.account_binding ?? cloudHit.accountBinding)
            : undefined,
          explicit: true,
        };
      }
      throw new Error(`no ${platform} account matching "${requestedAccount}"`);
    }

    if (locals.length === 1) {
      return { mode: "desktop", accountId: String(locals[0].account_id ?? locals[0].accountId) };
    }
    if (locals.length > 1) {
      const choices = locals
        .map((a) => `${a.account_id ?? a.accountId} (${a.displayName ?? a.handle ?? "account"})`)
        .join(", ");
      throw new Error(`multiple ${platform} accounts connected (${choices}); select one with --account <id|handle>`);
    }
    if (clouds.length === 1) {
      return {
        mode: "cloud",
        connectionId: String(clouds[0].connection_id ?? clouds[0].id),
        accountBinding: typeof (clouds[0].account_binding ?? clouds[0].accountBinding) === "string"
          ? String(clouds[0].account_binding ?? clouds[0].accountBinding)
          : undefined,
      };
    }
    if (clouds.length > 1) {
      const choices = clouds.map((c) => `${c.connection_id ?? c.id} (${c.label ?? "connection"})`).join(", ");
      throw new Error(`multiple ${platform} connections found (${choices}); select one with --account <id|label>`);
    }
    throw new Error(`no connected ${platform} account found`);
  }

  // Array of AppConnection rows (Slack, Telegram, WhatsApp, GroupMe)
  const list = Array.isArray(payload) ? payload.filter(isRecord) : [];
  const pool = list.filter((c) => !c.status || c.status === "connected");
  if (wanted) {
    const hits = pool.filter((c) => {
      const id = String(c.connection_id ?? c.id ?? "").toLowerCase();
      const label = String(c.label ?? "").toLowerCase();
      return id === wanted || label === wanted;
    });
    if (hits.length > 1) throw new Error(`ambiguous ${platform} account; pass a unique --account ID`);
    const hit = hits[0];
    if (!hit) {
      const inactive = list.find((c) => {
        const id = String(c.connection_id ?? c.id ?? "").toLowerCase();
        const label = String(c.label ?? "").toLowerCase();
        return id === wanted || label === wanted;
      });
      if (inactive) {
        throw new Error(
          `${platform} connection "${requestedAccount}" exists but is not connected (status: ${String(inactive.status)})`,
        );
      }
      throw new Error(`no ${platform} connection matching "${requestedAccount}"`);
    }
    return {
      mode: "cloud",
      connectionId: String(hit.connection_id ?? hit.id),
      accountBinding: typeof (hit.account_binding ?? hit.accountBinding) === "string"
        ? String(hit.account_binding ?? hit.accountBinding)
        : undefined,
      explicit: true,
    };
  }
  if (pool.length === 1) {
    return {
      mode: "cloud",
      connectionId: String(pool[0].connection_id ?? pool[0].id),
      accountBinding: typeof (pool[0].account_binding ?? pool[0].accountBinding) === "string"
        ? String(pool[0].account_binding ?? pool[0].accountBinding)
        : undefined,
    };
  }
  const defaults = pool.filter((c) => c.is_default === true || c.isDefault === true);
  if (defaults.length === 1) {
    return {
      mode: "cloud",
      connectionId: String(defaults[0].connection_id ?? defaults[0].id),
      accountBinding: typeof (defaults[0].account_binding ?? defaults[0].accountBinding) === "string"
        ? String(defaults[0].account_binding ?? defaults[0].accountBinding)
        : undefined,
    };
  }
  if (pool.length === 0) {
    throw new Error(`no connected ${platform} account found`);
  }
  const choices = pool.map((c) => `${c.connection_id ?? c.id} (${c.label ?? "connection"})`).join(", ");
  throw new Error(`multiple ${platform} connections found (${choices}); select one with --account <id|label>`);
}

export interface NormalizedChat {
  platform: ChatPlatformId;
  id: string;
  title: string;
  kind: string;
  guildName?: string;
  isDm?: boolean;
}

function normalizeChatsFromPayload(platform: ChatPlatformId, payload: unknown, isGroupMeDm = false): NormalizedChat[] {
  if (!isRecord(payload)) return [];
  const rawList =
    (Array.isArray(payload.channels) && payload.channels) ||
    (Array.isArray(payload.threads) && payload.threads) ||
    (Array.isArray(payload.conversations) && payload.conversations) ||
    (Array.isArray(payload.groups) && payload.groups) ||
    (Array.isArray(payload.chats) && payload.chats) ||
    (Array.isArray(payload.items) && payload.items) ||
    [];
  const out: NormalizedChat[] = [];
  for (const item of rawList) {
    if (!isRecord(item)) continue;
    if (platform === "groupme" && isGroupMeDm) {
      const other = isRecord(item.other_user) ? item.other_user : item;
      const id = String(other.id ?? item.other_user_id ?? "");
      const title = String(other.name ?? item.name ?? id);
      if (id) out.push({ platform, id, title, kind: "dm", isDm: true });
      continue;
    }
    const id = String(item.channel_id ?? item.session_id ?? item.group_id ?? item.id ?? "");
    const title = String(item.title ?? item.name ?? id);
    const kind = String(item.kind ?? (platform === "groupme" ? "group" : "chat"));
    const guildName = typeof item.guild_name === "string" && item.guild_name ? item.guild_name : undefined;
    if (id) out.push({ platform, id, title, kind, ...(guildName ? { guildName } : {}) });
  }
  return out;
}

export function looksLikeRawChatId(platform: ChatPlatformId, target: string): boolean {
  const t = target.trim();
  if (!t) return false;
  if (t.startsWith("external:") || t.startsWith("slack:") || t.startsWith("telegram:") || t.startsWith("whatsapp:") || t.startsWith("googlemessages:") || t.startsWith("discord:")) {
    return true;
  }
  if (platform === "discord" && /^\d{16,22}$/.test(t)) return true;
  if (platform === "groupme" && /^\d{6,16}$/.test(t)) return true;
  if (platform === "slack" && /^[CDG][A-Z0-9]{8,}$/.test(t)) return true;
  if (platform === "telegram" && /^-?\d{5,20}$/.test(t)) return true;
  return false;
}

export function matchChatCandidate(
  chats: NormalizedChat[],
  query: string,
  options?: { exactOnly?: boolean },
): NormalizedChat {
  const trimmed = query.trim();
  const stripped = trimmed.replace(/^[#@]+/, "").toLowerCase();
  const exactId = chats.find((c) => c.id === trimmed);
  if (exactId) return exactId;

  const exactTitle = chats.filter((c) => c.title.replace(/^[#@]+/, "").toLowerCase() === stripped);
  if (exactTitle.length === 1) return exactTitle[0];
  if (exactTitle.length > 1) {
    const candidates = exactTitle
      .slice(0, 8)
      .map((c) => `${c.id} (${c.guildName ? `${c.guildName} / ` : ""}${c.title})`)
      .join(", ");
    throw new Error(`chat "${query}" is ambiguous. Matches: ${candidates}. Pass the exact ID.`);
  }

  const partial = chats.filter((c) => {
    const label = c.guildName ? `${c.guildName} / ${c.title}` : c.title;
    return label.toLowerCase().includes(stripped);
  });
  if (options?.exactOnly) {
    if (partial.length > 0) {
      const candidates = partial
        .slice(0, 8)
        .map((c) => `${c.id} (${c.guildName ? `${c.guildName} / ` : ""}${c.title})`)
        .join(", ");
      throw new Error(
        `chat "${query}" did not match an exact chat title or ID for this write command. Close matches: ${candidates}. Pass the exact title or ID.`,
      );
    }
    throw new Error(`no chat matching "${query}" found. Run \`heyditto msg ls ${chats[0]?.platform ?? ""}\` to see available chats.`);
  }
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    const candidates = partial
      .slice(0, 8)
      .map((c) => `${c.id} (${c.guildName ? `${c.guildName} / ` : ""}${c.title})`)
      .join(", ");
    throw new Error(`chat "${query}" is ambiguous. Matches: ${candidates}. Pass the exact ID or a more specific name.`);
  }
  throw new Error(`no chat matching "${query}" found. Run \`heyditto msg ls ${chats[0]?.platform ?? ""}\` to see available chats.`);
}

async function readTextBody(parts: string[] | undefined, opts: { stdin?: boolean; file?: string }): Promise<string> {
  const inline = (parts ?? []).join(" ");
  const sources = [
    inline.length > 0 ? "positional text" : undefined,
    opts.stdin ? "--stdin" : undefined,
    opts.file ? "--file" : undefined,
  ].filter(Boolean);
  if (sources.length > 1) {
    throw new Error(`provide message text via one source only (got ${sources.join(" and ")})`);
  }
  if (opts.stdin) {
    if (process.stdin.isTTY) {
      throw new Error("--stdin requires piped input (stdin is a TTY)");
    }
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString("utf8");
    if (!text.trim()) throw new Error("message text from stdin is empty");
    return text;
  }
  if (opts.file) {
    const text = await readFile(opts.file, "utf8");
    if (!text.trim()) throw new Error(`message text in ${opts.file} is empty`);
    return text;
  }
  if (!inline.trim()) {
    throw new Error("provide message text as arguments, --stdin, or --file <path>");
  }
  return inline;
}

export function attachAccountArgs(
  args: Record<string, unknown>,
  acct: ResolvedAccountContext,
  toolDef: McpListedTool | undefined,
): void {
  if (acct.mode === "desktop") {
    if (acct.accountId) {
      if (toolDef && !schemaHasProp(toolDef, "account_id")) {
        if (acct.explicit) {
          throw new Error(`tool "${toolDef.name}" does not support selecting desktop account "${acct.accountId}"`);
        }
        return;
      }
      args.account_id = acct.accountId;
    }
    return;
  }
  let attached = false;
  if (acct.connectionId && (!toolDef || schemaHasProp(toolDef, "connection_id"))) {
    args.connection_id = acct.connectionId;
    attached = true;
  }
  if (acct.accountBinding && (!toolDef || schemaHasProp(toolDef, "account_binding"))) {
    args.account_binding = acct.accountBinding;
    attached = true;
  }
  if (acct.explicit && toolDef && !attached && (acct.connectionId || acct.accountBinding)) {
    throw new Error(
      `tool "${toolDef.name}" does not support selecting cloud account "${acct.connectionId ?? acct.accountBinding}"`,
    );
  }
}

function attachOperationId(
  args: Record<string, unknown>,
  toolDef: McpListedTool | undefined,
  explicitOperationId?: string,
): void {
  if (explicitOperationId !== undefined) {
    args.operation_id = explicitOperationId.trim().toLowerCase();
    return;
  }
  const generated = applyAutoOperationId(args, toolDef?.inputSchema);
  if (generated) {
    process.stderr.write(
      `note: operation_id=${generated} (re-run with --operation-id ${generated} to retry safely)\n`,
    );
  }
}

function redactUrlsInPayload(value: unknown): unknown {
  if (typeof value === "string") {
    return /^https?:\/\/|^[a-z0-9+.-]+:\/\/.+\?/i.test(value) ? redactUrl(value) : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUrlsInPayload(item));
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if ((k === "download_url" || k === "s3url" || k === "url") && typeof v === "string") {
        out[k] = redactUrl(v);
      } else {
        out[k] = redactUrlsInPayload(v);
      }
    }
    return out;
  }
  return value;
}

function attachChatIdArg(
  args: Record<string, unknown>,
  spec: PlatformSpec,
  acct: ResolvedAccountContext,
  chat: { id: string; isDm?: boolean },
  toolDef: McpListedTool | undefined,
): void {
  if (spec.id === "groupme") {
    if (chat.isDm && schemaHasProp(toolDef, "other_user_id")) {
      args.other_user_id = chat.id;
    } else {
      args.group_id = chat.id;
    }
    return;
  }
  if (acct.mode === "desktop" && (!toolDef || schemaHasProp(toolDef, "channel_id"))) {
    args.channel_id = chat.id;
    return;
  }
  if (toolDef && schemaHasProp(toolDef, "chat_id") && !schemaRequires(toolDef, "session_id") && !schemaRequires(toolDef, "channel_id")) {
    args.chat_id = chat.id;
    return;
  }
  if (spec.id === "discord" && (!toolDef || schemaHasProp(toolDef, "channel_id")) && !chat.id.startsWith("external:")) {
    args.channel_id = chat.id;
    return;
  }
  args.session_id = chat.id;
}

interface MsgBaseOptions {
  account?: string;
  endpoint?: string;
  session?: string;
  output?: string;
  json?: boolean;
}

function wantsJson(opts: { output?: string; json?: boolean }): boolean {
  return opts.json === true || opts.output === "json" || opts.output === "raw";
}

function printOut(opts: { output?: string; json?: boolean }, data: unknown, renderText: () => string): void {
  if (wantsJson(opts)) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }
  process.stdout.write(`${renderText()}\n`);
}

async function withPlatformClient<T>(
  spec: PlatformSpec,
  opts: MsgBaseOptions,
  fn: (ctx: { client: Client; tools: Map<string, McpListedTool>; apiKey: string }) => Promise<T>,
): Promise<T> {
  const { endpoint, baseUrl } = await resolveMcpEndpoint({ endpoint: opts.endpoint });
  const sessionId = await resolveToolsSessionId(opts.session);
  return withEphemeralMcpKey(endpoint, sessionId, async (apiKey) => {
    const catalog = await fetchMcpCatalog(baseUrl, apiKey, sessionId);
    const resolved = resolveCatalogServer(catalog, spec.serverAlias);
    const client = await connectCatalogServer(resolved.server, baseUrl, apiKey, sessionId);
    try {
      const tools = new Map<string, McpListedTool>();
      try {
        for (const t of await listAllServerTools(client)) {
          tools.set(t.name, t);
        }
      } catch {
        // Best-effort schema listing.
      }
      return await fn({ client, tools, apiKey });
    } finally {
      await client.close().catch(() => undefined);
    }
  });
}

async function resolveAccountIfNeeded(
  client: Client,
  spec: PlatformSpec,
  toolDef: McpListedTool | undefined,
  requestedAccount: string | undefined,
  forceDiscover = false,
): Promise<ResolvedAccountContext> {
  const needsDiscovery =
    forceDiscover ||
    Boolean(requestedAccount?.trim()) ||
    Boolean(spec.supportsDesktopRelay) ||
    schemaRequires(toolDef, "connection_id") ||
    schemaRequires(toolDef, "account_binding");
  if (!needsDiscovery) {
    return { mode: "cloud" };
  }
  const { data } = await callMcpJson(client, spec.listConnectionsTool, {});
  return pickAccountFromListResponse(spec.id, data, requestedAccount);
}

async function listPlatformChats(
  client: Client,
  spec: PlatformSpec,
  tools: Map<string, McpListedTool>,
  acct: ResolvedAccountContext,
  query: string | undefined,
  limit: number,
): Promise<NormalizedChat[]> {
  const listDef = tools.get(spec.listChatsTool);
  const args: Record<string, unknown> = {};
  attachAccountArgs(args, acct, listDef);
  if (query && (!listDef || schemaHasProp(listDef, "query"))) {
    args.query = query;
  }
  if (spec.id === "groupme") {
    args.page_size = Math.min(100, limit);
  } else {
    args.limit = Math.min(100, limit);
  }
  const { data } = await callMcpJson(client, spec.listChatsTool, args);
  let chats = normalizeChatsFromPayload(spec.id, data, false);
  if (spec.listDmChatsTool) {
    const dmDef = tools.get(spec.listDmChatsTool);
    const dmArgs: Record<string, unknown> = { page_size: Math.min(100, limit) };
    attachAccountArgs(dmArgs, acct, dmDef);
    try {
      const dmRes = await callMcpJson(client, spec.listDmChatsTool, dmArgs);
      chats = chats.concat(normalizeChatsFromPayload(spec.id, dmRes.data, true));
    } catch {
      // Non-fatal if DMs unavailable.
    }
  }
  if (query && listDef && !schemaHasProp(listDef, "query")) {
    const needle = query.trim().toLowerCase();
    chats = chats.filter((c) => c.title.toLowerCase().includes(needle));
  }
  return chats.slice(0, limit);
}

async function resolveTargetChat(
  client: Client,
  spec: PlatformSpec,
  tools: Map<string, McpListedTool>,
  acct: ResolvedAccountContext,
  target: string,
  options?: { forWrite?: boolean },
): Promise<{ id: string; isDm?: boolean; title?: string; guildName?: string }> {
  const emitWriteTarget = (resolved: { id: string; title?: string; guildName?: string }) => {
    if (!options?.forWrite) return;
    const label = resolved.title
      ? ` (${resolved.guildName ? `${resolved.guildName} / ` : ""}${resolved.title})`
      : "";
    process.stderr.write(`note: target=${resolved.id}${label}\n`);
  };
  if (looksLikeRawChatId(spec.id, target)) {
    const trimmed = target.trim();
    if (spec.id === "groupme" && spec.listDmChatsTool) {
      const MAX_GROUPME_PAGES = 20;
      const findInPagedGroupMe = async (
        toolName: string,
        isDm: boolean,
      ): Promise<NormalizedChat | undefined> => {
        const schema = tools.get(toolName);
        const props = isRecord(schema?.inputSchema?.properties) ? schema.inputSchema.properties : {};
        const supportsPage = Object.prototype.hasOwnProperty.call(props, "page");
        for (let page = 1; page <= MAX_GROUPME_PAGES; page += 1) {
          const pageArgs: Record<string, unknown> = { page_size: 100 };
          if (supportsPage || page > 1) pageArgs.page = page;
          attachAccountArgs(pageArgs, acct, schema);
          const res = await callMcpJson(client, toolName, pageArgs);
          const rows = normalizeChatsFromPayload(spec.id, res.data, isDm);
          const hit = rows.find((c) => c.id === trimmed);
          if (hit) return hit;
          const hasMore = isRecord(res.data) && res.data.has_more === true;
          if (!hasMore || rows.length === 0) break;
        }
        return undefined;
      };

      let dmErr: unknown;
      let dmHit: NormalizedChat | undefined;
      try {
        dmHit = await findInPagedGroupMe(spec.listDmChatsTool, true);
        if (dmHit) {
          const out = { id: dmHit.id, isDm: true, title: dmHit.title };
          emitWriteTarget(out);
          return out;
        }
      } catch (err) {
        dmErr = err;
      }
      // Verify the numeric ID against groupme_list_groups before treating it as a group_id.
      const grpHit = await findInPagedGroupMe(spec.listChatsTool, false);
      if (grpHit) {
        const out = { id: grpHit.id, title: grpHit.title };
        emitWriteTarget(out);
        return out;
      }
      const dmStatus = dmErr
        ? `DM lookup failed: ${dmErr instanceof Error ? dmErr.message : String(dmErr)}`
        : "ID was not found in GroupMe DM or group listings";
      throw new Error(`could not confirm whether GroupMe ID "${trimmed}" is a DM or group (${dmStatus})`);
    }
    const out = { id: trimmed };
    emitWriteTarget(out);
    return out;
  }
  const chats = await listPlatformChats(client, spec, tools, acct, target.replace(/^[#@]+/, ""), 100);
  const hit = matchChatCandidate(chats, target, { exactOnly: options?.forWrite });
  const out = { id: hit.id, isDm: hit.isDm, title: hit.title, guildName: hit.guildName };
  emitWriteTarget(out);
  return out;
}

function formatMessageRow(m: Record<string, unknown>): string {
  if (m.channel_id && m.title && !m.message_id && !m.text) {
    return [m.guild_name, m.title, m.channel_id].filter(Boolean).join(" / ");
  }
  const when = String(m.sent_at ?? m.timestamp ?? "");
  const who = String(m.sender_name ?? m.sender_handle ?? (m.is_from_self ? "me" : "unknown"));
  const text = String(m.text ?? m.content ?? "");
  const id = String(m.message_id ?? m.id ?? "");
  const sender = m.sender_id ? ` [sender ${String(m.sender_id)}]` : "";
  const details: string[] = [];
  if (Array.isArray(m.mentions)) {
    const people = m.mentions.filter(isRecord).filter((u) => u.id)
      .map((u) => `${String(u.displayName || u.handle || "user")} (${String(u.id)})`);
    details.push(`User mentions: ${people.join(", ") || "none"}`);
  }
  if (Array.isArray(m.reactions)) {
    const reactions = m.reactions.filter(isRecord).map((r) =>
      `${String(r.custom_emoji_id || r.emoji || "?")} ×${String(r.count)}${r.by_me ? " (me)" : ""}`);
    if (reactions.length) details.push(`Reactions: ${reactions.join(", ")}`);
  }
  if (m.pinned === true) details.push("Pinned");
  return [`[${when}] ${who}${sender}${id ? ` (${id})` : ""}: ${text}`, ...details].join("\n  ");
}

function checkDiscordText(platform: ChatPlatformId, text: string, literal?: boolean): void {
  if (platform !== "discord") {
    if (literal) throw new Error("--literal-at-names is for Discord only");
    return;
  }
  const nonEmail = text.replace(/[\p{L}\p{N}][_%+-]*@[a-z0-9-]+(?:\.[a-z0-9-]+)+/giu, " ");
  if (/<@[!&]?[0-9]+>|@(everyone|here)\b/i.test(nonEmail)) {
    throw new Error("Raw Discord pings and mass mentions are disabled.");
  }
  if (!literal && /@[^\s@]/u.test(nonEmail)) {
    throw new Error("@name is plain text. Select the person in Discord for a mention. Use --literal-at-names only for intentional unlinked text.");
  }
}

export function registerMsgCommands(
  program: Command,
  addExamples: (c: Command, ex: string) => Command,
  outputOption: () => Option,
): void {
  const msg = program
    .command("msg")
    .description("read, search, and send messages across connected chat apps (Discord, Slack, Telegram, WhatsApp, Google Messages, GroupMe)")
    .summary("connected chat apps (Discord, Slack, Telegram, WhatsApp, SMS, GroupMe)")
    .showHelpAfterError();

  // heyditto msg ls [platform]
  addExamples(
    addProfileOption(
      msg
        .command("ls")
        .alias("list")
        .description("list chats, channels, and DMs on one or all connected chat platforms")
        .argument("[platform]", "platform (discord, slack, telegram, whatsapp, googlemessages/sms, groupme); omit for all connected")
        .option("-q, --query <text>", "filter chats by title")
        .option("-l, --limit <n>", "maximum chats per platform", "25")
        .option("--account <id|name>", "account or connection ID/handle when multiple accounts are connected")
        .option("-e, --endpoint <endpoint>", "endpoint slug, name, or id")
        .option("--session <id>", "MCP session id")
        .option("--json", "print machine-readable JSON output")
        .addOption(outputOption())
        .action(async (platformArg: string | undefined, opts: MsgBaseOptions & { query?: string; limit?: string }) => {
          const limit = Math.max(1, Math.min(100, Number.parseInt(opts.limit ?? "25", 10) || 25));
          if (platformArg) {
            const spec = resolveChatPlatform(platformArg);
            const chats = await withPlatformClient(spec, opts, async ({ client, tools }) => {
              const acct = await resolveAccountIfNeeded(client, spec, tools.get(spec.listChatsTool), opts.account);
              return listPlatformChats(client, spec, tools, acct, opts.query, limit);
            });
            printOut(opts, { platform: spec.id, chats }, () =>
              chats.length === 0
                ? `No ${spec.id} chats found.`
                : chats.map((c) => `${c.id}\t${c.guildName ? `${c.guildName} / ` : ""}${c.title}\t(${c.kind})`).join("\n"),
            );
            return;
          }
          const { endpoint, baseUrl } = await resolveMcpEndpoint({ endpoint: opts.endpoint });
          const sessionId = await resolveToolsSessionId(opts.session);
          const allChats = await withEphemeralMcpKey(endpoint, sessionId, async (apiKey) => {
            const catalog = await fetchMcpCatalog(baseUrl, apiKey, sessionId);
            const out: NormalizedChat[] = [];
            for (const spec of Object.values(PLATFORMS)) {
              const srv = (() => {
                try {
                  return resolveCatalogServer(catalog, spec.serverAlias).server;
                } catch {
                  return undefined;
                }
              })();
              if (!srv || srv.tools.length === 0) continue;
              try {
                const client = await connectCatalogServer(srv, baseUrl, apiKey, sessionId);
                try {
                  const tools = new Map<string, McpListedTool>();
                  try {
                    for (const t of await listAllServerTools(client)) tools.set(t.name, t);
                  } catch {
                    // best-effort
                  }
                  const acct = await resolveAccountIfNeeded(client, spec, tools.get(spec.listChatsTool), opts.account);
                  const rows = await listPlatformChats(client, spec, tools, acct, opts.query, limit);
                  out.push(...rows);
                } finally {
                  await client.close().catch(() => undefined);
                }
              } catch (err) {
                process.stderr.write(`warning: ${spec.id}: ${err instanceof Error ? err.message : String(err)}\n`);
              }
            }
            return out;
          });
          printOut(opts, { chats: allChats }, () =>
            allChats.length === 0
              ? "No connected chats found."
              : allChats.map((c) => `${c.platform}\t${c.id}\t${c.guildName ? `${c.guildName} / ` : ""}${c.title}`).join("\n"),
          );
        }),
    ),
    `  heyditto msg ls discord --query sn118
  heyditto msg ls slack --limit 20 --output json
  heyditto msg ls`,
  );

  // heyditto msg read <platform> <chat>
  addExamples(
    addProfileOption(
      msg
        .command("read")
        .description("read recent messages in a chat by #channel, @handle, title, or ID")
        .argument("<platform>", "platform (discord, slack, telegram, whatsapp, googlemessages/sms, groupme)")
        .argument("<chat>", "channel/DM name, #channel, @handle, or raw chat/channel/session ID")
        .option("-l, --limit <n>", "maximum messages to return", "25")
        .option("--cursor <cursor>", "pagination cursor or before_id from a previous page")
        .option("--account <id|name>", "account or connection ID/handle when multiple accounts are connected")
        .option("-e, --endpoint <endpoint>", "endpoint slug, name, or id")
        .option("--session <id>", "MCP session id")
        .option("--json", "print machine-readable JSON output")
        .addOption(outputOption())
        .action(async (platformArg: string, chatArg: string, opts: MsgBaseOptions & { limit?: string; cursor?: string }) => {
          const spec = resolveChatPlatform(platformArg);
          const limit = Math.max(1, Math.min(100, Number.parseInt(opts.limit ?? "25", 10) || 25));
          const data = await withPlatformClient(spec, opts, async ({ client, tools }) => {
            const readDef = tools.get(spec.readTool);
            const acct = await resolveAccountIfNeeded(client, spec, readDef, opts.account);
            const chat = await resolveTargetChat(client, spec, tools, acct, chatArg);
            const args: Record<string, unknown> = { limit };
            attachAccountArgs(args, acct, readDef);
            attachChatIdArg(args, spec, acct, chat, readDef);
            if (opts.cursor) {
              if ((acct.mode === "desktop" || spec.id === "groupme") && (!readDef || schemaHasProp(readDef, "before_id"))) {
                args.before_id = opts.cursor;
              } else {
                args.cursor = opts.cursor;
              }
            }
            return (await callMcpJson(client, spec.readTool, args)).data;
          });
          printOut(opts, data, () => {
            const msgs = isRecord(data) && Array.isArray(data.messages) ? data.messages.filter(isRecord) : [];
            if (msgs.length === 0) return "No messages found.";
            return msgs.map(formatMessageRow).join("\n");
          });
        }),
    ),
    `  heyditto msg read discord "#sn118-updates" --limit 20
  heyditto msg read slack general --output json`,
  );

  // heyditto msg search <query...>
  addExamples(
    addProfileOption(
      msg
        .command("search")
        .description("search messages across a chat platform or inside one chat")
        .argument("<query...>", "literal text to search for")
        .requiredOption("-p, --platform <platform>", "platform (discord, slack, telegram, whatsapp, googlemessages/sms, groupme)")
        .option("-c, --chat <chat>", "optional chat name or ID to scope the search")
        .option("-l, --limit <n>", "maximum matches to return", "25")
        .option("--account <id|name>", "account or connection ID/handle when multiple accounts are connected")
        .option("-e, --endpoint <endpoint>", "endpoint slug, name, or id")
        .option("--session <id>", "MCP session id")
        .option("--json", "print machine-readable JSON output")
        .addOption(outputOption())
        .action(async (parts: string[], opts: MsgBaseOptions & { platform: string; chat?: string; limit?: string }) => {
          const query = parts.join(" ").trim();
          if (!query) throw new Error("search query cannot be empty");
          const spec = resolveChatPlatform(opts.platform);
          const limit = Math.max(1, Math.min(50, Number.parseInt(opts.limit ?? "25", 10) || 25));
          const data = await withPlatformClient(spec, opts, async ({ client, tools }) => {
            const toolName = opts.chat || !spec.searchAllTool ? spec.searchChatTool : spec.searchAllTool;
            const searchDef = tools.get(toolName);
            const acct = await resolveAccountIfNeeded(client, spec, searchDef, opts.account);
            const args: Record<string, unknown> = { query };
            if (!searchDef || schemaHasProp(searchDef, "limit")) {
              args.limit = limit;
            }
            if (opts.chat) {
              const chat = await resolveTargetChat(client, spec, tools, acct, opts.chat);
              attachChatIdArg(args, spec, acct, chat, searchDef);
            } else if (!spec.searchAllTool) {
              throw new Error(`${spec.id} requires --chat <name|id> for message search`);
            }
            attachAccountArgs(args, acct, searchDef);
            return (await callMcpJson(client, toolName, args)).data;
          });
          printOut(opts, data, () => {
            const rows =
              isRecord(data) && Array.isArray(data.matches)
                ? data.matches.filter(isRecord)
                : isRecord(data) && Array.isArray(data.messages)
                  ? data.messages.filter(isRecord)
                  : [];
            if (rows.length === 0) return `No matches for "${query}".`;
            return rows.map((r) => `${r.chat ? `[${String(r.chat)}] ` : ""}${formatMessageRow(r)}`).join("\n");
          });
        }),
    ),
    `  heyditto msg search -p slack "rollout allocator"
  heyditto msg search -p discord -c "#sn118-updates" "v19" --output json`,
  );

  // heyditto msg send <platform> <chat> [text...]
  addExamples(
    addProfileOption(
      msg
        .command("send")
        .description("send a message (or reply) to a chat — auto-handles account, operation UUID, and multiline --stdin/--file")
        .argument("<platform>", "platform (discord, slack, telegram, whatsapp, googlemessages/sms, groupme)")
        .argument("<chat>", "channel/DM name, #channel, @handle, or raw chat/channel/session ID")
        .argument("[text...]", "message text (or pass --stdin / --file)")
        .option("--reply <message-id>", "reply to a specific message ID in the same chat")
        .option("--literal-at-names", "Discord only: keep @names as plain text without mentioning users")
        .option("--stdin", "read multiline message text verbatim from stdin")
        .option("-a, --attach <path>", "attach a local file (repeat for multiple files)", (value: string, files: string[]) => [...files, value], [] as string[])
        .option("--file <path>", "read message text verbatim from a UTF-8 file")
        .option("--operation-id <uuid>", "optional stable UUID for explicit retry idempotency")
        .option("--account <id|name>", "account or connection ID/handle when multiple accounts are connected")
        .option("-e, --endpoint <endpoint>", "endpoint slug, name, or id")
        .option("--session <id>", "MCP session id")
        .option("--json", "print machine-readable JSON output")
        .addOption(outputOption())
        .action(
          async (
            platformArg: string,
            chatArg: string,
            textParts: string[],
            opts: MsgBaseOptions & { attach: string[]; reply?: string; literalAtNames?: boolean; stdin?: boolean; file?: string; operationId?: string },
          ) => {
            const spec = resolveChatPlatform(platformArg);
            const attaching = opts.attach.length > 0;
            const text = attaching && !textParts?.length && !opts.stdin && !opts.file
              ? "" : await readTextBody(textParts, { stdin: opts.stdin, file: opts.file });
            if (attaching && opts.operationId !== undefined && !uuidPattern.test(opts.operationId.trim())) {
              throw new Error("--operation-id must be a UUID");
            }
            const files = attaching ? await readAttachments(spec.id, opts.attach, text) : [];
            checkDiscordText(spec.id, text, opts.literalAtNames);
            const data = await withPlatformClient(spec, opts, async ({ client, tools }) => {
              // GroupMe DMs use groupme_send_composed_message when available.
              const baseSendDef = tools.get(spec.sendTool);
              const acct = await resolveAccountIfNeeded(client, spec, baseSendDef, opts.account, attaching);
              if (attaching && spec.id === "telegram" && (acct.mode === "desktop" || acct.connectionId?.startsWith("desktop:"))) {
                throw new Error("Telegram attachments require a cloud connection via --account");
              }
              const chat = await resolveTargetChat(client, spec, tools, acct, chatArg, { forWrite: true });
              let toolName = spec.sendTool;
              if (spec.id === "groupme" && (chat.isDm || opts.reply) && tools.has("groupme_send_composed_message")) {
                toolName = "groupme_send_composed_message";
              }
              const sendDef = tools.get(toolName);
              const args: Record<string, unknown> = { text };
              if (opts.literalAtNames) args.literal_at_names = true;
              attachAccountArgs(args, acct, sendDef);
              attachChatIdArg(args, spec, acct, chat, sendDef);
              if (opts.reply) {
                if (toolName === "groupme_send_composed_message") {
                  args.attachments = [{ type: "reply", reply_id: opts.reply }];
                } else {
                  args.reply_to_message_id = opts.reply;
                }
              }
              if (attaching) {
                if (!schemaHasProp(sendDef, "artifacts") || !schemaHasProp(sendDef, "operation_id")) {
                  throw new Error(`${toolName} does not advertise retry-safe artifact uploads`);
                }
                if ((spec.id === "googlemessages" || spec.id === "discord") && acct.mode !== "desktop") {
                  throw new Error(`${spec.id} attachments require a live Desktop account`);
                }
                if (acct.mode === "desktop" ? !args.account_id || !args.channel_id : !args.connection_id && !args.account_binding) {
                  throw new Error(`cannot pin the selected account for ${toolName}`);
                }
                if (chat.isDm && !args.other_user_id) throw new Error("cannot target this GroupMe DM");
                if (acct.mode === "desktop" && schemaHasProp(sendDef, "source")) args.source = "live";
                if (opts.reply && !schemaHasProp(sendDef, toolName === "groupme_send_composed_message" ? "attachments" : "reply_to_message_id")) {
                  throw new Error(`${toolName} does not support this reply`);
                }
              }
              attachOperationId(args, sendDef, opts.operationId);
              if (attaching && !args.operation_id) throw new Error("missing operation_id for attachment send");
              const refs = attaching ? await uploadAttachments(files) : [];
              if (attaching) args.artifacts = refs;
              const receipt = (await callMcpJson(client, toolName, args)).data;
              if (!attaching) return receipt;
              return {
                operation_id: args.operation_id,
                ...(isRecord(receipt) ? receipt : { receipt }),
                uploaded_files: files.map(({ name, bytes }, index) => ({
                  name, size_bytes: bytes.length, ...refs[index],
                })),
              };
            });
            printOut(opts, data, () => JSON.stringify(data, null, 2));
          },
        ),
    ),
    `  heyditto msg send discord "#sn118-updates" "PR #3703 is green!"
  heyditto msg send discord "#sn118-updates" --stdin <<'EOF'
  heyditto msg send discord "#design" --attach diagram.svg --attach source.zip
  heyditto msg send slack general --reply C1:1700000001.000100 "on it"`,
  );

  // heyditto msg react <platform> <chat> <message-id> [emoji]
  addExamples(
    addProfileOption(
      msg
        .command("react")
        .description("add or remove an emoji reaction on a message")
        .argument("<platform>", "platform (discord, telegram, whatsapp, groupme)")
        .argument("<chat>", "chat name or ID")
        .argument("<message-id>", "message ID")
        .argument("[emoji]", "Unicode emoji (e.g. 👍)")
        .option("--remove", "remove your reaction")
        .option("--operation-id <uuid>", "explicit idempotency UUID (auto-generated if omitted)")
        .option("--account <id|name>", "account or connection ID/handle")
        .option("-e, --endpoint <endpoint>", "endpoint slug, name, or id")
        .option("--session <id>", "MCP session id")
        .option("--json", "print machine-readable JSON output")
        .addOption(outputOption())
        .action(
          async (
            platformArg: string,
            chatArg: string,
            messageId: string,
            emoji: string | undefined,
            opts: MsgBaseOptions & { remove?: boolean; operationId?: string },
          ) => {
            const spec = resolveChatPlatform(platformArg);
            const toolName = opts.remove && spec.unlikeTool ? spec.unlikeTool : spec.reactTool;
            if (!toolName) throw new Error(`${spec.id} does not support reactions`);
            const data = await withPlatformClient(spec, opts, async ({ client, tools }) => {
              const def = tools.get(toolName);
              const acct = await resolveAccountIfNeeded(client, spec, def, opts.account);
              const chat = await resolveTargetChat(client, spec, tools, acct, chatArg, { forWrite: true });
              const args: Record<string, unknown> = { message_id: messageId };
              attachAccountArgs(args, acct, def);
              attachChatIdArg(args, spec, acct, chat, def);
              if (toolName === "groupme_react_message") {
                if (schemaHasProp(def, "emoji") && !schemaRequires(def, "reaction_type")) {
                  args.emoji = emoji ?? "";
                } else {
                  args.reaction_type = "unicode";
                  args.reaction_code = emoji ?? "";
                }
              } else if (toolName !== "groupme_unlike_message") {
                if (emoji) args.emoji = emoji;
                if (opts.remove) args.remove = true;
              }
              attachOperationId(args, def, opts.operationId);
              return (await callMcpJson(client, toolName, args)).data;
            });
            printOut(opts, data, () => JSON.stringify(data, null, 2));
          },
        ),
    ),
    `  heyditto msg react discord "#sn118-updates" 14994499123456 "🔥"
  heyditto msg react telegram Saved 42 "👍"`,
  );

  // heyditto msg edit <platform> <chat> <message-id> [text...]
  addExamples(
    addProfileOption(
      msg
        .command("edit")
        .description("edit one of your own sent messages")
        .argument("<platform>", "platform (discord, telegram, groupme)")
        .argument("<chat>", "chat name or ID")
        .argument("<message-id>", "message ID")
        .argument("[text...]", "replacement text (or pass --stdin / --file)")
        .option("--literal-at-names", "Discord only: keep @names as plain text without mentioning users")
        .option("--stdin", "read replacement text from stdin")
        .option("--file <path>", "read replacement text from file")
        .option("--operation-id <uuid>", "explicit idempotency UUID (auto-generated if omitted)")
        .option("--account <id|name>", "account or connection ID/handle")
        .option("-e, --endpoint <endpoint>", "endpoint slug, name, or id")
        .option("--session <id>", "MCP session id")
        .option("--json", "print machine-readable JSON output")
        .addOption(outputOption())
        .action(
          async (
            platformArg: string,
            chatArg: string,
            messageId: string,
            textParts: string[],
            opts: MsgBaseOptions & { literalAtNames?: boolean; stdin?: boolean; file?: string; operationId?: string },
          ) => {
            const spec = resolveChatPlatform(platformArg);
            if (!spec.editTool) throw new Error(`${spec.id} does not support editing messages`);
            const text = await readTextBody(textParts, { stdin: opts.stdin, file: opts.file });
            checkDiscordText(spec.id, text, opts.literalAtNames);
            const data = await withPlatformClient(spec, opts, async ({ client, tools }) => {
              const def = tools.get(spec.editTool!);
              const acct = await resolveAccountIfNeeded(client, spec, def, opts.account);
              const chat = await resolveTargetChat(client, spec, tools, acct, chatArg, { forWrite: true });
              const args: Record<string, unknown> = { message_id: messageId, text };
              if (opts.literalAtNames) args.literal_at_names = true;
              attachAccountArgs(args, acct, def);
              attachChatIdArg(args, spec, acct, chat, def);
              attachOperationId(args, def, opts.operationId);
              return (await callMcpJson(client, spec.editTool!, args)).data;
            });
            printOut(opts, data, () => JSON.stringify(data, null, 2));
          },
        ),
    ),
    `  heyditto msg edit discord "#sn118-updates" 14994499123456 "Updated text"`,
  );

  // heyditto msg delete <platform> <chat> <message-id>
  addExamples(
    addProfileOption(
      msg
        .command("delete")
        .alias("rm")
        .description("delete one of your own sent messages")
        .argument("<platform>", "platform (discord, telegram, groupme)")
        .argument("<chat>", "chat name or ID")
        .argument("<message-id>", "message ID")
        .option("--operation-id <uuid>", "explicit idempotency UUID (auto-generated if omitted)")
        .option("--account <id|name>", "account or connection ID/handle")
        .option("-e, --endpoint <endpoint>", "endpoint slug, name, or id")
        .option("--session <id>", "MCP session id")
        .option("--json", "print machine-readable JSON output")
        .addOption(outputOption())
        .action(
          async (
            platformArg: string,
            chatArg: string,
            messageId: string,
            opts: MsgBaseOptions & { operationId?: string },
          ) => {
            const spec = resolveChatPlatform(platformArg);
            if (!spec.deleteTool) throw new Error(`${spec.id} does not support deleting messages`);
            const data = await withPlatformClient(spec, opts, async ({ client, tools }) => {
              const def = tools.get(spec.deleteTool!);
              const acct = await resolveAccountIfNeeded(client, spec, def, opts.account);
              const chat = await resolveTargetChat(client, spec, tools, acct, chatArg, { forWrite: true });
              const args: Record<string, unknown> = { message_id: messageId };
              attachAccountArgs(args, acct, def);
              attachChatIdArg(args, spec, acct, chat, def);
              attachOperationId(args, def, opts.operationId);
              if (schemaRequires(def, "for_everyone")) args.for_everyone = true;
              return (await callMcpJson(client, spec.deleteTool!, args)).data;
            });
            printOut(opts, data, () => JSON.stringify(data, null, 2));
          },
        ),
    ),
    `  heyditto msg delete discord "#sn118-updates" 14994499123456`,
  );

  // heyditto msg download <platform> <id>
  addExamples(
    addProfileOption(
      msg
        .command("download")
        .alias("dl")
        .description("download an attachment from Slack, Telegram, or GroupMe")
        .argument("<platform>", "platform (slack, telegram, groupme)")
        .argument("<id>", "Slack file source_id (F...), Telegram message_id, or GroupMe file_id")
        .option("-c, --chat <chat>", "chat name or ID")
        .option("--message-id <id>", "message ID (required for GroupMe; optional for Slack)")
        .option("-o, --out <path-or-dir>", "save downloaded file to path or directory (Slack)")
        .option("--operation-id <uuid>", "explicit idempotency UUID (auto-generated if omitted)")
        .option("--account <id|name>", "account or connection ID/handle")
        .option("-e, --endpoint <endpoint>", "endpoint slug, name, or id")
        .option("--session <id>", "MCP session id")
        .option("--json", "print machine-readable JSON output")
        .addOption(outputOption())
        .action(
          async (
            platformArg: string,
            idArg: string,
            opts: MsgBaseOptions & { chat?: string; messageId?: string; out?: string; operationId?: string },
          ) => {
            const spec = resolveChatPlatform(platformArg);
            if (!spec.downloadTool) throw new Error(`${spec.id} does not support attachment downloads`);
            const result = await withPlatformClient(spec, opts, async ({ client, tools, apiKey }) => {
              const def = tools.get(spec.downloadTool!);
              const acct = await resolveAccountIfNeeded(client, spec, def, opts.account);
              const args: Record<string, unknown> = {};
              attachAccountArgs(args, acct, def);
              if (opts.chat) {
                const chat = await resolveTargetChat(client, spec, tools, acct, opts.chat);
                attachChatIdArg(args, spec, acct, chat, def);
              }
              if (spec.id === "slack") {
                if (/^F[A-Za-z0-9]+$/.test(idArg)) args.source_id = idArg;
                else args.message_id = idArg;
                if (opts.messageId) args.message_id = opts.messageId;
              } else if (spec.id === "telegram") {
                args.message_id = idArg;
              } else if (spec.id === "groupme") {
                args.file_id = idArg;
                if (opts.messageId) args.message_id = opts.messageId;
              }
              attachOperationId(args, def, opts.operationId);
              const { raw, data } = await callMcpJson(client, spec.downloadTool!, args);
              if (opts.out) {
                const target = extractDownloadTarget(raw);
                let resolvedTarget: Exclude<DownloadTarget, { kind: "resource_link" }> | undefined;
                if (target?.kind === "resource_link") {
                  const readRes = await client.readResource({ uri: target.uri }, { timeout: DEFAULT_TIMEOUT_MS });
                  resolvedTarget = extractResourceReadTarget(readRes, {
                    filename: target.filename,
                    mimeType: target.mimeType,
                  });
                } else if (target) {
                  resolvedTarget = target;
                }
                if (!resolvedTarget) {
                  throw new Error(sanitizeSecret("attachment did not return a downloadable payload", apiKey));
                }
                const saved = await downloadToolPayload(resolvedTarget, opts.out, { timeoutMs: DEFAULT_TIMEOUT_MS });
                return { downloaded: saved };
              }
              return { data: redactUrlsInPayload(data) };
            });
            if ("downloaded" in result && result.downloaded) {
              const d = result.downloaded;
              printOut(opts, d, () => `Downloaded ${d.bytes} bytes to ${d.path}`);
              return;
            }
            printOut(opts, result.data, () => JSON.stringify(result.data, null, 2));
          },
        ),
    ),
    `  heyditto msg download slack F0123456789 --chat general --out ./downloads/
  heyditto msg download telegram 42 --chat Saved`,
  );
}
