import type { Command } from "commander";
import { readFile } from "node:fs/promises";
import type { WithMcp } from "./dittoconfig/commands.js";
import type { McpCall } from "./dittoconfig/workflows.js";

type Args = Record<string, unknown>;

async function board(call: McpCall, space: string | undefined, write: boolean): Promise<Args> {
  if (space === undefined || space === "main") return {};
  const direct = /^app_\S+_\S+$/.test(space);
  if (!space.trim()) throw new Error("Choose an exact Space alias or graph ID.");
  const result = await call("list_spaces", {});
  if (result.isError) throw new Error(result.text);
  const rows = JSON.parse(result.text).spaces as Array<{ alias: string; kgId?: string; canRead: boolean; canWrite: boolean }>;
  const matches = rows.filter((row) => (direct ? row.kgId : row.alias) === space && row.canRead && row.kgId?.startsWith("app_"));
  if (matches.length !== 1) throw new Error("No unique accessible Space. Run heyditto knowledge-graphs.");
  if (write && !matches[0].canWrite) throw new Error("This board is read only.");
  return { space: matches[0].kgId };
}

function integer(min: number, max: number) {
  return (s: string) => {
    const n = Number(s);
    if (!/^\d+$/.test(s) || !Number.isSafeInteger(n) || n < min || n > max) throw new Error("Expected an integer from " + min + " to " + max);
    return n;
  };
}

async function fileText(path: string): Promise<string> {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFile(path));
}

export function registerTodos(program: Command, withMcp: WithMcp, print: (s: string) => void = console.log): void {
  const group = program.command("todos").alias("todo").description("Manage personal and shared Ditto issues through MCP");
  function command(name: string, description: string) {
    return group.command(name).description(description)
      .option("--space <space>", "exact Space alias or app_ graph ID (default personal Main)")
      .option("--json", "print the complete JSON response");
  }
  const send = async (name: string, opts: Args, positional: Args = {}) => {
    const { space, json, notesFile, ...fields } = opts;
    if (notesFile !== undefined) {
      if (fields.notes !== undefined) throw new Error("Choose either --notes or --notes-file.");
      fields.notes = await fileText(String(notesFile));
    }
    const write = name === "create_todo" || name === "update_todo";
    await withMcp(async (call) => {
      const scope = await board(call, space as string | undefined, write);
      const result = await call(name, { ...scope, ...fields, ...positional });
      if (result.isError) throw new Error(result.text);
      if (!json && name === "list_todos") {
        let items: unknown;
        try {
          items = JSON.parse(result.text)?.todos;
        } catch {
          // Text-only MCP responses fall through to the original output.
        }
        if (Array.isArray(items)) {
          print(items.map((t) => [t.key, t.status, t.title].join("\t")).join("\n") || "No matching to-dos.");
          return;
        }
      }
      print(result.text);
    });
  };
  command("list", "List one board page").option("--status <status>").option("--limit <n>", "1 to 200", integer(1, 200))
    .option("--offset <n>", "rows to skip", integer(0, 1000000)).action((o) => send("list_todos", o));
  command("get <id>", "Read an issue by key or UUID").option("--history", "include activity and comments")
    .action((id, o) => send("get_todo", o, { id }));
  const details = (c: Command) => c.option("--status <status>").option("--priority <n>", "1 to 5", integer(1,5))
    .option("--parent <key>", "parent key or empty to clear").option("--due <date>", "YYYY-MM-DD or empty to clear");
  details(command("create <title>", "Create a to-do or child issue")).option("--project <key>").option("--notes <text>").option("--notes-file <path>")
    .action((title, o) => send("create_todo", o, { title }));
  details(command("update <id>", "Change status, due date, priority or parent")).action((id, o) => send("update_todo", o, { id }));
  command("close <id>", "Mark an issue done in Ditto").action((id, o) => send("update_todo", o, { id, status: "done" }));
  command("comment <id> [body]", "Append a comment").option("--file <path>", "read complete UTF-8 text")
    .action(async (id, body, { file, ...o }) => {
      if ((body === undefined) === (file === undefined)) throw new Error("Supply one comment body or --file.");
      await send("update_todo", o, { id, comment: file !== undefined ? await fileText(file) : body });
    });
  command("link <id> <url>", "Attach an issue, PR or workflow link").action((id, link, o) => send("update_todo", o, { id, link }));
}
