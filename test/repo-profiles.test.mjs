import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const ORG = { id: "cccccccc-cccc-cccc-cccc-cccccccccccc", slug: "omniaura", name: "Omni Aura", kind: "company", role: "admin" };
const PROMPT = "You are an autonomous coding agent. Merge when CI is green.\n";

/** A stateful endpoints API: personal endpoints carry no companyId, org ones carry ORG.id. */
function startStub(initial = [], beforePatch = () => {}, { companiesFailAfter = Infinity } = {}) {
  let companyCalls = 0;
  const endpoints = initial.map((e) => ({ ...e }));
  const writes = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = (status, payload) => {
        res.statusCode = status;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(payload));
      };
      const url = new URL(req.url, "http://x");
      if (url.pathname === "/api/v5/companies") {
        companyCalls += 1;
        return companyCalls > companiesFailAfter ? json(503, { error: "companies unavailable" }) : json(200, { companies: [ORG] });
      }
      if (url.pathname === "/api/v5/inference/endpoints" && req.method === "GET") {
        const company = url.searchParams.get("company");
        // Like the backend: the bare listing is every endpoint the caller CREATED,
        // org-filed ones included, so ownership must be read from companyId.
        const list = company ? endpoints.filter((e) => e.companyId === company) : endpoints;
        return json(200, { baseUrl: "https://router.example.test/v1", endpoints: list });
      }
      if (url.pathname === "/api/v5/inference/endpoints" && req.method === "POST") {
        const input = JSON.parse(body);
        writes.push({ method: "POST", body: input });
        const created = { id: `ep-${endpoints.length + 1}`, status: "active", model: "default/model", providerOptions: {}, ...input };
        endpoints.push(created);
        return json(201, created);
      }
      const m = url.pathname.match(/^\/api\/v5\/inference\/endpoints\/([^/]+)$/);
      if (m && req.method === "PATCH") {
        const input = JSON.parse(body);
        writes.push({ method: "PATCH", id: m[1], body: structuredClone(input) });
        const e = endpoints.find((x) => x.id === m[1]);
        beforePatch(e);
        if (input.failover) input.failover = { ...e.failover, ...input.failover };
        Object.assign(e, input);
        return json(200, e);
      }
      return json(404, {});
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ base: `http://127.0.0.1:${server.address().port}`, endpoints, writes, close: () => { server.closeAllConnections(); server.close(); } });
    });
  });
}

function run(args, base, cwd, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, DITTO_API_BASE: base, DITTO_API_KEY: "ditto_mcp_test", DITTO_CONFIG_DIR: path.join(cwd, ".heyditto-config"), ...extraEnv };
    delete env.DITTO_ENDPOINT;
    for (const k of ["DITTO_T3_ENDPOINT", "DITTO_T3_ENDPOINT_MODE", "CLAUDE_CONFIG_DIR", "DITTO_T3_INFERENCE", "DITTO_T3_HEYDITTO_BIN", "DITTO_T3_CLAUDE_BIN"]) if (!(k in extraEnv)) delete env[k];
    const child = spawn(process.execPath, [cliPath, ...args], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

async function repo(files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "heyditto-profile-"));
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await writeFile(path.join(dir, rel), body);
  }
  return dir;
}

const CONFIG = `version = 1\n[repository]\nname = "stack"\ndefault_endpoint = "dev"\n`;
const ORG_PROFILE = `managed = true
name = "dev"
slug = "ditto-dev"
model = "openai/gpt-6.1-sol"
[settings]
owner = "@omniaura"
model_mode = "passthrough"
code_mode = true
kind_routes = { aside = "z-ai/glm-5.3-flash" }
claude_prompt = { file = "../prompts/claude.md", mode = "replace" }
`;

test("repo apply persists opt-in fallback settings and then makes no further write", async () => {
  const stub = await startStub();
  const dir = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": ORG_PROFILE + 'failover = { enabled = true, model = "openai/gpt-5.6-luna", max_cost_usd = 0.25 }\n', ".ditto/prompts/claude.md": PROMPT });
  try {
    const out = await run(["repo", "apply"], stub.base, dir);
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(stub.writes[0].body.failover, { enabled: true, model: "openai/gpt-5.6-luna", maxCostUsd: 0.25 });
    const again = await run(["repo", "apply"], stub.base, dir);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(stub.writes.length, 1);
  } finally { stub.close(); }
});

test("disabled failover profiles may omit a cap, enabled profiles may not", async () => {
  for (const enabled of [false, true]) {
    const stub = await startStub();
    const dir = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": ORG_PROFILE + `failover = { enabled = ${enabled} }\n`, ".ditto/prompts/claude.md": PROMPT });
    try {
      const out = await run(["repo", "apply"], stub.base, dir);
      if (enabled) {
        assert.notEqual(out.status, 0);
        assert.equal(stub.writes.length, 0);
      } else {
        assert.equal(out.status, 0, out.stderr);
        assert.deepEqual(stub.writes[0].body.failover, { enabled: false, model: "", maxCostUsd: 0 });
      }
    } finally { stub.close(); }
  }
});

test("profile opt-out preserves omitted model and cap without replaying hidden authorization", async () => {
  for (const reset of [false, true]) {
    const policy = { enabled: true, model: "openai/gpt-5.6-luna", maxCostUsd: 0.25 };
    const stub = await startStub([{ id: "existing", slug: "ditto-dev", companyId: ORG.id, failover: policy, providerOptions: { ditto_failover: policy } }]);
    const setting = reset ? 'failover = { enabled = false, model = "", max_cost_usd = 0 }\n' : 'failover = { enabled = false }\n';
    const dir = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": ORG_PROFILE + setting, ".ditto/prompts/claude.md": PROMPT });
    try {
      const out = await run(["repo", "apply"], stub.base, dir);
      assert.equal(out.status, 0, out.stderr);
      assert.deepEqual(stub.writes[0].body.failover, reset ? { enabled: false, model: "", maxCostUsd: 0 } : { enabled: false });
      assert.equal(stub.writes[0].body.providerOptions.ditto_failover, undefined);
      const again = await run(["repo", "apply"], stub.base, dir);
      assert.equal(again.status, 0, again.stderr);
      assert.equal(stub.writes.length, 1);
    } finally { stub.close(); }
  }
});

test("profile opt-out preserves policy edits made after planning, explicit resets override them", async () => {
  for (const reset of [false, true]) {
    const current = { enabled: true, model: "old/model", maxCostUsd: 0.25 };
    const concurrent = { enabled: true, model: "new/model", maxCostUsd: 0.5 };
    const stub = await startStub([{ id: "existing", slug: "ditto-dev", companyId: ORG.id, failover: current }], e => { e.failover = concurrent; });
    const setting = reset ? 'failover = { enabled = false, model = "", max_cost_usd = 0 }\n' : 'failover = { enabled = false }\n';
    const dir = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": ORG_PROFILE + setting, ".ditto/prompts/claude.md": PROMPT });
    try {
      const out = await run(["repo", "apply"], stub.base, dir);
      assert.equal(out.status, 0, out.stderr);
      assert.deepEqual(stub.endpoints[0].failover, reset ? { enabled: false, model: "", maxCostUsd: 0 } : { ...concurrent, enabled: false });
    } finally { stub.close(); }
  }
});

test("repo apply creates an org profile with the checked-in prompt, then is a no-op", async () => {
  const stub = await startStub();
  const dir = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": ORG_PROFILE, ".ditto/prompts/claude.md": PROMPT });
  try {
    const dry = await run(["repo", "apply", "--dry-run"], stub.base, dir);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /dev -> @omniaura\/ditto-dev: create \(dry run\)/);
    assert.equal(stub.writes.length, 0, "a dry run writes nothing");

    const first = await run(["repo", "apply"], stub.base, dir);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(stub.writes.length, 1);
    const sent = stub.writes[0];
    assert.equal(sent.method, "POST");
    assert.equal(sent.body.companyId, ORG.id, "an @org profile is filed under that organization");
    assert.equal(sent.body.slug, "ditto-dev");
    assert.equal(sent.body.model, "openai/gpt-6.1-sol");
    assert.equal(sent.body.modelMode, "passthrough");
    assert.equal(sent.body.codeMode, true);
    assert.deepEqual(sent.body.kindRoutes, { aside: "z-ai/glm-5.3-flash" });
    assert.equal(sent.body.providerOptions.claude_system_prompt, PROMPT, "the prompt file's exact bytes");
    assert.equal(sent.body.providerOptions.claude_prompt_mode, "replace");

    const again = await run(["repo", "apply"], stub.base, dir);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /ditto-dev: unchanged/);
    assert.equal(stub.writes.length, 1, "an unchanged profile writes nothing");
  } finally {
    stub.close();
  }
});

test("repo apply patches only what differs and keeps unrelated provider options", async () => {
  const stub = await startStub([
    { id: "ep-org", slug: "ditto-dev", companyId: ORG.id, model: "openai/gpt-6.1-sol", modelMode: "passthrough", codeMode: true,
      kindRoutes: { aside: "z-ai/glm-5.3-flash" }, tools: ["search_web", "jira__get_issue"],
      providerOptions: { claude_system_prompt: "old prompt", claude_prompt_mode: "replace", excluded_providers: ["chutes"] } },
  ]);
  const dir = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": ORG_PROFILE, ".ditto/prompts/claude.md": PROMPT });
  try {
    const out = await run(["repo", "apply"], stub.base, dir);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(stub.writes.length, 1);
    const { method, id, body } = stub.writes[0];
    assert.equal(method, "PATCH");
    assert.equal(id, "ep-org");
    assert.deepEqual(Object.keys(body), ["providerOptions"], "only the prompt changed");
    assert.equal(body.providerOptions.claude_system_prompt, PROMPT);
    assert.deepEqual(body.providerOptions.excluded_providers, ["chutes"], "options the profile does not name survive");
    assert.ok(!("tools" in body), "a tool list the profile does not declare is left alone");
  } finally {
    stub.close();
  }
});

test("tool_deny is sent in the server's normal form and then reads back unchanged", async () => {
  const stub = await startStub([
    { id: "ep-org", slug: "ditto-dev", companyId: ORG.id, model: "openai/gpt-6.1-sol", modelMode: "passthrough", codeMode: true,
      kindRoutes: { aside: "z-ai/glm-5.3-flash" }, toolDeny: [], providerOptions: { claude_system_prompt: PROMPT, claude_prompt_mode: "replace" } },
  ]);
  const profile = ORG_PROFILE + `tool_deny = ["mcp__ditto__Gmail__send_*", "class:gated", "gmail__send_*"]\n`;
  const dir = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": profile, ".ditto/prompts/claude.md": PROMPT });
  try {
    const out = await run(["repo", "apply"], stub.base, dir);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(stub.writes.length, 1);
    assert.deepEqual(stub.writes[0].body, { toolDeny: ["gmail__send_*", "class:gated"] });
    const again = await run(["repo", "apply"], stub.base, dir);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(stub.writes.length, 1, "the normalized list matches what the server stored");

    const bad = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": ORG_PROFILE + `tool_deny = "gmail__*"\n`, ".ditto/prompts/claude.md": PROMPT });
    const refused = await run(["repo", "apply"], stub.base, bad);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /tool_deny must be a list of strings/);
  } finally {
    stub.close();
  }
});

test("claude_tool_surface and client_approvals: surface in providerOptions, approvals as a field", async () => {
  const stub = await startStub([
    { id: "ep-org", slug: "ditto-dev", companyId: ORG.id, model: "openai/gpt-6.1-sol", modelMode: "passthrough", codeMode: true,
      kindRoutes: { aside: "z-ai/glm-5.3-flash" }, providerOptions: { claude_system_prompt: PROMPT, claude_prompt_mode: "replace" } },
  ]);
  const dir = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": ORG_PROFILE + 'claude_tool_surface = "mcp"\nclient_approvals = true\n', ".ditto/prompts/claude.md": PROMPT });
  try {
    const out = await run(["repo", "apply"], stub.base, dir);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(stub.writes.length, 1);
    assert.equal(stub.writes[0].body.providerOptions.claude_tool_surface, "mcp");
    assert.equal(stub.writes[0].body.clientApprovals, true);
    const again = await run(["repo", "apply"], stub.base, dir);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(stub.writes.length, 1, "applying twice changes nothing");

    const bad = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": ORG_PROFILE + 'claude_tool_surface = "native"\n', ".ditto/prompts/claude.md": PROMPT });
    const refused = await run(["repo", "apply"], stub.base, bad);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /claude_tool_surface must be "mcp" or "router"/);
  } finally {
    stub.close();
  }
});

test("codex_tool_surface is a known setting: it lands in providerOptions and must be mcp or router", async () => {
  const stub = await startStub([
    { id: "ep-org", slug: "ditto-dev", companyId: ORG.id, model: "openai/gpt-6.1-sol", modelMode: "passthrough", codeMode: true,
      kindRoutes: { aside: "z-ai/glm-5.3-flash" }, providerOptions: { claude_system_prompt: PROMPT, claude_prompt_mode: "replace" } },
  ]);
  const dir = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": ORG_PROFILE + 'codex_tool_surface = "router"\n', ".ditto/prompts/claude.md": PROMPT });
  try {
    const out = await run(["repo", "apply"], stub.base, dir);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(stub.writes[0].body.providerOptions.codex_tool_surface, "router");
    const bad = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": ORG_PROFILE + 'codex_tool_surface = "native"\n', ".ditto/prompts/claude.md": PROMPT });
    const refused = await run(["repo", "apply"], stub.base, bad);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /codex_tool_surface must be "mcp" or "router"/);
  } finally {
    stub.close();
  }
});

test("claude_native_tool_blocks lands in providerOptions and must be a boolean", async () => {
  const stub = await startStub([
    { id: "ep-org", slug: "ditto-dev", companyId: ORG.id, model: "openai/gpt-6.1-sol", modelMode: "passthrough", codeMode: true,
      kindRoutes: { aside: "z-ai/glm-5.3-flash" }, providerOptions: { claude_system_prompt: PROMPT, claude_prompt_mode: "replace", excluded_providers: ["chutes"] } },
  ]);
  const dir = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": ORG_PROFILE + "claude_native_tool_blocks = true\n", ".ditto/prompts/claude.md": PROMPT });
  try {
    const out = await run(["repo", "apply"], stub.base, dir);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(stub.writes.length, 1);
    assert.equal(stub.writes[0].body.providerOptions.claude_native_tool_blocks, true);
    assert.deepEqual(stub.writes[0].body.providerOptions.excluded_providers, ["chutes"], "options the profile does not name survive");
    const again = await run(["repo", "apply"], stub.base, dir);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(stub.writes.length, 1, "applying twice changes nothing");

    const bad = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": ORG_PROFILE + 'claude_native_tool_blocks = "yes"\n', ".ditto/prompts/claude.md": PROMPT });
    const refused = await run(["repo", "apply"], stub.base, bad);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /claude_native_tool_blocks must be true or false/);
  } finally {
    stub.close();
  }
});

test("a personal profile lands in the caller's own account even when an org endpoint shares the slug", async () => {
  const stub = await startStub([{ id: "ep-org", slug: "dev", companyId: ORG.id, model: "m", providerOptions: {} }]);
  const dir = await repo({
    ".ditto/config.toml": CONFIG,
    ".ditto/endpoints/dev.toml": `managed = true\nname = "dev"\nmodel = "anthropic/claude-sonnet-5"\n`,
  });
  try {
    const out = await run(["repo", "apply"], stub.base, dir);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(stub.writes.length, 1);
    assert.equal(stub.writes[0].method, "POST", "the org's endpoint is not someone's personal profile");
    assert.equal(stub.writes[0].body.companyId, undefined);
  } finally {
    stub.close();
  }
});

test("repo apply refuses an unknown setting and an org the caller is not in", async () => {
  const stub = await startStub();
  try {
    const typo = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": `managed = true\nname = "dev"\n[settings]\nmodle_mode = "passthrough"\n` });
    const a = await run(["repo", "apply"], stub.base, typo);
    assert.notEqual(a.status, 0);
    assert.match(a.stderr, /modle_mode: unknown setting/);
    const stranger = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": `managed = true\nname = "dev"\n[settings]\nowner = "@acme"\n` });
    const b = await run(["repo", "apply"], stub.base, stranger);
    assert.notEqual(b.status, 0);
    assert.match(b.stderr, /requires organization @acme/);
    assert.equal(stub.writes.length, 0);
  } finally {
    stub.close();
  }
});

test("a launch with no --endpoint uses the repository's profile; --endpoint still wins", async () => {
  const stub = await startStub([
    { id: "ep-personal", slug: "alpha", model: "m", status: "active", providerOptions: {} },
    { id: "ep-org", slug: "ditto-dev", companyId: ORG.id, model: "m", status: "active", providerOptions: {} },
  ]);
  const dir = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": ORG_PROFILE, ".ditto/prompts/claude.md": PROMPT });
  const nested = path.join(dir, "workspaces", "task");
  await mkdir(nested, { recursive: true });
  try {
    const fromRepo = await run(["claude", "--dry-run"], stub.base, nested);
    assert.equal(fromRepo.status, 0, fromRepo.stderr);
    assert.equal(JSON.parse(fromRepo.stdout).endpoint.slug, "ditto-dev");
    assert.match(fromRepo.stderr, /using @omniaura\/ditto-dev from /);
    const explicit = await run(["claude", "--dry-run", "--endpoint", "alpha"], stub.base, nested);
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.equal(JSON.parse(explicit.stdout).endpoint.slug, "alpha");
  } finally {
    stub.close();
  }
});

test("a T3 fallback endpoint yields to the repository's profile and applies outside one", async () => {
  const stub = await startStub([
    { id: "ep-personal", slug: "alpha", model: "m", status: "active", providerOptions: {} },
    { id: "ep-org", slug: "ditto-dev", companyId: ORG.id, model: "m", status: "active", providerOptions: {} },
  ]);
  const dir = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": ORG_PROFILE, ".ditto/prompts/claude.md": PROMPT });
  const outside = await mkdtemp(path.join(os.tmpdir(), "heyditto-no-profile-"));
  try {
    const inRepo = await run(["claude", "--dry-run", "--fallback-endpoint", "alpha"], stub.base, dir);
    assert.equal(inRepo.status, 0, inRepo.stderr);
    assert.equal(JSON.parse(inRepo.stdout).endpoint.slug, "ditto-dev");
    const elsewhere = await run(["claude", "--dry-run", "--fallback-endpoint", "alpha"], stub.base, outside);
    assert.equal(elsewhere.status, 0, elsewhere.stderr);
    assert.equal(JSON.parse(elsewhere.stdout).endpoint.slug, "alpha");
    assert.match(elsewhere.stderr, /using alpha \(no repository \.ditto default here\)/);
    // The default provider's launcher from before --fallback-endpoint passes its DITTO_T3_ENDPOINT as --endpoint.
    const legacyHome = (instance) => path.join(outside, ".t3", "ditto-providers", instance, "claude");
    const legacy = await run(["claude", "--dry-run", "--endpoint", "alpha"], stub.base, dir, { DITTO_T3_ENDPOINT: "alpha", CLAUDE_CONFIG_DIR: legacyHome("claude_ditto_cliproxy") });
    assert.equal(legacy.status, 0, legacy.stderr);
    assert.equal(JSON.parse(legacy.stdout).endpoint.slug, "ditto-dev");
    // An old profile provider (another instance) was a deliberate choice and stays pinned.
    const legacyProfile = await run(["claude", "--dry-run", "--endpoint", "alpha"], stub.base, dir, { DITTO_T3_ENDPOINT: "alpha", CLAUDE_CONFIG_DIR: legacyHome("claude_ditto_subnet_cliproxy") });
    assert.equal(legacyProfile.status, 0, legacyProfile.stderr);
    assert.equal(JSON.parse(legacyProfile.stdout).endpoint.slug, "alpha");
    // A new pinned launcher passes --endpoint with its mode set: pinned too.
    const pinned = await run(["claude", "--dry-run", "--endpoint", "alpha"], stub.base, dir, { DITTO_T3_ENDPOINT: "alpha", DITTO_T3_ENDPOINT_MODE: "pin", CLAUDE_CONFIG_DIR: legacyHome("claude_ditto_cliproxy") });
    assert.equal(pinned.status, 0, pinned.stderr);
    assert.equal(JSON.parse(pinned.stdout).endpoint.slug, "alpha");
    // Any other --endpoint is still a person's explicit choice.
    const explicit = await run(["claude", "--dry-run", "--endpoint", "alpha"], stub.base, dir, { DITTO_T3_ENDPOINT: "ditto-dev" });
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.equal(JSON.parse(explicit.stdout).endpoint.slug, "alpha");
  } finally {
    stub.close();
  }
});

test("a launch names the apply command when the repository's profile does not exist yet", async () => {
  const stub = await startStub([{ id: "ep-personal", slug: "alpha", model: "m", status: "active", providerOptions: {} }]);
  const dir = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": ORG_PROFILE, ".ditto/prompts/claude.md": PROMPT });
  try {
    const out = await run(["claude", "--dry-run"], stub.base, dir);
    assert.notEqual(out.status, 0);
    assert.match(out.stderr, /heyditto repo apply --profile dev/);
  } finally {
    stub.close();
  }
});

test("a prompt symlink pointing outside .ditto/ is refused and its target never sent", async () => {
  const stub = await startStub();
  const outside = await repo({ "secret.txt": "AWS_SECRET_ACCESS_KEY=do-not-send\n" });
  const dir = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": ORG_PROFILE });
  await mkdir(path.join(dir, ".ditto/prompts"), { recursive: true });
  await symlink(path.join(outside, "secret.txt"), path.join(dir, ".ditto/prompts/claude.md"));
  try {
    const out = await run(["repo", "apply"], stub.base, dir);
    assert.notEqual(out.status, 0);
    assert.match(out.stderr, /must stay inside \.ditto\/ \(symlinks included\)/);
    assert.equal(stub.writes.length, 0);
    assert.ok(!(out.stdout + out.stderr).includes("do-not-send"));
  } finally {
    stub.close();
  }
});

test("every profile is planned before any is written", async () => {
  const stub = await startStub();
  const dir = await repo({
    ".ditto/config.toml": CONFIG,
    ".ditto/endpoints/a-good.toml": `managed = true\nname = "a-good"\nmodel = "m"\n`,
    ".ditto/endpoints/b-bad.toml": `managed = true\nname = "b-bad"\n[settings]\nclaude_prompt = { file = "../prompts/missing.md" }\n`,
  });
  try {
    const out = await run(["repo", "apply"], stub.base, dir);
    assert.notEqual(out.status, 0);
    assert.equal(stub.writes.length, 0, "the valid first profile must not be written when a later one fails");
  } finally {
    stub.close();
  }
});

test("prompt autoupdate must be a boolean", async () => {
  const stub = await startStub();
  const dir = await repo({
    ".ditto/config.toml": CONFIG,
    ".ditto/endpoints/dev.toml": `managed = true\nname = "dev"\n[settings]\nclaude_prompt = { autoupdate = "false" }\n`,
  });
  try {
    const out = await run(["repo", "apply"], stub.base, dir);
    assert.notEqual(out.status, 0);
    assert.match(out.stderr, /autoupdate must be true or false/);
    assert.equal(stub.writes.length, 0);
  } finally {
    stub.close();
  }
});

test("a personal launch profile never resolves to an organization's endpoint", async () => {
  const stub = await startStub([{ id: "ep-org", slug: "dev", companyId: ORG.id, model: "m", status: "active", providerOptions: {} }]);
  const dir = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": `managed = true\nname = "dev"\n` });
  try {
    const out = await run(["claude", "--dry-run"], stub.base, dir);
    assert.notEqual(out.status, 0, "only the org's endpoint has the slug, so the personal profile is unresolved");
    assert.match(out.stderr, /heyditto repo apply --profile dev/);
  } finally {
    stub.close();
  }
});

test("resuming a transcript picks the profile of the repository it ran in, not the shell's", async () => {
  const stub = await startStub([
    { id: "ep-a", slug: "repo-a", model: "m", status: "active", providerOptions: {} },
    { id: "ep-b", slug: "repo-b", model: "m", status: "active", providerOptions: {} },
  ]);
  const a = await repo({ ".ditto/config.toml": CONFIG.replace('"dev"', '"repo-a"') });
  const b = await realpath(await repo({ ".ditto/config.toml": CONFIG.replace('"dev"', '"repo-b"') }));
  // A Claude Code transcript that ran in repository b, as Claude stores it.
  const claudeHome = await mkdtemp(path.join(os.tmpdir(), "heyditto-claude-home-"));
  const id = "5a1b0e0c-7f39-4c47-9a53-1f0b8c2d9e11";
  const tdir = path.join(claudeHome, "projects", b.replace(/[^A-Za-z0-9]/g, "-"));
  await mkdir(tdir, { recursive: true });
  const lines = [
    { type: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] }, cwd: b, sessionId: id },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "hi" }] }, cwd: b, sessionId: id },
  ];
  await writeFile(path.join(tdir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  try {
    const out = await run(["claude", "--dry-run", "--resume", id], stub.base, a, { CLAUDE_CONFIG_DIR: claudeHome });
    assert.equal(out.status, 0, out.stderr);
    const plan = JSON.parse(out.stdout);
    assert.equal(plan.cwd, b);
    assert.equal(plan.endpoint.slug, "repo-b");
  } finally {
    stub.close();
  }
});

test("a .ditto directory that links out of the repository is refused", async () => {
  const stub = await startStub();
  const outside = await repo({ "endpoints/dev.toml": ORG_PROFILE, "prompts/claude.md": "SECRET-OUTSIDE-REPO\n", "config.toml": CONFIG });
  const dir = await repo({});
  await symlink(outside, path.join(dir, ".ditto"));
  try {
    const out = await run(["repo", "apply"], stub.base, dir);
    assert.notEqual(out.status, 0);
    assert.match(out.stderr, /\.ditto\/ must be a directory inside the repository/);
    assert.equal(stub.writes.length, 0);
    assert.ok(!(out.stdout + out.stderr).includes("SECRET-OUTSIDE-REPO"));
  } finally {
    stub.close();
  }
});

test("Claude launch defaults: repo overrides cloud, endpoint flag bypasses repo, flags override both", async () => {
  const stub = await startStub([
    { id: "ep-org", slug: "ditto-dev", companyId: ORG.id, model: "m", status: "active", providerOptions: { claude_inference: "router", claude_remote_transport: "cli" } },
    { id: "ep-native", slug: "native", model: "m", status: "active", providerOptions: { claude_inference: "native", claude_remote_transport: "channels" } },
  ]);
  const dir = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": ORG_PROFILE + 'claude_inference = "native"\nclaude_remote_transport = "channels"\n', ".ditto/prompts/claude.md": PROMPT });
  try {
    for (const args of [[], ["--endpoint", "native"]]) {
      const out = await run(["claude", "--dry-run", ...args], stub.base, dir);
      assert.equal(out.status, 0, out.stderr);
      const plan = JSON.parse(out.stdout);
      assert.ok(!plan.env.ANTHROPIC_BASE_URL, "native launch must not route inference");
      assert.equal(plan.inference, "native");
      assert.equal(plan.remoteTransport, "channels");
    }
    const overridden = await run(["claude", "--dry-run", "--no-mcp-only"], stub.base, dir);
    assert.equal(overridden.status, 0, overridden.stderr);
    const plan = JSON.parse(overridden.stdout);
    assert.ok(plan.env.ANTHROPIC_BASE_URL);
    assert.ok(!plan.args.includes("--dangerously-load-development-channels"));
    const cliTransport = await run(["claude", "--dry-run", "--remote-transport", "cli"], stub.base, dir);
    assert.equal(cliTransport.status, 0, cliTransport.stderr);
    assert.equal(JSON.parse(cliTransport.stdout).remoteTransport, "cli");
    for (const args of [["-p", "hello"], ["--headless"], ["--no-remote-control"]]) {
      const out = await run(["claude", "--dry-run", ...args], stub.base, dir);
      assert.equal(out.status, 0, out.stderr);
      assert.equal(JSON.parse(out.stdout).remoteTransport, "cli", "saved Channels applies only to interactive remote sessions");
    }
    const explicitBad = await run(["claude", "--dry-run", "-p", "hello", "--remote-transport", "channels"], stub.base, dir);
    assert.notEqual(explicitBad.status, 0);
    const applied = await run(["repo", "apply"], stub.base, dir);
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(stub.writes.at(-1).body.providerOptions.claude_inference, "native");
    assert.equal(stub.writes.at(-1).body.providerOptions.claude_remote_transport, "channels");
  } finally { stub.close(); }
});

const HOOKS_LINE = 'claude_hooks = { stop = { checks = ["unpushed"], repos = [".", "workspaces/*/*"] } }\n';

test("claude_hooks is repository policy: validated by repo apply, never sent to the endpoint", async () => {
  const stub = await startStub([
    { id: "ep-org", slug: "ditto-dev", companyId: ORG.id, model: "openai/gpt-6.1-sol", modelMode: "passthrough", codeMode: true,
      kindRoutes: { aside: "z-ai/glm-5.3-flash" }, providerOptions: { claude_system_prompt: PROMPT, claude_prompt_mode: "replace" } },
  ]);
  const dir = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": ORG_PROFILE + HOOKS_LINE, ".ditto/prompts/claude.md": PROMPT });
  try {
    const out = await run(["repo", "apply"], stub.base, dir);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(stub.writes.length, 0, "the hooks alone change nothing on the endpoint");
    const bad = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": ORG_PROFILE + 'claude_hooks = { stop = { checks = ["unpushd"] } }\n', ".ditto/prompts/claude.md": PROMPT });
    const refused = await run(["repo", "apply"], stub.base, bad);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /claude_hooks\.stop\.checks: unknown check "unpushd"/);
  } finally {
    stub.close();
  }
});

test("a launch attaches the profile's Stop hook; --no-hooks and another endpoint leave it out", async () => {
  const stub = await startStub([
    { id: "ep-personal", slug: "alpha", model: "m", status: "active", providerOptions: {} },
    { id: "ep-org", slug: "ditto-dev", companyId: ORG.id, model: "m", status: "active", providerOptions: {} },
  ]);
  const dir = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/dev.toml": ORG_PROFILE + HOOKS_LINE, ".ditto/prompts/claude.md": PROMPT });
  const stopCommands = (stdout) => {
    const { args } = JSON.parse(stdout);
    const i = args.indexOf("--settings");
    if (i < 0) return [];
    return (JSON.parse(args[i + 1]).hooks?.Stop ?? []).map((g) => g.hooks[0].command);
  };
  try {
    const on = await run(["claude", "--dry-run"], stub.base, dir);
    assert.equal(on.status, 0, on.stderr);
    assert.deepEqual(JSON.parse(on.stdout).hooks, ["Stop (unpushed)"]);
    assert.match(on.stderr, /hooks=Stop \(unpushed\)/);
    const [command] = stopCommands(on.stdout);
    assert.match(command, /claude-stop-hook\.js' '[A-Za-z0-9_-]+'$/);
    const args = JSON.parse(Buffer.from(/'([A-Za-z0-9_-]+)'$/.exec(command)[1], "base64url").toString());
    assert.deepEqual(args, { root: await realpath(dir), checks: ["unpushed"], repos: [".", "workspaces/*/*"], source: path.join(".ditto", "endpoints", "dev.toml") });

    const off = await run(["claude", "--dry-run", "--no-hooks"], stub.base, dir);
    assert.equal(off.status, 0, off.stderr);
    assert.deepEqual([JSON.parse(off.stdout).hooks, stopCommands(off.stdout)], [[], []]);
    assert.match(off.stderr, /hooks=off \(--no-hooks\)/);

    const same = await run(["claude", "--dry-run", "--endpoint", "ditto-dev"], stub.base, dir);
    assert.equal(same.status, 0, same.stderr);
    assert.deepEqual(JSON.parse(same.stdout).hooks, ["Stop (unpushed)"], "naming the profile's endpoint keeps its hooks");

    const elsewhere = await startStub([{ id: "ep-other-org", slug: "ditto-dev", companyId: "dddddddd-dddd-dddd-dddd-dddddddddddd", model: "m", status: "active", providerOptions: {} }]);
    try {
      const sameSlug = await run(["claude", "--dry-run", "--endpoint", "ditto-dev"], elsewhere.base, dir);
      assert.equal(sameSlug.status, 0, sameSlug.stderr);
      assert.equal(JSON.parse(sameSlug.stdout).endpoint.id, "ep-other-org");
      assert.deepEqual(JSON.parse(sameSlug.stdout).hooks, [], "the same slug in another organization is not the profile's endpoint");
    } finally {
      elsewhere.close();
    }

    const flaky = await startStub([{ id: "ep-org", slug: "ditto-dev", companyId: ORG.id, model: "m", status: "active", providerOptions: {} }], () => {}, { companiesFailAfter: 1 });
    try {
      const unknown = await run(["claude", "--dry-run", "--endpoint", "ditto-dev"], flaky.base, dir);
      assert.equal(unknown.status, 0, unknown.stderr); // the catalog read (first call) succeeds; the ownership check (second) fails
      assert.deepEqual(JSON.parse(unknown.stdout).hooks, [], "ownership that cannot be confirmed attaches nothing");
      assert.match(unknown.stderr, /repository hooks skipped: .*companies unavailable/, "and says why");
    } finally {
      flaky.close();
    }

    const other = await run(["claude", "--dry-run", "--endpoint", "alpha"], stub.base, dir);
    assert.equal(other.status, 0, other.stderr);
    assert.deepEqual([JSON.parse(other.stdout).hooks, stopCommands(other.stdout)], [[], []], "another endpoint gets none of this repository's hooks");
  } finally {
    stub.close();
  }
});

test("repo apply persists upstream_pool with key_strategy, key_labels, concurrency, openrouter_provider, and is idempotent", async () => {
  const stub = await startStub();
  const REVIEW_PROFILE = `managed = true
name = "review"
slug = "ditto-review"
model = "z-ai/glm-5.3-flash"
[settings]
owner = "@omniaura"
billing_mode = "byok"
reasoning_effort = "low"
failover = { enabled = true, max_cost_usd = 0.25 }

[settings.upstream_pool]
enabled = true
key_strategy = "drain"
fallback_to_ditto = false

[[settings.upstream_pool.legs]]
provider = "danilabs-batch"
weight = 75
batch_wait_seconds = 240
concurrency = { initial = 16, ceiling = 32 }

[[settings.upstream_pool.legs]]
provider = "impala"
weight = 12
requests_per_minute = 300
key_labels = ["impala-primary", "impala-backup"]

[[settings.upstream_pool.legs]]
provider = "gm"
billing = "byok"
weight = 12

[[settings.upstream_pool.legs]]
provider = "openrouter"
billing = "byok"
weight = 1
overflow = true
openrouter_provider = { order = ["Fireworks", "Wafer", "DeepInfra"], allow_fallbacks = true }
`;
  const dir = await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/review.toml": REVIEW_PROFILE });
  try {
    const out = await run(["repo", "apply"], stub.base, dir);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(stub.writes.length, 1);
    const body = stub.writes[0].body;
    assert.equal(body.billingMode, "byok");
    assert.equal(body.providerOptions.reasoning_effort, "low");
    assert.deepEqual(body.upstreamPool, {
      enabled: true,
      keyStrategy: "drain",
      fallbackToDitto: false,
      legs: [
        { provider: "danilabs-batch", weight: 75, batchWaitSeconds: 240, concurrency: { initial: 16, ceiling: 32 } },
        { provider: "impala", weight: 12, requestsPerMinute: 300, keyLabels: ["impala-primary", "impala-backup"] },
        { provider: "gm", billing: "byok", weight: 12 },
        { provider: "openrouter", billing: "byok", weight: 1, overflow: true, openRouterProvider: { order: ["Fireworks", "Wafer", "DeepInfra"], allowFallbacks: true } },
      ],
    });
    const again = await run(["repo", "apply"], stub.base, dir);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(stub.writes.length, 1, "second apply must be a no-op");
  } finally {
    stub.close();
  }
});

test("repo apply rejects invalid upstream_pool definitions and secret literals inside legs", async () => {
  const stub = await startStub();
  try {
    const badStrategy = `managed = true\nname = "a"\n[settings.upstream_pool]\nenabled = true\nkey_strategy = "round_robin"\n[[settings.upstream_pool.legs]]\nprovider = "anthropic"\nweight = 100\n`;
    const r1 = await run(["repo", "apply"], stub.base, await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/a.toml": badStrategy }));
    assert.notEqual(r1.status, 0);
    assert.match(r1.stderr, /key_strategy/);

    const fallbackOnlyPool = `managed = true\nname = "b"\n[settings.upstream_pool]\nenabled = true\n[[settings.upstream_pool.legs]]\nprovider = "openrouter"\nweight = 1\nfallback_only = true\n`;
    const r2 = await run(["repo", "apply"], stub.base, await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/b.toml": fallbackOnlyPool }));
    assert.notEqual(r2.status, 0);
    assert.match(r2.stderr, /primary/);

    const secretLeak = `managed = true\nname = "c"\n[settings.upstream_pool]\nenabled = true\n[[settings.upstream_pool.legs]]\nprovider = "anthropic"\nweight = 100\napi_key = "sk-ant-literal"\n`;
    const r3 = await run(["repo", "apply"], stub.base, await repo({ ".ditto/config.toml": CONFIG, ".ditto/endpoints/c.toml": secretLeak }));
    assert.notEqual(r3.status, 0);
    assert.match(r3.stderr, /credential|secret:\/\//);

    assert.equal(stub.writes.length, 0);
  } finally {
    stub.close();
  }
});
