import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Workflows as code (DITTO-3404): .ditto/workflows/*.toml, `heyditto repo
// apply`, and the `heyditto workflows` front end over the Ditto MCP tools.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(root, "dist/cli.js");
const { loadDittoConfig, DittoConfigError, digest } = await import(path.join(root, "dist/dittoconfig/load.js"));

const GOAL = "Triage every pending feedback report.\nResolve duplicates.\n";

const WORKFLOW = `name = "Feedback triage"
description = "Hourly triage"
space = "omniaura/feedback-triager-51e1d2"

[schedule]
cron = "0 * * * *"
timezone = "UTC"

[[steps]]
key = "triage"
name = "Triage pending feedback"
goal_file = "prompts/feedback-triage.md"
model = "claude-sonnet-5-5"
allowed_tools = ["feedback_triage_pending", "feedback_triage_resolve"]
auto_approve_tools = ["feedback_triage_resolve"]
timeout_seconds = 1500
max_tool_calls = 150
max_turns = 30

[[steps]]
key = "notify"
name = "Post summary"
kind = "script"
script = "echo done"
`;

const DIGEST_WORKFLOW = `name = "Digest"
enabled = false
[[steps]]
key = "write"
name = "Write digest"
goal = "Summarise the week."
`;

async function repo(files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ditto-workflows-"));
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await writeFile(path.join(dir, rel), body);
  }
  return dir;
}

const baseFiles = (extra = {}) => ({
  ".ditto/config.toml": "version = 1\n[repository]\nname = \"wf-test\"\n",
  ".ditto/prompts/feedback-triage.md": GOAL,
  ...extra,
});

/**
 * An MCP + REST stub: tools/call goes through `tools`, REST endpoint writes are
 * recorded so a test can prove nothing was written.
 */
function startStub(tools = {}) {
  const calls = [];
  const rest = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = new URL(req.url, "http://x");
      const json = (status, payload) => {
        res.statusCode = status;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(payload));
      };
      if (url.pathname.startsWith("/mcp")) {
        if (req.method !== "POST") return res.writeHead(405).end();
        const msg = JSON.parse(body);
        if (msg.method === "initialize") {
          return json(200, { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1" } } });
        }
        if (msg.method === "tools/call") {
          calls.push(structuredClone(msg.params));
          const handler = tools[msg.params.name];
          const reply = handler ? handler(msg.params.arguments ?? {}, calls) : { error: `unknown tool ${msg.params.name}` };
          const result = reply && reply.error !== undefined
            ? { isError: true, content: [{ type: "text", text: reply.error }] }
            : { content: [{ type: "text", text: JSON.stringify(reply) }] };
          return json(200, { jsonrpc: "2.0", id: msg.id, result });
        }
        return res.writeHead(202).end();
      }
      rest.push(`${req.method} ${url.pathname}`);
      if (url.pathname === "/api/v5/companies") return json(200, { companies: [] });
      if (url.pathname === "/api/v5/inference/endpoints" && req.method === "GET") return json(200, { baseUrl: "https://router.example.test/v1", endpoints: [] });
      if (url.pathname === "/api/v5/inference/endpoints" && req.method === "POST") {
        if (tools.failEndpointWrite) return json(500, { error: "endpoint store down" });
        return json(201, { id: "ep-1", ...JSON.parse(body) });
      }
      return json(404, {});
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({
      base: `http://127.0.0.1:${server.address().port}`, calls, rest,
      writes: () => rest.filter((r) => !r.startsWith("GET")),
      close: () => { server.closeAllConnections(); server.close(); },
    }));
  });
}

function run(args, base, cwd) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, DITTO_API_BASE: base, DITTO_API_KEY: "ditto_mcp_test", DITTO_CONFIG_DIR: path.join(cwd, ".heyditto-config"), DITTO_CLI_AUTO_UPDATE: "0" };
    delete env.DITTO_ENDPOINT;
    delete env.DITTO_SESSION_ID;
    const child = spawn(process.execPath, [cliPath, ...args], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

/** A contract-shaped apply_workflow: everything is new until it is written once. */
function applyTool(saved = new Map()) {
  return (args) => {
    const known = saved.get(args.slug);
    const action = known ? (JSON.stringify(known) === JSON.stringify({ ...args, dry_run: undefined }) ? "unchanged" : "update") : "create";
    if (!args.dry_run && action !== "unchanged") saved.set(args.slug, { ...args, dry_run: undefined });
    return {
      status: args.dry_run ? "planned" : action === "create" ? "created" : action === "update" ? "updated" : "unchanged",
      action, workflow_id: known || !args.dry_run ? `wf-${args.slug}` : "", slug: args.slug, workflow: args.name,
      space: args.space ? "app_kg_omniaura" : "", schedule: args.schedule?.cron ? "Every hour (UTC)" : "none",
      enabled: args.enabled, changes: action === "create" ? ["name", "steps", "schedule"] : [], link: `https://app.heyditto.ai/workflows/wf-${args.slug}`,
    };
  };
}

const EXPECTED_TRIAGE_ARGS = {
  slug: "feedback-triage",
  name: "Feedback triage",
  description: "Hourly triage",
  space: "omniaura/feedback-triager-51e1d2",
  steps: [
    {
      key: "triage", name: "Triage pending feedback", kind: "agentic", goal: GOAL, model: "claude-sonnet-5-5",
      allowed_tools: ["feedback_triage_pending", "feedback_triage_resolve"], auto_approve_tools: ["feedback_triage_resolve"],
      timeout_seconds: 1500, max_tool_calls: 150, max_turns: 30,
    },
    { key: "notify", name: "Post summary", kind: "script", script: "echo done" },
  ],
  schedule: { cron: "0 * * * *", timezone: "UTC" },
  allow_unattended_tools: ["feedback_triage_resolve"],
};

// ---------------------------------------------------------------------------
// Loading and validation

test("workflows load sorted, slug defaults to the basename, and stay out of the digest", async () => {
  const dir = await repo(baseFiles());
  const before = digest(await loadDittoConfig(dir));
  await mkdir(path.join(dir, ".ditto/workflows"), { recursive: true });
  await writeFile(path.join(dir, ".ditto/workflows/feedback-triage.toml"), WORKFLOW);
  await writeFile(path.join(dir, ".ditto/workflows/digest.toml"), DIGEST_WORKFLOW);
  const eff = await loadDittoConfig(dir);
  assert.deepEqual(Object.keys(eff.workflows), ["digest", "feedback-triage"]);
  assert.equal(eff.workflows["feedback-triage"].steps.length, 2);
  assert.equal(eff.sources["workflows.digest"].path, path.join(dir, ".ditto/workflows/digest.toml"));
  assert.equal(digest(eff), before, "adding a workflow must not change the .ditto config digest");
});

test("an explicit slug overrides the basename and a duplicate slug is rejected", async () => {
  const dir = await repo(baseFiles({
    ".ditto/workflows/a.toml": `slug = "shared"\n${DIGEST_WORKFLOW}`,
    ".ditto/workflows/b.toml": `slug = "shared"\n${DIGEST_WORKFLOW}`,
  }));
  await assert.rejects(loadDittoConfig(dir), (e) => e instanceof DittoConfigError && /b\.toml: slug: duplicate workflow slug shared/.test(e.message));
});

const ONE_STEP = `[[steps]]\nkey = "a"\nname = "a"\ngoal = "x"\n`;

const invalid = [
  ["unknown top-level key", `nmae = "x"\n${DIGEST_WORKFLOW}`, /nmae: unknown key/],
  ["unknown step key", DIGEST_WORKFLOW.replace('goal = "Summarise the week."', 'goal = "x"\nprompt = "y"'), /steps\[0\]\.prompt: unknown key/],
  ["unknown schedule key", `name = "x"\n[schedule]\ncron = "0 * * * *"\nzone = "UTC"\n${ONE_STEP}`, /schedule\.zone: unknown key/],
  ["bad slug", `slug = "Bad_Slug"\n${DIGEST_WORKFLOW}`, /slug: must match/],
  ["bad step key", DIGEST_WORKFLOW.replace('key = "write"', 'key = "Write It"'), /steps\[0\]\.key: required, must match/],
  ["goal and goal_file", DIGEST_WORKFLOW.replace('goal = "Summarise the week."', 'goal = "x"\ngoal_file = "prompts/feedback-triage.md"'), /steps\[write\]: set exactly one of goal or goal_file/],
  ["neither goal nor goal_file", DIGEST_WORKFLOW.replace('goal = "Summarise the week."', ""), /set exactly one of goal or goal_file/],
  ["goal_file escapes with ..", DIGEST_WORKFLOW.replace('goal = "Summarise the week."', 'goal_file = "../outside.md"'), /goal_file: must stay inside \.ditto\//],
  ["auto_approve not in allowed", DIGEST_WORKFLOW.replace('goal = "Summarise the week."', 'goal = "x"\nallowed_tools = ["a"]\nauto_approve_tools = ["a", "b"]'), /auto_approve_tools: must be a subset of allowed_tools; not allowed: b/],
  ["schedule without cron", `name = "x"\n[schedule]\ntimezone = "UTC"\n${ONE_STEP}`, /schedule\.cron: required/],
  ["bad kind", DIGEST_WORKFLOW.replace('goal = "Summarise the week."', 'goal = "x"\nkind = "llm"'), /kind: must be agentic or script/],
  ["script step without script", DIGEST_WORKFLOW.replace('goal = "Summarise the week."', 'kind = "script"'), /script: required/],
  ["no steps", `name = "x"\n`, /steps: at least one/],
  ["token in goal", DIGEST_WORKFLOW.replace("Summarise the week.", "use ghp_abcdefghijklmnopqrstuvwxyz0123456789 to push"), /steps\[write\]\.goal: contains what looks like a credential/],
  ["token in name", DIGEST_WORKFLOW.replace('name = "Digest"', 'name = "ghp_abcdefghijklmnopqrstuvwxyz0123456789"'), /name: contains what looks like a credential/],
  ["non-integer limit", DIGEST_WORKFLOW.replace('goal = "Summarise the week."', 'goal = "x"\nmax_turns = 1.5'), /max_turns: must be a non-negative integer/],
];

for (const [label, body, want] of invalid) {
  test(`invalid workflow: ${label}`, async () => {
    const dir = await repo(baseFiles({ ".ditto/workflows/w.toml": body, "outside.md": "secret plans" }));
    await assert.rejects(loadDittoConfig(dir), (e) => {
      assert.ok(e instanceof DittoConfigError, e.message);
      assert.match(e.message, want);
      assert.match(e.message, /w\.toml/);
      return true;
    });
  });
}

test("goal_file that is a symlink out of .ditto/ is refused", async () => {
  const dir = await repo(baseFiles({ "secret.md": "do not send", ".ditto/workflows/w.toml": DIGEST_WORKFLOW.replace('goal = "Summarise the week."', 'goal_file = "prompts/link.md"') }));
  await symlink(path.join(dir, "secret.md"), path.join(dir, ".ditto/prompts/link.md"));
  await assert.rejects(loadDittoConfig(dir), /steps\[write\]\.goal_file: must stay inside \.ditto\/ \(symlinks included\): prompts\/link\.md/);
});

test("repo validate counts workflows and fails on a bad one; repo show lists them", async () => {
  const stub = await startStub();
  try {
    const dir = await repo(baseFiles({ ".ditto/workflows/feedback-triage.toml": WORKFLOW }));
    let r = await run(["repo", "validate"], stub.base, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /1 workflow\(s\)/);
    r = await run(["repo", "show"], stub.base, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /workflow feedback-triage: Feedback triage -> omniaura\/feedback-triager-51e1d2, 2 step\(s\), schedule 0 \* \* \* \* \(UTC\)/);
    await writeFile(path.join(dir, ".ditto/workflows/bad.toml"), `name = "x"\n[schedule]\ntimezone = "UTC"\n`);
    r = await run(["repo", "validate"], stub.base, dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /bad\.toml: schedule\.cron: required/);
    assert.equal(stub.calls.length, 0, "validate and show never call the server");
  } finally {
    stub.close();
  }
});

// ---------------------------------------------------------------------------
// repo apply

test("repo apply --dry-run plans every workflow with dry_run and writes nothing", async () => {
  const stub = await startStub({ apply_workflow: applyTool() });
  try {
    const dir = await repo(baseFiles({
      ".ditto/workflows/feedback-triage.toml": WORKFLOW,
      ".ditto/workflows/digest.toml": DIGEST_WORKFLOW,
      ".ditto/workflows/off.toml": `managed = false\n${DIGEST_WORKFLOW}`,
    }));
    const r = await run(["repo", "apply", "--dry-run"], stub.base, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(stub.calls.map((c) => [c.name, c.arguments.slug, c.arguments.dry_run]), [
      ["apply_workflow", "digest", true],
      ["apply_workflow", "feedback-triage", true],
    ]);
    // goal_file content is sent as goal, and the mapping is the contract's snake_case.
    assert.deepEqual(stub.calls[1].arguments, { ...EXPECTED_TRIAGE_ARGS, dry_run: true });
    assert.deepEqual(stub.calls[0].arguments, { slug: "digest", name: "Digest", steps: [{ key: "write", name: "Write digest", kind: "agentic", goal: "Summarise the week." }], enabled: false, dry_run: true });
    assert.match(r.stdout, /workflow off: managed = false, skipped/);
    assert.match(r.stdout, /^workflow feedback-triage -> omniaura\/feedback-triager-51e1d2: create \(dry run\)$/m);
    assert.match(r.stdout, /^workflow digest -> personal: create \(dry run\)$/m);
    assert.match(r.stdout, /^ {2}changes: name, steps, schedule$/m);
    assert.deepEqual(stub.writes(), []);
  } finally {
    stub.close();
  }
});

test("repo apply plans all workflows before writing, then skips unchanged on re-apply", async () => {
  const saved = new Map();
  const stub = await startStub({ apply_workflow: applyTool(saved) });
  try {
    const dir = await repo(baseFiles({ ".ditto/workflows/feedback-triage.toml": WORKFLOW, ".ditto/workflows/digest.toml": DIGEST_WORKFLOW }));
    let r = await run(["repo", "apply"], stub.base, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(stub.calls.map((c) => [c.arguments.slug, c.arguments.dry_run]), [
      ["digest", true], ["feedback-triage", true], ["digest", false], ["feedback-triage", false],
    ]);
    assert.deepEqual(stub.calls[3].arguments, { ...EXPECTED_TRIAGE_ARGS, dry_run: false });
    assert.match(r.stdout, /workflow feedback-triage: created {2}https:\/\/app\.heyditto\.ai\/workflows\/wf-feedback-triage/);

    stub.calls.length = 0;
    r = await run(["repo", "apply", "--json"], stub.base, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(stub.calls.map((c) => c.arguments.dry_run), [true, true], "an unchanged plan is not written again");
    const out = JSON.parse(r.stdout);
    assert.deepEqual(out.map((o) => [o.workflow, o.action, o.applied]), [["digest", "unchanged", false], ["feedback-triage", "unchanged", false]]);
    assert.equal(out[1].space, "omniaura/feedback-triager-51e1d2");
  } finally {
    stub.close();
  }
});

test("a failing workflow plan writes nothing: no workflow and no endpoint", async () => {
  const stub = await startStub({
    apply_workflow: (args) => args.slug === "feedback-triage" ? { error: "unknown tool feedback_triage_pending" } : applyTool()(args),
  });
  try {
    const dir = await repo(baseFiles({
      ".ditto/endpoints/dev.toml": "managed = true\ndescription = \"Dev\"\nmodel = \"anthropic/claude-sonnet-5-5\"\n",
      ".ditto/workflows/digest.toml": DIGEST_WORKFLOW,
      ".ditto/workflows/feedback-triage.toml": WORKFLOW,
    }));
    const r = await run(["repo", "apply"], stub.base, dir);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /workflow feedback-triage: unknown tool feedback_triage_pending/);
    assert.ok(stub.calls.every((c) => c.arguments.dry_run === true), "only plans were sent");
    assert.deepEqual(stub.writes(), [], "the endpoint was not created either");
  } finally {
    stub.close();
  }
});

test("a repository without .ditto/workflows never opens MCP", async () => {
  const stub = await startStub();
  try {
    const dir = await repo(baseFiles({ ".ditto/endpoints/dev.toml": "managed = true\ndescription = \"Dev\"\nmodel = \"anthropic/claude-sonnet-5-5\"\n" }));
    const r = await run(["repo", "apply", "--json"], stub.base, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(stub.calls.length, 0);
    assert.deepEqual(stub.writes(), ["POST /api/v5/inference/endpoints"]);
    assert.equal(JSON.parse(r.stdout)[0].profile, "dev");
  } finally {
    stub.close();
  }
});

// ---------------------------------------------------------------------------
// heyditto workflows

test("workflows commands send the right tool and arguments", async () => {
  const stub = await startStub({
    list_workflows: (args) => ({ workflows: [
      { id: "wf-1", name: "Feedback triage", schedule: "Every hour (UTC)", lastRun: `completed at ${new Date(Date.now() - 2 * 3600_000).toISOString()}`, enabled: true },
      { id: "wf-2", name: "Digest", enabled: false, paused: true, attention: "paused: it will not run on its schedule until resumed" },
    ], ...(args.space ? { space: args.space } : {}) }),
    get_workflow: () => ({ recipe_id: "wf-1", name: "Feedback triage", state: "active", schedule: { summary: "Every hour (UTC)" }, steps: [{ name: "Triage", kind: "agentic", model: "claude-sonnet-5-5", allowedTools: ["a", "b"] }], url: "https://app.heyditto.ai/workflows/wf-1" }),
    list_workflow_runs: () => ({ workflow: "Feedback triage", schedule: "Every hour (UTC)", runs: [{ id: "run-1", status: "completed", trigger: "schedule", started: new Date().toISOString(), duration: "42s", result: "Resolved 3 duplicates", link: "x" }] }),
    run_workflow: (args) => ({ status: "started", run_id: "run-9", recipe_id: "wf-1", workflow: args.name ?? "Feedback triage", link: "https://app.heyditto.ai/workflows/wf-1?run=run-9" }),
    set_workflow_paused: (args) => ({ recipe_id: "wf-1", workflow: "Feedback triage", state: args.paused ? "paused" : "active", schedule: "Every hour (UTC)" }),
    apply_workflow: applyTool(),
  });
  const last = () => stub.calls.at(-1);
  try {
    const dir = await repo(baseFiles({ ".ditto/workflows/feedback-triage.toml": WORKFLOW }));

    let r = await run(["workflows"], stub.base, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(last().name, "list_workflows");
    assert.deepEqual(last().arguments, {});
    assert.match(r.stdout, /^NAME\s+SCHEDULE\s+STATE\s+LAST RUN\s+ID/m);
    assert.match(r.stdout, /Feedback triage\s+Every hour \(UTC\)\s+active\s+completed 2h ago\s+wf-1/);
    assert.match(r.stdout, /Digest\s+manual\s+paused\s+never\s+wf-2/);

    r = await run(["workflows", "list", "--space", "omniaura/feedback-triager-51e1d2", "--output", "json"], stub.base, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(last().arguments, { space: "omniaura/feedback-triager-51e1d2" });
    assert.equal(JSON.parse(r.stdout).workflows.length, 2);

    r = await run(["workflows", "get", "Feedback triage", "--space", "omniaura/x"], stub.base, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(last().name, "get_workflow");
    assert.deepEqual(last().arguments, { name: "Feedback triage", space: "omniaura/x" });
    assert.match(r.stdout, /schedule: {2}Every hour \(UTC\)/);
    assert.match(r.stdout, /1\s+Triage\s+agentic\s+claude-sonnet-5-5\s+2/);

    r = await run(["workflows", "get", "0f8b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d"], stub.base, dir);
    assert.deepEqual(last().arguments, { workflow_id: "0f8b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d" });

    r = await run(["workflows", "runs", "Feedback triage", "--limit", "10"], stub.base, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(last().name, "list_workflow_runs");
    assert.deepEqual(last().arguments, { name: "Feedback triage", limit: 10 });
    assert.match(r.stdout, /run-1\s+completed\s+schedule\s+just now\s+42s\s+Resolved 3 duplicates/);

    r = await run(["workflows", "run", "Feedback triage", "--inputs-json", "{\"days\":7,\"topic\":\"x\"}", "--input", "topic=billing", "--input", "note=a=b"], stub.base, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(last().name, "run_workflow");
    assert.deepEqual(last().arguments, { name: "Feedback triage", inputs: { days: 7, topic: "billing", note: "a=b" } });
    assert.match(r.stdout, /started Feedback triage: run run-9/);

    const before = stub.calls.length;
    r = await run(["workflows", "run", "x", "--input", "novalue"], stub.base, dir);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /--input must be key=value/);
    assert.equal(stub.calls.length, before, "a bad --input calls nothing");

    r = await run(["workflows", "pause", "Feedback triage"], stub.base, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(last().name, "set_workflow_paused");
    assert.deepEqual(last().arguments, { name: "Feedback triage", paused: true });
    assert.match(r.stdout, /Feedback triage: paused/);

    r = await run(["workflows", "resume", "Feedback triage", "--space", "omniaura/x"], stub.base, dir);
    assert.deepEqual(last().arguments, { name: "Feedback triage", space: "omniaura/x", paused: false });
    assert.match(r.stdout, /Feedback triage: active/);

    r = await run(["workflows", "apply", ".ditto/workflows/feedback-triage.toml", "--dry-run"], stub.base, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(last().name, "apply_workflow");
    assert.deepEqual(last().arguments, { ...EXPECTED_TRIAGE_ARGS, dry_run: true });
    assert.match(r.stdout, /workflow feedback-triage -> omniaura\/feedback-triager-51e1d2: create \(dry run\)/);

    r = await run(["workflows", "apply", ".ditto/workflows/feedback-triage.toml"], stub.base, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(last().arguments.dry_run, false);
    assert.match(r.stdout, /created: https:\/\/app\.heyditto\.ai\/workflows\/wf-feedback-triage/);

    // A local validation error calls nothing.
    await writeFile(path.join(dir, "bad.toml"), `name = "x"\n[[steps]]\nkey = "a"\nname = "a"\ngoal_file = "p.md"\n`);
    const n = stub.calls.length;
    r = await run(["workflows", "apply", "bad.toml"], stub.base, dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /goal_file needs the workflow to live under a \.ditto\/ directory/);
    assert.equal(stub.calls.length, n);

    assert.deepEqual(stub.writes(), [], "workflows commands never call REST writes");
  } finally {
    stub.close();
  }
});

test("workflows apply surfaces an apply_workflow error and exits 1", async () => {
  const stub = await startStub({ apply_workflow: () => ({ error: "workflow feedback-triage lives in space personal, not omniaura/feedback-triager-51e1d2; workflows cannot move" }) });
  try {
    const dir = await repo(baseFiles({ ".ditto/workflows/feedback-triage.toml": WORKFLOW }));
    const r = await run(["workflows", "apply", ".ditto/workflows/feedback-triage.toml"], stub.base, dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /error: workflow feedback-triage lives in space personal/);
  } finally {
    stub.close();
  }
});

test("workflows --help documents the TOML schema", async () => {
  const r = await run(["workflows", "apply", "--help"], "http://127.0.0.1:9", os.tmpdir());
  assert.equal(r.status, 0);
  assert.match(r.stdout, /\.ditto\/workflows\/<slug>\.toml/);
  assert.match(r.stdout, /auto_approve_tools/);
  assert.match(r.stdout, /goal_file/);
});

test("a workflow named like an id prefix is looked up by name; only a UUID is an id", async () => {
  const stub = await startStub({ get_workflow: (args) => ({ recipe_id: "x", name: args.name ?? "by id", state: "active", steps: [] }) });
  try {
    const dir = await repo(baseFiles({}));
    let r = await run(["workflows", "get", "wf-nightly-digest"], stub.base, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(stub.calls.at(-1).arguments, { name: "wf-nightly-digest" });
    r = await run(["workflows", "get", "3f2b6c1e-8d4a-4b9e-9c3f-0a1b2c3d4e5f"], stub.base, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(stub.calls.at(-1).arguments, { workflow_id: "3f2b6c1e-8d4a-4b9e-9c3f-0a1b2c3d4e5f" });
  } finally {
    stub.close();
  }
});

test("a file without enabled leaves the paused state to the server", async () => {
  const stub = await startStub({ apply_workflow: applyTool() });
  try {
    const dir = await repo(baseFiles({ ".ditto/workflows/digest.toml": DIGEST_WORKFLOW.replace("enabled = false\n", "") }));
    const r = await run(["repo", "apply", "--dry-run"], stub.base, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(stub.calls.length > 0 && stub.calls.every((c) => !("enabled" in c.arguments)), "enabled was sent although the file does not set it");
  } finally {
    stub.close();
  }
});

test("repo apply --json still reports when a write fails after earlier writes", async () => {
  const stub = await startStub({
    apply_workflow: (args) => (!args.dry_run && args.slug === "feedback-triage" ? { error: "boom" } : applyTool()(args)),
  });
  try {
    const dir = await repo(baseFiles({
      ".ditto/workflows/digest.toml": DIGEST_WORKFLOW,
      ".ditto/workflows/feedback-triage.toml": WORKFLOW,
    }));
    const r = await run(["repo", "apply", "--json"], stub.base, dir);
    assert.equal(r.status, 1, r.stdout);
    const report = JSON.parse(r.stdout);
    const digest = report.find((e) => e.workflow === "digest");
    const triage = report.find((e) => e.workflow === "feedback-triage");
    assert.equal(digest?.applied, true, "the workflow written before the failure is reported as applied");
    assert.notEqual(triage?.applied, true, "the failed workflow is not reported as applied");
    assert.match(triage?.error ?? "", /boom/, "the failed workflow carries its error, unlike one never attempted");
    assert.equal(digest?.error, undefined);
  } finally {
    stub.close();
  }
});

test("repo apply --json marks a failed endpoint write as failed, not applied", async () => {
  const stub = await startStub({ apply_workflow: applyTool(), failEndpointWrite: true });
  try {
    const dir = await repo(baseFiles({
      ".ditto/endpoints/dev.toml": "managed = true\ndescription = \"Dev\"\nmodel = \"anthropic/claude-sonnet-5-5\"\n",
      ".ditto/workflows/digest.toml": DIGEST_WORKFLOW,
    }));
    const r = await run(["repo", "apply", "--json"], stub.base, dir);
    assert.equal(r.status, 1, r.stdout);
    const report = JSON.parse(r.stdout);
    const endpoint = report.find((e) => e.profile === "dev");
    assert.equal(endpoint?.applied, false, "a failed endpoint write is not reported as applied");
    assert.ok(endpoint?.error, "the failed endpoint carries its error");
    const digest = report.find((e) => e.workflow === "digest");
    assert.equal(digest?.applied, false, "the workflow after the failure was never attempted");
    assert.equal(digest?.error, undefined, "never attempted is not the same as failed");
  } finally {
    stub.close();
  }
});

test("repo apply --json reports an endpoint-only write failure", async () => {
  const stub = await startStub({ failEndpointWrite: true });
  try {
    const dir = await repo(baseFiles({ ".ditto/endpoints/dev.toml": "managed = true\ndescription = \"Dev\"\nmodel = \"anthropic/claude-sonnet-5-5\"\n" }));
    const r = await run(["repo", "apply", "--json"], stub.base, dir);
    assert.equal(r.status, 1, r.stdout);
    const endpoint = JSON.parse(r.stdout).find((e) => e.profile === "dev");
    assert.equal(endpoint?.applied, false);
    assert.ok(endpoint?.error, "the failed endpoint carries its error");
  } finally {
    stub.close();
  }
});

test("repo apply --json reports a workflow whose plan failed", async () => {
  const stub = await startStub({
    apply_workflow: (args) => args.slug === "feedback-triage" ? { error: "unknown tool feedback_triage_pending" } : applyTool()(args),
  });
  try {
    const dir = await repo(baseFiles({ ".ditto/workflows/digest.toml": DIGEST_WORKFLOW, ".ditto/workflows/feedback-triage.toml": WORKFLOW }));
    const r = await run(["repo", "apply", "--json"], stub.base, dir);
    assert.equal(r.status, 1, r.stdout);
    const triage = JSON.parse(r.stdout).find((e) => e.workflow === "feedback-triage");
    assert.equal(triage?.action, "failed");
    assert.match(triage?.error ?? "", /unknown tool/);
    assert.equal(triage?.applied, false);
  } finally {
    stub.close();
  }
});
