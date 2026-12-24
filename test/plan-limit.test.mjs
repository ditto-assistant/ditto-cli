import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parsePlanLimit } from "../dist/plan-limit.js";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const BILLING = "https://app.heyditto.ai/settings/usage";
const CLAIM = "https://app.heyditto.ai/agent/claim?t=abc";

// The error shapes the API and MCP tools answer with.
const FUNDS = {
  code: "resource_funds_exhausted",
  message: "available credits or spending budget are exhausted",
  action: "upgrade",
  status: 402,
  params: { resource: "credits", billingUrl: BILLING, agentInstructions: "Do not retry unchanged." },
};
const RESERVED = { code: "wallet_funds_reserved", message: "Some of your credits are held.", action: "wait", status: 409, retryAfterMs: 30000 };

test("parsePlanLimit covers every paid refusal and nothing that clears by itself", () => {
  for (const body of [
    FUNDS,
    { code: "saved_workflow_limit_reached", message: "m", action: "upgrade", status: 402 },
    { code: "resource_spend_limit_reached", message: "m", action: "update_settings", status: 402 },
    { code: "payment_required", message: "creating a company isn't included on your plan.", status: 402 },
    { code: "storage_limit_reached", message: "m", status: 403 },
    { error: { code: "resource_allowance_exhausted", message: "You're out of credits" }, status: 402, action: "update_settings" },
  ]) {
    assert.ok(parsePlanLimit(JSON.stringify(body), body.status), JSON.stringify(body));
    if (body.status === 402) assert.ok(parsePlanLimit(JSON.stringify(body)), `an MCP tool error carries its own status: ${JSON.stringify(body)}`);
  }
  assert.ok(parsePlanLimit("failed to plan job: billing authorization failed: insufficient Ditto token balance"));
  assert.ok(parsePlanLimit("Ask your organization owner to activate a Pro plan.\n", 402));
  assert.ok(parsePlanLimit('model "openai/gpt-6" requires a higher plan tier (Pro) or a matching BYOK provider key, or use "ditto/auto"'));

  assert.equal(parsePlanLimit(JSON.stringify(RESERVED)), undefined);
  assert.equal(parsePlanLimit(JSON.stringify({ ...RESERVED, status: 429 }), 429), undefined);
  assert.equal(parsePlanLimit(JSON.stringify({ error: { code: "x", message: "m" }, status: 402, action: "wait" })), undefined);
  assert.equal(parsePlanLimit(JSON.stringify({ code: "course_coach_limit_reached", message: "Ask your instructor.", action: "request_access" }), 402), undefined);
  assert.equal(parsePlanLimit(JSON.stringify({ code: "rate_limited", message: "slow down" }), 429), undefined);
  assert.equal(parsePlanLimit("memory not found"), undefined);
  assert.equal(parsePlanLimit("null", 500), undefined);
});

/** Runs the CLI against a stub that refuses every REST request and MCP tool call with `body`. */
async function refused(args, body, { savedLogin = false, isError = true } = {}) {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url !== "/mcp") {
        res.statusCode = body.status;
        return res.end(JSON.stringify(body));
      }
      const msg = raw ? JSON.parse(raw) : {};
      const reply = (result) => res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      if (msg.method === "initialize") return reply({ protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "0" } });
      if (msg.method === "tools/call") return reply({ content: [{ type: "text", text: JSON.stringify(body) }], isError });
      res.statusCode = 202;
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(path.join(os.tmpdir(), "heyditto-plan-limit-"));
  // An agent account made by `heyditto init` keeps the link its owner claims it with.
  writeFileSync(path.join(dir, "config.json"), JSON.stringify({ apiKey: "saved", agentMode: true, claimURL: CLAIM }));
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cliPath, ...args], {
        env: {
          ...process.env,
          DITTO_API_KEY: savedLogin ? "" : "env-key",
          DITTO_SESSION_ID: "",
          DITTO_CONFIG_DIR: dir,
          DITTO_API_BASE: `http://127.0.0.1:${server.address().port}`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const out = { stdout: "", stderr: "" };
      child.stdout.on("data", (c) => (out.stdout += c));
      child.stderr.on("data", (c) => (out.stderr += c));
      child.on("error", reject);
      child.on("close", (status) => resolve({ ...out, status }));
    });
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const once = (text, pattern) => assert.equal(text.match(pattern)?.length, 1, text);

test("a REST plan limit tells the agent once to stop and where the owner pays", async () => {
  const r = await refused(["endpoints", "list"], FUNDS, { savedLogin: true });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /HTTP 402 - available credits or spending budget are exhausted/);
  once(r.stderr, /Stop retrying/g);
  assert.ok(r.stderr.includes(`subscribe or upgrade at ${BILLING}`), r.stderr);
  assert.ok(r.stderr.includes(CLAIM), r.stderr);
});

test("a memory tool plan limit fails the command, and JSON output stays parseable", async () => {
  const text = await refused(["save", "note"], FUNDS);
  assert.equal(text.status, 1);
  assert.equal(text.stdout, "");
  once(text.stderr, /Stop retrying/g);
  // DITTO_API_KEY may be another account's, so the saved claim link is not offered.
  assert.ok(!text.stderr.includes(CLAIM), text.stderr);

  const json = await refused(["save", "note", "--output", "json"], FUNDS);
  assert.equal(json.status, 1);
  assert.equal(JSON.parse(json.stdout).code, "resource_funds_exhausted");
  once(json.stderr, /Stop retrying/g);
});

test("agent commands explain a plan limit, and held credits are not one", async () => {
  const limited = await refused(["agents", "list"], FUNDS);
  assert.equal(limited.status, 1);
  once(limited.stderr, /Stop retrying/g);
  const held = await refused(["agents", "list"], RESERVED);
  assert.equal(held.status, 1);
  assert.doesNotMatch(held.stderr, /Stop retrying/);
  assert.match(held.stderr, /wallet_funds_reserved/);
});

test("a turn that fails on billing after it was accepted gets the same advice", async () => {
  const failed = (code) => ({ message_id: "m-1", status: "failed", failure: { code, message: "You're out of credits." } });
  for (const output of ["text", "json"]) {
    const r = await refused(["agents", "send", "hi", "--output", output], failed("wallet_funds_exhausted"), { isError: false });
    assert.equal(r.status, 1);
    once(r.stderr, /Stop retrying/g);
    assert.ok(r.stderr.includes(`add credits at ${BILLING}`), r.stderr);
  }
  const allowance = await refused(["agents", "send", "hi"], failed("resource_allowance_exhausted"), { isError: false });
  once(allowance.stderr, /Stop retrying/g);
  const other = await refused(["agents", "send", "hi"], failed("provider_timeout"), { isError: false });
  assert.equal(other.status, 1);
  assert.doesNotMatch(other.stderr, /Stop retrying/);
});

test("a coding task whose cloud target is out of credits gets the advice, and other launch failures do not", async () => {
  const spawned = (error) => ({
    status: "partial",
    results: [
      { target: "mac", status: "started", threadId: "t-1" },
      { target: "cloud", machine: "Ditto Cloud", status: "failed", errorCode: "launch_failed", error },
    ],
  });
  const args = ["code", "spawn", "fix it", "--on", "mac", "--on", "cloud"];
  for (const output of ["text", "json"]) {
    const r = await refused([...args, "--output", output], spawned("failed to plan job: billing authorization failed: insufficient Ditto token balance"), { isError: false });
    assert.equal(r.status, 1, r.stderr);
    once(r.stderr, /Stop retrying/g);
  }
  const other = await refused(args, spawned("could not plan the Ditto Cloud job; try again"), { isError: false });
  assert.equal(other.status, 1);
  assert.doesNotMatch(other.stderr, /Stop retrying/);
});
