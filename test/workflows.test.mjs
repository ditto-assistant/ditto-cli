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
  ["bad kind", DIGEST_WORKFLOW.replace('goal = "Summarise the week."', 'goal = "x"\nkind = "llm"'), /kind: must be agentic, script or decision/],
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

test("workflow help examples use only tools and spaces any account has", async () => {
  // Public users copy --help examples; our own org's private tools and space
  // would answer "unknown tool" or "permission denied" for everyone else.
  for (const argv of [["workflows", "--help"], ["workflows", "apply", "--help"], ["workflows", "types", "--help"], ["workflows", "list", "--help"], ["agents", "--help"], ["agents", "send", "--help"]]) {
    const r = await run(argv, "http://127.0.0.1:9", os.tmpdir());
    assert.equal(r.status, 0, `${argv.join(" ")}: ${r.stderr}`);
    assert.doesNotMatch(r.stdout, /feedback.triag|omniaura\//, argv.join(" "));
  }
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

// ---------------------------------------------------------------------------
// script_file: JavaScript and TypeScript script steps

const STEP_TS = `import type { Pending } from "./types";
interface Ctx { limit: number }
type Out = { resolved: number };
function double(n: number): number { return n * 2; }
export type { Out };
export default function main(context: Ctx): Out {
  const r = tools.feedback_triage_pending({ limit: context.limit }) as Pending;
  console.log("pending", r.count);
  return { resolved: double(r.count) };
}
`;

// Type-only lines are blanked to spaces of the same length (positions are preserved).
const blank = (i) => " ".repeat(STEP_TS.split("\n")[i].length);
const EXPECTED_TS_SCRIPT = `${blank(0)}
${blank(1)}
${blank(2)}
function double(n        )         { return n * 2; }
${blank(4)}
function main(context     )      {
  const r = tools.feedback_triage_pending({ limit: context.limit })           ;
  console.log("pending", r.count);
  return { resolved: double(r.count) };
}
const __step = main;
return __step(typeof context === 'undefined' ? undefined : context);
`;

const scriptWorkflow = (step) => `name = "Scripted"\n[[steps]]\nkey = "s"\nname = "Script step"\nkind = "script"\n${step}\n`;

/** Runs a compiled step body the way the sandbox does: a function body with tools and context bound. */
function runStep(script, context, toolsImpl) {
  const logs = [];
  const fn = new Function("tools", "mcp", "context", "console", script);
  return { out: fn(toolsImpl, toolsImpl, context, { log: (...a) => logs.push(a) }), logs };
}

async function planArgs(files) {
  const stub = await startStub({ apply_workflow: applyTool() });
  try {
    const dir = await repo(baseFiles(files));
    const r = await run(["repo", "apply", "--dry-run"], stub.base, dir);
    return { r, calls: stub.calls, dir };
  } finally {
    stub.close();
  }
}

test("script_file .js is sent unchanged as script", async () => {
  const js = "const r = tools.feedback_triage_pending({ limit: 5 });\nreturn r.count;\n";
  const { r, calls } = await planArgs({ ".ditto/workflows/w.toml": scriptWorkflow('script_file = "workflows/step.js"'), ".ditto/workflows/step.js": js });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(calls[0].arguments.steps, [{ key: "s", name: "Script step", kind: "script", script: js }]);
});

test("script_file .ts is stripped and its default export becomes the step body", async () => {
  const { r, calls } = await planArgs({ ".ditto/workflows/w.toml": scriptWorkflow('script_file = "workflows/step.ts"'), ".ditto/workflows/step.ts": STEP_TS });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /ExperimentalWarning/, "the stripTypeScriptTypes warning is not shown");
  const script = calls[0].arguments.steps[0].script;
  assert.equal(script, EXPECTED_TS_SCRIPT);
  // Lines are preserved, so a runtime error's line number points into the .ts file.
  assert.equal(script.split("\n").indexOf("function main(context     )      {"), STEP_TS.split("\n").findIndex((l) => l.startsWith("export default")));
  const seen = [];
  const { out, logs } = runStep(script, { limit: 7 }, { feedback_triage_pending: (a) => (seen.push(a), { count: 3 }) });
  assert.deepEqual(out, { resolved: 6 });
  assert.deepEqual(seen, [{ limit: 7 }]);
  assert.deepEqual(logs, [["pending", 3]]);
});

test("a .ts default export may be an arrow function or an anonymous function", async () => {
  const { compileTsStepScript } = await import(path.join(root, "dist/dittoconfig/workflow-script.js"));
  const arrow = compileTsStepScript("export default (context: { a: number }): number => tools.add({ a: context.a });\n");
  assert.equal(arrow.script, "const __step = (context: { a: number }): number => tools.add({ a: context.a });\n".replace(": { a: number }", " ".repeat(15)).replace("): number", ")        ") + ";\nreturn __step(typeof context === 'undefined' ? undefined : context);\n");
  assert.equal(runStep(arrow.script, { a: 2 }, { add: ({ a }) => a + 1 }).out, 3);
  const anon = compileTsStepScript("export default function (context: number) {\n  return context * 10;\n}\n");
  assert.equal(anon.script, "function __step(context        ) {\n  return context * 10;\n}\nreturn __step(typeof context === 'undefined' ? undefined : context);\n");
  assert.equal(runStep(anon.script, 4, {}).out, 40);
});

const badScripts = [
  ["a runtime import", 'import { helper } from "./lib";\nexport default () => helper();\n', /cannot import modules/],
  ["no default export", "const x: number = 1;\n", /must `export default` the step function/],
  ["a non-type named export", "export const limit = 5;\nexport default () => limit;\n", /may export only its default step function/],
  ["an exported helper function", "export function helper() { return 1; }\nexport default () => helper();\n", /may export only its default step function/],
  ["an enum", "enum E { A }\nexport default () => E.A;\n", /enum is not supported in strip-only mode/],
  ["an async step", "export default async function main() { return 1; }\n", /must be synchronous/],
];

for (const [label, body, want] of badScripts) {
  test(`script_file .ts refused: ${label}`, async () => {
    const dir = await repo(baseFiles({ ".ditto/workflows/w.toml": scriptWorkflow('script_file = "workflows/step.ts"'), ".ditto/workflows/step.ts": body }));
    await assert.rejects(loadDittoConfig(dir), (e) => {
      assert.ok(e instanceof DittoConfigError, e.message);
      assert.match(e.message, /w\.toml: steps\[s\]\.script_file: workflows\/step\.ts: /);
      assert.match(e.message, want);
      return true;
    });
  });
}

const badScriptFiles = [
  ["script and script_file", 'script = "return 1"\nscript_file = "workflows/step.js"', /steps\[s\]: set exactly one of script or script_file/],
  ["escape with ..", 'script_file = "../outside.js"', /steps\[s\]\.script_file: must stay inside \.ditto\//],
  ["another extension", 'script_file = "workflows/step.py"', /steps\[s\]\.script_file: must be a \.js or \.ts file/],
  ["neither script nor script_file", "", /steps\[s\]\.script: required/],
];

for (const [label, step, want] of badScriptFiles) {
  test(`invalid script step: ${label}`, async () => {
    const dir = await repo(baseFiles({ ".ditto/workflows/w.toml": scriptWorkflow(step), ".ditto/workflows/step.js": "return 1;\n", ".ditto/workflows/step.py": "x", "outside.js": "return 'secret';\n" }));
    await assert.rejects(loadDittoConfig(dir), want);
  });
}

test("script_file on an agentic step and a symlink out of .ditto/ are refused", async () => {
  let dir = await repo(baseFiles({ ".ditto/workflows/w.toml": DIGEST_WORKFLOW.replace('goal = "Summarise the week."', 'goal = "x"\nscript_file = "workflows/step.js"') }));
  await assert.rejects(loadDittoConfig(dir), /steps\[write\]\.script_file: only for kind = "script"/);
  dir = await repo(baseFiles({ "secret.js": "return 1;\n", ".ditto/workflows/w.toml": scriptWorkflow('script_file = "workflows/link.js"') }));
  await symlink(path.join(dir, "secret.js"), path.join(dir, ".ditto/workflows/link.js"));
  await assert.rejects(loadDittoConfig(dir), /script_file: must stay inside \.ditto\/ \(symlinks included\)/);
});

test("repo show lists a step's script_file", async () => {
  const stub = await startStub();
  try {
    const dir = await repo(baseFiles({ ".ditto/workflows/w.toml": scriptWorkflow('script_file = "workflows/step.ts"'), ".ditto/workflows/step.ts": STEP_TS }));
    const r = await run(["repo", "show"], stub.base, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^ {4}step s: script_file workflows\/step\.ts$/m);
  } finally {
    stub.close();
  }
});

// ---------------------------------------------------------------------------
// heyditto workflows types

const TOOL_LIST = {
  tools: [
    {
      name: "feedback_triage_resolve", label: "Resolve feedback", group: "feedback", description: "Resolve a feedback report.",
      returns: "The updated report.", requiresApproval: true, tier: "write",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "Report id" },
          status: { type: "string", enum: ["fixed", "duplicate"] },
          links: { type: "array", items: { type: "object", properties: { url: { type: "string" }, note: { type: "string" } }, required: ["url"] } },
          target: { oneOf: [{ type: "string" }, { type: "integer" }, { $ref: "#/defs/x" }] },
          kind: { const: "report" },
          extra: { type: "object", additionalProperties: { type: "number" } },
          anything: {},
        },
        required: ["id", "status"],
      },
    },
    { name: "feedback_triage_pending", description: "List pending reports.", returns: "{count, reports}", parameters: { type: "object", properties: { limit: { type: "integer", default: 10 } } } },
    { name: "jira.create-issue", description: "Create a Jira issue.", parameters: { type: "object", properties: { summary: { type: ["string", "null"] } }, required: ["summary"], additionalProperties: true } },
  ],
  unknown: [],
};

const EXPECTED_DTS = `// Generated by \`heyditto workflows types\`. Do not edit; regenerate it instead.
// Tool declarations for Ditto workflow script steps in space omniaura/x.
// A step module default-exports its step function; \`context\` is that function's parameter.

interface DittoToolArgs {
  "feedback_triage_pending": {
    /** @default 10 */
    limit?: number;
  };
  /** Resolve feedback */
  "feedback_triage_resolve": {
    /** Report id */
    id: string;
    status: "fixed" | "duplicate";
    links?: Array<{
      url: string;
      note?: string;
    }>;
    target?: unknown;
    kind?: "report";
    extra?: Record<string, number>;
    anything?: unknown;
  };
  "jira.create-issue": {
    summary: string | null;
    [key: string]: unknown;
  };
}

interface DittoWorkflowTools {
  /**
   * List pending reports.
   * @returns {count, reports}
   */
  feedback_triage_pending(args?: DittoToolArgs["feedback_triage_pending"]): any;
  /**
   * Resolve a feedback report.
   *
   * Group: feedback. Tier: write.
   *
   * Requires approval: list it in the step's auto_approve_tools for unattended runs.
   * @returns The updated report.
   */
  feedback_triage_resolve(args: DittoToolArgs["feedback_triage_resolve"]): any;
  /** Create a Jira issue. */
  "jira.create-issue"(args: DittoToolArgs["jira.create-issue"]): any;
  /** Calls any tool by name, e.g. tools.call("feedback_triage_pending", { ... }). */
  call<K extends keyof DittoToolArgs>(name: K, args: DittoToolArgs[K]): any;
}

/** The tools this step may call (its allowed_tools). Calls are synchronous. */
declare const tools: DittoWorkflowTools;
/** Alias of \`tools\`. */
declare const mcp: DittoWorkflowTools;
/** Writes to the step's run log. */
declare const console: { log(...args: unknown[]): void };
`;

test("schemaToTs maps unions, arrays and nullable types", async () => {
  const { schemaToTs } = await import(path.join(root, "dist/workflow-types.js"));
  assert.equal(schemaToTs({ oneOf: [{ type: "string" }, { type: "integer" }] }), "string | number");
  assert.equal(schemaToTs({ anyOf: [{ type: "string" }, { type: "null" }] }), "string | null");
  assert.equal(schemaToTs({ type: "array", items: { enum: ["a", "b"] } }), 'Array<"a" | "b">');
  assert.equal(schemaToTs({ type: "array", items: { type: "boolean" } }), "boolean[]");
  assert.equal(schemaToTs({ type: "array" }), "unknown[]");
  assert.equal(schemaToTs({ type: "string", nullable: true }), "string | null");
  assert.equal(schemaToTs({ $ref: "#/x" }), "unknown");
  assert.equal(schemaToTs({}), "unknown");
  assert.equal(schemaToTs({ type: "object" }), "Record<string, unknown>");
});

test("workflows types prints declarations to stdout, writes --out, and passes --names and --space", async () => {
  const stub = await startStub({
    list_workflow_tools: (args) => ({ ...TOOL_LIST, unknown: (args.names ?? []).filter((n) => !TOOL_LIST.tools.some((t) => t.name === n)) }),
  });
  try {
    const dir = await repo(baseFiles({}));
    let r = await run(["workflows", "types", "--space", "omniaura/x"], stub.base, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(stub.calls.at(-1).name, "list_workflow_tools");
    assert.deepEqual(stub.calls.at(-1).arguments, { space: "omniaura/x" });
    assert.equal(r.stdout, EXPECTED_DTS);

    r = await run(["workflows", "types", "--space", "omniaura/x", "--out", ".ditto/workflows/ditto-tools.d.ts"], stub.base, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /wrote 3 tool declaration\(s\) to \.ditto\/workflows\/ditto-tools\.d\.ts/);
    const { readFile } = await import("node:fs/promises");
    assert.equal(await readFile(path.join(dir, ".ditto/workflows/ditto-tools.d.ts"), "utf8"), EXPECTED_DTS, "regenerating is diff-free");

    r = await run(["workflows", "types", "--names", "feedback_triage_pending, nope"], stub.base, dir);
    assert.deepEqual(stub.calls.at(-1).arguments, { names: ["feedback_triage_pending", "nope"] });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /unknown tool\(s\): nope/);
  } finally {
    stub.close();
  }
});

test("a .ts step typechecks against generated declarations, and a wrong argument fails", async () => {
  const { generateWorkflowTypes } = await import(path.join(root, "dist/workflow-types.js"));
  const { execFile } = await import("node:child_process");
  const dir = await repo({
    ".ditto/workflows/ditto-tools.d.ts": generateWorkflowTypes(TOOL_LIST.tools),
    ".ditto/workflows/good.ts": `export default function main(context: { limit: number }): number {\n  tools.feedback_triage_resolve({ id: "r1", status: "fixed", links: [{ url: "u" }] });\n  mcp.call("jira.create-issue", { summary: null });\n  console.log(context.limit);\n  return tools.feedback_triage_pending({ limit: context.limit }).count;\n}\n`,
    "tsconfig.json": JSON.stringify({ compilerOptions: { noEmit: true, strict: true, target: "es2022", module: "es2022", lib: ["es2022"], types: [] }, include: [".ditto/workflows/**/*.ts"] }),
  });
  const tsc = path.join(root, "node_modules/typescript/bin/tsc");
  const check = () => new Promise((resolve) => execFile(process.execPath, [tsc, "-p", dir], (err, stdout) => resolve({ code: err ? err.code : 0, stdout })));
  let r = await check();
  assert.equal(r.code, 0, r.stdout);
  await writeFile(path.join(dir, ".ditto/workflows/bad.ts"), `export default () => tools.feedback_triage_resolve({ id: "r1", status: "wontfix" });\n`);
  r = await check();
  assert.notEqual(r.code, 0);
  assert.match(r.stdout, /bad\.ts.*"wontfix"/);
});

// ---------------------------------------------------------------------------
// Review hardening (ditto-cli#177)

test("a .ts default export refuses parenthesized async, classes and plain values", async () => {
  const { compileTsStepScript } = await import(path.join(root, "dist/dittoconfig/workflow-script.js"));
  assert.match(compileTsStepScript("export default (async () => 1);\n").problem, /must be synchronous/);
  assert.match(compileTsStepScript("export default class Step {}\n").problem, /not a class/);
  assert.match(compileTsStepScript("export default (class {});\n").problem, /not a class/);
  for (const v of ["42", "{ a: 1 }", '"main"', "[1]", "null"]) {
    assert.match(compileTsStepScript(`export default ${v};\n`).problem ?? "", /must be the step function, not a value/, v);
  }
  // A destructured arrow and an identifier are still functions.
  const destructured = compileTsStepScript("export default ({ a }: { a: number }) => a + 1;\n");
  assert.equal(runStep(destructured.script, { a: 1 }, {}).out, 2);
  const ident = compileTsStepScript("function main() { return 5; }\nexport default main;\n");
  assert.equal(runStep(ident.script, {}, {}).out, 5);
});

test("a .ts step function named __step compiles", async () => {
  const { compileTsStepScript } = await import(path.join(root, "dist/dittoconfig/workflow-script.js"));
  const r = compileTsStepScript("export default function __step(context: number) {\n  return context + 1;\n}\n");
  assert.equal(r.problem, undefined);
  assert.equal(runStep(r.script, 1, {}).out, 2);
});

test("a .ts step may contain import- and export-like lines inside a template literal", async () => {
  const { compileTsStepScript } = await import(path.join(root, "dist/dittoconfig/workflow-script.js"));
  const src = "export default function main(): string {\n  return `\nimport { a } from \"b\";\nexport const c = 1;\n`;\n}\n";
  const r = compileTsStepScript(src);
  assert.equal(r.problem, undefined);
  assert.equal(runStep(r.script, {}, {}).out, '\nimport { a } from "b";\nexport const c = 1;\n');
});

test("script_file .ts with a token only in a type is refused", async () => {
  const body = 'type K = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";\nexport default () => 1;\n';
  const dir = await repo(baseFiles({ ".ditto/workflows/w.toml": scriptWorkflow('script_file = "workflows/step.ts"'), ".ditto/workflows/step.ts": body }));
  await assert.rejects(loadDittoConfig(dir), /steps\[s\]\.script_file: contains what looks like a credential/);
});

test("workflowApplyArgs rescans a script_file that changed after validation", async () => {
  const { parseWorkflowFile, workflowApplyArgs } = await import(path.join(root, "dist/dittoconfig/workflows.js"));
  const dir = await repo(baseFiles({ ".ditto/workflows/w.toml": scriptWorkflow('script_file = "workflows/step.js"'), ".ditto/workflows/step.js": "return 1;\n" }));
  const file = path.join(dir, ".ditto/workflows/w.toml");
  const decl = await parseWorkflowFile(file, path.join(dir, ".ditto"));
  await writeFile(path.join(dir, ".ditto/workflows/step.js"), 'return "ghp_abcdefghijklmnopqrstuvwxyz0123456789";\n');
  await assert.rejects(workflowApplyArgs(decl, file, path.join(dir, ".ditto"), true), /contains what looks like a credential/);
});

test("generated types: closed empty objects, composed required args and a */ tool name", async () => {
  const { schemaToTs, generateWorkflowTypes } = await import(path.join(root, "dist/workflow-types.js"));
  assert.equal(schemaToTs({ type: "object", additionalProperties: false }), "Record<string, never>");
  const req = (p) => ({ type: "object", properties: { [p]: { type: "string" } }, required: [p] });
  const dts = generateWorkflowTypes([
    { name: "any_req", parameters: { anyOf: [req("a"), req("b")] } },
    { name: "any_opt", parameters: { anyOf: [req("a"), { type: "object" }] } },
    { name: "all_req", parameters: { allOf: [{ type: "object" }, req("a")] } },
    { name: "a*/b", parameters: { type: "object" } },
  ]);
  assert.match(dts, /^ {2}any_req\(args: /m);
  assert.match(dts, /^ {2}any_opt\(args\?: /m);
  assert.match(dts, /^ {2}all_req\(args: /m);
  assert.match(dts, /tools\.call\("a\*\\\/b", \{ \.\.\. \}\)\. \*\/$/m);
  // The whole file must still be valid TypeScript.
  const ts = (await import(path.join(root, "node_modules/typescript/lib/typescript.js"))).default;
  const out = ts.transpileModule(dts, { reportDiagnostics: true, fileName: "x.ts" });
  assert.deepEqual(out.diagnostics.map((d) => d.messageText), []);
});

test("workflows types with an unknown name fails without overwriting --out", async () => {
  const stub = await startStub({ list_workflow_tools: () => ({ tools: [TOOL_LIST.tools[1]], unknown: ["nope"] }) });
  try {
    const dir = await repo(baseFiles({ ".ditto/workflows/ditto-tools.d.ts": "// good\n" }));
    const r = await run(["workflows", "types", "--names", "feedback_triage_pending,nope", "--out", ".ditto/workflows/ditto-tools.d.ts"], stub.base, dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /unknown tool\(s\): nope/);
    assert.doesNotMatch(r.stderr, /wrote/);
    const { readFile } = await import("node:fs/promises");
    assert.equal(await readFile(path.join(dir, ".ditto/workflows/ditto-tools.d.ts"), "utf8"), "// good\n");
  } finally {
    stub.close();
  }
});

test("a .ts first step runs without a context binding", async () => {
  // The executor binds `context` only for a step with input; the first step of
  // a run has none, so the compiled script must not reference it bare.
  const { compileTsStepScript } = await import("../dist/dittoconfig/workflow-script.js");
  const res = compileTsStepScript("export default function fetchPending() {\n  return tools.feedback_triage_pending({ limit: 3 });\n}\n");
  assert.ok("script" in res, JSON.stringify(res));
  const fn = new Function("tools", "mcp", "console", res.script);
  assert.deepEqual(fn({ feedback_triage_pending: (a) => ({ count: a.limit }) }, undefined, console), { count: 3 });
});

// ---------------------------------------------------------------------------
// Decision steps (DITTO-3804)

const DECISION_WORKFLOW = `name = "Report triage"

[schedule]
event = true

[[steps]]
key = "fetch"
name = "Fetch the newest report"
kind = "script"
script = "return tools.list_reports({ limit: 1 })"

[[steps]]
key = "triage"
name = "Worth acting on?"
kind = "decision"
goal = "Is this report worth acting on, and what kind is it?"
[steps.output_schema]
type = "object"
required = ["worth_acting", "category"]
properties.worth_acting = { type = "boolean" }
properties.category = { type = "string", enum = ["spam", "actionable", "other"] }

[[steps]]
key = "close"
name = "Close as spam"
goal = "Close the report as spam."
allowed_tools = ["close_report"]

[[steps]]
key = "file"
name = "File an issue"
goal = "File an issue for the report."
allowed_tools = ["create_issue"]
auto_approve_tools = ["create_issue"]
condition = { key = "triage.worth_acting", op = "equals", value = true }

[[edges]]
from = "fetch"
to = "triage"

[[edges]]
from = "triage"
to = "close"
kind = "branch"
guard = { key = "triage.category", op = "equals", value = "spam" }

[[edges]]
from = "triage"
to = "file"
kind = "branch"
guard = { key = "triage.worth_acting", op = "truthy" }
`;

test("a decision workflow is sent with its answer schema, conditions, edges and event trigger", async () => {
  const { r, calls } = await planArgs({ ".ditto/workflows/report-triage.toml": DECISION_WORKFLOW });
  assert.equal(r.status, 0, r.stderr);
  const a = calls[0].arguments;
  assert.deepEqual(a.schedule, { event: true });
  assert.deepEqual(a.steps[1], {
    key: "triage", name: "Worth acting on?", kind: "decision", goal: "Is this report worth acting on, and what kind is it?",
    output_schema: {
      type: "object", required: ["worth_acting", "category"],
      properties: { worth_acting: { type: "boolean" }, category: { type: "string", enum: ["spam", "actionable", "other"] } },
    },
  });
  assert.deepEqual(a.steps[3].condition, { key: "triage.worth_acting", op: "equals", value: true });
  assert.deepEqual(a.edges, [
    { from: "fetch", to: "triage", kind: "seq" },
    { from: "triage", to: "close", kind: "branch", guard: { key: "triage.category", op: "equals", value: "spam" } },
    { from: "triage", to: "file", kind: "branch", guard: { key: "triage.worth_acting", op: "truthy" } },
  ]);
  assert.deepEqual(a.allow_unattended_tools, ["create_issue"]);
});

test("a decision's allowed_tools = [\"none\"] is accepted and sends no tools; repo show names an event schedule", async () => {
  const body = DECISION_WORKFLOW.replace('goal = "Is this report worth acting on, and what kind is it?"', 'goal = "Is this report worth acting on, and what kind is it?"\nallowed_tools = ["none"]');
  const { r, calls, dir } = await planArgs({ ".ditto/workflows/report-triage.toml": body });
  assert.equal(r.status, 0, r.stderr);
  assert.equal("allowed_tools" in calls[0].arguments.steps[1], false);
  const stub = await startStub();
  try {
    const show = await run(["repo", "show"], stub.base, dir);
    assert.equal(show.status, 0, show.stderr);
    assert.match(show.stdout, /workflow report-triage: Report triage -> personal, 4 step\(s\), schedule on event/);
  } finally {
    stub.close();
  }
});

test("repo apply prints the server's warnings under the workflow", async () => {
  const warning = '"Worth acting on?" decides from the event that starts this workflow, and a path it can choose makes changes in GitHub without asking.';
  const stub = await startStub({ apply_workflow: (args) => ({ ...applyTool()(args), warnings: [warning] }) });
  try {
    const dir = await repo(baseFiles({ ".ditto/workflows/report-triage.toml": DECISION_WORKFLOW }));
    const r = await run(["repo", "apply", "--dry-run"], stub.base, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(`  warning: ${warning}`), r.stdout);
  } finally {
    stub.close();
  }
});

const decisionInvalid = [
  ["decision without output_schema", (w) => w.replace(/\[steps\.output_schema\][\s\S]*?enum = \["spam", "actionable", "other"\] \}\n/, ""), /steps\[triage\]\.output_schema: required for kind = "decision"/],
  ["output_schema not an object schema", (w) => w.replace('type = "object"\nrequired', 'type = "array"\nrequired'), /steps\[triage\]\.output_schema\.type: must be "object"/],
  ["output_schema on an agentic step", (w) => w.replace('goal = "Close the report as spam."', 'goal = "Close the report as spam."\noutput_schema = { type = "object" }'), /steps\[close\]\.output_schema: only for kind = "decision"/],
  ["decision with tools", (w) => w.replace('goal = "Is this report worth acting on, and what kind is it?"', 'goal = "Is it?"\nallowed_tools = ["search_web"]'), /steps\[triage\]: a decision step makes one model call without tools/],
  ["guard on another step", (w) => w.replace('key = "triage.category"', 'key = "fetch.category"'), /edges\[1\]\.guard\.key: a branch of decision triage must read its answer/],
  ["guard on an undeclared field", (w) => w.replace('key = "triage.category"', 'key = "triage.priority"'), /edges\[1\]\.guard\.key: triage\.priority is not a field/],
  ["guard value not in the enum", (w) => w.replace('value = "spam" }', 'value = "phishing" }'), /edges\[1\]\.guard\.value: "phishing" is not one of the values triage\.category allows/],
  ["boolean guard compared with text", (w) => w.replace('{ key = "triage.worth_acting", op = "truthy" }', '{ key = "triage.worth_acting", op = "equals", value = "yes" }'), /edges\[2\]\.guard\.value: triage\.worth_acting is true\/false/],
  ["edge to an unknown step", (w) => w.replace('to = "close"', 'to = "nowhere"'), /edges\[1\]\.to: must be a step key/],
  ["unknown edge kind", (w) => w.replace('kind = "branch"\nguard = { key = "triage.category"', 'kind = "jump"\nguard = { key = "triage.category"'), /edges\[1\]\.kind: must be one of seq, branch, parallel, loop_back/],
  ["unknown edge key", (w) => w.replace('from = "fetch"', 'from = "fetch"\nwhen = "always"'), /edges\[0\]\.when: unknown key/],
  ["max_iterations on a seq edge", (w) => w.replace('from = "fetch"\nto = "triage"', 'from = "fetch"\nto = "triage"\nmax_iterations = 2'), /edges\[0\]\.max_iterations: only for kind = "loop_back"/],
  ["condition with an unknown op", (w) => w.replace('op = "equals", value = true }', 'op = "is", value = true }'), /steps\[file\]\.condition\.op: must be one of/],
  ["condition without a value", (w) => w.replace('op = "equals", value = true }', 'op = "equals" }'), /steps\[file\]\.condition\.value: required for op = "equals"/],
  ["event and cron", (w) => w.replace("event = true", 'event = true\ncron = "0 * * * *"'), /schedule: event = true takes no cron or timezone/],
  ["value compared with the whole decision", (w) => w.replace('{ key = "triage.category", op = "equals", value = "spam" }', '{ key = "triage", op = "equals", value = "spam" }'), /edges\[1\]\.guard\.key: a guard that compares a value must read a field: triage\.<field>/],
  ["contains on the whole decision", (w) => w.replace('{ key = "triage.category", op = "equals", value = "spam" }', '{ key = "triage", op = "contains", value = "spam" }'), /edges\[1\]\.guard\.key: a guard that compares a value must read a field/],
  ["token in a guard value", (w) => w.replace('value = "spam" }', 'value = "ghp_abcdefghijklmnopqrstuvwxyz0123456789" }'), /edges\[1\]\.guard\.value: contains what looks like a credential/],
  ["token in a condition value", (w) => w.replace('op = "equals", value = true }', 'op = "contains", value = "sk-ant-abcdefghijklmnopqrstuvwxyz" }'), /steps\[file\]\.condition\.value: contains what looks like a credential/],
];

const HOOK_WORKFLOW = `name = "Tag saves"
space = "acme/research"

[schedule]
memory_hooks = ["before_save", "after_search"]

[[steps]]
key = "tag"
name = "Tag"
kind = "script"
script = "return null"
`;

test("a memory hook workflow is sent with its events, and repo show names them", async () => {
  const { r, calls, dir } = await planArgs({ ".ditto/workflows/tag-saves.toml": HOOK_WORKFLOW });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(calls[0].arguments.schedule, { memory_hooks: ["before_save", "after_search"] });
  const stub = await startStub();
  try {
    const show = await run(["repo", "show"], stub.base, dir);
    assert.match(show.stdout, /1 step\(s\), schedule on before_save, after_search/, show.stderr);
  } finally {
    stub.close();
  }
});

test("an after_* hook may have any steps", async () => {
  const dir = await repo(baseFiles({ ".ditto/workflows/w.toml": HOOK_WORKFLOW
    .replace('"before_save", "after_search"', '"after_save"')
    .replace('kind = "script"\nscript = "return null"', 'goal = "Tell me about it"\ntimeout_seconds = 600') }));
  await loadDittoConfig(dir);
});

const hookInvalid = [
  ["unknown event", (w) => w.replace("after_search", "before_delete"), /schedule\.memory_hooks: "before_delete" is not a memory event/],
  ["no events", (w) => w.replace('"before_save", "after_search"', ""), /schedule\.memory_hooks: must list at least one/],
  ["events and cron", (w) => w.replace("[[steps]]", 'cron = "0 * * * *"\n\n[[steps]]'), /schedule: memory_hooks takes no manual, event, cron/],
  ["before hook with an AI step", (w) => w.replace('kind = "script"\nscript = "return null"', 'goal = "Tidy it"'), /steps: a before_save hook must be exactly one script step/],
  ["before hook with two steps", (w) => `${w}\n[[steps]]\nkey = "b"\nname = "B"\nkind = "script"\nscript = "return 1"\n`, /steps: a before_save hook must be exactly one script step/],
  ["before hook that acts", (w) => `${w}allowed_tools = ["notify_me"]\nauto_approve_tools = ["notify_me"]\n`, /steps\[tag\]\.auto_approve_tools: a before_save hook may only read/],
  ["slow before hook", (w) => `${w}timeout_seconds = 60\n`, /steps\[tag\]\.timeout_seconds: a before_save hook may take at most 10 seconds/],
];

for (const [label, edit, want] of hookInvalid) {
  test(`invalid memory hook workflow: ${label}`, async () => {
    const body = edit(HOOK_WORKFLOW);
    assert.notEqual(body, HOOK_WORKFLOW, "the edit must change the file");
    const dir = await repo(baseFiles({ ".ditto/workflows/w.toml": body }));
    await assert.rejects(loadDittoConfig(dir), (e) => {
      assert.ok(e instanceof DittoConfigError, e.message);
      assert.match(e.message, want);
      return true;
    });
  });
}

for (const [label, edit, want] of decisionInvalid) {
  test(`invalid decision workflow: ${label}`, async () => {
    const body = edit(DECISION_WORKFLOW);
    assert.notEqual(body, DECISION_WORKFLOW, "the edit must change the file");
    const dir = await repo(baseFiles({ ".ditto/workflows/w.toml": body }));
    await assert.rejects(loadDittoConfig(dir), (e) => {
      assert.ok(e instanceof DittoConfigError, e.message);
      assert.match(e.message, want);
      return true;
    });
  });
}

test("a condition's or guard's key is a context path, not a credential", async () => {
  const dir = await repo(baseFiles({ ".ditto/workflows/report-triage.toml": DECISION_WORKFLOW }));
  const eff = await loadDittoConfig(dir);
  assert.equal(eff.workflows["report-triage"].edges.length, 3);
  // A credential-named field elsewhere in the condition is still refused.
  const leaky = DECISION_WORKFLOW.replace('op = "equals", value = true }', 'op = "equals", value = true, otherwise = "skip", api_key = "abc" }');
  const bad = await repo(baseFiles({ ".ditto/workflows/w.toml": leaky }));
  await assert.rejects(loadDittoConfig(bad), /(api_key: unknown key|looks like a credential)/);
});

test("workflows apply --help documents decision steps", async () => {
  const r = await run(["workflows", "apply", "--help"], "http://127.0.0.1:9", os.tmpdir());
  assert.equal(r.status, 0, r.stderr);
  for (const want of ['kind = "decision"', "[steps.output_schema]", "[[edges]]", "event = true"]) assert.ok(r.stdout.includes(want), want);
});

test("workflow controls preserve scope, page bounds and explicit approvals", async () => {
  const cases = [
    [["run-info", "rid"], "get_workflow_run", {run_id:"rid"}],
    [["output", "rid", "--step", "build", "--offset", "0", "--page-size", "400"], "read_workflow_run_output", {run_id:"rid",step:"build",offset:0,page_size:400}],
    [["clone", "Digest", "Copy"], "clone_workflow",{name:"Digest",new_name:"Copy",copy_auto_approve:false}],
    [["preview", "Digest", "--simulate", "--inputs-json", '{"a":1}'], "dry_run_workflow",{name:"Digest",simulate:true,inputs:{a:1}}],
    [["restart","rid","--step","build"], "resume_workflow_run_from_step",{run_id:"rid",step:"build"}],
    [["resolve","action","--decision","decline"], "resolve_workflow_approval",{action_id:"action",decision:"decline"}],
    [["delete-trigger","Digest","trigger","--confirm"], "delete_workflow_event_trigger",{name:"Digest",trigger_id:"trigger"}],
    [["triggers","Digest"], "list_workflow_event_triggers",{name:"Digest"}],
    [["test-trigger","Digest","trigger"], "test_workflow_event_trigger",{name:"Digest",trigger_id:"trigger"}],
    [["cancel","rid"], "cancel_workflow_run",{run_id:"rid"}],
    [["retry","rid"], "retry_workflow_run",{run_id:"rid"}],
  ];
  const stub = await startStub(Object.fromEntries([...cases.map(c=>c[1]), "set_workflow_access","get_workflow_access"].map(name=>[name,()=>({ok:true})])));
  try {
    const dir=await repo(baseFiles({}));
    for (const [args,name,expected] of cases) {
      const r=await run(["workflows",...args,"--space","acme/team","--output","json"],stub.base,dir);
      assert.equal(r.status,0,r.stderr);
      assert.equal(stub.calls.at(-1).name,name);
      assert.deepEqual(stub.calls.at(-1).arguments,{...expected,space:"acme/team"});
    }
    const access=await run(["workflows","set-access","id","--agent","a","--role","runner","--confirm"],stub.base,dir);
    assert.equal(access.status,0,access.stderr);
    assert.deepEqual(stub.calls.at(-1).arguments,{workflow_id:"id",agent_id:"a",role:"runner"});
    const before=stub.calls.length;
    for(const args of [["delete-trigger","Digest","t"],["output","rid","--page","0"],["resolve","a","--decision","always"],["set-access","id","--mode","space"],["set-access","id","--agent","a","--confirm"],["preview","Digest","--inputs-json","[]"]]){
      const r=await run(["workflows",...args],stub.base,dir);
      assert.notEqual(r.status,0);
    }
    assert.equal(stub.calls.length,before);
  } finally {await stub.close();}
});
