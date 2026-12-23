import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { MCP_KEY_ENV, TOOL_SURFACE_HEADER, claudeMcpAttachment } from "../dist/agents/claude-mcp.js";
import { ensureGrokHome, grokMcpConfig, grokModelConfig, planGrok } from "../dist/agents/grok.js";
import { wantsMcp } from "../dist/agents/launch.js";

const catalog = (clientApprovals) => ({
  endpoint: "ditto-dev",
  approvalMode: "park",
  clientApprovals,
  servers: [
    { name: "ditto", url: "https://router.test/v1/mcp/ditto", tools: [{ name: "search_memories", tier: "read", approval: false }] },
    {
      name: "github",
      url: "https://router.test/v1/mcp/github",
      tools: [
        { name: "list_issues", tier: "read", approval: false },
        { name: "delete_repo", tier: "gated", approval: true },
      ],
    },
  ],
});

const base = { baseUrl: "https://inference.heyditto.ai/v1", apiKey: "inf-key", sessionId: "sess-1", passthrough: [], env: {} };

test("grokMcpConfig: one [mcp_servers] table per server, the key only as a variable name, Ditto's gate not doubled", () => {
  const toml = grokMcpConfig(claudeMcpAttachment(catalog(false), "sess-1"));
  assert.match(toml, /\[mcp_servers\."ditto-github"\]\nurl = "https:\/\/router\.test\/v1\/mcp\/github"\nbearer_token_env_var = "DITTO_ROUTER_MCP_KEY"\nenabled = true\nheaders = \{ "X-Ditto-Session-Id" = "sess-1", "X-Heyditto-Client" = "heyditto-cli\/\d+\.\d+\.\d+[^"]*" \}/);
  assert.match(toml, /\[permission\]\nallow = \["MCPTool\(ditto__\*\)","MCPTool\(ditto-github__\*\)"\]$/);
  assert.ok(!toml.includes("ask ="), "Ditto holds gated calls, so grok asks about nothing");
});

test("grokMcpConfig: client approvals ask for exactly the gated tools, and --yolo asks for nothing", () => {
  assert.match(grokMcpConfig(claudeMcpAttachment(catalog(true), "s")), /\nask = \["MCPTool\(ditto-github__delete_repo\)"\]$/);
  assert.ok(!grokMcpConfig(claudeMcpAttachment(catalog(true), "s", { yolo: true })).includes("ask ="));
});

test("grokMcpConfig: an unattended run (always-approve) denies the gated tools instead of asking", () => {
  const mcp = claudeMcpAttachment(catalog(true), "s");
  const toml = grokMcpConfig(mcp, true);
  assert.match(toml, /\ndeny = \["MCPTool\(ditto-github__delete_repo\)"\]$/);
  assert.ok(!toml.includes("ask ="));
  assert.ok(!grokMcpConfig(claudeMcpAttachment(catalog(true), "s", { yolo: true }), true).includes("deny ="), "--yolo chose to run them");
});

test("ensureGrokHome denies gated tools for a -p launch", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "grok-mcp-"));
  const home = await ensureGrokHome(dir, "s", { ...base, prompt: "hi", mcp: claudeMcpAttachment(catalog(true), "s") });
  assert.match(readFileSync(path.join(home, "config.toml"), "utf8"), /\ndeny = \["MCPTool\(ditto-github__delete_repo\)"\]/);
  assert.ok(planGrok({ ...base, prompt: "hi" }, home).args.includes("--always-approve"), "the reason: -p runs always-approve");
});

test("grokMcpConfig: under client approvals a tool nobody listed is not covered by an allow", () => {
  const toml = grokMcpConfig(claudeMcpAttachment(catalog(true), "s"));
  assert.match(toml, /\nallow = \["MCPTool\(ditto__search_memories\)","MCPTool\(ditto-github__list_issues\)"\]\n/);
  assert.ok(!toml.includes("__*)"), "no server-wide allow");
  assert.ok(!toml.includes("X-Ditto-Tool-Deny"), "an attended run asks; nothing to refuse");
  const unattended = grokMcpConfig(claudeMcpAttachment(catalog(true), "s"), true);
  assert.match(unattended, /"X-Ditto-Tool-Deny" = "class:gated"/, "--always-approve would run an unlisted gated tool, so Ditto refuses it");
  for (const [clientApprovals, opts] of [[false, {}], [true, { yolo: true }]]) {
    const wide = grokMcpConfig(claudeMcpAttachment(catalog(clientApprovals), "s", opts), true);
    assert.ok(wide.includes("MCPTool(ditto__*)") && !wide.includes("X-Ditto-Tool-Deny"), "Ditto holds gated calls, or --yolo runs them: server-wide allow");
  }
});

test("grokModelConfig tells the router the tools are attached only when they are", () => {
  const mcp = claudeMcpAttachment(catalog(false), "s");
  assert.ok(grokModelConfig({ ...base, mcp }).includes(`extra_headers = { "${TOOL_SURFACE_HEADER}" = "mcp" }`));
  assert.ok(!grokModelConfig(base).includes(TOOL_SURFACE_HEADER));
});

test("planGrok sets the env_key the model config names, so inference carries the endpoint key", () => {
  const plan = planGrok(base, "/tmp/grok-home");
  assert.match(grokModelConfig(base), /env_key = "DITTO_INFERENCE_API_KEY"/);
  assert.equal(plan.envSet.DITTO_INFERENCE_API_KEY, "inf-key");
});

test("planGrok passes the MCP key by env, never argv", () => {
  const mcp = claudeMcpAttachment(catalog(false), "s");
  const plan = planGrok({ ...base, mcp, mcpApiKey: "mcp-key" }, "/tmp/grok-home");
  assert.equal(plan.envSet[MCP_KEY_ENV], "mcp-key");
  assert.ok(plan.args.every((a) => !a.includes("mcp-key")));
  assert.equal(planGrok(base, "/tmp/grok-home").envSet[MCP_KEY_ENV], undefined);
});

test("ensureGrokHome writes the servers at launch, and a hook refresh keeps them and the model", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "grok-mcp-"));
  const mcp = claudeMcpAttachment(catalog(false), "s");
  const home = await ensureGrokHome(dir, "sess-1", { ...base, model: "grok-9", mcp });
  const written = readFileSync(path.join(home, "config.toml"), "utf8");
  assert.ok(written.includes('[mcp_servers."ditto"]') && written.includes('model = "grok-9"'));
  assert.ok(!written.includes("inf-key"), "no key on disk");
  const hookScript = path.join(dir, "hook.mjs");
  writeFileSync(hookScript, "");
  await ensureGrokHome(dir, "sess-1", undefined, { socketPath: "/tmp/s.sock", scriptPath: hookScript, nodePath: process.execPath });
  assert.equal(readFileSync(path.join(home, "config.toml"), "utf8"), written, "a hook refresh does not rewrite config.toml");
  assert.ok(readFileSync(path.join(home, "hooks", "ditto.json"), "utf8").includes("/tmp/s.sock"));
});

test("wantsMcp: grok follows --mcp, then grok_tool_surface, then native MCP", () => {
  assert.equal(wantsMcp({}, {}, "grok"), true);
  assert.equal(wantsMcp({}, { providerOptions: { grok_tool_surface: "router" } }, "grok"), false);
  assert.equal(wantsMcp({ mcp: false }, {}, "grok"), false);
});

test("ensureGrokHome & planGrok: --mcp-only (native BYOS) links user auth, omits Ditto model override, and preserves user XAI_API_KEY", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "grok-mcp-native-"));
  const fakeUserHome = path.join(dir, "user-home");
  mkdirSync(path.join(fakeUserHome, ".grok"), { recursive: true });
  const authSrc = path.join(fakeUserHome, ".grok", "auth.json");
  writeFileSync(authSrc, JSON.stringify({ token: "native-user-token" }));

  const mcp = claudeMcpAttachment(catalog(false), "sess-native");
  const grokHome = await ensureGrokHome(
    path.join(dir, "cfg"),
    "sess-native",
    { ...base, sessionId: "sess-native", mcp, mcpOnly: true },
    undefined,
    fakeUserHome,
  );
  const configToml = readFileSync(path.join(grokHome, "config.toml"), "utf8");
  assert.ok(configToml.includes('[mcp_servers."ditto"]'), "Ditto MCP server is configured");
  assert.ok(!configToml.includes("[model]"), "native mode must not override Grok's [model] provider");
  assert.ok(!configToml.includes("inference.heyditto.ai"), "native mode must not point Grok at Ditto Router");
  const linkedAuth = path.join(grokHome, "auth.json");
  assert.ok(lstatSync(linkedAuth).isSymbolicLink(), "user's ~/.grok/auth.json is symlinked into GROK_HOME");
  assert.equal(readlinkSync(linkedAuth), authSrc);

  const plan = planGrok({ ...base, sessionId: "sess-native", mcp, mcpApiKey: "mcp-key", mcpOnly: true, model: "grok-4" }, grokHome);
  assert.equal(plan.envSet.GROK_HOME, grokHome);
  assert.equal(plan.envSet[MCP_KEY_ENV], "mcp-key");
  assert.equal(plan.envSet.GROK_MODELS_BASE_URL, undefined);
  assert.equal(plan.envSet.GROK_XAI_API_BASE_URL, undefined);
  assert.equal(plan.envSet.XAI_API_KEY, undefined);
  assert.equal(plan.envSet.DITTO_INFERENCE_API_KEY, undefined);
  assert.ok(plan.envUnset.includes("GROK_MODELS_BASE_URL"));
  assert.ok(plan.envUnset.includes("GROK_XAI_API_BASE_URL"));
  assert.ok(plan.envUnset.includes("DITTO_INFERENCE_API_KEY"));
  assert.ok(!plan.envUnset.includes("XAI_API_KEY"), "user's own XAI_API_KEY must not be scrubbed");
  assert.ok(plan.args.includes("-m") && plan.args.includes("grok-4"));

  // Switching the same session back to Router mode removes the native auth symlink.
  await ensureGrokHome(path.join(dir, "cfg"), "sess-native", { ...base, sessionId: "sess-native", mcp, mcpOnly: false }, undefined, fakeUserHome);
  assert.equal(existsSync(linkedAuth), false, "switching back to router mode removes auth.json symlink");
  assert.ok(readFileSync(path.join(grokHome, "config.toml"), "utf8").includes("DITTO_INFERENCE_API_KEY"));
});
