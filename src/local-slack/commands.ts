import type { Command, Option } from "commander";
import { LocalSlackReader, type LocalSlackMessage } from "./reader.js";
import { runLocalSlackMcpServer } from "./mcp-server.js";

type AddExamples = (cmd: Command, examples: string) => Command;
type OutputOption = () => Option;

function printOutput(format: string | undefined, data: unknown, renderText: () => string): void {
  if (format === "json" || format === "raw") {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }
  process.stdout.write(`${renderText()}\n`);
}

function formatMessageLine(msg: LocalSlackMessage, prefix = ""): string {
  const author = msg.author.displayName || msg.author.handle || msg.author.id;
  const threadTag = msg.replyToId ? ` [thread ${msg.replyToId}]` : "";
  const fileTag =
    msg.attachments.length > 0
      ? ` [files: ${msg.attachments.map((a) => `${a.filename}${a.localPath && a.downloadedOnDisk ? ` (${a.localPath})` : ""}`).join(", ")}]`
      : "";
  const rxnTag =
    msg.reactions && msg.reactions.length > 0
      ? ` [${msg.reactions.map((r) => `${r.emoji}×${r.count}`).join(" ")}]`
      : "";
  return `${prefix}[${msg.timestamp}] ${author}${threadTag}: ${msg.content}${fileTag}${rxnTag}`;
}

function parsePositiveInt(raw: string | undefined, fallback: number, max: number, flagName = "--limit"): number {
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${flagName} must be a positive integer.`);
  }
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`${flagName} must be a positive integer.`);
  }
  return Math.min(max, n);
}

/**
 * Registers `heyditto local-slack` commands.
 * Works completely offline on macOS with zero Ditto sign-in or API key.
 */
export function registerLocalSlackCommands(
  program: Command,
  addExamples: AddExamples,
  outputOption: OutputOption,
): void {
  const slack = program
    .command("local-slack")
    .description("read local macOS Slack Desktop cache on-device (no Ditto sign-in required)");

  addExamples(
    slack
      .command("status")
      .description("check local Slack Desktop data access, macOS permissions, and cached counts")
      .option("--data-dir <path>", "override Slack Desktop data directory")
      .addOption(outputOption())
      .action((opts: { dataDir?: string; output?: string }) => {
        const reader = new LocalSlackReader({ dataDir: opts.dataDir });
        const status = reader.status();
        printOutput(opts.output, status, () => {
          const lines = [
            `Status: ${status.connected ? "connected (read-only)" : status.reason}`,
            `Detail: ${status.detail}`,
          ];
          if (status.dataDir) lines.push(`Data directory: ${status.dataDir}`);
          if (status.workspaces.length > 0) {
            lines.push("Workspaces:");
            for (const ws of status.workspaces) {
              lines.push(
                `  - ${ws.workspaceName} (${ws.accountId}${ws.domain ? `, ${ws.domain}.slack.com` : ""}): ${ws.stats.channels} channels, ${ws.stats.messages} cached messages, ${ws.stats.downloadedFiles}/${ws.stats.files} local files`,
              );
            }
          }
          return lines.join("\n");
        });
      }),
    "  heyditto local-slack status\n  heyditto local-slack status --output json",
  );

  addExamples(
    slack
      .command("workspaces")
      .description("list workspaces found in local Slack Desktop cache")
      .option("--data-dir <path>", "override Slack Desktop data directory")
      .addOption(outputOption())
      .action((opts: { dataDir?: string; output?: string }) => {
        const reader = new LocalSlackReader({ dataDir: opts.dataDir });
        const workspaces = reader.listWorkspaces();
        printOutput(opts.output, { workspaces }, () => {
          if (workspaces.length === 0) return "No local Slack workspaces found.";
          return workspaces
            .map(
              (ws) =>
                `${ws.accountId}\t${ws.workspaceName}\t${ws.domain ? `${ws.domain}.slack.com` : "-"}\t${ws.stats.channels} channels\t${ws.stats.messages} msgs`,
            )
            .join("\n");
        });
      }),
    "  heyditto local-slack workspaces",
  );

  addExamples(
    slack
      .command("channels")
      .description("list channels and DMs from local Slack Desktop cache")
      .option("--workspace <id|name>", "filter by workspace ID, name, or domain")
      .option("--query <text>", "filter channel or DM names")
      .option("--limit <n>", "maximum channels to return", "100")
      .option("--data-dir <path>", "override Slack Desktop data directory")
      .addOption(outputOption())
      .action((opts: { workspace?: string; query?: string; limit?: string; dataDir?: string; output?: string }) => {
        const reader = new LocalSlackReader({ dataDir: opts.dataDir });
        const channels = reader.listChannels({
          workspace: opts.workspace,
          query: opts.query,
          limit: parsePositiveInt(opts.limit, 100, 500),
        });
        printOutput(opts.output, { channels }, () => {
          if (channels.length === 0) return "No matching local Slack channels found.";
          return channels
            .map((ch) => {
              const prefix = ch.kind === "direct" ? "@" : ch.kind === "group" ? "group:" : "#";
              const latest = ch.latestMessageAt ? ` · ${ch.latestMessageAt}` : "";
              return `${ch.id}\t${prefix}${ch.title}\t(${ch.cachedMessageCount} cached msgs${latest})`;
            })
            .join("\n");
        });
      }),
    "  heyditto local-slack channels\n  heyditto local-slack channels --query engineering --output json",
  );

  addExamples(
    slack
      .command("messages <channel-id>")
      .description("read locally cached messages in a Slack channel or DM")
      .option("--workspace <id|name>", "filter by workspace ID, name, or domain")
      .option("--limit <n>", "maximum messages to return", "80")
      .option("--before <ts>", "only return messages older than this Slack timestamp")
      .option("--data-dir <path>", "override Slack Desktop data directory")
      .addOption(outputOption())
      .action(
        (
          channelId: string,
          opts: { workspace?: string; limit?: string; before?: string; dataDir?: string; output?: string },
        ) => {
          const reader = new LocalSlackReader({ dataDir: opts.dataDir });
          const messages = reader.readMessages(channelId, {
            workspace: opts.workspace,
            limit: parsePositiveInt(opts.limit, 80, 200),
            before: opts.before,
          });
          printOutput(opts.output, { channelId, messages }, () => {
            if (messages.length === 0) return `No locally cached messages found for ${channelId}.`;
            return messages.map((m) => formatMessageLine(m)).join("\n");
          });
        },
      ),
    "  heyditto local-slack messages C0123456789 --limit 30",
  );

  addExamples(
    slack
      .command("search <query...>")
      .description("search across locally cached Slack messages on-device")
      .option("--workspace <id|name>", "filter by workspace ID, name, or domain")
      .option("--channel <id>", "scope search to a single channel or DM ID")
      .option("--limit <n>", "maximum matches to return", "30")
      .option("--data-dir <path>", "override Slack Desktop data directory")
      .addOption(outputOption())
      .action(
        (
          queryParts: string[],
          opts: { workspace?: string; channel?: string; limit?: string; dataDir?: string; output?: string },
        ) => {
          const query = queryParts.join(" ").trim();
          const reader = new LocalSlackReader({ dataDir: opts.dataDir });
          const results = reader.searchMessages(query, {
            workspace: opts.workspace,
            channelId: opts.channel,
            limit: parsePositiveInt(opts.limit, 30, 100),
          });
          printOutput(opts.output, { query, results }, () => {
            if (results.length === 0) return `No local Slack messages matched "${query}".`;
            return results
              .map((hit) => {
                const chPrefix =
                  hit.channelKind === "direct" ? "@" : hit.channelKind === "group" ? "group:" : "#";
                return formatMessageLine(hit, `[${chPrefix}${hit.channelTitle}] `);
              })
              .join("\n");
          });
        },
      ),
    '  heyditto local-slack search "release checklist"\n  heyditto local-slack search invoice --output json',
  );

  addExamples(
    slack
      .command("files")
      .description("list cached Slack file metadata and locally downloaded files")
      .option("--workspace <id|name>", "filter by workspace ID, name, or domain")
      .option("--channel <id>", "filter by channel or DM ID")
      .option("--downloaded-only", "only show files confirmed present on local disk")
      .option("--limit <n>", "maximum files to return", "50")
      .option("--data-dir <path>", "override Slack Desktop data directory")
      .addOption(outputOption())
      .action(
        (opts: {
          workspace?: string;
          channel?: string;
          downloadedOnly?: boolean;
          limit?: string;
          dataDir?: string;
          output?: string;
        }) => {
          const reader = new LocalSlackReader({ dataDir: opts.dataDir });
          const files = reader.listFiles({
            workspace: opts.workspace,
            channelId: opts.channel,
            downloadedOnly: Boolean(opts.downloadedOnly),
            limit: parsePositiveInt(opts.limit, 50, 200),
          });
          printOutput(opts.output, { files }, () => {
            if (files.length === 0) return "No matching local Slack files found.";
            return files
              .map((f) => {
                const loc = f.localPath && f.downloadedOnDisk ? f.localPath : "(metadata only)";
                return `${f.id}\t${f.filename}\t${f.contentType || f.filetype || "-"}\t${loc}`;
              })
              .join("\n");
          });
        },
      ),
    "  heyditto local-slack files --downloaded-only",
  );

  addExamples(
    slack
      .command("mcp")
      .description("run a local stdio MCP server for local Slack Desktop data (no Ditto sign-in required)")
      .option("--data-dir <path>", "override Slack Desktop data directory")
      .action(async (opts: { dataDir?: string }) => {
        await runLocalSlackMcpServer({ dataDir: opts.dataDir });
      }),
    "  heyditto local-slack mcp",
  );
}
