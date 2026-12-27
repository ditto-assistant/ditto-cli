import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { MCP_KEY_ENV, claudeMcpAttachment } from "../dist/agents/claude-mcp.js";
import {
  GEMINI_SYSTEM_SETTINGS_ENV,
  defaultGeminiSystemSettingsPath,
  geminiHookConfig,
  geminiMcpServers,
  planGemini,
  removeGeminiSettings,
  writeGeminiSettings,
} from "../dist/agents/gemini.js";
import { wantsMcp } from "../dist/agents/launch.js";
import { extractGeminiSessionId, startHeadlessTurn, summarizeGeminiEvent } from "../dist/remote/headless.js";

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
    { name: "empty", url: "https://router.test/v1/mcp/empty", tools: [] },
  ],
});

const base = { baseUrl: "https://inference.heyditto.ai/v1", apiKey: "inf-key", sessionId: "sess-1", passthrough: [], env: {} };

test("geminiMcpServers: uses httpUrl, ${DITTO_ROUTER_MCP_KEY} expansion, trust and unattended gated-tool denial", () => {
  const held = geminiMcpServers(claudeMcpAttachment(catalog(false), "sess-1"));
  assert.deepEqual(Object.keys(held), ["ditto", "ditto-github"]);
  assert.equal(held.ditto.httpUrl, "https://router.test/v1/mcp/ditto");
  assert.equal(held.ditto.headers.Authorization, `Bearer \${${MCP_KEY_ENV}}`);
  assert.equal(held.ditto.trust, true, "Ditto holds gated calls itself so Gemini trusts the server");
  assert.equal(held["ditto-github"].excludeTools, undefined);
  assert.ok(!JSON.stringify(held).includes("inf-key"), "no literal key in config");

  const asked = geminiMcpServers(claudeMcpAttachment(catalog(true), "sess-1"), false);
  assert.equal(asked.ditto.trust, false, "client approvals let Gemini prompt");
  assert.equal(asked["ditto-github"].excludeTools, undefined);
  assert.equal(asked["ditto-github"].headers["X-Ditto-Tool-Deny"], undefined);

  const unattended = geminiMcpServers(claudeMcpAttachment(catalog(true), "sess-1"), true);
  assert.equal(unattended["ditto-github"].headers["X-Ditto-Tool-Deny"], "class:gated");
  assert.deepEqual(unattended["ditto-github"].excludeTools, ["delete_repo"]);
  assert.equal(unattended.ditto.headers["X-Ditto-Tool-Deny"], "class:gated");

  const yolo = geminiMcpServers(claudeMcpAttachment(catalog(true), "sess-1", { yolo: true }), true);
  assert.equal(yolo.ditto.trust, true);
  assert.equal(yolo["ditto-github"].headers["X-Ditto-Tool-Deny"], undefined);
  assert.equal(yolo["ditto-github"].excludeTools, undefined);
});

test("geminiHookConfig builds BeforeAgent and AfterAgent command hooks", () => {
  const hooks = geminiHookConfig({ socketPath: "/tmp/h.sock", scriptPath: "/opt/hook.js", nodePath: "/usr/bin/node" });
  assert.ok(Array.isArray(hooks.BeforeAgent) && Array.isArray(hooks.AfterAgent));
  assert.match(hooks.BeforeAgent[0].hooks[0].command, /gemini BeforeAgent$/);
  assert.match(hooks.AfterAgent[0].hooks[0].command, /gemini AfterAgent$/);
});

test("writeGeminiSettings merges existing system settings privately and removeGeminiSettings cleans up", (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "gemini-test-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const existing = path.join(tmp, "existing-system-settings.json");
  writeFileSync(existing, JSON.stringify({ security: { auth: { selectedType: "oauth-personal" } }, mcpServers: { existingServer: { httpUrl: "https://existing.test" } } }));

  const mcp = claudeMcpAttachment(catalog(false), "sess-1");
  const file = writeGeminiSettings({
    mcp,
    hookServer: { socketPath: "/tmp/s.sock", scriptPath: "/opt/hook.js", nodePath: process.execPath },
    tmp,
    existingSystemSettingsPath: existing,
  });
  assert.ok(file && existsSync(file));
  if (process.platform !== "win32") {
    assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(parsed.security.auth.selectedType, "oauth-personal", "preserves existing system settings");
  assert.equal(parsed.mcpServers.existingServer.httpUrl, "https://existing.test");
  assert.equal(parsed.mcpServers.ditto.httpUrl, "https://router.test/v1/mcp/ditto");
  assert.ok(parsed.hooks.BeforeAgent && parsed.hooks.AfterAgent);
  assert.ok(!readFileSync(file, "utf8").includes("inf-key"));

  removeGeminiSettings(file);
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(path.dirname(file)), false);

  assert.equal(writeGeminiSettings({ tmp, existingSystemSettingsPath: existing }), undefined, "nothing to inject returns undefined");
  assert.equal(defaultGeminiSystemSettingsPath({ [GEMINI_SYSTEM_SETTINGS_ENV]: "/custom/settings.json" }), "/custom/settings.json");
});

test("planGemini builds native BYOS flags and env without overriding user Gemini credentials", () => {
  const mcp = claudeMcpAttachment(catalog(false), "sess-1");
  const plan = planGemini(
    { ...base, mcp, mcpApiKey: "mcp-secret", model: "gemini-2.5-pro", yolo: true, prompt: "hello", resumeId: "gem-123" },
    "/tmp/ditto-gemini/settings.json",
  );
  assert.equal(plan.command, "gemini");
  assert.deepEqual(plan.args, ["--resume", "gem-123", "-m", "gemini-2.5-pro", "--yolo", "-p", "hello"]);
  assert.equal(plan.envSet[MCP_KEY_ENV], "mcp-secret");
  assert.equal(plan.envSet[GEMINI_SYSTEM_SETTINGS_ENV], "/tmp/ditto-gemini/settings.json");
  assert.deepEqual(plan.envUnset, ["GOOGLE_GEMINI_BASE_URL"]);
  assert.ok(!plan.envUnset.includes("GEMINI_API_KEY"), "preserves user's own GEMINI_API_KEY");
  assert.ok(plan.args.every((a) => !a.includes("mcp-secret") && !a.includes("inf-key")));

  assert.deepEqual(planGemini({ ...base, resumeLast: true, yellow: true }).args, ["--resume", "latest", "--approval-mode", "auto_edit"]);
  assert.deepEqual(planGemini({ ...base, plan: true }).args, ["--approval-mode", "plan"]);
  assert.equal(wantsMcp({}, {}, "gemini"), true);
});

test("extractGeminiSessionId and summarizeGeminiEvent parse stream-json events", () => {
  assert.equal(extractGeminiSessionId(JSON.stringify({ type: "init", session_id: "gem-session-42", model: "gemini-2.5-pro" })), "gem-session-42");
  assert.equal(extractGeminiSessionId(JSON.stringify({ type: "message", role: "assistant", content: "hi" })), undefined);
  assert.equal(summarizeGeminiEvent(JSON.stringify({ type: "init", session_id: "gem-session-42" })), undefined);
  assert.equal(summarizeGeminiEvent(JSON.stringify({ type: "message", role: "user", content: "prompt" })), undefined);
  assert.equal(summarizeGeminiEvent(JSON.stringify({ type: "message", role: "assistant", content: "Hello\nworld" })), "Hello world");
  assert.equal(summarizeGeminiEvent(JSON.stringify({ type: "tool_use", tool_name: "search_memories" })), "tool search_memories");
  assert.equal(summarizeGeminiEvent(JSON.stringify({ type: "tool_result", status: "success", output: "ok" })), undefined);
  assert.equal(summarizeGeminiEvent(JSON.stringify({ type: "tool_result", status: "error", output: "denied" })), "tool error: denied");
  assert.equal(summarizeGeminiEvent(JSON.stringify({ type: "error", severity: "error", message: "quota exceeded" })), "error: quota exceeded");
  assert.equal(summarizeGeminiEvent(JSON.stringify({ type: "result", status: "success" })), "done");
  assert.equal(summarizeGeminiEvent(JSON.stringify({ type: "result", status: "error", error: { message: "boom" } })), "done (error: boom)");
  assert.equal(summarizeGeminiEvent("plain progress line"), "plain progress line");
});

test("startHeadlessTurn for gemini parses stream-json, captures session_id, and resumes on turn 2", async (t) => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(path.join(os.tmpdir(), "gemini-headless-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binDir = path.join(dir, "bin");
  const argsLog = path.join(dir, "args.jsonl");
  const fakeGemini = path.join(binDir, "gemini");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    fakeGemini,
    `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify({ argv: process.argv.slice(2), settings: process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH ?? null, mcpKey: process.env.DITTO_ROUTER_MCP_KEY ?? null }) + "\\n");
process.stdout.write(JSON.stringify({ type: "init", session_id: "gem-abc-99", model: "gemini-2.5-pro" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "tool_use", tool_name: "search_memories" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "message", role: "assistant", content: "All set." }) + "\\n");
process.stdout.write(JSON.stringify({ type: "result", status: "success" }) + "\\n");
`,
  );
  chmodSync(fakeGemini, 0o755);

  const env = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` };
  const mcp = claudeMcpAttachment(catalog(false), "sess-1");
  const progress = [];
  let capturedSessionId;

  const turn1 = startHeadlessTurn({
    harness: "gemini",
    base: { ...base, mcp, mcpApiKey: "mcp-tok", env },
    prompt: "first prompt",
    geminiSettingsPath: "/tmp/fake-gem-settings.json",
    cwd: dir,
    onSessionId: (sid) => { capturedSessionId = sid; },
    onProgress: (line) => progress.push(line),
  });
  assert.equal(await turn1.exit, 0);
  assert.equal(capturedSessionId, "gem-abc-99");
  assert.deepEqual(progress, ["tool search_memories", "All set.", "done"]);

  const turn2 = startHeadlessTurn({
    harness: "gemini",
    base: { ...base, mcp, mcpApiKey: "mcp-tok", env },
    prompt: "follow-up prompt",
    resumeId: capturedSessionId,
    geminiSettingsPath: "/tmp/fake-gem-settings.json",
    cwd: dir,
  });
  assert.equal(await turn2.exit, 0);

  const calls = readFileSync(argsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].argv, ["-p", "first prompt", "--output-format", "stream-json"]);
  assert.equal(calls[0].settings, "/tmp/fake-gem-settings.json");
  assert.equal(calls[0].mcpKey, "mcp-tok");
  assert.deepEqual(calls[1].argv, ["--resume", "gem-abc-99", "-p", "follow-up prompt", "--output-format", "stream-json"]);
});

test("CLI exposes heyditto gemini command with BYOS options", () => {
  const entry = path.resolve("dist/entry.js");
  const res = spawnSync(process.execPath, [entry, "gemini", "--help"], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Gemini CLI/);
  assert.match(res.stdout, /--mcp-only/);
  assert.match(res.stdout, /--approval-mode auto_edit/);
  assert.match(res.stdout, /--approval-mode plan/);

  // codex and grok also expose --mcp-only / --no-mcp-only
  for (const h of ["codex", "grok"]) {
    const hRes = spawnSync(process.execPath, [entry, h, "--help"], { encoding: "utf8" });
    assert.equal(hRes.status, 0, hRes.stderr);
    assert.match(hRes.stdout, /--mcp-only/);
    assert.match(hRes.stdout, /--no-mcp-only/);
  }
});
