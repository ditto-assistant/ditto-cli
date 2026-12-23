import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const packageJSON = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function run(args) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      DITTO_API_KEY: "",
      DITTO_CONFIG_DIR: "/tmp/heyditto-cli-help-tests",
    },
  });
}

test("global --help prints command list", () => {
  const result = run(["--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage: heyditto/);
  assert.match(result.stdout, /Commands:/);
  assert.match(result.stdout, /\bsave\b/);
  assert.match(result.stdout, /\bsearch\b/);
  assert.match(result.stdout, /\bspaces\|graphs\b/);
  assert.match(result.stdout, /\btools\b/);
});

test("global -h prints help", () => {
  const result = run(["-h"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage: heyditto/);
});

test("help command prints global help", () => {
  const result = run(["help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage: heyditto/);
});

test("search --help prints command help without auth", () => {
  const result = run(["search", "--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage: heyditto search/);
  assert.match(result.stdout, /--include-public/);
  assert.match(result.stdout, /--filter-username/);
  assert.match(result.stdout, /--limit/);
  assert.match(result.stdout, /--since/);
  assert.match(result.stdout, /--until/);
  assert.match(result.stdout, /--timezone/);
  assert.match(result.stdout, /--filter/);
  assert.equal(result.stderr, "");
});

test("aggregate --help prints command help without auth", () => {
  const result = run(["aggregate", "--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage: heyditto aggregate/);
  assert.match(result.stdout, /--metrics/);
  assert.match(result.stdout, /--limit/);
  assert.match(result.stdout, /--since/);
  assert.match(result.stdout, /--filter/);
  assert.equal(result.stderr, "");
});

test("save -h prints source options", () => {
  const result = run(["save", "-h"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--source/);
  assert.match(result.stdout, /--source-context/);
  assert.match(result.stdout, /--response/);
  assert.match(result.stdout, /--vendor-id/);
});

test("update --help prints file and revision options", () => {
  const result = run(["update", "--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--content-file/);
  assert.match(result.stdout, /--edits-file/);
  assert.match(result.stdout, /--base-revision/);
});

test("spaces --help and graphs --help alias print space subcommands", () => {
  for (const cmd of ["spaces", "graphs"]) {
    const result = run([cmd, "--help"]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /create/);
    assert.match(result.stdout, /available/);
    assert.match(result.stdout, /list/);
    assert.match(result.stdout, /add/);
    assert.match(result.stdout, /remove/);
    assert.match(result.stdout, /subscribers/);
    assert.match(result.stdout, /sharing/);
  }
});

test("spaces create --help exposes description, parent, and app options", () => {
  const result = run(["spaces", "create", "--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage: heyditto spaces create/);
  assert.match(result.stdout, /--description/);
  assert.match(result.stdout, /--parent/);
  assert.match(result.stdout, /--app/);
  const conflict = run(["spaces", "create", "Demo", "--parent", "acme/cases", "--app", "app-1"]);
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /either --parent or --app, not both/);
  const emptyParent = run(["spaces", "create", "Demo", "--parent", "   "]);
  assert.notEqual(emptyParent.status, 0);
  assert.match(emptyParent.stderr, /--parent must not be empty/);
  const emptyApp = run(["spaces", "create", "Demo", "--app", ""]);
  assert.notEqual(emptyApp.status, 0);
  assert.match(emptyApp.stderr, /--app must not be empty/);
});

test("explicitly empty --space or --kg fails before auth", () => {
  for (const args of [
    ["delete", "mem-1", "--confirm", "--space", ""],
    ["delete", "mem-1", "--confirm", "--space", "   "],
    ["delete", "mem-1", "--confirm", "--kg", ""],
    ["search", "notes", "--space", ""],
    ["archive", "mem-1", "--space", "  "],
  ]) {
    const result = run(args);
    assert.notEqual(result.status, 0, args.join(" "));
    assert.match(result.stderr, /must not be empty/, args.join(" "));
  }
});

test("spaces add --help and graphs add --help print subcommand help", () => {
  const result = run(["spaces", "add", "--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage: heyditto spaces add/);
  const alias = run(["graphs", "add", "--help"]);
  assert.equal(alias.status, 0);
  assert.match(alias.stdout, /Usage: heyditto spaces add/);
});

test("new MCP-backed command help is exposed", () => {
  const result = run(["--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /friends\|list_friends/);
  assert.match(result.stdout, /knowledge-graphs\|list_knowledge_graphs/);
  assert.match(result.stdout, /my-memories\|list_my_memories/);
  assert.match(result.stdout, /subject-edges\|get_subject_edges/);
  assert.match(result.stdout, /graph-sharing\|set_knowledge_graph_sharing/);
  assert.match(result.stdout, /delete\|delete_memory/);
  assert.match(result.stdout, /aggregate\|aggregate_memories/);
});

test("archive commands are exposed and validate before auth", () => {
  const help = run(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /archive\|archive_memory/);
  assert.match(help.stdout, /unarchive\|unarchive_memory/);
  const archiveHelp = run(["archive", "--help"]);
  assert.equal(archiveHelp.status, 0);
  assert.match(archiveHelp.stdout, /Restore with 'heyditto unarchive'/);
  const missing = run(["archive"]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /missing required argument/);
  const both = run(["my-memories", "--archived", "--include-archived"]);
  assert.notEqual(both.status, 0);
  assert.match(both.stderr, /only one of --archived or --include-archived/);
});

test("graph sharing help exposes enable and disable", () => {
  const result = run(["graph-sharing", "--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--enable/);
  assert.match(result.stdout, /--disable/);
});

test("delete requires explicit confirmation before auth", () => {
  const result = run(["delete", "memory-id"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /required option '--confirm'/);
});

test("spaces available help exposes readable space listing", () => {
  const result = run(["spaces", "available", "--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /list readable spaces/);
  const alias = run(["graphs", "available", "--help"]);
  assert.equal(alias.status, 0);
  assert.match(alias.stdout, /list readable spaces/);
});

test("init help defaults to agent setup without showing legacy flag", () => {
  const result = run(["init", "--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage: heyditto init/);
  assert.match(result.stdout, /--name/);
  assert.doesNotMatch(result.stdout, /--agent-caller/);
  assert.doesNotMatch(result.stdout, /--agent(\s|,|$)/);
});

test("legacy init --agent flag remains accepted", () => {
  const result = run(["init", "--agent", "--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage: heyditto init/);
});

test("init rejects conflicting name aliases before auth", () => {
  const result = run(["init", "--name", "one", "--agent-caller", "two", "--json"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /use either --name or --agent-caller/);
});

test("login --help exposes headless, wait, no-open, and json options", () => {
  const result = run(["login", "--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--headless/);
  assert.match(result.stdout, /--wait/);
  assert.match(result.stdout, /--no-open/);
  assert.match(result.stdout, /--json/);
});

test("--version prints package version", () => {
  const result = run(["--version"]);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, `${packageJSON.version}\n`);
});

test("-v prints package version", () => {
  const result = run(["-v"]);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, `${packageJSON.version}\n`);
});

test("unknown search option fails with commander error", () => {
  const result = run(["search", "--definitely-not-real"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unknown option '--definitely-not-real'/);
});

test("endpoints set --help lists every web-editor setting", () => {
  const result = run(["endpoints", "set", "--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage: heyditto endpoints set/);
  // Every setting the developer console exposes must be reachable from here;
  // the gaps this list closes were flags the web editor had and the CLI did not.
  const flat = result.stdout.replace(/\s+/g, " ");
  for (const flag of [
    "--context-compaction",
    "--result-compression",
    "--tool-compression",
    "--precompact-at",
    "--routing",
    "--model-mode",
    "--billing-mode",
    "--stream-granularity",
    "--max-tool-rounds",
    "--trace-retention",
    "--record-attachments",
    "--batch ",
    "--batch-max-requests",
    "--kind-route",
    "--model-route",
    "--alias ",
    "--clear-kind-routes",
    "--clear-model-routes",
    "--clear-aliases",
  ]) {
    assert.ok(flat.includes(flag), `endpoints set --help is missing ${flag}`);
  }
  assert.equal(result.stderr, "");
});

test("endpoints set --help documents the enum choices it validates", () => {
  const result = run(["endpoints", "set", "--help"]);
  assert.equal(result.status, 0);
  // commander wraps long option descriptions, so compare on one line.
  const flat = result.stdout.replace(/\s+/g, " ");
  for (const choices of [
    '"off", "light", "balanced", "aggressive"',
    '"off", "conservative", "grouped"',
    '"cheap", "fast", "balanced"',
    '"default", "passthrough"',
    '"ditto", "byok", "both"',
    '"final", "tool", "full"',
  ]) {
    assert.ok(flat.includes(`(choices: ${choices})`), `endpoints set --help does not offer ${choices}`);
  }
});

test("tools and mcp --help expose personal-account default, endpoint attachment, schema, call, and download", () => {
  const toolsHelp = run(["tools", "--help"]);
  assert.equal(toolsHelp.status, 0);
  assert.match(toolsHelp.stdout, /servers/);
  assert.match(toolsHelp.stdout, /list/);
  assert.match(toolsHelp.stdout, /describe/);
  assert.match(toolsHelp.stdout, /call/);
  assert.match(toolsHelp.stdout, /personal/i);
  assert.match(toolsHelp.stdout, /--endpoint/);
  assert.match(toolsHelp.stdout, /--personal/);

  const serversHelp = run(["tools", "servers", "--help"]);
  assert.equal(serversHelp.status, 0);
  assert.match(serversHelp.stdout, /--endpoint/);
  assert.match(serversHelp.stdout, /--personal/);
  assert.match(serversHelp.stdout, /--profile/);

  const callHelp = run(["tools", "call", "--help"]);
  assert.equal(callHelp.status, 0);
  assert.match(callHelp.stdout, /--json/);
  assert.match(callHelp.stdout, /--stdin/);
  assert.match(callHelp.stdout, /--arg/);
  assert.match(callHelp.stdout, /--download/);
  assert.match(callHelp.stdout, /--endpoint/);
  assert.match(callHelp.stdout, /--personal/);

  const mcpHelp = run(["mcp", "--help"]);
  assert.equal(mcpHelp.status, 0);
  assert.match(mcpHelp.stdout, /heyditto tools/);

  const policyHelp = run(["tools", "policy", "set", "--help"]);
  assert.equal(policyHelp.status, 0);
  assert.match(policyHelp.stdout, /--approval-mode/);
  assert.match(policyHelp.stdout, /--add-auto-approve/);
  assert.match(policyHelp.stdout, /--client-approvals/);
});

test("subnet-discord --help exposes all subcommands and native MCP tool note", () => {
  const result = run(["subnet-discord", "--help"]);
  assert.equal(result.status, 0);
  for (const sub of ["connect", "confirm", "status", "configure|bind", "channels", "read", "post", "thread", "disconnect"]) {
    assert.ok(result.stdout.includes(sub), `subnet-discord --help missing ${sub}`);
  }
  assert.match(result.stdout, /subnet_discord_connect/);
  assert.match(result.stdout, /subnet_discord_create_thread/);
  assert.equal(result.stderr, "");

  for (const sub of ["connect", "bind"]) {
    const subHelp = run(["subnet-discord", sub, "--help"]);
    assert.equal(subHelp.status, 0);
    assert.match(subHelp.stdout, /--space <alias>/);
    assert.match(subHelp.stdout, /--kg <kgId>/);
  }

  const agentsMoveHelp = run(["agents", "move", "--help"]);
  assert.equal(agentsMoveHelp.status, 0);
  assert.match(agentsMoveHelp.stdout, /--to <space>/);
  assert.match(agentsMoveHelp.stdout, /--space <alias>/);
});
