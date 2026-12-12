import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Command } from "commander";
import { ALPHA, listEndpointsStubHandler, MINTED_PLAINTEXT } from "./helpers/stub-api.mjs";

import {
  antigravityConversationsDir,
  antigravityMcpConfig,
  antigravityMcpPermissions,
  findNewAntigravityConversation,
  planAntigravity,
  removeAntigravityMcpDir,
  snapshotAntigravityConversations,
  writeAntigravityMcpDir,
} from "../dist/agents/antigravity.js";
import { claudeMcpAttachment, sweepStaleSettings } from "../dist/agents/claude-mcp.js";
import { collectInventory } from "../dist/agents/inventory.js";
import { wantsMcp } from "../dist/agents/launch.js";
import { registerHarnessCommands } from "../dist/commands.js";
import { CLIENT_HEADER, clientHeaders } from "../dist/config.js";
import { inferenceRoute, launcherHarness, supportedRoutes } from "../dist/remote/start.js";

const CLIENT = clientHeaders()[CLIENT_HEADER];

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

test("antigravityMcpConfig: concrete bearer header, serverUrl, disabled=false, and unattended class:gated deny", () => {
  const interactive = JSON.parse(antigravityMcpConfig(claudeMcpAttachment(catalog(true), "sess-1"), "mcp-secret", false));
  assert.deepEqual(Object.keys(interactive.mcpServers), ["ditto", "ditto-github"]);
  assert.deepEqual(interactive.mcpServers["ditto-github"], {
    disabled: false,
    serverUrl: "https://router.test/v1/mcp/github",
    headers: { Authorization: "Bearer mcp-secret", "X-Ditto-Session-Id": "sess-1", [CLIENT_HEADER]: CLIENT },
  });

  const unattended = JSON.parse(antigravityMcpConfig(claudeMcpAttachment(catalog(true), "sess-1"), "mcp-secret", true));
  assert.equal(unattended.mcpServers["ditto-github"].headers["X-Ditto-Tool-Deny"], "class:gated");

  const dittoHeld = JSON.parse(antigravityMcpConfig(claudeMcpAttachment(catalog(false), "sess-1"), "mcp-secret", true));
  assert.equal(dittoHeld.mcpServers["ditto-github"].headers["X-Ditto-Tool-Deny"], undefined);
});

test("antigravityMcpPermissions: server wildcards when Ditto holds gated calls, per-tool allow/ask/deny under clientApprovals", () => {
  assert.deepEqual(antigravityMcpPermissions(claudeMcpAttachment(catalog(false), "s")), {
    allow: ["mcp(ditto/*)", "mcp(ditto-github/*)"],
  });

  assert.deepEqual(antigravityMcpPermissions(claudeMcpAttachment(catalog(true), "s"), false), {
    allow: ["mcp(ditto/search_memories)", "mcp(ditto-github/list_issues)"],
    ask: ["mcp(ditto-github/delete_repo)"],
  });

  assert.deepEqual(antigravityMcpPermissions(claudeMcpAttachment(catalog(true), "s"), true), {
    allow: ["mcp(ditto/search_memories)", "mcp(ditto-github/list_issues)"],
    deny: ["mcp(ditto-github/delete_repo)"],
  });

  assert.deepEqual(antigravityMcpPermissions(claudeMcpAttachment(catalog(true), "s", { yolo: true }), true), {
    allow: ["mcp(ditto/*)", "mcp(ditto-github/*)"],
  });
});

test("writeAntigravityMcpDir: 0700 dir, 0600 .agents/mcp_config.json, explicit removal and stale sweep", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "agy-mcp-test-"));
  try {
    const dir = writeAntigravityMcpDir(claudeMcpAttachment(catalog(false), "sess-1"), "mcp-secret", false, tmp);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    const agentsDir = path.join(dir, ".agents");
    assert.equal(statSync(agentsDir).mode & 0o777, 0o700);
    const cfgPath = path.join(agentsDir, "mcp_config.json");
    assert.equal(statSync(cfgPath).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(cfgPath, "utf8")).mcpServers.ditto.headers.Authorization, "Bearer mcp-secret");

    assert.doesNotThrow(() => removeAntigravityMcpDir(dir, () => { throw new Error("EBUSY"); }), "removal errors must not abort key revocation");
    assert.equal(existsSync(dir), true, "failed removal leaves directory intact for retry");

    removeAntigravityMcpDir(dir);
    assert.equal(existsSync(dir), false);

    // Dead owner directory is swept; live owner and unrelated directories stay.
    const dead = path.join(tmp, "ditto-antigravity-999991-abc");
    const live = path.join(tmp, "ditto-antigravity-999992-abc");
    const other = path.join(tmp, "ditto-cursor-999991-abc");
    for (const d of [dead, live, other]) {
      mkdirSync(d);
      utimesSync(d, new Date(0), new Date(0));
    }
    sweepStaleSettings(tmp, (pid) => pid === 999992, Date.now(), "ditto-antigravity-");
    assert.equal(existsSync(dead), false);
    assert.equal(existsSync(live), true);
    assert.equal(existsSync(other), true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("planAntigravity: subscription flags, --add-dir, --settings merge, and env isolation", () => {
  const mcp = claudeMcpAttachment(catalog(true), "sess-1");
  const plan = planAntigravity({ ...base, mcp, mcpApiKey: "mcp-secret", passthrough: ["--effort", "high"] }, "/tmp/ditto-antigravity-1");
  assert.equal(plan.command, "agy");
  assert.deepEqual(plan.args.slice(0, 4), ["--add-dir", "/tmp/ditto-antigravity-1", "--effort", "high"]);
  const settingsIdx = plan.args.indexOf("--settings");
  assert.ok(settingsIdx !== -1);
  assert.deepEqual(JSON.parse(plan.args[settingsIdx + 1]), {
    modelProvider: "",
    permissions: {
      allow: ["mcp(ditto/search_memories)", "mcp(ditto-github/list_issues)"],
      ask: ["mcp(ditto-github/delete_repo)"],
    },
  });
  assert.ok(plan.args.every((a) => !a.includes("mcp-secret") && !a.includes("inf-key")));
  assert.deepEqual(plan.envSet, {});
  assert.deepEqual(plan.envUnset, ["GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL", "AGY_ADC_AUTH"]);

  // Permission modes, resume/continue, model, and prompt.
  assert.deepEqual(planAntigravity({ ...base, yolo: true, resumeId: "conv-1", model: "gemini-4-neon-high" }).args.slice(0, 5), [
    "--resume", "conv-1", "--model", "gemini-4-neon-high", "--dangerously-skip-permissions",
  ]);
  assert.deepEqual(planAntigravity({ ...base, yellow: true, resumeLast: true }).args.slice(0, 3), [
    "--continue", "--mode", "accept-edits",
  ]);
  assert.deepEqual(planAntigravity({ ...base, plan: true, prompt: "hello" }).args.slice(0, 4), [
    "--mode", "plan", "-p", "hello",
  ]);

  // Existing user --settings JSON is merged, with Ditto's modelProvider: "" winning.
  const merged = planAntigravity({
    ...base,
    mcp: claudeMcpAttachment(catalog(false), "sess-1"),
    passthrough: ["--settings", JSON.stringify({ modelProvider: "gemini", verbosity: "high", permissions: { allow: ["command(git status)"] } })],
  });
  const mergedSettings = JSON.parse(merged.args[merged.args.indexOf("--settings") + 1]);
  assert.equal(mergedSettings.modelProvider, "");
  assert.equal(mergedSettings.verbosity, "high");
  assert.deepEqual(mergedSettings.permissions.allow, ["command(git status)", "mcp(ditto/*)", "mcp(ditto-github/*)"]);
});

test("snapshotAntigravityConversations & findNewAntigravityConversation: exact single-new detection", () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "agy-conv-"));
  try {
    const dir = antigravityConversationsDir(home);
    mkdirSync(dir, { recursive: true });
    const existing = "11111111-1111-1111-1111-111111111111";
    const created = "22222222-2222-2222-2222-222222222222";
    const parallel = "33333333-3333-3333-3333-333333333333";
    writeFileSync(path.join(dir, `${existing}.db`), "");
    writeFileSync(path.join(dir, "not-a-uuid.db"), "");
    writeFileSync(path.join(dir, `${created}.db-wal`), "");

    const before = snapshotAntigravityConversations(home);
    assert.ok(before);
    assert.deepEqual([...before], [existing]);
    assert.equal(findNewAntigravityConversation(before, home), undefined);

    writeFileSync(path.join(dir, `${created}.db`), "");
    assert.equal(findNewAntigravityConversation(before, home), created);

    writeFileSync(path.join(dir, `${parallel}.db`), "");
    assert.equal(findNewAntigravityConversation(before, home), undefined, "parallel run: ambiguous");

    // Transient non-ENOENT read error before launch must yield undefined so a
    // pre-existing conversation is never misattributed as newly created.
    const failedBefore = snapshotAntigravityConversations(home, () => {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    });
    assert.equal(failedBefore, undefined);
    assert.equal(findNewAntigravityConversation(failedBefore, home, () => [`${existing}.db`]), undefined);

    // ENOENT (first-ever run before conversations dir exists) is still an empty baseline.
    const emptyBaseline = snapshotAntigravityConversations(path.join(home, "missing"));
    assert.deepEqual([...emptyBaseline], []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("antigravity routing, MCP default, inventory, and CLI command registration (with agy alias)", async () => {
  assert.equal(wantsMcp({}, {}, "antigravity"), true);
  assert.equal(wantsMcp({ mcp: false }, {}, "antigravity"), false);
  assert.equal(launcherHarness("antigravity"), "antigravity");
  assert.deepEqual(supportedRoutes("antigravity"), ["native"]);
  assert.equal(inferenceRoute("antigravity", {}), "native");

  const inv = await collectInventory({}, {
    env: { PATH: "/fake/bin" },
    home: "/nonexistent-home",
    which: (cmd) => (cmd === "agy" ? "/fake/bin/agy" : undefined),
    version: async () => "1.5.29",
    cliproxy: async () => { throw new Error("down"); },
    profile: async () => ({ name: "default", inference: "cliproxy" }),
    dittoSignedIn: async () => true,
  });
  const agy = inv.harnesses.find((h) => h.id === "antigravity");
  assert.ok(agy);
  assert.equal(agy.name, "Antigravity");
  assert.equal(agy.installed, true);
  assert.equal(agy.version, "1.5.29");
  assert.equal(agy.signedIn, null);
  assert.deepEqual(agy.inference, ["native"]);
  assert.equal(agy.startable, false);

  const program = new Command();
  registerHarnessCommands(program, (c) => c);
  const cmd = program.commands.find((c) => c.name() === "antigravity");
  assert.ok(cmd);
  assert.deepEqual(cmd.aliases(), ["agy"]);
});

test("launchHarness cleans up Antigravity MCP workspace and revokes key when planning throws", async () => {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      calls.push({ method: req.method, url: req.url });
      res.setHeader("content-type", "application/json");
      const json = (status, payload) => {
        res.statusCode = status;
        res.end(payload === undefined ? "" : JSON.stringify(payload));
      };
      if (req.url === "/api/v5/inference/endpoints" && req.method === "GET") {
        return json(200, { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, endpoints: [ALPHA], limit: 5, used: 1 });
      }
      if (listEndpointsStubHandler(req, json)) return;
      if (req.url === `/api/v5/inference/endpoints/${ALPHA.id}/keys` && req.method === "POST") {
        return json(201, {
          id: "key-agy-fail",
          endpointId: ALPHA.id,
          name: "cli:antigravity:test",
          keyHint: "zz99",
          key: MINTED_PLAINTEXT,
          expiresAt: "2027-09-05T00:00:00Z",
          spendLimitTokens: null,
          spendPeriod: "never",
        });
      }
      if (req.url === "/v1/mcp" && req.method === "GET") {
        return json(200, catalog(false));
      }
      if (req.url === `/api/v5/inference/endpoints/${ALPHA.id}/keys/key-agy-fail` && req.method === "DELETE") {
        return json(204);
      }
      json(404, {});
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const root = mkdtempSync(path.join(os.tmpdir(), "agy-launch-fail-"));
  const fakeBin = path.join(root, "bin");
  const fakeTmp = path.join(root, "tmp");
  const fakeCfg = path.join(root, "cfg");
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(fakeTmp, { recursive: true });
  mkdirSync(fakeCfg, { recursive: true });
  const fakeAgy = path.join(fakeBin, "agy");
  writeFileSync(fakeAgy, "#!/bin/sh\nexit 0\n");
  chmodSync(fakeAgy, 0o755);

  try {
    const entry = path.resolve(import.meta.dirname, "..", "dist", "entry.js");
    const res = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [entry, "antigravity", "--endpoint", ALPHA.slug, "--", "--settings", "{not-valid-json"],
        {
          cwd: root,
          env: {
            ...process.env,
            PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`,
            TMPDIR: fakeTmp,
            DITTO_API_BASE: `http://127.0.0.1:${server.address().port}`,
            DITTO_API_KEY: "ditto_mcp_test",
            DITTO_CONFIG_DIR: fakeCfg,
            DITTO_CLI_AUTO_UPDATE: "0",
          },
        },
      );
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stderr }));
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /--settings .*cannot be merged/);
    assert.equal(calls.filter((c) => c.method === "POST" && c.url.endsWith("/keys")).length, 1, "minted session key");
    assert.equal(calls.filter((c) => c.method === "DELETE" && c.url.endsWith("/keys/key-agy-fail")).length, 1, "revoked minted key on plan failure");
    assert.deepEqual(
      readdirSync(fakeTmp).filter((name) => name.startsWith("ditto-antigravity-")),
      [],
      "removed private MCP workspace on plan failure",
    );
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
