/**
 * `heyditto conversations`: read your own Ditto chat history with your API
 * key, read-only. The server serves the same pages the app shows
 * (GET /api/v2/users/me/conversations[/<pair-id>]); "me" resolves to the key's
 * holder server-side, so the CLI never needs to know its uid.
 */
import { type Command, Option } from "commander";
import { apiFetch } from "./api.js";
import { terminalSafe } from "./gamma/account.js";
import { shellQuote } from "./gamma/coldkey.js";

export interface ConversationContent {
  type?: string;
  content?: string;
  originalFilename?: string;
  toolCall?: { name?: string } & Record<string, unknown>;
  [key: string]: unknown;
}

export interface ConversationPair {
  id: string;
  timestamp?: string;
  sessionID?: string;
  input?: ConversationContent[];
  output?: ConversationContent[];
  [key: string]: unknown;
}

export interface ConversationPage {
  items: ConversationPair[];
  nextCursor?: string;
}

interface ListOptions {
  thread?: string;
  limit?: string;
  cursor?: string;
  all?: boolean;
  max?: string;
  output?: string;
}

interface ShowOptions {
  thread?: string;
  output?: string;
}

/** The server caps one page at 100 pairs. */
export const MAX_PAGE_LIMIT = 100;

export function conversationsPath(opts: { thread?: string; limit?: number; cursor?: string } = {}): string {
  const q = new URLSearchParams();
  if (opts.thread) q.set("session_id", opts.thread);
  if (opts.limit !== undefined) q.set("limit", String(opts.limit));
  if (opts.cursor) q.set("cursor", opts.cursor);
  const query = q.toString();
  return `/api/v2/users/me/conversations${query ? `?${query}` : ""}`;
}

export function conversationPath(pairId: string, thread?: string): string {
  const q = thread ? `?${new URLSearchParams({ session_id: thread })}` : "";
  return `/api/v2/users/me/conversations/${encodeURIComponent(pairId)}${q}`;
}

function parsePositive(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${flag} must be a positive integer`);
  return n;
}

/**
 * Fetch pages newest-first. With `all`, follow the cursor until the history
 * ends or `max` pairs have been read. Each request asks for at most the pairs
 * still wanted, so a returned cursor always resumes right after the last pair
 * returned. A cursor the server already gave is an error, not a loop.
 */
export async function fetchConversations(
  opts: { thread?: string; limit?: number; cursor?: string; all?: boolean; max?: number },
  fetchPage: (path: string) => Promise<ConversationPage> = (p) => apiFetch<ConversationPage>(p),
): Promise<ConversationPage> {
  const items: ConversationPair[] = [];
  let cursor = opts.cursor;
  const pageLimit = Math.min(opts.limit ?? (opts.all ? MAX_PAGE_LIMIT : 20), MAX_PAGE_LIMIT);
  const seen = new Set<string>(cursor ? [cursor] : []);
  for (;;) {
    const limit = opts.max === undefined ? pageLimit : Math.min(pageLimit, opts.max - items.length);
    const page = await fetchPage(conversationsPath({ thread: opts.thread, limit, cursor }));
    items.push(...(page.items ?? []));
    cursor = page.nextCursor || undefined;
    if (opts.max !== undefined && items.length >= opts.max) {
      // A server that ignored the limit sent more than was asked for: its
      // cursor would skip the dropped pairs, so do not offer it.
      const over = items.length > opts.max;
      return { items: items.slice(0, opts.max), nextCursor: over ? undefined : cursor };
    }
    if (!opts.all || !cursor) return { items, nextCursor: cursor };
    if (seen.has(cursor)) throw new Error("the server repeated a pagination cursor; stopping instead of looping");
    seen.add(cursor);
  }
}

/** The readable text of one side of a pair: text parts verbatim, others named. */
/** Raw text (JSON output keeps it as sent); text output passes it through terminalSafe. */
export function contentText(parts: ConversationContent[] | undefined): string {
  return (parts ?? [])
    .map((p) => {
      if (p.toolCall) return `[tool: ${p.toolCall.name ?? "call"}]`;
      if (typeof p.content === "string" && (!p.type || p.type === "text")) return p.content;
      if (p.originalFilename) return `[${p.type ?? "file"}: ${p.originalFilename}]`;
      return p.type ? `[${p.type}]` : "";
    })
    .filter(Boolean)
    .join("\n");
}

function oneLine(text: string, width: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > width ? `${flat.slice(0, width - 1)}…` : flat;
}

export function formatConversationList(page: ConversationPage): string {
  if (!page.items.length) return "No conversations.\n";
  const lines = page.items.map((p) => `${field(p.timestamp ?? "")}  ${field(p.id)}  ${oneLine(safe(contentText(p.input)), 70)}`);
  if (page.nextCursor) lines.push(`\nMore: heyditto conversations list --cursor ${shellQuote(page.nextCursor)}`);
  return `${lines.join("\n")}\n`;
}

/** Server text for the terminal: control and bidi characters dropped, no length cap. */
function safe(value: unknown): string {
  return terminalSafe(value, Number.MAX_SAFE_INTEGER);
}

/** A one-line label (id, time, thread): safe, and never spanning lines, so it cannot forge output rows. */
function field(value: unknown): string {
  return oneLine(safe(value), 200);
}

export function formatConversation(p: ConversationPair): string {
  const head = [`id: ${field(p.id)}`, p.timestamp ? `time: ${field(p.timestamp)}` : "", p.sessionID ? `thread: ${field(p.sessionID)}` : ""].filter(Boolean).join("\n");
  return `${head}\n\n## You\n${safe(contentText(p.input))}\n\n## Ditto\n${safe(contentText(p.output))}\n`;
}

function formatOption(): Option {
  return new Option("--output <format>", "output format").choices(["text", "json"]).default("text");
}

export function registerConversationCommands(
  program: Command,
  addExamples: (command: Command, examples: string) => Command,
): void {
  const group = program
    .command("conversations")
    .description("read your own Ditto chat history (read-only)")
    .summary("read your Ditto chat history");
  addExamples(
    group
      .command("list", { isDefault: true })
      .description("list your conversations, newest first")
      .option("--thread <id>", "a thread (session) id; default is your Main thread")
      .option("--limit <n>", `pairs per page (max ${MAX_PAGE_LIMIT})`)
      .option("--cursor <cursor>", "continue from a previous page")
      .option("--all", "follow pages to the end of the history")
      .option("--max <n>", "stop after this many pairs")
      .addOption(formatOption())
      .action(async (options: ListOptions) => {
        const page = await fetchConversations({
          thread: options.thread,
          limit: parsePositive(options.limit, "--limit"),
          cursor: options.cursor,
          all: options.all,
          max: parsePositive(options.max, "--max"),
        });
        process.stdout.write(options.output === "json" ? `${JSON.stringify(page, null, 2)}\n` : formatConversationList(page));
      }),
    `  heyditto conversations list
  heyditto conversations list --all --output json > history.json
  heyditto conversations list --thread agent-research --limit 50`,
  );
  addExamples(
    group
      .command("show <pair-id>")
      .description("print one conversation pair: your message and Ditto's reply")
      .option("--thread <id>", "the thread (session) the pair belongs to, if not Main")
      .addOption(formatOption())
      .action(async (pairId: string, options: ShowOptions) => {
        const pair = await apiFetch<ConversationPair>(conversationPath(pairId, options.thread));
        process.stdout.write(options.output === "json" ? `${JSON.stringify(pair, null, 2)}\n` : formatConversation(pair));
      }),
    `  heyditto conversations show 0b7c1f2e-6f1a-4c3d-9a7e-2d5b8c4e1f00`,
  );
}
