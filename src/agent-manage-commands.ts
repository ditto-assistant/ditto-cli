import { readFile } from "node:fs/promises";
import { Option, type Command } from "commander";
import type { CallTool } from "./space-commands.js";

const AGENT_TOOL_GROUPS = ["ditto", "composio", "google", "mcp", "github", "settings"] as const;
const CONFIGURE_TOOLS_MODES = ["enable", "require_approval", "disable", "set", "allow_all"] as const;

function collect(value: string, prev: string[] = []): string[] {
  return [...prev, value];
}

function parseList(values: string[] | undefined): string[] {
  if (!values || values.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    for (const part of raw.split(",")) {
      const item = part.trim();
      if (item && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out;
}

function requireNonEmpty(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${label} must not be empty`);
  return trimmed;
}

function parseIntInRange(raw: string, name: string, min: number, max: number): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return n;
}

async function readUtf8File(filePath: string, flag: string): Promise<string> {
  try {
    return await readFile(filePath, "utf-8");
  } catch (err) {
    throw new Error(
      `failed to read ${flag} at ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Registers agent lifecycle, tool configuration, and skill management
 * subcommands on `heyditto agents`.
 */
export function registerAgentManageCommands(
  agents: Command,
  addExamples: (command: Command, examples: string) => Command,
  spaceOption: () => Option,
  outputOption: () => Option,
  callTool: CallTool,
): void {
  addExamples(
    agents
      .command("get [agent]")
      .alias("show")
      .description("inspect one Ditto agent (default: Main Agent): status, model, connections, config, and app URL")
      .addOption(spaceOption())
      .addOption(outputOption())
      .action(async (agent: string | undefined, options: { space?: string; output?: string }) => {
        const args: Record<string, unknown> = {};
        if (agent !== undefined) args.agent = requireNonEmpty(agent, "agents get: [agent]");
        if (options.space !== undefined) args.space = requireNonEmpty(options.space, "--space");
        await callTool("get_agent", args, options.output);
      }),
    `  heyditto agents get
  heyditto agents get agent-research --space acme/research --output json`,
  );

  addExamples(
    agents
      .command("create <name...>")
      .description("create a Ditto agent in your personal space or a writable space")
      .option("--model <slug>", "model slug from 'heyditto workflows models'")
      .option("--description <text>", "what the agent is for (max 600 chars)")
      .option("--instructions <text>", "standing instructions saved as a note (max 2000 chars)")
      .option("--instructions-file <path>", "read standing instructions from a UTF-8 file")
      .addOption(spaceOption())
      .addOption(outputOption())
      .action(
        async (
          nameParts: string[],
          options: {
            model?: string;
            description?: string;
            instructions?: string;
            instructionsFile?: string;
            space?: string;
            output?: string;
          },
        ) => {
          const name = requireNonEmpty(nameParts.join(" "), "agents create: <name>");
          if (options.instructions !== undefined && options.instructionsFile !== undefined) {
            throw new Error("agents create: use either --instructions or --instructions-file, not both");
          }
          const args: Record<string, unknown> = { name };
          if (options.model !== undefined) args.model = requireNonEmpty(options.model, "--model");
          if (options.description !== undefined) args.description = options.description;
          if (options.instructions !== undefined) {
            args.instructions = options.instructions;
          } else if (options.instructionsFile !== undefined) {
            args.instructions = await readUtf8File(options.instructionsFile, "--instructions-file");
          }
          if (options.space !== undefined) args.space = requireNonEmpty(options.space, "--space");
          await callTool("create_agent", args, options.output);
        },
      ),
    `  heyditto agents create "Release Coordinator" --model claude-sonnet-5-5 --space acme/eng
  heyditto agents create "Triage Bot" --instructions-file ./instructions.md`,
  );

  addExamples(
    agents
      .command("update <agent>")
      .description("rename, pin/unpin, archive/restore, or change the model of a Ditto agent")
      .option("--name <name>", "new agent name (max 100 chars)")
      .option("--model <slug>", "new model slug from 'heyditto workflows models'")
      .option("--pin", "pin the agent to the top of the list")
      .option("--unpin", "unpin the agent")
      .option("--archive", "archive the agent (keeps conversations)")
      .option("--restore", "restore an archived agent")
      .addOption(spaceOption())
      .addOption(outputOption())
      .action(
        async (
          agent: string,
          options: {
            name?: string;
            model?: string;
            pin?: boolean;
            unpin?: boolean;
            archive?: boolean;
            restore?: boolean;
            space?: string;
            output?: string;
          },
        ) => {
          const target = requireNonEmpty(agent, "agents update: <agent>");
          if (options.pin && options.unpin) {
            throw new Error("agents update: use either --pin or --unpin, not both");
          }
          if (options.archive && options.restore) {
            throw new Error("agents update: use either --archive or --restore, not both");
          }
          const args: Record<string, unknown> = { agent: target };
          if (options.name !== undefined) args.name = requireNonEmpty(options.name, "--name");
          if (options.model !== undefined) args.model = requireNonEmpty(options.model, "--model");
          if (options.pin) args.pinned = true;
          if (options.unpin) args.pinned = false;
          if (options.archive) args.archived = true;
          if (options.restore) args.archived = false;
          if (Object.keys(args).length === 1) {
            throw new Error(
              "agents update: provide at least one of --name, --model, --pin, --unpin, --archive, or --restore",
            );
          }
          if (options.space !== undefined) args.space = requireNonEmpty(options.space, "--space");
          await callTool("update_agent", args, options.output);
        },
      ),
    `  heyditto agents update agent-research --name "Research Lead" --pin
  heyditto agents update agent-research --model claude-sonnet-5-5 --space acme/research`,
  );

  addExamples(
    agents
      .command("tools")
      .description("list tools available to a Ditto agent (returns exact names for 'heyditto agents configure')")
      .option("--query <terms>", "space-separated filter terms matching name, label, description, or connection")
      .addOption(new Option("--group <group>", "filter by tool group").choices([...AGENT_TOOL_GROUPS]))
      .option("--limit <n>", "max results, 1-200 (default 50)")
      .addOption(spaceOption())
      .addOption(outputOption())
      .action(
        async (options: {
          query?: string;
          group?: string;
          limit?: string;
          space?: string;
          output?: string;
        }) => {
          const args: Record<string, unknown> = {};
          if (options.query !== undefined) args.query = options.query;
          if (options.group !== undefined) args.group = options.group;
          if (options.limit !== undefined) {
            args.limit = parseIntInRange(options.limit, "--limit", 1, 200);
          }
          if (options.space !== undefined) args.space = requireNonEmpty(options.space, "--space");
          await callTool("list_agent_tools", args, options.output);
        },
      ),
    `  heyditto agents tools --query gmail
  heyditto agents tools --group mcp --space acme/research --output json`,
  );

  addExamples(
    agents
      .command("configure <agent>")
      .description("configure a Ditto agent's tool access, standing notes, and/or model")
      .addOption(
        new Option("--tools-mode <mode>", "how to update tool access").choices([
          ...CONFIGURE_TOOLS_MODES,
        ]),
      )
      .option("--tools <names>", "tool names (comma-separated or repeatable; required except allow_all)", collect)
      .option("--no-include-core", "with --tools-mode set: do not keep Ditto core tools")
      .option("--add-note <text>", "append a standing instruction note (max 2000 chars)")
      .option("--add-note-file <path>", "read standing instruction note from a UTF-8 file")
      .option("--remove-note-id <id>", "standing note id from 'heyditto agents get' to delete")
      .option("--model <slug>", "change agent model slug")
      .addOption(spaceOption())
      .addOption(outputOption())
      .action(
        async (
          agent: string,
          options: {
            toolsMode?: string;
            tools?: string[];
            includeCore?: boolean;
            addNote?: string;
            addNoteFile?: string;
            removeNoteId?: string;
            model?: string;
            space?: string;
            output?: string;
          },
        ) => {
          const target = requireNonEmpty(agent, "agents configure: <agent>");
          if (options.addNote !== undefined && options.addNoteFile !== undefined) {
            throw new Error("agents configure: use either --add-note or --add-note-file, not both");
          }
          const tools = parseList(options.tools);
          if (options.tools && tools.length === 0) {
            throw new Error("agents configure: --tools must list at least one tool name");
          }
          if (tools.length > 0 && !options.toolsMode) {
            throw new Error("agents configure: --tools requires --tools-mode");
          }
          if (options.toolsMode === "allow_all" && tools.length > 0) {
            throw new Error("agents configure: --tools cannot be combined with --tools-mode allow_all");
          }
          if (options.toolsMode && options.toolsMode !== "allow_all" && tools.length === 0) {
            throw new Error(`agents configure: --tools-mode ${options.toolsMode} requires --tools`);
          }
          if (options.includeCore === false && options.toolsMode !== "set") {
            throw new Error("agents configure: --no-include-core requires --tools-mode set");
          }

          const args: Record<string, unknown> = { agent: target };
          if (options.toolsMode) args.tools_mode = options.toolsMode;
          if (tools.length > 0) args.tools = tools;
          if (options.includeCore === false) args.include_core = false;
          if (options.addNote !== undefined) {
            args.add_note = options.addNote;
          } else if (options.addNoteFile !== undefined) {
            args.add_note = await readUtf8File(options.addNoteFile, "--add-note-file");
          }
          if (options.removeNoteId !== undefined) {
            args.remove_note_id = parseIntInRange(
              options.removeNoteId,
              "--remove-note-id",
              1,
              Number.MAX_SAFE_INTEGER,
            );
          }
          if (options.model !== undefined) args.model = requireNonEmpty(options.model, "--model");

          if (Object.keys(args).length === 1) {
            throw new Error(
              "agents configure: provide at least one of --tools-mode, --add-note, --add-note-file, --remove-note-id, or --model",
            );
          }
          if (options.space !== undefined) args.space = requireNonEmpty(options.space, "--space");
          await callTool("configure_agent", args, options.output);
        },
      ),
    `  heyditto agents configure agent-research --tools-mode enable --tools search_web,notify_me
  heyditto agents configure agent-research --add-note "Always cite memory IDs."
  heyditto agents configure agent-research --tools-mode set --tools search_memories --no-include-core`,
  );

  addExamples(
    agents
      .command("skills <agent>")
      .description("list a Ditto agent's skills (or pass --name to read one skill's Markdown)")
      .option("--name <skill>", "skill name (or plugin:skill) to inspect its Markdown body")
      .addOption(spaceOption())
      .addOption(outputOption())
      .action(
        async (
          agent: string,
          options: { name?: string; space?: string; output?: string },
        ) => {
          const args: Record<string, unknown> = {
            agent: requireNonEmpty(agent, "agents skills: <agent>"),
          };
          if (options.name !== undefined) args.name = requireNonEmpty(options.name, "--name");
          if (options.space !== undefined) args.space = requireNonEmpty(options.space, "--space");
          await callTool("list_agent_skills", args, options.output);
        },
      ),
    `  heyditto agents skills agent-research
  heyditto agents skills agent-research --name release-notes --space acme/eng`,
  );

  addExamples(
    agents
      .command("skill-save <agent>")
      .description("install or update a Markdown skill on a Ditto agent")
      .option("--file <path>", "read full SKILL.md (with optional YAML frontmatter) from a file")
      .option("--name <name>", "lowercase-hyphen skill name (overrides frontmatter)")
      .option("--description <text>", "when to use the skill (overrides frontmatter)")
      .option("--markdown <text>", "skill Markdown body (when --file is not used)")
      .option("--markdown-file <path>", "read skill Markdown body from a file (when --file is not used)")
      .option("--required-apps <slugs>", "app slug hints (comma-separated or repeatable)", collect)
      .option("--revision <n>", "expected revision from 'heyditto agents skills' to prevent stale overwrites")
      .addOption(spaceOption())
      .addOption(outputOption())
      .action(
        async (
          agent: string,
          options: {
            file?: string;
            name?: string;
            description?: string;
            markdown?: string;
            markdownFile?: string;
            requiredApps?: string[];
            revision?: string;
            space?: string;
            output?: string;
          },
        ) => {
          const target = requireNonEmpty(agent, "agents skill-save: <agent>");
          if (options.markdown !== undefined && options.markdownFile !== undefined) {
            throw new Error("agents skill-save: use either --markdown or --markdown-file, not both");
          }
          if (options.file !== undefined && (options.markdown !== undefined || options.markdownFile !== undefined)) {
            throw new Error("agents skill-save: --file cannot be combined with --markdown or --markdown-file");
          }
          if (options.file === undefined && options.markdown === undefined && options.markdownFile === undefined) {
            throw new Error("agents skill-save: provide --file, --markdown, or --markdown-file");
          }
          if (options.file === undefined && options.name === undefined) {
            throw new Error("agents skill-save: --name is required when not using --file");
          }

          const args: Record<string, unknown> = { agent: target };
          if (options.file !== undefined) {
            args.skill_md = await readUtf8File(options.file, "--file");
          } else if (options.markdown !== undefined) {
            args.markdown = options.markdown;
          } else if (options.markdownFile !== undefined) {
            args.markdown = await readUtf8File(options.markdownFile, "--markdown-file");
          }
          if (options.name !== undefined) args.name = requireNonEmpty(options.name, "--name");
          if (options.description !== undefined) args.description = options.description;
          const requiredApps = parseList(options.requiredApps);
          if (options.requiredApps && requiredApps.length === 0) {
            throw new Error("agents skill-save: --required-apps must list at least one app slug");
          }
          if (requiredApps.length > 0) args.required_apps = requiredApps;
          if (options.revision !== undefined) {
            args.revision = parseIntInRange(
              options.revision,
              "--revision",
              0,
              Number.MAX_SAFE_INTEGER,
            );
          }
          if (options.space !== undefined) args.space = requireNonEmpty(options.space, "--space");
          await callTool("save_agent_skill", args, options.output);
        },
      ),
    `  heyditto agents skill-save agent-research --file ./SKILL.md
  heyditto agents skill-save agent-research --name weekly-triage --description "Triage inbox" --markdown-file ./triage.md`,
  );
}
