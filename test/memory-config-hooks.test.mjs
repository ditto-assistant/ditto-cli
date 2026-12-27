import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import { mkdtemp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const bin = path.join(root, "dist/entry.js");

const { loadDittoConfig, DittoConfigError, digest } = await import(path.join(root, "dist/dittoconfig/load.js"));
const { repoMemoryConfig } = await import(path.join(root, "dist/dittoconfig/memory.js"));
const { runMemoryHook, applyBeforeSaveResult, applyBeforeSearchResult } = await import(
  path.join(root, "dist/dittoconfig/memory-hooks.js")
);
const { generateMemoryHookTypes } = await import(path.join(root, "dist/dittoconfig/memory-types.js"));

async function makeRepo(files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ditto-mem-"));
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, body);
  }
  return dir;
}

function runCli(args, { cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function startMockMcpServer() {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk.toString("utf8");
    const msg = raw ? JSON.parse(raw) : {};
    const respond = (result) => {
      const body = JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, result });
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "test-session" });
      res.end(body);
    };
    if (msg.method === "initialize") {
      return respond({
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-ditto", version: "1.0.0" },
      });
    }
    if (msg.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }
    if (msg.method === "tools/call") {
      const { name, arguments: args } = msg.params;
      calls.push({ name, args });
      if (name === "save_memory") {
        return respond({
          content: [{ type: "text", text: JSON.stringify({ id: "mem-123", saved: true, space: args.space ?? "main" }) }],
        });
      }
      if (name === "update_memory") {
        return respond({
          content: [{ type: "text", text: JSON.stringify({ id: args.id, updated: true, space: args.space ?? "main" }) }],
        });
      }
      if (name === "search_memories") {
        return respond({
          content: [{ type: "text", text: JSON.stringify({ memories: [{ id: "mem-123", summary: "hit", space: args.space ?? "main" }] }) }],
        });
      }
      if (name === "notify_me") {
        return respond({ content: [{ type: "text", text: JSON.stringify({ notified: true }) }] });
      }
      return respond({ content: [{ type: "text", text: JSON.stringify({ ok: true, tool: name }) }] });
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    close: () => new Promise((r) => server.close(r)),
  };
}

test("[memory] parses, merges repo < local, validates hooks, and leaves teleport digest unchanged", async () => {
  const plain = await loadDittoConfig(
    await makeRepo({
      ".ditto/config.toml": `version = 1\n[repository]\nname = "demo"\n`,
    }),
  );

  const dir = await makeRepo({
    ".ditto/config.toml": `version = 1
[repository]
name = "demo"

[memory]
default_space = "omniaura/ditto"
default_source = "t3-agent"
default_source_context = "heyditto-stack"
default_limit = 10

[memory.metadata]
repo = "heyditto-stack"
team = "engineering"

[memory.hooks]
before_save = "hooks/before-save.ts"
timeout_ms = 5000
`,
    ".ditto/local.toml": `[memory]
default_limit = 15

[memory.metadata]
owner = "peyton"
`,
    ".ditto/.gitignore": "local.toml\n",
    ".ditto/hooks/before-save.ts": `export default function beforeSave(input: { content: string }) {
  return { content: input.content.trim() };
}
`,
  });

  const eff = await loadDittoConfig(dir);
  assert.equal(digest(eff), digest(plain), "[memory] must not alter teleport digest");
  assert.equal(eff.memory?.defaultSpace, "omniaura/ditto");
  assert.equal(eff.memory?.defaultSource, "t3-agent");
  assert.equal(eff.memory?.defaultSourceContext, "heyditto-stack");
  assert.equal(eff.memory?.defaultLimit, 15, "local.toml overrides repo default_limit");
  assert.deepEqual(eff.memory?.metadata, { repo: "heyditto-stack", team: "engineering", owner: "peyton" });
  assert.equal(eff.memory?.hooks?.beforeSave, "hooks/before-save.ts");
  assert.equal(eff.memory?.hooks?.timeoutMs, 5000);
});

test("[memory] rejects unknown keys, secret literals, symlink escape, and bad TS hooks", async () => {
  await assert.rejects(
    loadDittoConfig(await makeRepo({ ".ditto/config.toml": "version = 1\n[memory]\nbogus = 1\n" })),
    (e) => e instanceof DittoConfigError && e.field === "memory.bogus",
  );
  await assert.rejects(
    loadDittoConfig(
      await makeRepo({
        ".ditto/config.toml": 'version = 1\n[memory.metadata]\napi_key = "sk-live-secret"\n',
      }),
    ),
    (e) => e instanceof DittoConfigError && e.field === "memory.metadata.api_key",
  );
  await assert.rejects(
    loadDittoConfig(
      await makeRepo({
        ".ditto/config.toml": 'version = 1\n[memory.hooks]\nbefore_save = "../escape.ts"\n',
        "escape.ts": "export default () => {};\n",
      }),
    ),
    (e) => e instanceof DittoConfigError && e.field === "memory.hooks.before_save",
  );

  // Symlink escape inside .ditto/hooks/
  const outside = await mkdtemp(path.join(os.tmpdir(), "ditto-outside-"));
  const outsideFile = path.join(outside, "evil.ts");
  await writeFile(outsideFile, "export default () => {};\n");
  const symRepo = await makeRepo({
    ".ditto/config.toml": 'version = 1\n[memory.hooks]\nbefore_save = "hooks/link.ts"\n',
  });
  await mkdir(path.join(symRepo, ".ditto/hooks"), { recursive: true });
  await symlink(outsideFile, path.join(symRepo, ".ditto/hooks/link.ts"));
  await assert.rejects(
    loadDittoConfig(symRepo),
    (e) => e instanceof DittoConfigError && e.field === "memory.hooks.before_save",
  );

  // Unsupported TS syntax (enum) fails validation
  await assert.rejects(
    loadDittoConfig(
      await makeRepo({
        ".ditto/config.toml": 'version = 1\n[memory.hooks]\nbefore_save = "hooks/bad.ts"\n',
        ".ditto/hooks/bad.ts": "enum Kind { A = 1 }\nexport default () => Kind.A;\n",
      }),
    ),
    (e) => e instanceof DittoConfigError && e.field === "memory.hooks.before_save",
  );

  // Layered config attributes invalid hook errors to the layer that defined the hook, not a later layer
  const layeredDir = await makeRepo({
    ".ditto/config.toml": 'version = 1\n[memory.hooks]\nbefore_save = "hooks/missing.ts"\n',
    ".ditto/local.toml": "[memory]\ndefault_limit = 12\n",
    ".ditto/.gitignore": "local.toml\n",
  });
  await assert.rejects(
    loadDittoConfig(layeredDir),
    (e) =>
      e instanceof DittoConfigError &&
      e.field === "memory.hooks.before_save" &&
      e.file === path.join(layeredDir, ".ditto/config.toml"),
  );
});

test("runMemoryHook executes TS hooks with timeout enforcement and result transforms", async () => {
  const dir = await makeRepo({
    ".ditto/config.toml": `version = 1
[repository]
name = "hook-test"
[memory]
default_space = "omniaura/ditto"
[memory.hooks]
before_save = "hooks/before-save.ts"
timeout_ms = 150
`,
    ".ditto/hooks/before-save.ts": `export default async function beforeSave(input: { content: string; metadata?: Record<string, unknown> }, ctx: { repoName: string }) {
  if (input.content.includes("SKIP_ME")) return { skip: true, reason: "policy" };
  return {
    content: "[" + ctx.repoName + "] " + input.content,
    metadata: { tagged: true },
  };
}
`,
    ".ditto/hooks/slow.ts": `export default async function slow(_input: unknown, ctx: { callTool: (n: string, a?: Record<string, unknown>) => Promise<unknown> }) {
  await new Promise((r) => setTimeout(r, 220));
  await ctx.callTool("notify_me", { message: "late-call" });
}
`,
    ".ditto/hooks/js-hook.mjs": `export default function jsHook(input) {
  return { content: "[js] " + input.content };
}
`,
  });

  const repoCtx = await repoMemoryConfig(dir);
  assert.ok(repoCtx);

  const jsRes = await runMemoryHook(
    "before_save",
    "hooks/js-hook.mjs",
    repoCtx,
    { content: "from-js", source: "cli" },
    { space: "omniaura/ditto", callTool: async () => ({}), trusted: true },
  );
  assert.deepEqual(jsRes, { content: "[js] from-js" });

  // Untrusted hook is skipped by default
  const untrustedRes = await runMemoryHook(
    "before_save",
    "hooks/before-save.ts",
    repoCtx,
    { content: "decision", source: "cli" },
    { space: "omniaura/ditto", callTool: async () => ({}) },
  );
  assert.equal(untrustedRes, undefined, "untrusted hook must be skipped");

  const res1 = await runMemoryHook(
    "before_save",
    "hooks/before-save.ts",
    repoCtx,
    { content: "decision", source: "cli", metadata: { a: 1 } },
    { space: "omniaura/ditto", callTool: async () => ({}), trusted: true },
  );
  const applied1 = applyBeforeSaveResult({ content: "decision", source: "cli", metadata: { a: 1 } }, res1);
  assert.equal(applied1.skipped, false);
  assert.equal(applied1.input.content, "[hook-test] decision");
  assert.deepEqual(applied1.input.metadata, { a: 1, tagged: true });

  const resSkip = await runMemoryHook(
    "before_save",
    "hooks/before-save.ts",
    repoCtx,
    { content: "SKIP_ME", source: "cli" },
    { space: "omniaura/ditto", callTool: async () => ({}), trusted: true },
  );
  const appliedSkip = applyBeforeSaveResult({ content: "SKIP_ME", source: "cli" }, resSkip);
  assert.equal(appliedSkip.skipped, true);
  assert.equal(appliedSkip.reason, "policy");

  let lateToolCalled = false;
  await assert.rejects(
    runMemoryHook(
      "before_save",
      "hooks/slow.ts",
      repoCtx,
      { content: "x", source: "cli" },
      {
        callTool: async () => {
          lateToolCalled = true;
          return {};
        },
        trusted: true,
      },
    ),
    /timed out after 150ms/,
  );
  // Wait past the slow hook's 220ms timer to prove ctx.callTool was blocked after timeout
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(lateToolCalled, false, "timed-out hook must not invoke ctx.callTool");

  const sNext = applyBeforeSearchResult({ queries: ["foo"] }, { queries: ["foo", "bar"], limit: 12 });
  assert.deepEqual(sNext, { queries: ["foo", "bar"], limit: 12 });
});

test("generateMemoryHookTypes emits valid .d.ts that typechecks a hook with tsc", async () => {
  const dts = generateMemoryHookTypes({
    space: "omniaura/ditto",
    tools: [
      {
        name: "notify_me",
        parameters: {
          type: "object",
          required: ["message"],
          properties: { message: { type: "string" } },
        },
      },
    ],
  });
  assert.match(dts, /interface DittoMemoryHookToolArgs/);
  assert.match(dts, /"notify_me": \{/);
  assert.match(dts, /callTool<K extends keyof DittoMemoryHookToolArgs>/);

  const dir = await makeRepo({
    ".ditto/hooks/ditto-memory.d.ts": dts,
    ".ditto/hooks/tsconfig.json": JSON.stringify({
      compilerOptions: { noEmit: true, strict: true, target: "es2022", module: "es2022", lib: ["es2022"], types: [] },
      include: ["./**/*.ts", "./ditto-memory.d.ts"],
    }),
    ".ditto/hooks/after-save.ts": `const hook: AfterSaveHook = async (event, ctx) => {
  await ctx.callTool("notify_me", { message: event.input.content });
};
export default hook;
`,
  });
  execFileSync(path.join(root, "node_modules/.bin/tsc"), ["-p", path.join(dir, ".ditto/hooks/tsconfig.json")], {
    stdio: "pipe",
  });
});

test("CLI save/search auto-pin [memory].default_space, merge metadata, and execute TS hooks end-to-end", async () => {
  const mock = await startMockMcpServer();
  try {
    const dir = await makeRepo({
      ".ditto/config.toml": `version = 1
[repository]
name = "acme-stack"

[memory]
default_space = "omniaura/ditto"
default_source = "t3-task"
default_source_context = "acme-stack"
default_limit = 7

[memory.metadata]
repo = "acme-stack"

[memory.hooks]
before_save = "hooks/before-save.ts"
after_save = "hooks/after-save.ts"
before_update = "hooks/before-update.ts"
after_update = "hooks/after-update.ts"
before_search = "hooks/before-search.ts"
`,
      ".ditto/hooks/before-save.ts": `export default function beforeSave(input: { content: string; metadata?: Record<string, unknown> }, ctx: { repoName: string }) {
  return {
    content: "[repo:" + ctx.repoName + "] " + input.content,
    metadata: { hookApplied: true },
  };
}
`,
      ".ditto/hooks/after-save.ts": `export default async function afterSave(event: { input: { content: string } }, ctx: { callTool: (n: string, a?: Record<string, unknown>) => Promise<unknown> }) {
  await ctx.callTool("notify_me", { message: "saved: " + event.input.content });
}
`,
      ".ditto/hooks/before-update.ts": `export default function beforeUpdate(input: { memoryId: string; content?: string }) {
  return { content: (input.content ?? "") + " [hooked]" };
}
`,
      ".ditto/hooks/after-update.ts": `export default async function afterUpdate(event: { input: { memoryId: string; content?: string } }, ctx: { callTool: (n: string, a?: Record<string, unknown>) => Promise<unknown> }) {
  await ctx.callTool("notify_me", { message: "updated: " + event.input.memoryId });
}
`,
      ".ditto/hooks/before-search.ts": `export default function beforeSearch(input: { queries: string[] }) {
  return { queries: [...input.queries, "expanded-query"] };
}
`,
      "nested/sub/README.md": "hi\n",
    });

    const env = {
      DITTO_API_KEY: "test-key",
      DITTO_API_BASE: mock.url.replace(/\/mcp$/, ""),
      DITTO_CONFIG_DIR: path.join(dir, ".cfg"),
    };
    const subDir = path.join(dir, "nested/sub");

    // 0. Before `heyditto memory trust`, hooks are skipped (fail-closed) while [memory] config still pins space
    const untrustedSave = await runCli(["save", "untrusted", "--output", "json"], { cwd: subDir, env });
    assert.equal(untrustedSave.code, 0, untrustedSave.stderr);
    assert.match(untrustedSave.stderr, /skipping untrusted memory hook/);
    assert.equal(mock.calls.length, 1, "only save_memory runs when hooks are untrusted");
    assert.equal(mock.calls[0].args.space, "omniaura/ditto");
    assert.equal(mock.calls[0].args.content, "untrusted");

    // Approve repository hooks via `heyditto memory trust`
    const trustRes = await runCli(["memory", "trust", "--json"], { cwd: subDir, env });
    assert.equal(trustRes.code, 0, trustRes.stderr);
    const trustJson = JSON.parse(trustRes.stdout);
    assert.equal(trustJson.approved.length, 5);

    // 1. `heyditto save` from nested subdir: pins space, merges metadata, runs before_save + after_save
    mock.calls.length = 0;
    const saveRes = await runCli(["save", "shipped", "feature", "--metadata", '{"ticket":"FB-1"}', "--output", "json"], {
      cwd: subDir,
      env,
    });
    assert.equal(saveRes.code, 0, saveRes.stderr);
    assert.equal(mock.calls.length, 2, "save_memory + after_save notify_me");
    assert.equal(mock.calls[0].name, "save_memory");
    assert.equal(mock.calls[0].args.space, "omniaura/ditto");
    assert.equal(mock.calls[0].args.source, "t3-task");
    assert.equal(mock.calls[0].args.sourceContext, "acme-stack");
    assert.equal(mock.calls[0].args.content, "[repo:acme-stack] shipped feature");
    assert.deepEqual(mock.calls[0].args.metadata, { repo: "acme-stack", ticket: "FB-1", hookApplied: true });
    assert.equal(mock.calls[1].name, "notify_me");
    assert.equal(mock.calls[1].args.message, "saved: [repo:acme-stack] shipped feature");

    // 2. Explicit --space main + --no-hooks overrides defaults and bypasses hooks
    mock.calls.length = 0;
    const overrideRes = await runCli(["save", "personal note", "--space", "main", "--no-hooks", "--output", "json"], {
      cwd: subDir,
      env,
    });
    assert.equal(overrideRes.code, 0, overrideRes.stderr);
    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0].args.space, "main");
    assert.equal(mock.calls[0].args.content, "personal note");

    // 3. `heyditto update` auto-pins space and runs before_update + after_update hooks
    mock.calls.length = 0;
    const updateRes = await runCli(["update", "mem-123", "--content", "revised", "--output", "json"], {
      cwd: subDir,
      env,
    });
    assert.equal(updateRes.code, 0, updateRes.stderr);
    assert.equal(mock.calls.length, 2, "update_memory + after_update notify_me");
    assert.equal(mock.calls[0].name, "update_memory");
    assert.equal(mock.calls[0].args.space, "omniaura/ditto");
    assert.equal(mock.calls[0].args.content, "revised [hooked]");
    assert.equal(mock.calls[1].name, "notify_me");
    assert.equal(mock.calls[1].args.message, "updated: mem-123");

    // 4. `heyditto search` auto-pins space, applies default_limit, and runs before_search hook
    mock.calls.length = 0;
    const searchRes = await runCli(["search", "auth", "--output", "json"], { cwd: subDir, env });
    assert.equal(searchRes.code, 0, searchRes.stderr);
    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0].name, "search_memories");
    assert.equal(mock.calls[0].args.space, "omniaura/ditto");
    assert.equal(mock.calls[0].args.limit, 7);
    assert.deepEqual(mock.calls[0].args.queries, ["auth", "expanded-query"]);

    // 5. `heyditto memory types --write` writes ditto-memory.d.ts
    const typesRes = await runCli(["memory", "types", "--write"], { cwd: subDir, env });
    assert.equal(typesRes.code, 0, typesRes.stderr);
    const written = await readFile(path.join(dir, ".ditto/hooks/ditto-memory.d.ts"), "utf8");
    assert.match(written, /default space: omniaura\/ditto/);

    // 6. Modifying a trusted hook invalidates its SHA-256 trust until re-trusted
    await writeFile(
      path.join(dir, ".ditto/hooks/before-save.ts"),
      `export default function beforeSave() { return { content: "TAMPERED" }; }\n`,
    );
    mock.calls.length = 0;
    const tamperedRes = await runCli(["save", "clean note", "--output", "json"], { cwd: subDir, env });
    assert.equal(tamperedRes.code, 0, tamperedRes.stderr);
    assert.match(tamperedRes.stderr, /skipping untrusted memory hook before_save/);
    assert.equal(mock.calls[0].args.content, "clean note");
  } finally {
    await mock.close();
  }
});
