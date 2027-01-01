import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// `heyditto agents` is a thin wrapper over the MCP agent-chat tools. It used
// to call REST /api/v5/chat-agents, which lists every connected-chat DM: one
// account's 200-row page was all Slack/Telegram DMs and showed no agent at
// all, while MCP list_agents already returned only the Ditto agents.
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function run(args, base, dir) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { env: {
      ...process.env, DITTO_API_BASE: base, DITTO_API_KEY: "ditto_mcp_test",
      DITTO_CONFIG_DIR: dir, DITTO_CLI_AUTO_UPDATE: "0",
    }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", b => stdout += b);
    child.stderr.on("data", b => stderr += b);
    child.on("close", code => resolve({ code, stdout, stderr }));
  });
}

const replies = {
  list_agents: (args) => ({ agents: [
    { id: "main", name: "Main Agent", main_thread_id: "main", status: "active", thread_count: 3 },
    { id: "agent-triage", name: "Feedback Triage", main_thread_id: "agent-triage", status: "active", thread_count: 1 },
  ], ...(args.space ? { space: args.space } : {}) }),
  list_agent_threads: () => ({ agent: "agent-triage", threads: [{ id: "agent-triage", title: "Feedback Triage", kind: "main", url: "https://app.heyditto.ai/chat/agent-triage" }] }),
  get_agent_thread: (args) => ({ thread_id: args.thread ?? "main", url: "https://app.heyditto.ai/chat/agent-triage", next_cursor: "older-page", exchanges: [{ pair_id: "pair-1", written_by: "A teammate", message: "Which issue?", answer: "ditto-app#2137\u001b[2J has the most reporters." }, { pair_id: "pair-0", message: "Show it", answer: "", note: "Answered with a card." }], failed_messages: [{ message_id: "failed-1", timestamp: "2026-06-20T12:00:00Z", message: "Retry this request", failure: { code: "temporarily_unavailable", message: "The agent could not answer." } }] }),
  send_message_to_agent: (args) => args.message === "fail"
    ? { message_id: "m-2", status: "failed", failure: { code: "insufficient_credits", message: "Add credits to keep chatting.", ref: "ref-1" }, out_of_balance: { message: "Add credits to continue.", billingUrl: "https://app.heyditto.ai/settings/billing", pricingUrl: "https://heyditto.ai/pricing" } }
    : args.output_schema && args.message === "prose"
      ? { message_id: "m-3", status: "completed", answer: "I could not check.", structured_error: "the answer holds no JSON object" }
    : args.output_schema
      ? { message_id: "m-4", status: "completed", answer: "```json\n{\"n\":1}\n```", structured: { n: 1, note: "a\u009b2J\u202eb" } }
    : args.wait_seconds === 0
      ? { message_id: "m-1", status: "pending", url: "https://app.heyditto.ai/chat/agent-triage" }
      : { message_id: "m-1", status: "completed", answer: "ditto-app#2137 has the most reporters." },
  update_agent: (args) => args.agent === "main"
    ? null
    : { id: args.agent, name: "Scratch", status: args.archived ? "archived" : "active",
        note: args.agent === "agent-old" ? "It was already archived; nothing changed." : "Archived: it no longer appears in list_agents." },
  get_agent_message: (args) => args.message_id === "gone" ? null : args.message_id === "empty" ? { message_id: "empty", status: "completed" } : ({ message_id: "m-1", status: "completed", answer: "ditto-app#2137 has the most reporters." }),
};

test("agents commands call the MCP agent-chat tools", async () => {
  const calls = [];
  const rest = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", b => body += b);
    req.on("end", () => {
      if (!req.url.startsWith("/mcp")) { rest.push(req.url); res.writeHead(404).end(); return; }
      if (req.method !== "POST") { res.writeHead(405).end(); return; } // session close
      const msg = JSON.parse(body);
      res.setHeader("content-type", "application/json");
      if (msg.method === "initialize") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {
          protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1" },
        }}));
      } else if (msg.method === "tools/call") {
        calls.push(msg.params);
        const reply = replies[msg.params.name]?.(msg.params.arguments ?? {});
        const result = reply
          ? { content: [{ type: "text", text: JSON.stringify(reply) }] }
          : { isError: true, content: [{ type: "text", text: `no message ${msg.params.arguments?.message_id ?? ""} sent by you` }] };
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      } else { res.writeHead(202).end(); }
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = mkdtempSync(path.join(os.tmpdir(), "ditto-agents-mcp-"));
  const last = () => calls.at(-1);
  try {
    let r = await run(["agents"], base, dir);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(last().name, "list_agents");
    assert.deepEqual(last().arguments, {});
    assert.match(r.stdout, /^ID\s+NAME\s+THREADS\s+LAST ACTIVITY/m);
    assert.match(r.stdout, /agent-triage\s+Feedback Triage\s+1/);

    r = await run(["agents", "--space", "omniaura/feedback-triager", "--output", "json"], base, dir);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(last().arguments, { space: "omniaura/feedback-triager" });
    assert.equal(JSON.parse(r.stdout).space, "omniaura/feedback-triager");

    r = await run(["agents", "threads", "agent-triage", "--space", "omniaura/feedback-triager"], base, dir);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(last().name, "list_agent_threads");
    assert.deepEqual(last().arguments, { agent: "agent-triage", space: "omniaura/feedback-triager" });
    assert.match(r.stdout, /^ID\s+TITLE\s+KIND\s+LAST ACTIVITY\s+URL/m);

    r = await run(["agents", "read", "thread-1", "--agent", "agent-triage", "--space", "omniaura/feedback-triager", "--limit", "5", "--cursor", "previous"], base, dir);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(last().name, "get_agent_thread");
    assert.deepEqual(last().arguments, { thread: "thread-1", agent: "agent-triage", space: "omniaura/feedback-triager", limit: 5, cursor: "previous" });
    assert.match(r.stdout, /Which issue\?\n\nditto-app#2137\[2J has the most reporters\./);
    assert.match(r.stdout, /Show it\n\nAnswered with a card\./);
    assert.match(r.stdout, /Written by: A teammate/);
    assert.match(r.stdout, /Failed message failed-1.*The agent could not answer/s);
    assert.match(r.stdout, /Retry this request/);
    assert.match(r.stdout, /Older exchanges: --cursor older-page/);

    r = await run(["agents", "send", "--space", "omniaura/feedback-triager", "--agent", "agent-triage", "--wait", "90", "which", "issue?"], base, dir);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(last().name, "send_message_to_agent");
    assert.deepEqual(last().arguments, { space: "omniaura/feedback-triager", agent: "agent-triage", wait_seconds: 90, message: "which issue?" });
    assert.equal(r.stdout.trim(), "ditto-app#2137 has the most reporters.");

    r = await run(["agents", "send", "--wait", "0", "hi"], base, dir);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /pending: message m-1/);
    assert.match(r.stdout, /heyditto agents message m-1 --wait 90/);

    // --output-schema takes a file or inline JSON, prints only the JSON, and
    // fails when the answer did not fit, keeping its words off stdout.
    const schema = { type: "object", properties: { n: { type: "integer" } } };
    const schemaFile = path.join(dir, "count.schema.json");
    writeFileSync(schemaFile, JSON.stringify(schema));
    for (const value of [schemaFile, JSON.stringify(schema)]) {
      r = await run(["agents", "send", "--output-schema", value, "count"], base, dir);
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(last().arguments, { message: "count", output_schema: schema });
      assert.deepEqual(JSON.parse(r.stdout), { n: 1, note: "a\u009b2J\u202eb" });
      assert.doesNotMatch(r.stdout, /[\u0080-\u009f\u202a-\u202e]/, "control characters are escaped for the terminal");
    }
    r = await run(["agents", "send", "--output-schema", schemaFile, "prose"], base, dir);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /holds no JSON object\n\nI could not check\./);
    const sent = calls.length;
    for (const bad of ["{not json", path.join(dir, "missing.json")]) {
      r = await run(["agents", "send", "--output-schema", bad, "count"], base, dir);
      assert.notEqual(r.code, 0);
    }
    assert.equal(calls.length, sent, "a bad schema sent nothing");

    r = await run(["agents", "message", "m-1", "--wait", "30"], base, dir);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(last().name, "get_agent_message");
    assert.deepEqual(last().arguments, { message_id: "m-1", wait_seconds: 30 });
    assert.equal(r.stdout.trim(), "ditto-app#2137 has the most reporters.");

    r = await run(["agents", "send", "fail"], base, dir);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Add credits to keep chatting\. \(ref ref-1\)/);
    assert.match(r.stderr, /Add credits to continue\./);
    assert.match(r.stderr, /Billing: https:\/\/app\.heyditto\.ai\/settings\/billing/);
    // A failed turn fails scripts reading JSON too.
    r = await run(["agents", "send", "--output", "json", "fail"], base, dir);
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(r.stdout).status, "failed");

    r = await run(["agents", "send", "--client-message-id", "k-1", "--wait", "0", "hi"], base, dir);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(last().arguments.client_message_id, "k-1");

    // A completed turn that returned no answer is not a success.
    r = await run(["agents", "message", "empty"], base, dir);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /completed but returned no answer/);

    // Out-of-range waits are refused before anything is called.
    for (const wait of ["-100", "91", "1.5", "1e2", ""]) {
      const before = calls.length;
      r = await run(["agents", "send", "--wait", wait, "hi"], base, dir);
      assert.notEqual(r.code, 0, `--wait ${wait}`);
      assert.match(r.stderr, /--wait must be a whole number of seconds from 0 to 90/);
      assert.equal(calls.length, before, `--wait ${wait} called a tool`);
    }

    // A tool error exits 1 with the tool's own message.
    r = await run(["agents", "message", "gone"], base, dir);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /error: no message gone sent by you/);

    // archive/restore call update_agent once per agent and keep going past a refusal.
    let before = calls.length;
    r = await run(["agents", "archive", "agent-scratch", "main", "agent-old"], base, dir);
    assert.equal(r.code, 1, "a refused agent fails the command");
    assert.deepEqual(calls.slice(before).map(c => [c.name, c.arguments]), [
      ["update_agent", { agent: "agent-scratch", archived: true }],
      ["update_agent", { agent: "main", archived: true }],
      ["update_agent", { agent: "agent-old", archived: true }],
    ]);
    assert.match(r.stdout, /^archived\tagent-scratch\tScratch$/m);
    assert.match(r.stdout, /^unchanged\tagent-old\tScratch$/m);
    assert.match(r.stdout, /2 of 3 archived, 1 failed/);
    assert.match(r.stderr, /error: main: /);

    r = await run(["agents", "archive", "--space", "omniaura/feedback-triager", "--output", "json", "agent-scratch"], base, dir);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(last().arguments, { space: "omniaura/feedback-triager", agent: "agent-scratch", archived: true });
    assert.deepEqual(JSON.parse(r.stdout), [{ agent: "agent-scratch", ok: true, name: "Scratch", status: "archived", note: "Archived: it no longer appears in list_agents." }]);

    r = await run(["agents", "restore", "agent-scratch"], base, dir);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(last(), { name: "update_agent", arguments: { agent: "agent-scratch", archived: false } });
    assert.match(r.stdout, /^restored\tagent-scratch\tScratch$/m);

    before = calls.length;
    r = await run(["agents", "archive"], base, dir);
    assert.notEqual(r.code, 0);
    assert.equal(calls.length, before, "archive with no agent called a tool");

    assert.deepEqual(rest, [], "agents must not call REST endpoints");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("agents move resolves spaces and agents and calls POST /api/v5/chat-agents/{id}/move", async () => {
  const mcpCalls = [];
  const restCalls = [];
  const spaces = [
    { alias: "main", kgId: "user_memories_u1", kind: "main", isMain: true, canRead: true, canWrite: true },
    { alias: "omniaura/ditto/subnet", kgId: "app_subnet_kg", kind: "company", isMain: false, canRead: true, canWrite: true },
    { alias: "omniaura/ops", kgId: "app_ops_kg", kind: "company", isMain: false, canRead: true, canWrite: true },
  ];
  const personalAgents = [
    { id: "main", name: "Main Agent", status: "active" },
    { id: "1787925927699", name: "subnet", status: "active" },
  ];
  const subnetSpaceAgents = [
    { id: "main", name: "Main Agent", status: "active" },
    { id: "1787925927699", name: "subnet", status: "active" },
  ];

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (b) => (body += b));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url.startsWith("/api/v5/chat-agents/")) {
        const parsed = body ? JSON.parse(body) : {};
        restCalls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: parsed });
        const agentId = decodeURIComponent(req.url.split("?")[0].split("/")[4]);
        res.end(JSON.stringify({
          agent: { id: agentId, name: "subnet", kgId: parsed.targetKg ?? "", status: "active" },
          moved: { threads: 3, pairs: 12, artifacts: 1, jobs: 2, subjectsMoved: 4, subjectsCloned: 1, endpoints: 0, keys: 1, agents: 1 },
        }));
        return;
      }
      if (!req.url.startsWith("/mcp")) {
        res.writeHead(404).end("{}");
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      const msg = JSON.parse(body);
      if (msg.method === "initialize") {
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: msg.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "stub", version: "1" },
          },
        }));
      } else if (msg.method === "tools/call") {
        mcpCalls.push(structuredClone(msg.params));
        const { name, arguments: args = {} } = msg.params;
        let payload;
        if (name === "list_spaces") payload = { spaces };
        else if (name === "list_agents") payload = { agents: args.space === "omniaura/ditto/subnet" ? subnetSpaceAgents : personalAgents };
        else payload = { error: `unexpected tool ${name}` };
        const result = payload.error
          ? { isError: true, content: [{ type: "text", text: payload.error }] }
          : { content: [{ type: "text", text: JSON.stringify(payload) }] };
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      } else {
        res.writeHead(202).end();
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = mkdtempSync(path.join(os.tmpdir(), "ditto-agents-move-"));
  try {
    // 1. Personal -> company space by agent name (no ?kg= query param)
    let r = await run(["agents", "move", "subnet", "--to", "omniaura/ditto/subnet"], base, dir);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(restCalls.at(-1), {
      method: "POST",
      url: "/api/v5/chat-agents/1787925927699/move",
      auth: "Bearer ditto_mcp_test",
      body: { targetKg: "app_subnet_kg" },
    });
    assert.match(r.stdout, /Moved agent subnet \(1787925927699\) to omniaura\/ditto\/subnet \(app_subnet_kg\)\./);
    assert.match(r.stdout, /3 thread\(s\), 12 memory pair\(s\), 1 file\(s\), 2 job\(s\), 4 memory subject\(s\), 1 memory subject\(s\) cloned, 1 key\(s\), 1 agent\(s\)/);

    // 2. Company space -> personal main (includes ?kg=srcKg, targetKg="")
    r = await run(["agents", "move", "1787925927699", "--space", "omniaura/ditto/subnet", "--to", "main", "--output", "json"], base, dir);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(restCalls.at(-1), {
      method: "POST",
      url: "/api/v5/chat-agents/1787925927699/move?kg=app_subnet_kg",
      auth: "Bearer ditto_mcp_test",
      body: { targetKg: "" },
    });
    assert.equal(JSON.parse(r.stdout).agent.id, "1787925927699");

    // 3. Company space -> another company space caches list_spaces to one MCP call
    const mcpBefore = mcpCalls.length;
    r = await run(["agents", "move", "subnet", "--space", "omniaura/ditto/subnet", "--to", "omniaura/ops"], base, dir);
    assert.equal(r.code, 0, r.stderr);
    const listSpacesCount = mcpCalls.slice(mcpBefore).filter((c) => c.name === "list_spaces").length;
    assert.equal(listSpacesCount, 1, "should reuse list_spaces response across --space and --to");
    assert.deepEqual(restCalls.at(-1), {
      method: "POST",
      url: "/api/v5/chat-agents/1787925927699/move?kg=app_subnet_kg",
      auth: "Bearer ditto_mcp_test",
      body: { targetKg: "app_ops_kg" },
    });

    // 4. Main Agent refused before any network call
    const restBefore = restCalls.length;
    r = await run(["agents", "move", "main", "--to", "omniaura/ditto/subnet"], base, dir);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Main Agent cannot be moved/);
    assert.equal(restCalls.length, restBefore);

    // 5. Same-space move refused before REST call
    r = await run(["agents", "move", "subnet", "--to", "main"], base, dir);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /already in your personal space/);
    assert.equal(restCalls.length, restBefore);

    r = await run(["agents", "move", "subnet", "--space", "omniaura/ditto/subnet", "--to", "omniaura/ditto/subnet"], base, dir);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /already in space "omniaura\/ditto\/subnet"/);
    assert.equal(restCalls.length, restBefore);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
