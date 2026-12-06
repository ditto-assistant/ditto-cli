import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const CLOUD_ID = "cloud:0f4d8c3a-51be-4a62-9a14-27c68b11e301";
const MAC_ID = "host:11111111-1111-4111-8111-111111111111";

const COMPUTERS_LIST = {
  threadId: "main",
  kgId: "",
  selectedComputerId: CLOUD_ID,
  primaryComputerId: CLOUD_ID,
  defaultComputerId: CLOUD_ID,
  computers: [
    {
      id: CLOUD_ID,
      kind: "cloud",
      name: "Cloud computer",
      displayName: "Cloud computer",
      presence: "running",
      online: true,
      enabled: true,
      selected: true,
      isPrimary: true,
      controlState: "agent",
      capabilities: { screen: true, input: true, browserCdp: true, shell: true },
    },
    {
      id: MAC_ID,
      hostId: "11111111-1111-4111-8111-111111111111",
      kind: "local",
      name: "MacBook Pro",
      displayName: "MacBook Pro",
      presence: "online",
      online: true,
      enabled: true,
      selected: false,
      isPrimary: false,
      controlState: "agent",
      capabilities: { screen: true, input: true, browserCdp: true, shell: false },
    },
  ],
};

function startStub() {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      calls.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : undefined });
      res.setHeader("content-type", "application/json");
      const json = (status, payload) => {
        res.statusCode = status;
        res.end(JSON.stringify(payload));
      };
      if (req.method === "GET" && req.url?.startsWith("/api/v5/computers?")) {
        return json(200, COMPUTERS_LIST);
      }
      if (req.method === "PUT" && req.url === "/api/v5/computers/primary") {
        const parsed = JSON.parse(body);
        return json(200, { primaryComputerId: parsed.computerId, defaultComputerId: CLOUD_ID });
      }
      if (req.method === "GET" && req.url?.startsWith("/api/v5/computers/actions")) {
        return json(200, {
          actions: [
            {
              id: "act-1",
              computerId: CLOUD_ID,
              computerName: "Cloud computer",
              computerKind: "cloud",
              chatId: "main",
              toolName: "computer_browser",
              actionClass: "observe",
              summary: "Snapshot on Cloud computer",
              decision: "granted",
              outcome: "succeeded",
              createdAt: "2026-12-05T18:00:00Z",
            },
            {
              id: "act-2",
              computerId: MAC_ID,
              computerName: "MacBook Pro",
              computerKind: "local",
              chatId: "main",
              toolName: "computer_click",
              actionClass: "act",
              summary: "Click Save on MacBook Pro",
              decision: "approved",
              outcome: "succeeded",
              createdAt: "2026-12-05T18:01:00Z",
            },
          ],
        });
      }
      if (req.method === "POST" && req.url === "/api/v5/computers/run") {
        const parsed = JSON.parse(body);
        if (parsed.computer === "Studio") {
          return json(409, {
            code: "computer_asleep",
            message: '"Studio" is asleep. Ditto never wakes or acts on a sleeping Mac silently.',
          });
        }
        return json(200, {
          ok: true,
          computerId: parsed.computer === "cloud" ? CLOUD_ID : MAC_ID,
          computerName: parsed.computer === "cloud" ? "Cloud computer" : "MacBook Pro",
          computerKind: parsed.computer === "cloud" ? "cloud" : "local",
          toolName: parsed.action,
          actionId: "act-run-1",
          decision: "granted",
          outcome: "succeeded",
          result: { tabs: 2 },
        });
      }
      if (req.method === "POST" && req.url === `/api/v5/computers/${encodeURIComponent(MAC_ID)}/control/take-over`) {
        const parsed = body ? JSON.parse(body) : {};
        const allowed = new Set(["kgId", "chatId", "reason"]);
        const unknown = Object.keys(parsed).filter((k) => !allowed.has(k));
        if (unknown.length > 0) {
          return json(400, { message: `unknown field(s): ${unknown.join(", ")}` });
        }
        return json(200, { computerId: MAC_ID, state: "human" });
      }
      if (req.method === "POST" && req.url === `/api/v5/computers/${encodeURIComponent(MAC_ID)}/stop`) {
        return json(200, { computerId: MAC_ID, kind: "local", stopped: true, revokedGrantsCount: 1, cancelledApprovalsCount: 0 });
      }
      if (req.method === "POST" && req.url === "/api/v5/computers/stop-all") {
        return json(200, { disabledHostIds: ["11111111-1111-4111-8111-111111111111"], disabledCount: 1, revokedGrantsCount: 2, cancelledApprovalsCount: 1, cloudPaused: true });
      }
      return json(404, { message: `unexpected route ${req.method} ${req.url}` });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        calls,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function runCLI(args, baseUrl) {
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), "heyditto-comp-test-"));
  const cfgDir = path.join(tmpHome, ".config", "heyditto");
  writeFileSync(path.join(tmpHome, ".heyditto-test"), "1");
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: {
        ...process.env,
        HOME: tmpHome,
        XDG_CONFIG_HOME: path.join(tmpHome, ".config"),
        DITTO_API_BASE: baseUrl,
        DITTO_API_KEY: "ditto_mcp_test_key",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr, cfgDir }));
  });
}

test("heyditto computers list, primary, activity, run, control, and stop", async () => {
  const stub = await startStub();
  try {
    // 1. list
    let res = await runCLI(["computers", "list"], stub.baseUrl);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /Cloud computer \(cloud\) — running \[default, selected\]/);
    assert.match(res.stdout, /MacBook Pro \(local\) — online/);

    // 2. primary by display name resolves canonical host ID
    res = await runCLI(["computers", "primary", "MacBook Pro", "--output", "json"], stub.baseUrl);
    assert.equal(res.code, 0, res.stderr);
    const prim = JSON.parse(res.stdout);
    assert.equal(prim.primaryComputerId, MAC_ID);

    // 3. activity lists multi-computer steps with computer names
    res = await runCLI(["computers", "activity", "--thread", "main"], stub.baseUrl);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /\[Cloud computer\] Snapshot on Cloud computer/);
    assert.match(res.stdout, /\[MacBook Pro\] Click Save on MacBook Pro/);

    // 4. run on cloud
    res = await runCLI(["computers", "run", "cloud", "computer_browser", "--args", '{"action":"tabs"}', "--output", "json"], stub.baseUrl);
    assert.equal(res.code, 0, res.stderr);
    const runOut = JSON.parse(res.stdout);
    assert.equal(runOut.ok, true);
    assert.equal(runOut.computerName, "Cloud computer");

    // 5. run on asleep Mac exits non-zero with clear message
    res = await runCLI(["computers", "run", "Studio", "computer_get_desktop_state"], stub.baseUrl);
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /Studio.*asleep/i);

    // 6. control take-over by Mac name with --thread sends chatId (strict backend schema),
    //    and hand-back/resume are refused as human-only.
    res = await runCLI(["computers", "control", "MacBook Pro", "take-over", "--note", "manual", "--thread", "thread-42"], stub.baseUrl);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /control state is human/);

    res = await runCLI(["computers", "control", "MacBook Pro", "hand-back"], stub.baseUrl);
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /human-only/i);

    res = await runCLI(["computers", "control", "MacBook Pro", "resume"], stub.baseUrl);
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /human-only/i);

    // 7. per-computer stop and stop --all
    res = await runCLI(["computers", "stop", "MacBook Pro"], stub.baseUrl);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /revoked 1 grant/);

    res = await runCLI(["computers", "stop", "--all"], stub.baseUrl);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /Stopped all computers: 1 Mac\(s\) disabled/);

    // 8. Reject empty computer targets and out-of-range timeouts
    res = await runCLI(["computers", "control", "   ", "take-over"], stub.baseUrl);
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /computer target cannot be empty/);

    res = await runCLI(["computers", "run", "cloud", "computer_browser", "--timeout", "301"], stub.baseUrl);
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /between 1 and 300/);

    res = await runCLI(["computers", "stop", "MacBook Pro", "--all"], stub.baseUrl);
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /cannot combine a computer target with --all/i);
  } finally {
    await stub.close();
  }
});
