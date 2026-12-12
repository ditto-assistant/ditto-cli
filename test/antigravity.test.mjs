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
import { cliProxyModel, isAntigravityCliProxyModel } from "../dist/agents/cliproxy.js";
import { collectInventory } from "../dist/agents/inventory.js";
import { resolveAntigravityLaunchDefaults, wantsMcp } from "../dist/agents/launch.js";
import { childEnv } from "../dist/agents/types.js";
import { registerHarnessCommands } from "../dist/commands.js";
import { CLIENT_HEADER, clientHeaders } from "../dist/config.js";
import { inferenceRoute, launcherHarness, planSessionStart, supportedRoutes } from "../dist/remote/start.js";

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

test("planAntigravity: subscription (--mcp-only) flags, --add-dir, --settings merge, and env isolation", () => {
  const mcp = claudeMcpAttachment(catalog(true), "sess-1");
  const plan = planAntigravity({ ...base, mcpOnly: true, mcp, mcpApiKey: "mcp-secret", passthrough: ["--effort", "high"] }, "/tmp/ditto-antigravity-1");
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
  assert.deepEqual(planAntigravity({ ...base, mcpOnly: true, yolo: true, resumeId: "conv-1", model: "gemini-4-neon-high" }).args.slice(0, 5), [
    "--resume", "conv-1", "--model", "gemini-4-neon-high", "--dangerously-skip-permissions",
  ]);
  assert.deepEqual(planAntigravity({ ...base, mcpOnly: true, yellow: true, resumeLast: true }).args.slice(0, 3), [
    "--continue", "--mode", "accept-edits",
  ]);
  assert.deepEqual(planAntigravity({ ...base, mcpOnly: true, plan: true, prompt: "hello" }).args.slice(0, 4), [
    "--mode", "plan", "-p", "hello",
  ]);

  // Existing user --settings JSON is merged, with Ditto's modelProvider: "" winning.
  const merged = planAntigravity({
    ...base,
    mcpOnly: true,
    mcp: claudeMcpAttachment(catalog(false), "sess-1"),
    passthrough: ["--settings", JSON.stringify({ modelProvider: "gemini", verbosity: "high", permissions: { allow: ["command(git status)"] } })],
  });
  const mergedSettings = JSON.parse(merged.args[merged.args.indexOf("--settings") + 1]);
  assert.equal(mergedSettings.modelProvider, "");
  assert.equal(mergedSettings.verbosity, "high");
  assert.deepEqual(mergedSettings.permissions.allow, ["command(git status)", "mcp(ditto/*)", "mcp(ditto-github/*)"]);
});

test("planAntigravity: Ditto Router mode (default) routes any model through loopback bridge without exposing real key", () => {
  const mcp = claudeMcpAttachment(catalog(false), "sess-1");
  const plan = planAntigravity(
    { ...base, model: "anthropic/claude-opus-5.5", mcp, passthrough: [] },
    "/tmp/ditto-antigravity-3",
    { baseUrl: "http://127.0.0.1:43210", bridgeKey: "ephemeral-bridge-token" },
  );
  assert.equal(plan.command, "agy");
  assert.ok(plan.args.includes("--model"));
  assert.equal(plan.args[plan.args.indexOf("--model") + 1], "anthropic/claude-opus-5.5");
  const settings = JSON.parse(plan.args[plan.args.indexOf("--settings") + 1]);
  assert.equal(settings.modelProvider, "gemini");
  assert.deepEqual(settings.customModelsConfig.customModels["anthropic/claude-opus-5.5"], {
    modelName: "gemini-api://anthropic/claude-opus-5.5",
    label: "anthropic/claude-opus-5.5",
    toolFormatterType: "TOOL_FORMATTER_TYPE_NONE",
  });
  assert.deepEqual(plan.envSet, {
    GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:43210",
    GEMINI_API_KEY: "ephemeral-bridge-token",
  });
  assert.deepEqual(plan.envUnset, ["AGY_ADC_AUTH"]);
  assert.ok(!JSON.stringify(plan).includes("inf-key"), "real Ditto endpoint key never reaches child env or args");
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
  assert.deepEqual(supportedRoutes("antigravity"), ["router", "cliproxy", "native"]);
  assert.equal(inferenceRoute("antigravity", {}), "router");
  assert.equal(inferenceRoute("antigravity", { mcpOnly: true }), "native");
  assert.equal(inferenceRoute("antigravity", { cliproxy: true }), "cliproxy");
  assert.equal(resolveAntigravityLaunchDefaults({}, { antigravity_inference: "native" }).mcpOnly, true);
  assert.equal(resolveAntigravityLaunchDefaults({ mcpOnly: false }, { antigravity_inference: "native" }).mcpOnly, false);
  assert.equal(resolveAntigravityLaunchDefaults({ cliproxy: true }, { antigravity_inference: "native" }).mcpOnly, false);

  const invDown = await collectInventory({}, {
    env: { PATH: "/fake/bin" },
    home: "/nonexistent-home",
    which: (cmd) => (cmd === "agy" ? "/fake/bin/agy" : undefined),
    version: async () => "1.5.29",
    cliproxy: async () => { throw new Error("down"); },
    profile: async () => ({ name: "default", inference: "cliproxy" }),
    dittoSignedIn: async () => true,
  });
  const agyDown = invDown.harnesses.find((h) => h.id === "antigravity");
  assert.ok(agyDown);
  assert.equal(agyDown.name, "Antigravity");
  assert.equal(agyDown.installed, true);
  assert.equal(agyDown.version, "1.5.29");
  assert.equal(agyDown.signedIn, null);
  assert.deepEqual(agyDown.inference, ["router", "native"]);
  assert.equal(agyDown.models.cliproxy, undefined);
  assert.equal(agyDown.startable, false);

  const invUp = await collectInventory({}, {
    env: { PATH: "/fake/bin" },
    home: "/nonexistent-home",
    which: (cmd) => (cmd === "agy" ? "/fake/bin/agy" : undefined),
    version: async () => "1.5.29",
    cliproxy: async () => ({ models: ["gemini-3.1-flash-image", "gemini-nano-banana-3", "gemini-4-neon", "gemini-4-hydrogen-high", "claude-sonnet-5"] }),
    profile: async () => ({ name: "default", inference: "cliproxy" }),
    dittoSignedIn: async () => true,
  });
  const agyUp = invUp.harnesses.find((h) => h.id === "antigravity");
  assert.ok(agyUp);
  assert.deepEqual(agyUp.inference, ["router", "cliproxy", "native"]);
  assert.deepEqual(agyUp.models.cliproxy, ["gemini-4-neon", "gemini-4-hydrogen-high"]);
  assert.equal(agyUp.startable, false);

  // Remote session.start refuses antigravity (including router and cliproxy)
  // even if an inventory entry were forged with startable: true, because
  // antigravity is not in STARTABLE_HARNESSES.
  const forgedInv = {
    ...invUp,
    projects: [{ name: "app", path: "/tmp/app", git: true }],
    harnesses: invUp.harnesses.map((h) => (h.id === "antigravity" ? { ...h, startable: true } : h)),
  };
  for (const inf of ["router", "cliproxy", "native"]) {
    assert.throws(
      () => planSessionStart(
        { type: "session.start", requestId: "6f1c2e4a-1b2c-4d5e-8f90-1234567890ab", harness: "antigravity", project: "app", inference: inf },
        forgedInv,
        "0d9e8f7a-6b5c-4d3e-9f2a-abcdefabcdef",
      ),
      (err) => err.code === "not_startable",
    );
  }

  const program = new Command();
  registerHarnessCommands(program, (c) => c);
  const cmd = program.commands.find((c) => c.name() === "antigravity");
  assert.ok(cmd);
  assert.deepEqual(cmd.aliases(), ["agy"]);
  const optFlags = cmd.options.map((o) => o.long);
  assert.ok(optFlags.includes("--cliproxy"));
  assert.ok(optFlags.includes("--no-cliproxy"));
  assert.ok(optFlags.includes("--mcp-only"));
  assert.ok(optFlags.includes("--no-mcp-only"));
});

test("cliProxyModel for antigravity prefers coding Gemini models and honors explicit --model", () => {
  assert.equal(isAntigravityCliProxyModel("gemini-4-neon"), true);
  assert.equal(isAntigravityCliProxyModel("gemini-3.1-flash-image"), false);
  assert.equal(isAntigravityCliProxyModel("gemini-nano-banana-3"), false);
  assert.equal(isAntigravityCliProxyModel("gemini-embedding-001"), false);
  assert.equal(isAntigravityCliProxyModel("gemini-2.5-flash-tts"), false);
  assert.equal(isAntigravityCliProxyModel("claude-sonnet-5"), false);

  const proxy = { models: ["claude-sonnet-5", "gemini-3.1-flash-image", "gemini-nano-banana-3", "gemini-4-hydrogen-medium", "gemini-4-neon"] };
  assert.equal(cliProxyModel(proxy, "antigravity"), "gemini-4-hydrogen-medium");
  assert.equal(cliProxyModel(proxy, "antigravity", "gemini-4-neon"), "gemini-4-neon");
  assert.throws(() => cliProxyModel(proxy, "antigravity", "missing-model"), /not in CLIProxy/);
  assert.throws(() => cliProxyModel({ models: ["gemini-3.1-flash-image", "gemini-embedding-001"] }, "antigravity"), /no default antigravity model/);
  assert.equal(cliProxyModel({ models: ["gemini-3.1-flash-image"] }, "antigravity", "gemini-3.1-flash-image"), "gemini-3.1-flash-image");
  assert.throws(() => cliProxyModel({ models: ["claude-sonnet-5", "gpt-6-luna"] }, "antigravity"), /no default antigravity model/);
});

test("planAntigravity in CLIProxy mode sets Gemini API env, customModelsConfig, and keeps credentials separate", () => {
  const mcp = claudeMcpAttachment(catalog(true), "sess-1");
  const plan = planAntigravity({
    baseUrl: "http://127.0.0.1:8317/v1",
    apiKey: "proxy-local-secret",
    mcpApiKey: "cloud-mcp-secret",
    localInference: true,
    model: "gemini-4-hydrogen-medium",
    sessionId: "sess-1",
    mcp,
    passthrough: ["--settings", JSON.stringify({ modelProvider: "", verbosity: "high", customModelsConfig: { customModels: { other: { modelName: "gemini-api://other" } } } })],
    env: {},
  }, "/tmp/ditto-antigravity-2");

  assert.equal(plan.command, "agy");
  assert.ok(plan.args.includes("--add-dir"));
  assert.ok(plan.args.includes("/tmp/ditto-antigravity-2"));
  assert.ok(plan.args.includes("--model"));
  assert.ok(plan.args.includes("gemini-4-hydrogen-medium"));
  assert.ok(plan.args.every((a) => !a.includes("proxy-local-secret") && !a.includes("cloud-mcp-secret")));

  const settings = JSON.parse(plan.args[plan.args.indexOf("--settings") + 1]);
  assert.equal(settings.modelProvider, "gemini", "CLIProxy mode overrides any user modelProvider");
  assert.equal(settings.verbosity, "high");
  assert.deepEqual(settings.customModelsConfig.customModels["gemini-4-hydrogen-medium"], {
    modelName: "gemini-api://gemini-4-hydrogen-medium",
    label: "gemini-4-hydrogen-medium",
    toolFormatterType: "TOOL_FORMATTER_TYPE_NONE",
  });
  assert.deepEqual(settings.customModelsConfig.customModels.other, { modelName: "gemini-api://other" });
  assert.deepEqual(settings.permissions, {
    allow: ["mcp(ditto/search_memories)", "mcp(ditto-github/list_issues)"],
    ask: ["mcp(ditto-github/delete_repo)"],
  });

  assert.deepEqual(plan.envSet, {
    GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:8317",
    GEMINI_API_KEY: "proxy-local-secret",
  });
  assert.deepEqual(plan.envUnset, ["AGY_ADC_AUTH"]);
  const env = childEnv(plan, { AGY_ADC_AUTH: "1", GEMINI_API_KEY: "old", GOOGLE_GEMINI_BASE_URL: "https://old.example" });
  assert.equal(env.AGY_ADC_AUTH, undefined);
  assert.equal(env.GEMINI_API_KEY, "proxy-local-secret");
  assert.equal(env.GOOGLE_GEMINI_BASE_URL, "http://127.0.0.1:8317");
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

test("heyditto antigravity --cliproxy end-to-end: dry-run, credential separation, resume switching, and fail-closed errors", async () => {
  const LOCAL_KEY = "proxy-local-secret-never-cloud";
  const CLOUD_KEY = MINTED_PLAINTEXT;
  const proxyModels = ["gemini-3.1-flash-image", "gemini-4-hydrogen-medium", "gemini-4-neon"];
  let proxyStatus = 200;
  let mcpError = false;
  const proxyCalls = [];
  const cloudCalls = [];

  const proxyServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      proxyCalls.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.setHeader("content-type", "application/json");
      res.statusCode = req.headers.authorization === `Bearer ${LOCAL_KEY}` ? proxyStatus : 401;
      res.end(JSON.stringify({ object: "list", data: proxyModels.map((id) => ({ id })) }));
    });
  });

  const cloudServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      cloudCalls.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.setHeader("content-type", "application/json");
      const json = (status, payload) => {
        res.statusCode = status;
        res.end(payload === undefined ? "" : JSON.stringify(payload));
      };
      if (req.url === "/api/v5/inference/endpoints" && req.method === "GET") {
        return json(200, { baseUrl: `http://127.0.0.1:${cloudServer.address().port}/v1`, endpoints: [ALPHA], limit: 5, used: 1 });
      }
      if (listEndpointsStubHandler(req, json)) return;
      if (req.url === `/api/v5/inference/endpoints/${ALPHA.id}/keys` && req.method === "POST") {
        return json(201, {
          id: "key-agy-cp",
          endpointId: ALPHA.id,
          name: "cli:antigravity:test",
          keyHint: "cp99",
          key: CLOUD_KEY,
          expiresAt: "2027-09-05T00:00:00Z",
          spendLimitTokens: null,
          spendPeriod: "never",
        });
      }
      if (req.url === "/v1/mcp" && req.method === "GET") {
        return json(mcpError ? 503 : 200, mcpError ? { error: { message: "down" } } : catalog(false));
      }
      if (req.url === `/api/v5/inference/endpoints/${ALPHA.id}/keys/key-agy-cp` && req.method === "DELETE") {
        return json(204);
      }
      json(404, {});
    });
  });

  await new Promise((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  await new Promise((resolve) => cloudServer.listen(0, "127.0.0.1", resolve));
  const proxyUrl = `http://127.0.0.1:${proxyServer.address().port}`;
  const cloudUrl = `http://127.0.0.1:${cloudServer.address().port}`;

  const root = mkdtempSync(path.join(os.tmpdir(), "agy-cliproxy-e2e-"));
  const fakeBin = path.join(root, "bin");
  const fakeTmp = path.join(root, "tmp");
  const fakeCfg = path.join(root, "cfg");
  const fakeHome = path.join(root, "home");
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(fakeTmp, { recursive: true });
  mkdirSync(fakeCfg, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  const proxyCfg = path.join(root, "proxy.toml");
  writeFileSync(proxyCfg, `host = "127.0.0.1"\nport = ${proxyServer.address().port}\napi-keys = ["${LOCAL_KEY}"]\n`);

  const fakeAgy = path.join(fakeBin, "agy");
  writeFileSync(
    fakeAgy,
    `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const addDirIdx = args.indexOf("--add-dir");
const addDir = addDirIdx !== -1 ? args[addDirIdx + 1] : null;
const mcpConfig = addDir ? JSON.parse(fs.readFileSync(path.join(addDir, ".agents", "mcp_config.json"), "utf8")) : null;
console.log(JSON.stringify({
  args,
  base: process.env.GOOGLE_GEMINI_BASE_URL,
  key: process.env.GEMINI_API_KEY,
  adc: process.env.AGY_ADC_AUTH,
  mcpAuth: mcpConfig?.mcpServers?.ditto?.headers?.Authorization ?? null,
}));
`,
    { mode: 0o755 },
  );

  const entry = path.resolve(import.meta.dirname, "..", "dist", "entry.js");
  const runCli = (args, extraEnv = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [entry, ...args], {
        cwd: root,
        env: {
          ...process.env,
          HOME: fakeHome,
          PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`,
          TMPDIR: fakeTmp,
          DITTO_API_BASE: cloudUrl,
          DITTO_API_KEY: "ditto_mcp_test",
          DITTO_CONFIG_DIR: fakeCfg,
          CLIPROXY_CONFIG: proxyCfg,
          CLIPROXY_BASE_URL: "",
          CLIPROXY_API_KEY: "",
          DITTO_CLI_AUTO_UPDATE: "0",
          NO_COLOR: "1",
          ...extraEnv,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });

  try {
    // 1. Dry-run detects CLIProxy, masks GEMINI_API_KEY, prints no keys, mints nothing.
    const dry = await runCli(["antigravity", "--cliproxy", "--dry-run", "--endpoint", ALPHA.slug]);
    assert.equal(dry.status, 0, dry.stderr);
    const dryPlan = JSON.parse(dry.stdout);
    assert.equal(dryPlan.inference, "cliproxy");
    assert.equal(dryPlan.env.GOOGLE_GEMINI_BASE_URL, proxyUrl);
    assert.equal(dryPlan.env.GEMINI_API_KEY, "<key>");
    assert.ok(!`${dry.stdout}${dry.stderr}`.includes(LOCAL_KEY));
    assert.ok(!`${dry.stdout}${dry.stderr}`.includes(CLOUD_KEY));
    assert.equal(cloudCalls.filter((c) => c.method === "POST").length, 0);

    // 2. Real launch separates local proxy key (env) from cloud MCP key (temp dir), cleans temp dir, revokes cloud key, persists cliproxy URL only.
    const launched = await runCli(
      ["antigravity", "--cliproxy", "--endpoint", ALPHA.slug, "-p", "hello"],
      { AGY_ADC_AUTH: "1" },
    );
    assert.equal(launched.status, 0, launched.stderr);
    const seen = JSON.parse(launched.stdout);
    assert.equal(seen.base, proxyUrl);
    assert.equal(seen.key, LOCAL_KEY);
    assert.equal(seen.adc, undefined);
    assert.equal(seen.mcpAuth, `Bearer ${CLOUD_KEY}`);
    assert.ok(seen.args.includes("--model"));
    assert.equal(seen.args[seen.args.indexOf("--model") + 1], "gemini-4-hydrogen-medium");
    const settings = JSON.parse(seen.args[seen.args.indexOf("--settings") + 1]);
    assert.equal(settings.modelProvider, "gemini");
    assert.equal(settings.customModelsConfig.customModels["gemini-4-hydrogen-medium"].modelName, "gemini-api://gemini-4-hydrogen-medium");
    assert.equal(cloudCalls.filter((c) => c.method === "DELETE").length, 1);
    assert.ok(cloudCalls.every((c) => !JSON.stringify(c).includes(LOCAL_KEY)));
    assert.ok(proxyCalls.every((c) => !JSON.stringify(c).includes(CLOUD_KEY)));
    assert.deepEqual(readdirSync(fakeTmp).filter((n) => n.startsWith("ditto-antigravity-")), []);

    const sessionFiles = readdirSync(path.join(fakeCfg, "sessions"));
    assert.equal(sessionFiles.length, 1);
    const savedRaw = readFileSync(path.join(fakeCfg, "sessions", sessionFiles[0]), "utf8");
    const saved = JSON.parse(savedRaw);
    assert.equal(saved.cliproxy, `${proxyUrl}/v1`);
    assert.equal(saved.mcpOnly, false);
    assert.equal(saved.model, "gemini-4-hydrogen-medium");
    assert.ok(!savedRaw.includes(LOCAL_KEY) && !savedRaw.includes(CLOUD_KEY));

    // 3. --cliproxy --no-mcp works without attaching an MCP workspace; --mcp-only --no-mcp fails.
    const noMcp = await runCli(["antigravity", "--cliproxy", "--no-mcp", "--endpoint", ALPHA.slug, "-p", "hi"]);
    assert.equal(noMcp.status, 0, noMcp.stderr);
    assert.equal(JSON.parse(noMcp.stdout).mcpAuth, null);
    const nativeNoMcp = await runCli(["antigravity", "--mcp-only", "--no-mcp", "--endpoint", ALPHA.slug, "--dry-run"]);
    assert.equal(nativeNoMcp.status, 1);
    assert.match(nativeNoMcp.stderr, /--mcp-only requires Claude Code or Antigravity with MCP tools enabled/);

    // 4. Resume retains CLIProxy; --no-cliproxy switches to Router; --mcp-only switches to native (persisting mcpOnly: true); --no-mcp-only switches back to Router; --cliproxy switches back to CLIProxy.
    const convId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const sessionsDir = path.join(fakeCfg, "sessions");
    writeFileSync(
      path.join(sessionsDir, "res-cp.json"),
      JSON.stringify({
        id: "res-cp",
        harness: "antigravity",
        harnessSessionId: convId,
        cliproxy: `${proxyUrl}/v1`,
        mcpOnly: false,
        model: "gemini-4-neon",
        endpointId: ALPHA.id,
        endpointSlug: ALPHA.slug,
        cwd: root,
        createdAt: new Date().toISOString(),
        lastLaunchedAt: new Date().toISOString(),
        launches: 1,
      }),
    );
    const resumedCp = await runCli(["antigravity", "--resume", "res-cp", "--dry-run"]);
    assert.equal(resumedCp.status, 0, resumedCp.stderr);
    assert.equal(JSON.parse(resumedCp.stdout).inference, "cliproxy");

    const switchedRouter = await runCli(["antigravity", "--resume", "res-cp", "--no-cliproxy", "--dry-run"]);
    assert.equal(switchedRouter.status, 0, switchedRouter.stderr);
    assert.equal(JSON.parse(switchedRouter.stdout).inference, "router");

    const switchedNative = await runCli(["antigravity", "--resume", "res-cp", "--mcp-only", "-p", "hi"]);
    assert.equal(switchedNative.status, 0, switchedNative.stderr);
    const nativeSeen = JSON.parse(switchedNative.stdout);
    assert.equal(nativeSeen.base, undefined);
    assert.equal(nativeSeen.key, undefined);
    assert.equal(JSON.parse(nativeSeen.args[nativeSeen.args.indexOf("--settings") + 1]).modelProvider, "");
    const switchedRecord = JSON.parse(readFileSync(path.join(sessionsDir, "res-cp.json"), "utf8"));
    assert.equal(switchedRecord.cliproxy, undefined);
    assert.equal(switchedRecord.mcpOnly, true, "switching to --mcp-only must persist mcpOnly: true");

    const nativeStaysNative = await runCli(["antigravity", "--resume", "res-cp", "--dry-run"]);
    assert.equal(nativeStaysNative.status, 0, nativeStaysNative.stderr);
    assert.equal(JSON.parse(nativeStaysNative.stdout).inference, "native");

    const nativeToRouter = await runCli(["antigravity", "--resume", "res-cp", "--no-mcp-only", "--dry-run"]);
    assert.equal(nativeToRouter.status, 0, nativeToRouter.stderr);
    assert.equal(JSON.parse(nativeToRouter.stdout).inference, "router");

    const switchedBackCp = await runCli(["antigravity", "--resume", "res-cp", "--cliproxy", "--dry-run"]);
    assert.equal(switchedBackCp.status, 0, switchedBackCp.stderr);
    assert.equal(JSON.parse(switchedBackCp.stdout).inference, "cliproxy");

    // 5. Mutual exclusion, --budget rejection, proxy 401 fails before cloud, MCP 503 fails closed with key revocation.
    const clash = await runCli(["antigravity", "--cliproxy", "--mcp-only", "--dry-run", "--endpoint", ALPHA.slug]);
    assert.equal(clash.status, 1);
    assert.match(clash.stderr, /choose either --cliproxy or --mcp-only/);

    const budget = await runCli(["antigravity", "--cliproxy", "--budget", "1000", "--dry-run", "--endpoint", ALPHA.slug]);
    assert.equal(budget.status, 1);
    assert.match(budget.stderr, /--budget cannot cap CLIProxy/);

    const beforeCloudCount = cloudCalls.length;
    proxyStatus = 401;
    const authFail = await runCli(["antigravity", "--cliproxy", "--dry-run", "--endpoint", ALPHA.slug]);
    assert.equal(authFail.status, 1);
    assert.match(authFail.stderr, /HTTP 401/);
    assert.equal(cloudCalls.length, beforeCloudCount, "proxy failure stops before any cloud API call");

    proxyStatus = 200;
    mcpError = true;
    const beforeDeleteCount = cloudCalls.filter((c) => c.method === "DELETE").length;
    const mcpFail = await runCli(["antigravity", "--cliproxy", "--endpoint", ALPHA.slug, "-p", "hi"]);
    assert.equal(mcpFail.status, 1);
    assert.match(mcpFail.stderr, /CLIProxy MCP setup failed; no inference Router fallback/);
    assert.equal(cloudCalls.filter((c) => c.method === "DELETE").length, beforeDeleteCount + 1, "revokes minted key on MCP error");
  } finally {
    proxyServer.closeAllConnections();
    proxyServer.close();
    cloudServer.closeAllConnections();
    cloudServer.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("heyditto antigravity Ditto Router end-to-end: any model, default slug, --no-mcp, bridge auth isolation, and cleanup", async () => {
  const CLOUD_KEY = MINTED_PLAINTEXT;
  const cloudCalls = [];

  const cloudServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      cloudCalls.push({ method: req.method, url: req.url, headers: req.headers, body });
      const json = (status, payload) => {
        res.setHeader("content-type", "application/json");
        res.statusCode = status;
        res.end(payload === undefined ? "" : JSON.stringify(payload));
      };
      if (req.url === "/api/v5/inference/endpoints" && req.method === "GET") {
        return json(200, { baseUrl: `http://127.0.0.1:${cloudServer.address().port}/v1`, endpoints: [ALPHA], limit: 5, used: 1 });
      }
      if (listEndpointsStubHandler(req, json)) return;
      if (req.url === `/api/v5/inference/endpoints/${ALPHA.id}/keys` && req.method === "POST") {
        return json(201, {
          id: "key-agy-router",
          endpointId: ALPHA.id,
          name: "cli:antigravity:test",
          keyHint: "rt99",
          key: CLOUD_KEY,
          expiresAt: "2027-09-05T00:00:00Z",
          spendLimitTokens: null,
          spendPeriod: "never",
        });
      }
      if (req.url === "/v1/mcp" && req.method === "GET") {
        return json(200, catalog(false));
      }
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        const reqJson = JSON.parse(body);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `MODEL=${reqJson.model}` }, finish_reason: "stop" }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 } })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      if (req.url === `/api/v5/inference/endpoints/${ALPHA.id}/keys/key-agy-router` && req.method === "DELETE") {
        return json(204);
      }
      json(404, {});
    });
  });

  await new Promise((resolve) => cloudServer.listen(0, "127.0.0.1", resolve));
  const cloudUrl = `http://127.0.0.1:${cloudServer.address().port}`;

  const root = mkdtempSync(path.join(os.tmpdir(), "agy-router-e2e-"));
  const fakeBin = path.join(root, "bin");
  const fakeTmp = path.join(root, "tmp");
  const fakeCfg = path.join(root, "cfg");
  const fakeHome = path.join(root, "home");
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(fakeTmp, { recursive: true });
  mkdirSync(fakeCfg, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });

  const fakeAgy = path.join(fakeBin, "agy");
  writeFileSync(
    fakeAgy,
    `#!${process.execPath}
if (process.argv.includes("--version")) {
  console.log("antigravity 1.5.29");
  process.exit(0);
}
const args = process.argv.slice(2);
const model = args[args.indexOf("--model") + 1];
const base = process.env.GOOGLE_GEMINI_BASE_URL;
const key = process.env.GEMINI_API_KEY;
(async () => {
  const res = await fetch(\`\${base}/v1beta/models/\${model}:streamGenerateContent?alt=sse\`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }),
  });
  const text = await res.text();
  console.log(JSON.stringify({ status: res.status, model, base, key, hasAddDir: args.includes("--add-dir"), text }));
})();
`,
    { mode: 0o755 },
  );

  const entry = path.resolve(import.meta.dirname, "..", "dist", "entry.js");
  const runCli = (args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [entry, ...args], {
        cwd: root,
        env: {
          ...process.env,
          HOME: fakeHome,
          PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`,
          TMPDIR: fakeTmp,
          DITTO_API_BASE: cloudUrl,
          DITTO_API_KEY: "ditto_mcp_test",
          DITTO_CONFIG_DIR: fakeCfg,
          DITTO_CLI_AUTO_UPDATE: "0",
          NO_COLOR: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });

  try {
    // 1. Dry-run defaults to Ditto Router with placeholder bridge URL and masked key.
    const dry = await runCli(["antigravity", "--dry-run", "--endpoint", ALPHA.slug, "--model", "anthropic/claude-opus-5.5"]);
    assert.equal(dry.status, 0, dry.stderr);
    const dryPlan = JSON.parse(dry.stdout);
    assert.equal(dryPlan.inference, "router");
    assert.equal(dryPlan.env.GOOGLE_GEMINI_BASE_URL, "http://127.0.0.1:<router-bridge>");
    assert.equal(dryPlan.env.GEMINI_API_KEY, "<key>");
    assert.ok(!`${dry.stdout}${dry.stderr}`.includes(CLOUD_KEY));

    // 2. Real launch with explicit non-Gemini model routes through loopback bridge to Ditto Router.
    const explicit = await runCli(["antigravity", "--endpoint", ALPHA.slug, "--model", "anthropic/claude-opus-5.5", "-p", "hi"]);
    assert.equal(explicit.status, 0, explicit.stderr);
    const seen = JSON.parse(explicit.stdout);
    assert.equal(seen.status, 200);
    assert.equal(seen.model, "anthropic/claude-opus-5.5");
    assert.ok(seen.base.startsWith("http://127.0.0.1:"));
    assert.notEqual(seen.key, CLOUD_KEY, "bridgeKey isolates real Ditto endpoint key from child env");
    assert.equal(seen.hasAddDir, true);
    assert.match(seen.text, /MODEL=anthropic\/claude-opus-5\.5/);

    const chatCall = cloudCalls.find((c) => c.url === "/v1/chat/completions");
    assert.ok(chatCall);
    assert.equal(chatCall.headers.authorization, `Bearer ${CLOUD_KEY}`);
    assert.equal(chatCall.headers["x-ditto-harness"], "antigravity");
    assert.equal(chatCall.headers["x-ditto-harness-version"], "1.5.29");
    assert.equal(chatCall.headers["x-ditto-tool-surface"], "mcp");
    assert.ok(cloudCalls.some((c) => c.method === "DELETE"));
    assert.deepEqual(readdirSync(fakeTmp).filter((n) => n.startsWith("ditto-antigravity-")), []);

    // 3. Default model (no --model) with --no-mcp sends endpoint slug and omits X-Ditto-Tool-Surface & --add-dir.
    cloudCalls.length = 0;
    const defNoMcp = await runCli(["antigravity", "--endpoint", ALPHA.slug, "--no-mcp", "-p", "hi"]);
    assert.equal(defNoMcp.status, 0, defNoMcp.stderr);
    const seenDef = JSON.parse(defNoMcp.stdout);
    assert.equal(seenDef.status, 200);
    assert.equal(seenDef.model, ALPHA.slug);
    assert.equal(seenDef.hasAddDir, false);
    assert.match(seenDef.text, new RegExp(`MODEL=${ALPHA.slug}`));
    const defChatCall = cloudCalls.find((c) => c.url === "/v1/chat/completions");
    assert.equal(defChatCall.headers["x-ditto-tool-surface"], undefined);
  } finally {
    cloudServer.closeAllConnections();
    cloudServer.close();
    rmSync(root, { recursive: true, force: true });
  }
});
