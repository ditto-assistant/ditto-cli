import { type Command, Option } from "commander";
import { printTable } from "./commands.js";
import type { WithMcp } from "./dittoconfig/commands.js";
import type { McpCall } from "./dittoconfig/workflows.js";
import { terminalSafe, terminalSafeJSON } from "./terminal-text.js";
import { cmdToolsCall } from "./tools-commands.js";
import { ApiError, apiFetch } from "./api.js";

interface FileInfo {
  id: string;
  agent_id: string;
  path: string;
  title: string;
  revision: number;
  size_bytes: number;
  url?: string;
}

interface Page {
  items: FileInfo[];
  next_cursor?: string;
}

interface Slice extends FileInfo {
  content: string;
  next_offset?: number;
}

interface Options {
  space: string;
  output: "text" | "json";
  agent?: string;
  baseRevision?: string;
  limit?: string;
  offset?: string;
  all?: boolean;
}

function field(value: unknown): string {
  return terminalSafe(value).replace(/\s+/g, " ").trim();
}

function required(value: string, label: string): string {
  if (!value.trim()) throw new Error(`${label} cannot be blank`);
  return value.trim();
}

function numberArg(value: string, label: string, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}`);
  }
  return n;
}

function selector(id: string, options: Options) {
  return {
    artifact_id: required(id, "file ID"),
    space: required(options.space, "--space"),
    ...(options.agent !== undefined && { agent_id: required(options.agent, "--agent") }),
    ...(options.baseRevision !== undefined && { base_revision: numberArg(options.baseRevision, "--base-revision") }),
  };
}

async function request<T>(call: McpCall, name: string, args: Record<string, unknown>): Promise<T> {
  // An unscoped read can fan out to several linked accounts. Keep cursors,
  // revision-pinned reads and the eventual copy in the connection's account.
  const result = await call(name, { ...args, account: "primary" });
  if (result.isError) throw new Error(terminalSafe(result.text) || `${name} failed`);
  try {
    const value = JSON.parse(result.text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* Don't leak a document in a JSON parser error. */ }
  throw new Error(`Invalid response from ${name}`);
}

/** Buffer the whole revision before emitting anything so a conflict can't yield a partial export. */
async function readDocument(withMcp: WithMcp, file: ReturnType<typeof selector>, options: Options): Promise<Slice> {
  let offset = options.offset === undefined ? 0 : numberArg(options.offset, "--offset", 0);
  if (offset && !file.base_revision) throw new Error("--offset requires --base-revision");
  const limit = options.all ? 65536 : options.limit === undefined ? 16384 : numberArg(options.limit, "--limit", 4, 65536);
  return withMcp(async call => {
    let revision = file.base_revision;
    let size: number | undefined;
    const parts: string[] = [];
    for (;;) {
      if (parts.length >= 512) throw new Error("Full export exceeds 512 requests. Resume with --offset and --base-revision.");
      const page = await request<Slice>(call, "read_space_file", { ...file, offset, limit, base_revision: revision });
      revision ??= page.revision;
      size ??= page.size_bytes;
      if (page.id !== file.artifact_id || size !== page.size_bytes || !Number.isSafeInteger(revision) || revision < 1 ||
          page.revision !== revision || typeof page.content !== "string") {
        throw new Error("File or revision changed during read. List the file again.");
      }
      const count = Buffer.byteLength(page.content);
      const end = offset + count;
      if (count > limit || !Number.isSafeInteger(page.size_bytes) || end > page.size_bytes ||
          (page.next_offset === undefined ? end !== page.size_bytes :
            !count || page.next_offset !== end || end >= page.size_bytes)) {
        throw new Error("Invalid file byte range. Refusing an incomplete export.");
      }
      if (!options.all) return page;
      if (size > 25 * 1024 * 1024) {
        throw new Error("Full export exceeds 25 MiB. Use --offset and --base-revision to read in chunks.");
      }
      parts.push(page.content);
      if (page.next_offset === undefined) return { ...page, content: parts.join("") };
      offset = page.next_offset;
    }
  });
}

function format(command: Command): Command {
  return command.addOption(new Option("--output <format>", "output format").choices(["text", "json"]).default("text"));
}

export function registerFileCommands(
  program: Command,
  addExamples: (command: Command, examples: string) => Command,
  withMcp: WithMcp,
): void {
  const files = program.command("files").description("browse, read and copy Space files, or save and revise documents");
  addExamples(
    format(files.command("trash <id>").description("move a Space file to the trash (restorable from the Space; it stops answering questions there). Needs a sign-in approved with --permission files:trash")
      .requiredOption("--space <alias>", "Space alias, such as acme/research")
      .option("--agent <id>", "agent the file belongs to (with --base-revision, skips the lookup)")
      .option("--base-revision <n>", "only trash if the file is still at this revision"))
      .action(async (id: string, o: Options) => {
        const out = await trashFile(withMcp, id, o);
        if (o.output === "json") process.stdout.write(terminalSafeJSON(out) + "\n");
        else process.stdout.write(`moved ${field(id)} to the trash in ${field(o.space)} (restore it from the Space's trash)\n`);
      }),
    "heyditto files trash 3f1c... --space acme/course\nheyditto login --permission files:trash   # approve trashing once",
  );
  addExamples(
    format(files.command("list", { isDefault: true }).alias("ls").description("list one page of files across agents")
      .option("--space <alias>", "Space alias, such as acme/research", "main")
      .option("-q, --query <text>", "search file names and titles")
      .option("--limit <n>", "page size, 1–100 (default 25)")
      .option("--cursor <value>", "continue from next_cursor with the same Space and query"))
      .action(async (o: Options & { query?: string; cursor?: string }) => {
        const args = {
          space: required(o.space, "--space"),
          query: o.query,
          cursor: o.cursor,
          limit: o.limit === undefined ? undefined : numberArg(o.limit, "--limit", 1, 100),
        };
        const page = await withMcp(call => request<Page>(call, "list_space_files", args));
        if (!Array.isArray(page.items)) throw new Error("Invalid file listing");
        if (o.output === "json") process.stdout.write(terminalSafeJSON(page) + "\n");
        else {
          if (!page.items.length) process.stdout.write("No matching files.\n");
          else printTable(["ID", "REV", "AGENT", "PATH", "TITLE"], page.items.map(f =>
            [f.id, f.revision, f.agent_id, f.path, f.title].map(field)));
          if (page.next_cursor) process.stderr.write(`Next cursor: ${field(page.next_cursor)}\n`);
        }
      }),
    "  heyditto files list --space acme/research --query map --output json",
  );

  addExamples(
    format(files.command("read <id>").description("read a Markdown, HTML or CSV file as UTF-8")
      .option("--space <alias>", "source Space", "main")
      .option("--agent <id>", "owning agent")
      .option("--base-revision <n>", "require this revision (required to resume)")
      .option("--offset <bytes>", "resume from next_offset")
      .option("--limit <bytes>", "read 4–65536 bytes (default 16384)")
      .addOption(new Option("--all", "read one complete revision up to 25 MiB").conflicts(["offset", "limit"])))
      .action(async (id: string, o: Options) => {
        const file = selector(id, o);
        const result = await readDocument(withMcp, file, o);
        if (o.output === "json") process.stdout.write(terminalSafeJSON(result) + "\n");
        else {
          process.stdout.write(process.stdout.isTTY ? terminalSafe(result.content, Number.MAX_SAFE_INTEGER) : result.content);
          if (result.next_offset !== undefined) {
            process.stderr.write(`More available: --offset ${result.next_offset} --base-revision ${result.revision}\n`);
          }
        }
      }),
    "  heyditto files read <id> --space acme/research --all > map.html",
  );

  addExamples(
    format(files.command("copy <id>").description("copy a document into another Space and keep the original")
      .requiredOption("--space <alias>", "source Space, e.g. main")
      .requiredOption("--to <alias>", "destination Space")
      .requiredOption("--base-revision <n>", "revision to copy")
      .option("--agent <id>", "owning agent")
      .option("--path <path>", "destination file path"))
      .action(async (id: string, o: Options & { to: string; path?: string }) => {
        const args = { ...selector(id, o), destination_space: required(o.to, "--to"),
          ...(o.path !== undefined && { path: required(o.path, "--path") }) };
        const result = await withMcp(call => request<FileInfo>(call, "copy_space_file", args));
        if (!result.id || !result.path || !result.revision) throw new Error("Unexpected copy response. Check the destination before retrying.");
        if (o.output === "json") process.stdout.write(terminalSafeJSON(result) + "\n");
        else process.stdout.write(`Copied ${field(result.path)} to ${field(o.to)} (id ${field(result.id)}, revision ${field(result.revision)})\n${result.url ? field(result.url) + "\n" : ""}`);
      }),
    "  heyditto files copy <id> --space main --to acme/research --base-revision 3",
  );

  for (const update of [false, true]) {
    const command = format(files.command(update ? "update <id>" : "save <path>")
      .description(update ? "replace a saved document with revision checking" : "create a Markdown or HTML document without overwriting")
      .requiredOption("--space <alias>", "target Space, e.g. main")
      .requiredOption("--from <file>", "UTF-8 document file or - for stdin")
      .option("--title <title>", "document title")
      .option("--endpoint <name>", "use the named Router endpoint's Ditto tools instead of personal tools"));
    if (update) command.requiredOption("--base-revision <n>", "revision to replace").option("--agent <id>", "owning agent");
    command.action(async (target: string, o: Options & { endpoint?: string; title?: string; from: string }) => {
      const args = update ? selector(target, o) : { path: required(target, "path"), space: required(o.space, "--space") };
      if (!update && !/\.(md|html?)$/i.test(target.trim())) throw new Error("Use a .md, .html or .htm destination path");
      required(o.from, "--from");
      await cmdToolsCall("ditto", update ? "update_artifact" : "save_artifact", undefined, {
        json: JSON.stringify({ ...args, title: o.title }),
        ...(o.from === "-" ? { argStdin: "content" } : { argFile: [`content=${o.from}`] }),
        endpoint: o.endpoint, personal: o.endpoint === undefined, output: o.output,
      });
    });
    addExamples(command, update
      ? "  heyditto files update <id> --space acme --from plan.md --base-revision 2"
      : "  heyditto files save reports/plan.md --space acme --from plan.md");
  }
}

interface SpaceRow { alias: string; kgId?: string }

/** The Space Graph id behind a Space alias, from list_spaces (REST routes take ?kg=). */
export async function spaceGraphID(call: McpCall, alias: string): Promise<string> {
  const listed = await request<{ spaces?: SpaceRow[] }>(call, "list_spaces", {});
  const row = (listed.spaces ?? []).find(s => s.alias === alias);
  if (!row) throw new Error(`no Space ${JSON.stringify(alias)} among your spaces (heyditto files list --space <alias>)`);
  if (!row.kgId || !row.kgId.startsWith("app_")) throw new Error(`${alias} is not a Space you can trash files in from the CLI`);
  return row.kgId;
}

/** Finds a file's agent and current revision by paging list_space_files. */
const FIND_FILE_PAGES = 50;

async function findFile(call: McpCall, space: string, id: string, agent?: string): Promise<FileInfo> {
  let cursor: string | undefined;
  for (let page = 0; page < FIND_FILE_PAGES; page++) {
    const listed = await request<Page>(call, "list_space_files", { space, limit: 100, cursor });
    const hit = (listed.items ?? []).find(f => f.id === id && (agent === undefined || f.agent_id === agent));
    if (hit) return hit;
    if (!listed.next_cursor) throw new Error(`file ${id} not found in ${space}${agent === undefined ? "" : ` for agent ${agent}`}`);
    cursor = listed.next_cursor;
  }
  throw new Error(`file ${id} not found in the first ${FIND_FILE_PAGES * 100} files of ${space}; pass --agent and --base-revision to skip the lookup`);
}

/** Moves one Space file to the trash (restorable from the Space). */
export async function trashFile(withMcp: WithMcp, id: string, options: { space: string; agent?: string; baseRevision?: string }): Promise<{ id: string; revision: number }> {
  const space = required(options.space, "--space");
  const fileID = required(id, "file ID");
  const { kgID, agent, revision } = await withMcp(async call => {
    const kgID = await spaceGraphID(call, space);
    if (options.agent !== undefined && options.baseRevision !== undefined) {
      return { kgID, agent: required(options.agent, "--agent"), revision: numberArg(options.baseRevision, "--base-revision") };
    }
    const file = await findFile(call, space, fileID, options.agent === undefined ? undefined : required(options.agent, "--agent"));
    return { kgID, agent: file.agent_id, revision: options.baseRevision !== undefined ? numberArg(options.baseRevision, "--base-revision") : file.revision };
  });
  try {
    return await apiFetch<{ id: string; revision: number }>(
      `/api/v5/agents/${encodeURIComponent(agent)}/artifacts/${encodeURIComponent(fileID)}/trash?kg=${encodeURIComponent(kgID)}`,
      { method: "POST", body: { baseRevision: revision } },
    );
  } catch (err) {
    if (err instanceof ApiError && err.status === 403 && err.body.includes("cli_permission_required")) {
      throw new Error("this sign-in may not move files to trash. Approve it once with: heyditto login --permission files:trash");
    }
    throw err;
  }
}
