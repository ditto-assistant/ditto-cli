import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { Command, Option } from "commander";
import {
  buildFollowUpArgs,
  buildResumeArgs,
  buildRunArgs,
  buildSpawnArgs,
  printCodingTaskResults,
  printJobProposal,
  printJobStatus,
  registerCodeCommands,
} from "../dist/code-commands.js";
import { cmdTeleport, cmdTeleportHandoff, cmdTeleportHandoffs, registerTeleportCommands } from "../dist/teleport/commands.js";
import { locatePi } from "../dist/teleport/harness.js";
import { HostClient } from "../dist/remote/host.js";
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

  const multiRepoRunArgs = buildRunArgs("Build across two repos", {
    repo: [
      "https://github.com/ditto-assistant/backend",
      "https://github.com/ditto-assistant/ditto-app",
    ],
  });
  assert.deepEqual(multiRepoRunArgs, {
    prompt: "Build across two repos",
    repoUrls: [
      "https://github.com/ditto-assistant/backend",
      "https://github.com/ditto-assistant/ditto-app",
    ],
  });

  assert.deepEqual(buildResumeArgs(" job-1 ", " Continue from checkpoint "), {
    jobId: "job-1",
    prompt: "Continue from checkpoint",
  });
  assert.deepEqual(buildResumeArgs("job-1", "  "), { jobId: "job-1" });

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
  await program.parseAsync(["node", "heyditto", "code", "resume", "job-1", "Continue", "from", "checkpoint"]);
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
      "resume_agent_job",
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
  assert.deepEqual(calls[2].args, { jobId: "job-1", prompt: "Continue from checkpoint" });
  assert.deepEqual(calls[3].args, { job_id: "job-1" });
  assert.equal(calls[11].args.refresh, true);
});

test("code resume refuses --space instead of ignoring it", async () => {
  const calls = [];
  const program = makeProgram(calls);
  const resume = program.commands.find((c) => c.name() === "code").commands.find((c) => c.name() === "resume");
  resume.exitOverride().configureOutput({ writeErr: () => {} });
  await assert.rejects(program.parseAsync(["node", "heyditto", "code", "resume", "job-1", "--space", "acme/eng"]), /unknown option '--space'/);
  assert.deepEqual(calls, []);
});

test("heyditto code machines, spawn and tasks call the coding task MCP tools", async () => {
  const calls = [];
  const program = makeProgram(calls);
  await program.parseAsync(["node", "heyditto", "code", "machines", "--json"]);
  await program.parseAsync([
    "node", "heyditto", "code", "spawn", "Fix", "the", "test",
    "--on", "mac-mini,cloud", "--on", "studio", "--harness", "codex", "--worktree", "--repo", "https://github.com/o/r",
  ]);
  await program.parseAsync(["node", "heyditto", "code", "spawn", "Go", "--on", "mac-mini", "--worktree", "fix/x", "--endpoint", "local-subscriptions", "--inference", "native"]);
  await program.parseAsync(["node", "heyditto", "code", "tasks", "--online"]);
  assert.deepEqual(calls.map((c) => c.name), ["list_coding_machines", "start_coding_task", "start_coding_task", "list_coding_tasks"]);
  assert.equal(calls[0].output, "json");
  assert.deepEqual(calls[1].args, {
    targets: ["mac-mini", "cloud", "studio"],
    prompt: "Fix the test",
    harness: "codex",
    worktree: "true",
    repo_url: "https://github.com/o/r",
  });
  assert.equal(calls[2].args.worktree, "fix/x");
  assert.equal(calls[2].args.endpoint, "local-subscriptions");
  assert.equal(calls[2].args.inference, "native");
  assert.deepEqual(calls[3].args, { online_only: true });
  assert.throws(() => buildSpawnArgs("x", {}), /--on is required/);
});

test("printCodingTaskResults exits non-zero when a target failed", () => {
  const writes = [];
  const orig = process.stdout.write;
  process.stdout.write = (chunk) => { writes.push(String(chunk)); return true; };
  try {
    const ok = printCodingTaskResults({ results: [{ target: "mac-mini", status: "started", threadId: "t1", harness: "codex", project: "p" }, { target: "cloud", status: "awaiting_approval" }] });
    const bad = printCodingTaskResults({ results: [{ target: "old", status: "failed", error: "This computer is offline." }] });
    const pending = printCodingTaskResults({ results: [{ target: "slow", status: "starting" }] });
    assert.equal(pending, 0);
    assert.equal(ok, 0);
    assert.equal(bad, 1);
  } finally {
    process.stdout.write = orig;
  }
  assert.match(writes.join(""), /started  mac-mini  codex in p  thread t1/);
  assert.match(writes.join(""), /failed   old  This computer is offline\./);
  assert.match(writes.join(""), /starting slow  not confirmed yet/);
});

test("printJobProposal renders generic approval requirement and reason without approvalUrl", () => {
  const chunks = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    printJobProposal({
      jobId: "job-77",
      status: "awaiting_approval",
      requiresApproval: true,
      approvalReason: "agent_followup",
    });
  } finally {
    process.stdout.write = origWrite;
  }
  const output = chunks.join("");
  assert.ok(output.includes("Approval:") && output.includes("required (agent_followup)"), output);

  // When both requiresPublishApproval and requiresApproval are set, both lines print.
  const bothChunks = [];
  process.stdout.write = (chunk) => {
    bothChunks.push(String(chunk));
    return true;
  };
  try {
    printJobProposal({
      jobId: "job-78",
      status: "awaiting_approval",
      requiresPublishApproval: true,
      requiresApproval: true,
      approvalReason: "publish_or_deploy",
    });
  } finally {
    process.stdout.write = origWrite;
  }
  const bothOut = bothChunks.join("");
  assert.ok(bothOut.includes("publish/deploy requires explicit approval"), bothOut);
  assert.ok(bothOut.includes("required (publish_or_deploy)"), bothOut);
});

test("printJobStatus surfaces checkpoint and archive details", async () => {
  const chunks = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    printJobStatus({
      jobId: "job-1",
      status: "failed",
      sessionId: "code-session",
      parentJobId: "parent-1",
      hasCheckpoint: true,
      canResume: true,
      checkpointSavedAt: "2026-12-11T10:00:00Z",
      workspaceArchiveUrl: "https://api.heyditto.ai/workspace.zip",
      error: { message: "Your credits ran out.", code: "resource_funds_exhausted" },
    });
  } finally {
    process.stdout.write = origWrite;
  }
  const output = chunks.join("");
  assert.match(output, /Checkpoint:\s+saved at 2026-12-11T10:00:00Z/);
  assert.match(output, /Resumable:\s+yes/);
  assert.match(output, /Archive:\s+https:\/\/api\.heyditto\.ai\/workspace\.zip/);
  assert.match(output, /Error:\s+Your credits ran out\. \(resource_funds_exhausted\)/);
});

test("locatePi finds nested session directory inside $HOME and rejects transcripts outside $HOME", async () => {
  const inside = mkdtempSync(path.join(os.homedir(), ".ditto-pi-test-"));
  const outside = mkdtempSync(path.join(os.tmpdir(), "ditto-pi-outside-"));
  try {
    const insideDir = path.join(inside, ".ditto-task", "pi-sessions", "pi-sess-99");
    mkdirSync(insideDir, { recursive: true });
    writeFileSync(path.join(insideDir, "transcript.jsonl"), "{\"role\":\"user\"}\n");
    const found = await locatePi("pi-sess-99", inside);
    assert.ok(found);
    assert.equal(found.kind, "pi");
    assert.equal(found.files.length, 1);

    const outsideDir = path.join(outside, ".ditto-task", "pi-sessions", "pi-outside-1");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(outsideDir, "transcript.jsonl"), "{\"role\":\"user\"}\n");
    // Only test outside-$HOME error when os.tmpdir() is actually outside $HOME.
    const rel = path.relative(os.homedir(), outsideDir);
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      await assert.rejects(() => locatePi("pi-outside-1", outside), /outside \$HOME/);
    }
  } finally {
    rmSync(inside, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("teleport handoff rejects conflicting sources, missing --host, and invalid --limit", async () => {
  await assert.rejects(
    () => cmdTeleportHandoff({ job: "j1", thread: "t1", target: "cloud" }),
    /pass only one source/,
  );
  await assert.rejects(
    () => cmdTeleportHandoff({ job: "j1", target: "host" }),
    /--host <hostId> is required for --target host/,
  );
  await assert.rejects(
    () => cmdTeleportHandoff({ thread: "t1", target: "cloud_local", host: "   " }),
    /--host <hostId> is required for --target cloud_local/,
  );
  await assert.rejects(
    () => cmdTeleport(undefined, { cloudLocal: true }),
    /--host <hostId> is required with --cloud-local/,
  );
  await assert.rejects(
    () => cmdTeleport(undefined, { cloud: true, cloudLocal: true, host: "host-1" }),
    /--cloud and --cloud-local are mutually exclusive/,
  );
  for (const bad of ["abc", "0", "-5", "1.5"]) {
    await assert.rejects(
      () => cmdTeleportHandoffs({ limit: bad }),
      /--limit must be a positive integer/,
    );
  }
});

test("HostClient sends session.restore.failed when no onRestore handler is registered", () => {
  const sent = [];
  const client = new HostClient({
    apiBase: "http://127.0.0.1:1",
    token: "tok",
    host: { id: "h1", name: "mac", platform: "darwin", version: "1.0.0" },
    handlers: {
      onTurn() {},
      onInterrupt() {},
      onCheckpoint() {},
    },
  });
  client.send = (frame) => sent.push(frame);
  client.dispatch({
    type: "session.restore",
    handoffId: "ho-9",
    capsuleId: "cap-9",
    sessionId: "sess-9",
    generation: 2,
  });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    type: "session.restore.failed",
    handoffId: "ho-9",
    sessionId: "sess-9",
    error: "host cannot restore sessions",
  });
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
