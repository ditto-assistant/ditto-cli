import { Option, type Command } from "commander";

export type CallTool = (
  name: string,
  args: Record<string, unknown>,
  output: string | undefined,
) => Promise<void>;

const SPACE_MEMBER_ROLES = ["viewer", "student", "editor"] as const;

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

/**
 * Registers space management, membership, and space-shared MCP server
 * subcommands on `heyditto spaces` (and its `graphs` alias).
 */
export function registerSpaceManagementCommands(
  spaces: Command,
  addExamples: (command: Command, examples: string) => Command,
  outputOption: () => Option,
  callTool: CallTool,
): void {
  addExamples(
    spaces
      .command("update <space>")
      .description("rename a space, change its slug or description, or archive/restore it")
      .option("--name <name>", "new space name")
      .option("--slug <slug>", "new address slug")
      .option("--description <text>", "new short description")
      .option("--archived", "archive the space (makes it read-only and frees its address)")
      .option("--unarchived", "restore an archived space")
      .addOption(outputOption())
      .action(
        async (
          space: string,
          options: {
            name?: string;
            slug?: string;
            description?: string;
            archived?: boolean;
            unarchived?: boolean;
            output?: string;
          },
        ) => {
          const target = requireNonEmpty(space, "spaces update: <space>");
          if (options.archived && options.unarchived) {
            throw new Error("spaces update: use either --archived or --unarchived, not both");
          }
          const args: Record<string, unknown> = { space: target };
          if (options.name !== undefined) args.name = options.name;
          if (options.slug !== undefined) args.slug = options.slug;
          if (options.description !== undefined) args.description = options.description;
          if (options.archived) args.archived = true;
          if (options.unarchived) args.archived = false;
          if (Object.keys(args).length === 1) {
            throw new Error(
              "spaces update: provide at least one of --name, --slug, --description, --archived, or --unarchived",
            );
          }
          await callTool("update_space", args, options.output);
        },
      ),
    `  heyditto spaces update acme/cases --description "Active client matters"
  heyditto spaces update acme/old-case --name "Archive 2026" --archived`,
  );

  for (const [verb, archived] of [
    ["archive", true],
    ["restore", false],
  ] as const) {
    addExamples(
      spaces
        .command(`${verb} <space>`)
        .description(
          archived
            ? "archive a space you manage (keeps data readable, makes it read-only, pauses agents/schedules)"
            : "restore an archived space so it is writable again",
        )
        .addOption(outputOption())
        .action(async (space: string, options: { output?: string }) => {
          const target = requireNonEmpty(space, `spaces ${verb}: <space>`);
          await callTool("set_space_archived", { space: target, archived }, options.output);
        }),
      archived
        ? `  heyditto spaces archive acme/old-project`
        : `  heyditto spaces restore <space-id>`,
    );
  }

  addExamples(
    spaces
      .command("members <space>")
      .description("list people with access to a space you manage")
      .option("--limit <n>", "page size, 1-200 (default 50)")
      .option("--cursor <cursor>", "next_cursor from previous page")
      .addOption(outputOption())
      .action(
        async (
          space: string,
          options: { limit?: string; cursor?: string; output?: string },
        ) => {
          const args: Record<string, unknown> = {
            space: requireNonEmpty(space, "spaces members: <space>"),
          };
          if (options.limit !== undefined) {
            args.limit = parseIntInRange(options.limit, "--limit", 1, 200);
          }
          if (options.cursor !== undefined) {
            args.cursor = requireNonEmpty(options.cursor, "--cursor");
          }
          await callTool("list_space_members", args, options.output);
        },
      ),
    `  heyditto spaces members acme/research
  heyditto spaces members acme/research --limit 100 --output json`,
  );

  addExamples(
    spaces
      .command("member-add <space>")
      .description("add an existing Ditto user to a space you manage")
      .option("--user-uid <uid>", "Ditto user id")
      .option("--email <email>", "exact Ditto account email")
      .option("--username <handle>", "Ditto handle (with or without @)")
      .addOption(
        new Option("--role <role>", "member role (default: viewer)").choices([
          ...SPACE_MEMBER_ROLES,
        ]),
      )
      .addOption(outputOption())
      .action(
        async (
          space: string,
          options: {
            userUid?: string;
            email?: string;
            username?: string;
            role?: string;
            output?: string;
          },
        ) => {
          const target = requireNonEmpty(space, "spaces member-add: <space>");
          const ids = [
            options.userUid !== undefined
              ? ["user_uid", requireNonEmpty(options.userUid, "--user-uid")]
              : null,
            options.email !== undefined
              ? ["email", requireNonEmpty(options.email, "--email")]
              : null,
            options.username !== undefined
              ? ["username", requireNonEmpty(options.username, "--username")]
              : null,
          ].filter((entry): entry is [string, string] => entry !== null);
          if (ids.length !== 1) {
            throw new Error(
              "spaces member-add: pass exactly one of --user-uid, --email, or --username",
            );
          }
          const args: Record<string, unknown> = {
            space: target,
            action: "add",
            [ids[0][0]]: ids[0][1],
          };
          if (options.role) args.role = options.role;
          await callTool("manage_space_member", args, options.output);
        },
      ),
    `  heyditto spaces member-add acme/research --username @alex --role editor
  heyditto spaces member-add acme/research --email alex@acme.com --role viewer`,
  );

  addExamples(
    spaces
      .command("member-role <space>")
      .description("change an existing member's role on a space you manage")
      .requiredOption("--user-uid <uid>", "member user_uid from 'heyditto spaces members'")
      .addOption(
        new Option("--role <role>", "new member role")
          .choices([...SPACE_MEMBER_ROLES])
          .makeOptionMandatory(),
      )
      .addOption(outputOption())
      .action(
        async (
          space: string,
          options: { userUid: string; role: string; output?: string },
        ) => {
          await callTool(
            "manage_space_member",
            {
              space: requireNonEmpty(space, "spaces member-role: <space>"),
              action: "set_role",
              user_uid: requireNonEmpty(options.userUid, "--user-uid"),
              role: options.role,
            },
            options.output,
          );
        },
      ),
    `  heyditto spaces member-role acme/research --user-uid <uid> --role editor`,
  );

  addExamples(
    spaces
      .command("member-remove <space>")
      .description("remove a member's access from a space you manage")
      .requiredOption("--user-uid <uid>", "member user_uid from 'heyditto spaces members'")
      .requiredOption("--confirm", "confirm removing member access")
      .addOption(outputOption())
      .action(
        async (
          space: string,
          options: { userUid: string; confirm?: boolean; output?: string },
        ) => {
          if (!options.confirm) {
            throw new Error("spaces member-remove: pass --confirm to remove access");
          }
          await callTool(
            "manage_space_member",
            {
              space: requireNonEmpty(space, "spaces member-remove: <space>"),
              action: "remove",
              user_uid: requireNonEmpty(options.userUid, "--user-uid"),
            },
            options.output,
          );
        },
      ),
    `  heyditto spaces member-remove acme/research --user-uid <uid> --confirm`,
  );

  addExamples(
    spaces
      .command("mcp-list [space]")
      .description(
        "list custom MCP servers shared with a space (omit <space> to list your personal custom MCP servers)",
      )
      .addOption(outputOption())
      .action(async (space: string | undefined, options: { output?: string }) => {
        const args: Record<string, unknown> = {};
        if (space !== undefined) {
          args.space = requireNonEmpty(space, "spaces mcp-list: [space]");
        }
        await callTool("list_space_mcp_servers", args, options.output);
      }),
    `  heyditto spaces mcp-list
  heyditto spaces mcp-list acme/research --output json`,
  );

  addExamples(
    spaces
      .command("mcp-share <space> <server>")
      .description("share one of your personal custom MCP servers with a space")
      .addOption(outputOption())
      .action(async (space: string, server: string, options: { output?: string }) => {
        await callTool(
          "share_mcp_server_with_space",
          {
            space: requireNonEmpty(space, "spaces mcp-share: <space>"),
            server: requireNonEmpty(server, "spaces mcp-share: <server>"),
          },
          options.output,
        );
      }),
    `  heyditto spaces mcp-share acme/research linear-mcp`,
  );

  addExamples(
    spaces
      .command("mcp-unshare <space> <server>")
      .description("revoke a custom MCP server share from a space immediately")
      .requiredOption("--confirm", "confirm revoking space access to this MCP server")
      .addOption(outputOption())
      .action(
        async (
          space: string,
          server: string,
          options: { confirm?: boolean; output?: string },
        ) => {
          if (!options.confirm) {
            throw new Error("spaces mcp-unshare: pass --confirm to revoke access");
          }
          await callTool(
            "unshare_mcp_server_from_space",
            {
              space: requireNonEmpty(space, "spaces mcp-unshare: <space>"),
              server: requireNonEmpty(server, "spaces mcp-unshare: <server>"),
            },
            options.output,
          );
        },
      ),
    `  heyditto spaces mcp-unshare acme/research linear-mcp --confirm`,
  );
}
