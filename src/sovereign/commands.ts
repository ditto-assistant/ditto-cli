import type { Command, Option } from "commander";
import { runSovereignMcpServer } from "./mcp-server.js";
import { listConnections, SovereignSpace, SovereignSpaceError } from "./space.js";

type AddExamples = (cmd: Command, examples: string) => Command;

function print(format: string | undefined, data: unknown, text: string): void {
  process.stdout.write(`${format === "json" || format === "raw" ? JSON.stringify(data, null, 2) : text}\n`);
}

/** As the Ditto app shows it in the space's list of agents. */
const shortId = (agentId: string) => agentId.replace("dev_", "").slice(0, 8);

/**
 * `heyditto sovereign`: let an agent on this computer work in one
 * sovereign space. It needs no Ditto sign-in: the space's owner approves it.
 */
export function registerSovereignCommands(program: Command, addExamples: AddExamples, outputOption: () => Option): void {
  const sovereign = program
    .command("sovereign")
    .description("connect an agent on this computer to one sovereign Ditto space");
  const named = (command: Command) => command.option("--name <name>", "which connection, if this computer has several", "default");
  const flag = (name: string) => (name === "default" ? "" : ` --name ${name}`);

  addExamples(
    named(sovereign.command("connect"))
      .description("make this agent's keys and print the code its owner approves in the Ditto app")
      .addOption(outputOption())
      .action(async (options: { name: string; output?: string }) => {
        const space = await SovereignSpace.create(options.name);
        print(
          options.output,
          { name: space.name, agentId: space.agentId, connectCode: space.connectCode, confirmed: space.confirmed },
          space.confirmed
            ? `"${space.name}" is connected already. Start it with: heyditto sovereign mcp${flag(space.name)}`
            : [
                "Connect code:",
                "",
                space.connectCode,
                "",
                "1. In the Ditto app, open Settings, Privacy & security, choose the sovereign space and paste this code.",
                `2. The app then shows a check code. Run: heyditto sovereign confirm <check code>${flag(space.name)}`,
              ].join("\n"),
        );
      }),
    "  heyditto sovereign connect\n  heyditto sovereign connect --name research",
  );

  addExamples(
    named(sovereign.command("confirm"))
      .description("enter the check code that the Ditto app shows after the approval")
      .argument("<check-code>", "the code from the app")
      .action(async (code: string, options: { name: string }) => {
        const space = await SovereignSpace.open(options.name);
        await space.confirm(code);
        process.stdout.write(
          `Connected. Add this to your agent as an MCP server:\n\n  heyditto sovereign mcp${flag(space.name)}\n\nFor Claude Code: claude mcp add ditto-private -- heyditto sovereign mcp${flag(space.name)}\n`,
        );
      }),
    "  heyditto sovereign confirm 0123-4567-89AB-CDEF",
  );

  addExamples(
    named(sovereign.command("mcp"))
      .description("serve the space to a local agent over MCP (stdio)")
      .action(async (options: { name: string }) => runSovereignMcpServer(await SovereignSpace.open(options.name))),
    "  heyditto sovereign mcp",
  );

  addExamples(
    sovereign
      .command("status")
      .description("list the connections on this computer and check their access")
      .addOption(outputOption())
      .action(async (options: { output?: string }) => {
        const rows = await Promise.all(
          listConnections().map(async (name) => {
            try {
              const space = await SovereignSpace.open(name);
              if (!space.confirmed) return { name, agent: shortId(space.agentId), status: "waiting for its check code" };
              await space.refresh();
              return { name, agent: shortId(space.agentId), status: "connected" };
            } catch (error) {
              if (!(error instanceof SovereignSpaceError)) throw error;
              return { name, status: error.message };
            }
          }),
        );
        print(options.output, { connections: rows }, rows.length ? rows.map((row) => [row.name, row.agent, row.status].filter(Boolean).join("\t")).join("\n") : "No connections. Run: heyditto sovereign connect");
      }),
    "  heyditto sovereign status",
  );

  addExamples(
    named(sovereign.command("disconnect"))
      .description("delete this connection's keys from this computer")
      .action(async (options: { name: string }) => {
        await (await SovereignSpace.open(options.name)).disconnect();
        process.stdout.write("The keys are deleted here. Remove the agent in the Ditto app too, so that its approval ends.\n");
      }),
    "  heyditto sovereign disconnect --name research",
  );
}
