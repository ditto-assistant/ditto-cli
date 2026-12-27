import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const LEGACY_ARGS = ["kg", "kgs", "kg_scope"];

function run(args, base, dir) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: {
        ...process.env,
        DITTO_API_BASE: base,
        DITTO_API_KEY: "ditto_mcp_test",
        DITTO_CONFIG_DIR: dir,
        DITTO_CLI_AUTO_UPDATE: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b) => (stdout += b));
    child.stderr.on("data", (b) => (stderr += b));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function startMcpStub(responder) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (b) => (body += b));
    req.on("end", () => {
      if (!req.url.startsWith("/mcp")) {
        res.writeHead(404).end();
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      const msg = JSON.parse(body);
      res.setHeader("content-type", "application/json");
      if (msg.method === "initialize") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: msg.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "stub", version: "1" },
            },
          }),
        );
      } else if (msg.method === "tools/call") {
        calls.push(structuredClone(msg.params));
        const reply = responder ? responder(msg.params.name, msg.params.arguments ?? {}) : { ok: true };
        const result =
          reply && reply.__error
            ? { isError: true, content: [{ type: "text", text: reply.__error }] }
            : { content: [{ type: "text", text: JSON.stringify(reply) }] };
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      } else {
        res.writeHead(202).end();
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        base: `http://127.0.0.1:${server.address().port}`,
        calls,
        close: () => {
          server.closeAllConnections();
          return new Promise((r) => server.close(r));
        },
      });
    });
  });
}

test("memory commands support metadata, content-file, routing, visibility, and min-similarity", async () => {
  const stub = await startMcpStub();
  const dir = mkdtempSync(path.join(os.tmpdir(), "ditto-parity-mem-"));
  const contentFile = path.join(dir, "note.md");
  const metaFile = path.join(dir, "meta.json");
  writeFileSync(contentFile, "# Spec\nUse structured metadata.\n");
  writeFileSync(metaFile, JSON.stringify({ kind: "spec", priority: 1 }));

  try {
    let r = await run(
      [
        "save",
        "--content-file",
        contentFile,
        "--metadata-file",
        metaFile,
        "--routing",
        "manual",
        "--topic",
        "parity",
        "--related",
        "mem-1",
        "--related",
        "mem-2",
        "--space",
        "omniaura/ditto",
        "--output",
        "json",
      ],
      stub.base,
      dir,
    );
    assert.equal(r.code, 0, r.stderr);
    assert.equal(stub.calls.at(-1).name, "save_memory");
    assert.deepEqual(stub.calls.at(-1).arguments, {
      content: "# Spec\nUse structured metadata.\n",
      source: "cli",
      routing: "manual",
      topic: "parity",
      metadata: { kind: "spec", priority: 1 },
      relatedMemories: ["mem-1", "mem-2"],
      space: "omniaura/ditto",
    });

    r = await run(
      ["update", "mem-1", "--metadata", "{}", "--space", "omniaura/ditto", "--output", "json"],
      stub.base,
      dir,
    );
    assert.equal(r.code, 0, r.stderr);
    assert.equal(stub.calls.at(-1).name, "update_memory");
    assert.deepEqual(stub.calls.at(-1).arguments, {
      memoryId: "mem-1",
      metadata: {},
      space: "omniaura/ditto",
    });

    r = await run(
      [
        "publish",
        "mem-1",
        "--visibility",
        "shared",
        "--shared-with",
        "alice",
        "--shared-with",
        "bob",
        "--output",
        "json",
      ],
      stub.base,
      dir,
    );
    assert.equal(r.code, 0, r.stderr);
    assert.equal(stub.calls.at(-1).name, "publish_memory");
    assert.deepEqual(stub.calls.at(-1).arguments, {
      memoryId: "mem-1",
      visibility: "shared",
      sharedWith: ["alice", "bob"],
    });

    r = await run(["publish", "mem-1", "--shared-with", "alice", "--output", "json"], stub.base, dir);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(stub.calls.at(-1).name, "publish_memory");
    assert.deepEqual(stub.calls.at(-1).arguments, {
      memoryId: "mem-1",
      visibility: "shared",
      sharedWith: ["alice"],
    });

    r = await run(["search", "parity", "--min-similarity", "0.72", "--output", "json"], stub.base, dir);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(stub.calls.at(-1).name, "search_memories");
    assert.deepEqual(stub.calls.at(-1).arguments, {
      queries: ["parity"],
      minSimilarity: 0.72,
    });

    // Offline validation errors must fail without calling MCP.
    const invalidCases = [
      [["save"], /provide memory content or --content-file/],
      [["save", "inline", "--content-file", contentFile], /not both/],
      [["save", "hi", "--metadata", "[]"], /must be a JSON object/],
      [["save", "hi", "--metadata", "{}", "--metadata-file", metaFile], /not both/],
      [["update", "mem-1", "--metadata", "123"], /must be a JSON object/],
      [["publish", "mem-1", "--visibility", "public", "--shared-with", "alice"], /requires --visibility shared/],
      [["search", "hi", "--min-similarity", "1.5"], /between 0 and 1/],
    ];
    for (const [args, pattern] of invalidCases) {
      const before = stub.calls.length;
      const res = await run(args, stub.base, dir);
      assert.notEqual(res.code, 0, args.join(" "));
      assert.match(res.stderr, pattern, args.join(" "));
      assert.equal(stub.calls.length, before, `${args.join(" ")} should not call MCP`);
    }
  } finally {
    await stub.close();
  }
});

test("spaces management, membership, and space MCP sharing commands call canonical tools", async () => {
  const stub = await startMcpStub();
  const dir = mkdtempSync(path.join(os.tmpdir(), "ditto-parity-spaces-"));
  const cases = [
    [
      ["spaces", "update", "acme/cases", "--name", "Client Cases", "--slug", "client-cases", "--description", "Active"],
      "update_space",
      { space: "acme/cases", name: "Client Cases", slug: "client-cases", description: "Active" },
    ],
    [["spaces", "update", "acme/cases", "--archived"], "update_space", { space: "acme/cases", archived: true }],
    [["spaces", "update", "acme/cases", "--unarchived"], "update_space", { space: "acme/cases", archived: false }],
    [["spaces", "archive", "acme/cases"], "set_space_archived", { space: "acme/cases", archived: true }],
    [["spaces", "restore", "space-1"], "set_space_archived", { space: "space-1", archived: false }],
    [
      ["spaces", "members", "acme/cases", "--limit", "25", "--cursor", "c-1"],
      "list_space_members",
      { space: "acme/cases", limit: 25, cursor: "c-1" },
    ],
    [
      ["spaces", "member-add", "acme/cases", "--username", "@alex", "--role", "editor"],
      "manage_space_member",
      { space: "acme/cases", action: "add", username: "@alex", role: "editor" },
    ],
    [
      ["spaces", "member-add", "acme/cases", "--email", "alex@acme.com"],
      "manage_space_member",
      { space: "acme/cases", action: "add", email: "alex@acme.com" },
    ],
    [
      ["spaces", "member-role", "acme/cases", "--user-uid", "u-1", "--role", "student"],
      "manage_space_member",
      { space: "acme/cases", action: "set_role", user_uid: "u-1", role: "student" },
    ],
    [
      ["spaces", "member-remove", "acme/cases", "--user-uid", "u-1", "--confirm"],
      "manage_space_member",
      { space: "acme/cases", action: "remove", user_uid: "u-1" },
    ],
    [["spaces", "mcp-list"], "list_space_mcp_servers", {}],
    [["spaces", "mcp-list", "acme/cases"], "list_space_mcp_servers", { space: "acme/cases" }],
    [
      ["spaces", "mcp-share", "acme/cases", "linear-mcp"],
      "share_mcp_server_with_space",
      { space: "acme/cases", server: "linear-mcp" },
    ],
    [
      ["spaces", "mcp-unshare", "acme/cases", "linear-mcp", "--confirm"],
      "unshare_mcp_server_from_space",
      { space: "acme/cases", server: "linear-mcp" },
    ],
  ];

  try {
    for (const [args, tool, wantArgs] of cases) {
      const before = stub.calls.length;
      const r = await run([...args, "--output", "json"], stub.base, dir);
      assert.equal(r.code, 0, `${args.join(" ")}: ${r.stderr}`);
      assert.equal(stub.calls.length, before + 1);
      const call = stub.calls.at(-1);
      assert.equal(call.name, tool, args.join(" "));
      assert.deepEqual(call.arguments, wantArgs, args.join(" "));
      for (const legacy of LEGACY_ARGS) assert.ok(!(legacy in call.arguments));
    }

    const invalidCases = [
      [["spaces", "update", "acme/cases"], /provide at least one/],
      [["spaces", "update", "acme/cases", "--archived", "--unarchived"], /not both/],
      [["spaces", "member-add", "acme/cases"], /pass exactly one/],
      [["spaces", "member-add", "acme/cases", "--email", "a@b.com", "--username", "a"], /pass exactly one/],
      [["spaces", "member-remove", "acme/cases", "--user-uid", "u-1"], /required option '--confirm'/],
      [["spaces", "mcp-unshare", "acme/cases", "linear"], /required option '--confirm'/],
      [["spaces", "members", "acme/cases", "--limit", "500"], /between 1 and 200/],
    ];
    for (const [args, pattern] of invalidCases) {
      const before = stub.calls.length;
      const r = await run(args, stub.base, dir);
      assert.notEqual(r.code, 0, args.join(" "));
      assert.match(r.stderr, pattern, args.join(" "));
      assert.equal(stub.calls.length, before);
    }
  } finally {
    await stub.close();
  }
});

test("agents lifecycle, tool configuration, and skill commands call canonical tools", async () => {
  const stub = await startMcpStub();
  const dir = mkdtempSync(path.join(os.tmpdir(), "ditto-parity-agents-"));
  const instrFile = path.join(dir, "instructions.md");
  const noteFile = path.join(dir, "note.md");
  const skillFile = path.join(dir, "SKILL.md");
  writeFileSync(instrFile, "Always verify tests before replying.");
  writeFileSync(noteFile, "Prefer concise bullet lists.");
  writeFileSync(skillFile, "---\nname: release-check\ndescription: Verify release\n---\nCheck CI first.\n");

  const cases = [
    [["agents", "get"], "get_agent", {}],
    [
      ["agents", "show", "agent-1", "--space", "acme/eng"],
      "get_agent",
      { agent: "agent-1", space: "acme/eng" },
    ],
    [
      [
        "agents",
        "create",
        "Release",
        "Bot",
        "--model",
        "claude-sonnet-5-5",
        "--description",
        "Ships releases",
        "--instructions-file",
        instrFile,
        "--space",
        "acme/eng",
      ],
      "create_agent",
      {
        name: "Release Bot",
        model: "claude-sonnet-5-5",
        description: "Ships releases",
        instructions: "Always verify tests before replying.",
        space: "acme/eng",
      },
    ],
    [
      ["agents", "update", "agent-1", "--name", "Lead Bot", "--pin", "--model", "claude-opus-5-5"],
      "update_agent",
      { agent: "agent-1", name: "Lead Bot", pinned: true, model: "claude-opus-5-5" },
    ],
    [
      ["agents", "tools", "--query", "gmail", "--group", "composio", "--limit", "20", "--space", "acme/eng"],
      "list_agent_tools",
      { query: "gmail", group: "composio", limit: 20, space: "acme/eng" },
    ],
    [
      [
        "agents",
        "configure",
        "agent-1",
        "--tools-mode",
        "set",
        "--tools",
        "search_memories,notify_me",
        "--tools",
        "search_web",
        "--no-include-core",
        "--add-note-file",
        noteFile,
        "--remove-note-id",
        "42",
        "--model",
        "claude-sonnet-5-5",
      ],
      "configure_agent",
      {
        agent: "agent-1",
        tools_mode: "set",
        tools: ["search_memories", "notify_me", "search_web"],
        include_core: false,
        add_note: "Prefer concise bullet lists.",
        remove_note_id: 42,
        model: "claude-sonnet-5-5",
      },
    ],
    [
      ["agents", "configure", "agent-1", "--tools-mode", "allow_all"],
      "configure_agent",
      { agent: "agent-1", tools_mode: "allow_all" },
    ],
    [
      ["agents", "skills", "agent-1", "--name", "release-check", "--space", "acme/eng"],
      "list_agent_skills",
      { agent: "agent-1", name: "release-check", space: "acme/eng" },
    ],
    [
      ["agents", "skill-save", "agent-1", "--file", skillFile, "--required-apps", "github,slack", "--revision", "3"],
      "save_agent_skill",
      {
        agent: "agent-1",
        skill_md: "---\nname: release-check\ndescription: Verify release\n---\nCheck CI first.\n",
        required_apps: ["github", "slack"],
        revision: 3,
      },
    ],
    [
      [
        "agents",
        "skill-save",
        "agent-1",
        "--name",
        "triage",
        "--description",
        "Triage bugs",
        "--markdown",
        "Step 1: check logs",
      ],
      "save_agent_skill",
      {
        agent: "agent-1",
        name: "triage",
        description: "Triage bugs",
        markdown: "Step 1: check logs",
      },
    ],
  ];

  try {
    for (const [args, tool, wantArgs] of cases) {
      const before = stub.calls.length;
      const r = await run([...args, "--output", "json"], stub.base, dir);
      assert.equal(r.code, 0, `${args.join(" ")}: ${r.stderr}`);
      assert.equal(stub.calls.length, before + 1);
      assert.equal(stub.calls.at(-1).name, tool, args.join(" "));
      assert.deepEqual(stub.calls.at(-1).arguments, wantArgs, args.join(" "));
    }

    const invalidCases = [
      [["agents", "update", "agent-1"], /provide at least one/],
      [["agents", "update", "agent-1", "--pin", "--unpin"], /not both/],
      [["agents", "configure", "agent-1"], /provide at least one/],
      [["agents", "configure", "agent-1", "--tools", "search_web"], /requires --tools-mode/],
      [["agents", "configure", "agent-1", "--tools-mode", "enable"], /requires --tools/],
      [["agents", "configure", "agent-1", "--tools-mode", "allow_all", "--tools", "search_web"], /cannot be combined/],
      [["agents", "configure", "agent-1", "--tools-mode", "enable", "--tools", "search_web", "--no-include-core"], /requires --tools-mode set/],
      [["agents", "skill-save", "agent-1"], /provide --file, --markdown, or --markdown-file/],
      [["agents", "skill-save", "agent-1", "--markdown", "body"], /--name is required/],
      [["agents", "skill-save", "agent-1", "--file", skillFile, "--markdown", "body"], /cannot be combined/],
    ];
    for (const [args, pattern] of invalidCases) {
      const before = stub.calls.length;
      const r = await run(args, stub.base, dir);
      assert.notEqual(r.code, 0, args.join(" "));
      assert.match(r.stderr, pattern, args.join(" "));
      assert.equal(stub.calls.length, before);
    }
  } finally {
    await stub.close();
  }
});

test("workflow lifecycle, authoring, model catalog, and code quota commands call canonical tools", async () => {
  const stub = await startMcpStub((name) => {
    if (name === "get_ditto_code_quota") {
      return {
        concurrency: { canLaunchNow: true, inUse: 1, limit: 4, available: 3 },
        queue: { count: 0 },
        spend: { windowDays: 7, computeMillicents: 12000, llmMillicents: 3000, jobCount: 5 },
        billing: { dittoTokenBalance: 500, dittoTokensAvailable: true },
      };
    }
    return { ok: true };
  });
  const dir = mkdtempSync(path.join(os.tmpdir(), "ditto-parity-wf-"));
  const wfId = "11111111-2222-3333-4444-555555555555";

  try {
    const cases = [
      [["workflows", "archive", "Weekly digest"], "set_workflow_archived", { name: "Weekly digest", archived: true }],
      [["workflows", "restore", wfId, "--space", "acme/eng"], "set_workflow_archived", { workflow_id: wfId, archived: false, space: "acme/eng" }],
      [["workflows", "delete", wfId, "--confirm"], "delete_workflow", { workflow_id: wfId }],
      [
        [
          "workflows",
          "create",
          "Summarize",
          "PRs",
          "every",
          "Monday",
          "--model",
          "claude-sonnet-5-5",
          "--schedule-json",
          '{"runMode":"cron","cronExpr":"0 9 * * 1","timezone":"UTC"}',
          "--allow-unattended",
          "search_memories,notify_me",
          "--duplicate-confirmed",
          "--space",
          "acme/eng",
        ],
        "create_workflow",
        {
          request: "Summarize PRs every Monday",
          model: "claude-sonnet-5-5",
          schedule: { runMode: "cron", cronExpr: "0 9 * * 1", timezone: "UTC" },
          allow_unattended_tools: ["search_memories", "notify_me"],
          duplicate_confirmed: true,
          space: "acme/eng",
        },
      ],
      [
        [
          "workflows",
          "update",
          "Weekly digest",
          "--new-name",
          "Monday digest",
          "--change",
          "Also include open blockers",
          "--model",
          "claude-opus-5-5",
        ],
        "update_workflow",
        {
          name: "Weekly digest",
          new_name: "Monday digest",
          change: "Also include open blockers",
          model: "claude-opus-5-5",
        },
      ],
      [
        ["workflows", "models", "claude", "--provider", "anthropic", "--all", "--limit", "10"],
        "search_models",
        { query: "claude", provider: "anthropic", tools_only: false, limit: 10 },
      ],
    ];

    for (const [args, tool, wantArgs] of cases) {
      const before = stub.calls.length;
      const r = await run([...args, "--output", "json"], stub.base, dir);
      assert.equal(r.code, 0, `${args.join(" ")}: ${r.stderr}`);
      assert.equal(stub.calls.length, before + 1);
      assert.equal(stub.calls.at(-1).name, tool, args.join(" "));
      assert.deepEqual(stub.calls.at(-1).arguments, wantArgs, args.join(" "));
    }

    // code quota text and JSON rendering
    let r = await run(["code", "quota"], stub.base, dir);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(stub.calls.at(-1).name, "get_ditto_code_quota");
    assert.deepEqual(stub.calls.at(-1).arguments, {});
    assert.match(r.stdout, /Concurrency:\s+1\/4 in use, 3 free \[ready\]/);
    assert.match(r.stdout, /Queue:\s+0 waiting/);
    assert.match(r.stdout, /Tokens:\s+500/);
    assert.match(r.stdout, /Spend \(7d\):\s+\$0\.1500 across 5 job\(s\)/);

    r = await run(["code", "quota", "--json"], stub.base, dir);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).concurrency.available, 3);

    // Offline validation errors
    const invalidCases = [
      [["workflows", "delete", wfId], /required option '--confirm'/],
      [["workflows", "create"], /provide a plain-language request or --build-id/],
      [["workflows", "create", "--build-id", "   "], /--build-id must not be empty/],
      [["workflows", "update", wfId], /provide at least one/],
      [["workflows", "update", wfId, "--build-id", ""], /--build-id must not be empty/],
      [["workflows", "update", wfId, "--build-id", "   "], /--build-id must not be empty/],
      [["workflows", "update", wfId, "--new-name", "   "], /--new-name must not be empty/],
      [["workflows", "update", wfId, "--change", "   "], /--change must not be empty/],
      [["workflows", "models", "--limit", "99"], /between 1 and 50/],
    ];
    for (const [args, pattern] of invalidCases) {
      const before = stub.calls.length;
      const res = await run(args, stub.base, dir);
      assert.notEqual(res.code, 0, args.join(" "));
      assert.match(res.stderr, pattern, args.join(" "));
      assert.equal(stub.calls.length, before);
    }
  } finally {
    await stub.close();
  }
});
