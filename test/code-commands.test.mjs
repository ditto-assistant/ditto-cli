import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Command, Option } from "commander";
import {
  buildFollowUpArgs,
  buildRunArgs,
  registerCodeCommands,
} from "../dist/code-commands.js";
import { registerTeleportCommands } from "../dist/teleport/commands.js";
import { isServerFrame } from "../dist/remote/protocol.js";

function makeProgram(calls) {
  const program = new Command();
  program.exitOverride();
  const addExamples = (c) => c;
  const outputOption = () => new Option("--output <format>", "output format").choices(["text", "json"]).default("text");
  const callRendered = async (name, args, output, render) => {
    calls.push({ name, args, output });
    if (name === "execute_agent_job" || name === "followup_agent_job") {
      render({
        kind: "job_approval_proposal",
        status: "awaiting_approval",
        jobId: "job-123",
        parentJobId: args.jobId,
        workspaceId: "ws-456",
        projectFolder: "aging-in-place-guide",
        requiresPublishApproval: Boolean(args.publish || args.deploy),
      });
    } else if (name === "get_thread_pull_requests") {
      render({
        threadId: args.thread_id,
        pullRequests: [
          {
            repository: "ditto-assistant/backend",
            number: 5650,
            state: "open",
            headSha: "abcdef1234567890",
            reviewStatus: "approved",
            ciStatus: "success",
            title: "GitHub PR tracking",
          },
        ],
      });
    } else if (name === "settle_code_thread" || name === "unsettle_code_thread") {
      render({
        threadId: args.thread_id,
        settled: name === "settle_code_thread",
        settledAt: name === "settle_code_thread" ? "2026-12-09T18:00:00Z" : null,
      });
    } else {
      render({});
    }
  };
  registerCodeCommands(program, addExamples, outputOption, callRendered);
  registerTeleportCommands(program, addExamples);
  return program;
}

test("code run and followup build expected MCP tool arguments", () => {
  const runArgs = buildRunArgs("Build a guide", {
    repo: ["https://github.com/ditto-assistant/backend"],
    harness: "pi",
    model: "claude-sonnet-4-6",
    billing: "ditto_tokens",
    space: "acme/eng",
  });
  assert.deepEqual(runArgs, {
    prompt: "Build a guide",
    repoUrl: "https://github.com/ditto-assistant/backend",
    harness: "pi",
    model: "claude-sonnet-4-6",
    billingMode: "ditto_tokens",
    space: "acme/eng",
  });

  const followArgs = buildFollowUpArgs("job-1", "Publish the guide", {
    repo: ["https://github.com/ditto-assistant/ditto-app"],
    publish: true,
    deploy: true,
    space: "acme/eng",
  });
  assert.deepEqual(followArgs, {
    jobId: "job-1",
    prompt: "Publish the guide",
    repoUrls: ["https://github.com/ditto-assistant/ditto-app"],
    publish: true,
    deploy: true,
    space: "acme/eng",
  });
});

test("heyditto code subcommands invoke the matching Ditto Code MCP tools", async () => {
  const calls = [];
  const program = makeProgram(calls);

  await program.parseAsync(["node", "heyditto", "code", "run", "Add", "unit", "tests", "--harness", "pi", "--json"]);
  await program.parseAsync(["node", "heyditto", "code", "followup", "job-1", "Publish", "now", "--publish", "--deploy"]);
  await program.parseAsync(["node", "heyditto", "code", "status", "job-1"]);
  await program.parseAsync(["node", "heyditto", "code", "events", "job-1", "--since", "10", "--limit", "25"]);
  await program.parseAsync(["node", "heyditto", "code", "files", "job-1", "--pattern", "*.go"]);
  await program.parseAsync(["node", "heyditto", "code", "read-file", "job-1", "README.md", "--offset", "5", "--limit", "40"]);
  await program.parseAsync(["node", "heyditto", "code", "artifacts", "job-1", "--type", "file"]);
  await program.parseAsync(["node", "heyditto", "code", "cancel", "job-1"]);
  await program.parseAsync(["node", "heyditto", "code", "settle", "thread-1"]);
  await program.parseAsync(["node", "heyditto", "code", "unsettle", "thread-1"]);
  await program.parseAsync(["node", "heyditto", "code", "prs", "thread-1", "--refresh"]);

  assert.deepEqual(
    calls.map((c) => c.name),
    [
      "execute_agent_job",
      "followup_agent_job",
      "get_agent_job_status",
      "get_agent_job_events",
      "list_agent_job_files",
      "read_agent_job_file",
      "list_agent_job_artifacts",
      "cancel_agent_job",
      "settle_code_thread",
      "unsettle_code_thread",
      "get_thread_pull_requests",
    ],
  );
  assert.equal(calls[0].output, "json");
  assert.equal(calls[1].args.publish, true);
  assert.equal(calls[1].args.deploy, true);
  assert.equal(calls[10].args.refresh, true);
});

test("heyditto teleport handoff, handoffs, handoff-status, and reconcile hit /api/v5/teleport/handoffs", async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      requests.push({
        method: req.method,
        url: req.url,
        body: bodyText ? JSON.parse(bodyText) : undefined,
      });
      res.setHeader("Content-Type", "application/json");
      if (req.method === "POST" && req.url === "/api/v5/teleport/handoffs") {
        res.end(JSON.stringify({
          handoff: {
            id: "ho-1",
            state: "completed",
            sourceKind: "cloud_job",
            sourceId: "job-1",
            targetKind: "cloud_local",
            targetHostId: "host-1",
            workspaceId: "ws-1",
            harness: "pi",
          },
        }));
        return;
      }
      if (req.method === "GET" && req.url.startsWith("/api/v5/teleport/handoffs?")) {
        res.end(JSON.stringify({ handoffs: [{ id: "ho-1", state: "completed", sourceKind: "cloud_job", sourceId: "job-1", targetKind: "cloud_local", harness: "pi" }] }));
        return;
      }
      if (req.method === "GET" && req.url === "/api/v5/teleport/handoffs/ho-1") {
        res.end(JSON.stringify({ id: "ho-1", state: "completed", sourceKind: "cloud_job", sourceId: "job-1", targetKind: "cloud_local", harness: "pi" }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/v5/teleport/handoffs/ho-1/reconcile") {
        res.end(JSON.stringify({ id: "ho-1", state: "completed", sourceKind: "cloud_job", sourceId: "job-1", targetKind: "cloud_local", harness: "pi" }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const prevBase = process.env.DITTO_API_BASE;
  const prevKey = process.env.DITTO_API_KEY;
  process.env.DITTO_API_BASE = `http://127.0.0.1:${addr.port}`;
  process.env.DITTO_API_KEY = "ditto_mcp_test_token";
  try {
    const program = makeProgram([]);
    await program.parseAsync([
      "node", "heyditto", "teleport", "handoff",
      "--job", "job-1",
      "--target", "cloud_local",
      "--host", "host-1",
      "--harness", "ditto-code",
      "--json",
    ]);
    await program.parseAsync(["node", "heyditto", "teleport", "handoffs", "--json"]);
    await program.parseAsync(["node", "heyditto", "teleport", "handoff-status", "ho-1", "--json"]);
    await program.parseAsync(["node", "heyditto", "teleport", "reconcile", "ho-1", "--json"]);

    assert.equal(requests.length, 4);
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].url, "/api/v5/teleport/handoffs");
    assert.equal(requests[0].body.sourceKind, "cloud_job");
    assert.equal(requests[0].body.targetKind, "cloud_local");
    assert.equal(requests[0].body.harness, "pi");
    assert.equal(requests[1].method, "GET");
    assert.equal(requests[2].url, "/api/v5/teleport/handoffs/ho-1");
    assert.equal(requests[3].url, "/api/v5/teleport/handoffs/ho-1/reconcile");
  } finally {
    if (prevBase === undefined) delete process.env.DITTO_API_BASE;
    else process.env.DITTO_API_BASE = prevBase;
    if (prevKey === undefined) delete process.env.DITTO_API_KEY;
    else process.env.DITTO_API_KEY = prevKey;
    server.close();
  }
});

test("hostbridge protocol accepts session.restore and session.handed_off frames", () => {
  assert.equal(isServerFrame({ type: "session.restore", handoffId: "h1", capsuleId: "c1", sessionId: "s1", generation: 2, cloudLocal: true }), true);
  assert.equal(isServerFrame({ type: "session.handed_off", handoffId: "h1", sessionId: "s1", targetKind: "cloud" }), true);
});
