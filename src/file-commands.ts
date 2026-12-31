import { type Command, Option } from "commander";
import { printTable } from "./commands.js";
import type { WithMcp } from "./dittoconfig/commands.js";
import type { McpCall } from "./dittoconfig/workflows.js";
import { terminalSafe, terminalSafeJSON } from "./terminal-text.js";
import { cmdToolsCall } from "./tools-commands.js";
import { ApiError, apiFetch, apiFetchBytes } from "./api.js";
import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import {
  destination, inFolder, normalizeFolder, parsePlan, renderTree, resolvePlan, suggestFolders, suggestionPlan,
  type PlannedMove,
} from "./file-organize.js";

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
      .option("--cursor <value>", "continue from next_cursor with the same Space and query")
      .option("--tree", "show every file as a folder tree (reads all pages)")
      .option("--folder <path>", "only files inside this folder (reads all pages)"))
      .action(async (o: Options & { query?: string; cursor?: string; tree?: boolean; folder?: string }) => {
        if (o.tree || o.folder !== undefined) {
          if (o.cursor !== undefined || o.limit !== undefined) throw new Error("--tree and --folder read every page; drop --cursor and --limit");
          const space = required(o.space, "--space");
          let items = await withMcp(call => listAllFiles(call, space, o.query));
          if (o.folder !== undefined) items = inFolder(items, o.folder);
          if (o.output === "json") process.stdout.write(terminalSafeJSON({ items }) + "\n");
          else if (!items.length) process.stdout.write("No matching files.\n");
          else if (o.tree) process.stdout.write(renderTree(items, f => `${field(f.path.slice(f.path.lastIndexOf("/") + 1))}  [${field(f.id)} r${f.revision}${f.agent_id === "main" ? "" : ` ${field(f.agent_id)}`}]`) + "\n");
          else printTable(["ID", "REV", "AGENT", "PATH", "TITLE"], items.map(f => [f.id, f.revision, f.agent_id, f.path, f.title].map(field)));
          return;
        }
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
    "  heyditto files list --space acme/research --query map --output json\n  heyditto files list --space acme/course --tree\n  heyditto files list --space acme/course --folder \"Test Course/Module 1\"",
  );

  addExamples(
    format(files.command("move <id>").description("move or rename a Space file into a folder, revision-checked. The file keeps its id, so its transcript and citations stay attached. Needs a sign-in approved with --permission files:organize")
      .requiredOption("--space <alias>", "Space alias, such as acme/course")
      .requiredOption("--to <folder>", "destination folder, such as \"Test Course/Module 1\" (\"\" for the top level)")
      .option("--name <name>", "new file name (default: keep the current name)")
      .option("--title <title>", "new title (default: keep it, or follow a new --name)")
      .option("--agent <id>", "agent the file belongs to")
      .option("--base-revision <n>", "only move if the file is still at this revision (default: the listed revision)")
      .option("--dry-run", "show the move without making it"))
      .action(async (id: string, o: Options & { to: string; name?: string; title?: string; dryRun?: boolean }) => {
        const out = await moveFile(withMcp, id, o);
        if (o.output === "json") process.stdout.write(terminalSafeJSON(out) + "\n");
        else if (out.dryRun) process.stdout.write(`would move ${field(out.from)} -> ${field(out.path)} (revision ${out.baseRevision}); nothing changed\n`);
        else process.stdout.write(`moved ${field(out.from)} -> ${field(out.path)} (revision ${out.revision})\n`);
      }),
    "  heyditto files move 3f1c... --space acme/course --to \"Test Course/Module 1\" --dry-run\n  heyditto files move 3f1c... --space acme/course --to \"Test Course/Module 1\" --name \"Lesson 1.mp3\" --base-revision 2\n  heyditto login --permission files:organize   # approve organizing once",
  );

  addExamples(
    format(files.command("organize").description("apply many folder moves from a plan file (revision-checked, all-or-nothing validation first), or suggest folders from file names")
      .requiredOption("--space <alias>", "Space alias, such as acme/course")
      .option("--plan <file>", "JSON plan: {\"moves\":[{\"id\":\"…\",\"to\":\"Module 1\",\"name\"?:\"…\",\"baseRevision\"?:3}]}, or - for stdin")
      .option("--suggest", "print a suggested plan that groups numbered files into folders (e.g. \"Premium CD 7 Track 3\" -> \"Premium CD 7/\"); changes nothing")
      .option("--folder <path>", "with --suggest, only look inside this folder")
      .option("--dry-run", "show the plan's moves without making them"))
      .action(async (o: Options & { plan?: string; suggest?: boolean; folder?: string; dryRun?: boolean }) => {
        if (!!o.plan === !!o.suggest) throw new Error("pass exactly one of --plan <file> or --suggest");
        const space = required(o.space, "--space");
        if (o.suggest) {
          let items = await withMcp(call => listAllFiles(call, space));
          if (o.folder !== undefined) items = inFolder(items, o.folder);
          const suggestions = suggestFolders(items);
          const plan = suggestionPlan(suggestions);
          if (o.output === "json" || !process.stdout.isTTY) process.stdout.write(terminalSafeJSON(plan) + "\n");
          for (const s of suggestions) process.stderr.write(`${field(s.folder)}/  <- ${s.files.length} file${s.files.length === 1 ? "" : "s"}\n`);
          process.stderr.write(suggestions.length
            ? `Suggested ${plan.moves.length} moves into ${suggestions.length} folders. Save the JSON, edit it, then: heyditto files organize --space ${field(space)} --plan plan.json --dry-run\n`
            : "No numbered series found to group.\n");
          if (o.output !== "json" && process.stdout.isTTY) process.stdout.write(terminalSafeJSON(plan) + "\n");
          return;
        }
        const text = o.plan === "-" ? await readStdin() : await readFile(required(o.plan!, "--plan"), "utf8");
        const result = await organizeFiles(withMcp, space, parsePlan(text), !!o.dryRun, o.output === "text"
          ? line => process.stderr.write(line + "\n") : () => {});
        if (o.output === "json") process.stdout.write(terminalSafeJSON(result) + "\n");
        else process.stdout.write(`${result.dryRun ? "would move" : "moved"} ${result.dryRun ? result.planned.length : result.moved.length} file(s); ${result.unchanged} already in place${result.failed.length ? `; ${result.failed.length} failed` : ""}${result.dryRun ? "; nothing changed" : ""}\n`);
        if (result.failed.length) throw new Error(`${result.failed.length} move(s) failed; list the Space again and retry them`);
      }),
    "  heyditto files organize --space acme/course --suggest > plan.json\n  heyditto files organize --space acme/course --plan plan.json --dry-run\n  heyditto files organize --space acme/course --plan plan.json",
  );

  addExamples(
    format(files.command("download <id>").description("download any private or Space artifact's raw bytes (images, PDFs, audio, Markdown, HTML, etc.)")
      .option("--space <alias>", "source Space alias or kg_id", "main")
      .option("--agent <id>", "owning agent", "main")
      .option("-o, --out <file>", "destination file path, or - for stdout (default: artifact filename in current directory)")
      .option("--force", "overwrite an existing destination file"))
      .action(async (id: string, o: Options & { out?: string; force?: boolean }) => {
        const result = await downloadFile(withMcp, id, o);
        if (result.stdout) return;
        if (o.output === "json") process.stdout.write(terminalSafeJSON(result) + "\n");
        else process.stdout.write(`Downloaded ${result.size_bytes} bytes (${field(result.content_type)}) to ${field(result.out_path!)}\n`);
      }),
    "  heyditto files download 3f1c... -o photo.jpg\n  heyditto files download 3f1c... --space acme/research --out report.pdf\n  heyditto files download 3f1c... -o - > photo.jpg",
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
  if (!row.kgId || !row.kgId.startsWith("app_")) throw new Error(`${alias} is not a Space you can change files in from the CLI`);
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

export interface DownloadResult {
  id: string;
  agent_id: string;
  space: string;
  kg_id?: string;
  out_path?: string;
  stdout?: boolean;
  size_bytes: number;
  content_type: string;
  filename?: string;
  revision?: number;
}

function safeDefaultDownloadName(filename: string | undefined, id: string): string {
  const base = basename((filename ?? "").replace(/\\/g, "/")).replace(/[^\w.-]/g, "_").replace(/^\.+/, "");
  return base || `artifact-${id.replace(/[^\w.-]/g, "_")}`;
}

/** Downloads raw bytes of any private or Space artifact through GET /api/v5/agents/{agent}/artifacts/{id}/content. */
export async function downloadFile(
  withMcp: WithMcp,
  id: string,
  o: { space: string; agent?: string; out?: string; force?: boolean; output?: "text" | "json" },
): Promise<DownloadResult> {
  const fileID = required(id, "file ID");
  const space = required(o.space, "--space");
  const agent = required(o.agent ?? "main", "--agent");
  const toStdout = o.out?.trim() === "-";
  if (toStdout && o.output === "json") {
    throw new Error("cannot combine --out - with --output json");
  }
  let kgID: string | undefined;
  const lowerSpace = space.toLowerCase();
  if (lowerSpace !== "main" && lowerSpace !== "me" && lowerSpace !== "self") {
    if (space.startsWith("app_") || space.startsWith("user_memories_")) {
      kgID = space;
    } else {
      kgID = await withMcp(call => spaceGraphID(call, space));
    }
  }
  const query = kgID ? `?kg=${encodeURIComponent(kgID)}` : "";
  const url = `/api/v5/agents/${encodeURIComponent(agent)}/artifacts/${encodeURIComponent(fileID)}/content${query}`;
  let fetched;
  try {
    fetched = await apiFetchBytes(url);
  } catch (err) {
    if (err instanceof ApiError && err.status === 403 && err.body.includes("cli_permission_required")) {
      throw new Error("this sign-in may not read files. Approve it once with: heyditto login --permission files:read");
    }
    throw err;
  }
  if (toStdout) {
    await new Promise<void>((resolve, reject) => {
      process.stdout.write(fetched.bytes, err => (err ? reject(err) : resolve()));
    });
    return {
      id: fileID,
      agent_id: agent,
      space,
      ...(kgID && { kg_id: kgID }),
      stdout: true,
      size_bytes: fetched.bytes.length,
      content_type: fetched.contentType,
      ...(fetched.filename && { filename: fetched.filename }),
      ...(fetched.revision !== undefined && { revision: fetched.revision }),
    };
  }
  const outPath = o.out !== undefined ? required(o.out, "--out") : safeDefaultDownloadName(fetched.filename, fileID);
  try {
    await writeFile(outPath, fetched.bytes, { flag: o.force ? "w" : "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
      throw new Error(`destination ${outPath} already exists (pass --force to overwrite)`);
    }
    throw err;
  }
  return {
    id: fileID,
    agent_id: agent,
    space,
    ...(kgID && { kg_id: kgID }),
    out_path: outPath,
    size_bytes: fetched.bytes.length,
    content_type: fetched.contentType,
    ...(fetched.filename && { filename: fetched.filename }),
    ...(fetched.revision !== undefined && { revision: fetched.revision }),
  };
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
  return fileAction<{ id: string; revision: number }>(kgID, agent, fileID, "trash", { baseRevision: revision },
    "this sign-in may not move files to trash. Approve it once with: heyditto login --permission files:trash");
}

/** POSTs a permission-gated Space file action (trash, move). */
async function fileAction<T>(kgID: string, agent: string, fileID: string, action: string, body: Record<string, unknown>, denied: string): Promise<T> {
  try {
    return await apiFetch<T>(
      `/api/v5/agents/${encodeURIComponent(agent)}/artifacts/${encodeURIComponent(fileID)}/${action}?kg=${encodeURIComponent(kgID)}`,
      { method: "POST", body },
    );
  } catch (err) {
    if (err instanceof ApiError && err.status === 403 && err.body.includes("cli_permission_required")) throw new Error(denied);
    if (err instanceof ApiError && err.status === 409) {
      throw new Error(`file ${fileID} changed since it was listed, or the destination is taken. List the Space again and retry.`);
    }
    throw err;
  }
}

const ORGANIZE_DENIED = "this sign-in may not organize files. Approve it once with: heyditto login --permission files:organize";

/** Every file in a Space (all pages, capped), for folder views and plans. */
async function listAllFiles(call: McpCall, space: string, query?: string): Promise<FileInfo[]> {
  const items: FileInfo[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < FIND_FILE_PAGES; page++) {
    const listed = await request<Page>(call, "list_space_files", { space, limit: 100, cursor, query });
    if (!Array.isArray(listed.items)) throw new Error("Invalid file listing");
    items.push(...listed.items);
    if (!listed.next_cursor) return items;
    cursor = listed.next_cursor;
  }
  throw new Error(`${space} has more than ${FIND_FILE_PAGES * 100} files; narrow it with --query`);
}

export interface MoveResult {
  id: string;
  from: string;
  path: string;
  baseRevision: number;
  revision?: number;
  dryRun: boolean;
}

/** Moves or renames one Space file into a folder, checked against its revision. */
export async function moveFile(withMcp: WithMcp, id: string, o: { space: string; to: string; name?: string; title?: string; agent?: string; baseRevision?: string; dryRun?: boolean }): Promise<MoveResult> {
  const space = required(o.space, "--space");
  const fileID = required(id, "file ID");
  normalizeFolder(o.to);
  const { kgID, file } = await withMcp(async call => ({
    kgID: await spaceGraphID(call, space),
    file: await findFile(call, space, fileID, o.agent === undefined ? undefined : required(o.agent, "--agent")),
  }));
  const path = destination(file, o.to, o.name);
  const baseRevision = o.baseRevision !== undefined ? numberArg(o.baseRevision, "--base-revision") : file.revision;
  const out: MoveResult = { id: fileID, from: file.path, path, baseRevision, dryRun: !!o.dryRun };
  if (o.dryRun) return out;
  if (path === file.path && o.title === undefined) throw new Error(`${file.path} is already there`);
  const done = await fileAction<{ revision: number; path?: string }>(kgID, file.agent_id, fileID, "move",
    { baseRevision, path, ...(o.title !== undefined && { title: required(o.title, "--title") }) }, ORGANIZE_DENIED);
  return { ...out, path: done.path || path, revision: done.revision };
}

export interface OrganizeResult {
  dryRun: boolean;
  unchanged: number;
  planned: { id: string; from: string; path: string; baseRevision: number }[];
  moved: { id: string; from: string; path: string; revision: number }[];
  failed: { id: string; from: string; path: string; error: string }[];
}

/**
 * Validates a whole plan against the current listing before any move, then
 * applies the moves one at a time, each checked against its revision. A move
 * that fails (a conflict, a stale revision) is reported and the rest go on.
 */
export async function organizeFiles(withMcp: WithMcp, space: string, plan: ReturnType<typeof parsePlan>, dryRun: boolean, log: (line: string) => void): Promise<OrganizeResult> {
  const { kgID, files } = await withMcp(async call => ({ kgID: await spaceGraphID(call, space), files: await listAllFiles(call, space) }));
  const resolved = resolvePlan(plan, files);
  const summary = (m: PlannedMove) => ({ id: m.file.id, from: m.from, path: m.path, baseRevision: m.baseRevision });
  const result: OrganizeResult = { dryRun, unchanged: resolved.unchanged.length, planned: resolved.moves.map(summary), moved: [], failed: [] };
  for (const m of resolved.moves) log(`${dryRun ? "would move" : "moving"} ${field(m.from)} -> ${field(m.path)}`);
  if (dryRun) return result;
  for (const m of resolved.moves) {
    try {
      const done = await fileAction<{ revision: number; path?: string }>(kgID, m.file.agent_id, m.file.id, "move",
        { baseRevision: m.baseRevision, path: m.path }, ORGANIZE_DENIED);
      result.moved.push({ id: m.file.id, from: m.from, path: done.path || m.path, revision: done.revision });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      if (error === ORGANIZE_DENIED) throw err;
      result.failed.push({ id: m.file.id, from: m.from, path: m.path, error });
      log(`failed ${field(m.from)}: ${field(error)}`);
    }
  }
  return result;
}

async function readStdin(): Promise<string> {
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) text += chunk;
  return text;
}
