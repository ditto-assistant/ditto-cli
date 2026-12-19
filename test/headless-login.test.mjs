import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { updateStoredAuth } from "../dist/store.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(predicate, timeoutMs = 8000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(stepMs);
  }
  return false;
}

function runCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        DITTO_API_KEY: "",
        DITTO_CLI_AUTO_UPDATE: "0",
        ...env,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function startDeviceStub({ pollsBeforeFinal = 2, finalResponse }) {
  const calls = [];
  let tokenPolls = 0;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const parsed = body ? JSON.parse(body) : {};
      calls.push({ url: req.url, method: req.method, body: parsed });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/v2/mcp/device-code" && req.method === "POST") {
        res.end(
          JSON.stringify({
            device_code: "secret-device-code-xyz",
            user_code: "ABCD-EFGH",
            verification_url: "https://app.heyditto.ai/device",
            verification_uri_complete: "https://app.heyditto.ai/device?code=ABCD-EFGH",
            expires_in: 600,
            interval: 1,
          }),
        );
        return;
      }
      if (req.url === "/api/v2/mcp/device-token" && req.method === "POST") {
        tokenPolls += 1;
        if (tokenPolls <= pollsBeforeFinal) {
          res.end(JSON.stringify({ error: "authorization_pending" }));
          return;
        }
        res.end(JSON.stringify(finalResponse));
        return;
      }
      res.writeHead(404).end(JSON.stringify({ error: "not_found" }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    calls,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("updateStoredAuth captures authFilePath at entry so a mid-flight DITTO_CONFIG_DIR change cannot clobber another config", async (t) => {
  const dirA = mkdtempSync(path.join(os.tmpdir(), "heyditto-iso-a-"));
  const dirB = mkdtempSync(path.join(os.tmpdir(), "heyditto-iso-b-"));
  const prevDir = process.env.DITTO_CONFIG_DIR;
  t.after(() => {
    if (prevDir === undefined) delete process.env.DITTO_CONFIG_DIR;
    else process.env.DITTO_CONFIG_DIR = prevDir;
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  });

  const liveConfigPath = path.join(dirB, "config.json");
  writeFileSync(liveConfigPath, JSON.stringify({ apiKey: "ditto_mcp_precious" }, null, 2) + "\n", { mode: 0o600 });
  chmodSync(liveConfigPath, 0o600);

  process.env.DITTO_CONFIG_DIR = dirA;
  const writePromise = updateStoredAuth({ hostId: "host-1" });
  // Simulate a test cleanup switching DITTO_CONFIG_DIR back before the async write completes.
  process.env.DITTO_CONFIG_DIR = dirB;
  await writePromise;

  const liveAfter = JSON.parse(readFileSync(liveConfigPath, "utf-8"));
  assert.equal(liveAfter.apiKey, "ditto_mcp_precious", "dirB config must remain untouched");
  assert.equal(liveAfter.hostId, undefined, "dirB config must not receive hostId from dirA");

  const writtenA = JSON.parse(readFileSync(path.join(dirA, "config.json"), "utf-8"));
  assert.equal(writtenA.hostId, "host-1", "dirA config must receive the hostId update");
});

test("non-TTY heyditto login defaults to headless mode, returns URL + code immediately, saves key in background, and worker exits", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "heyditto-headless-ok-"));
  const stub = await startDeviceStub({
    pollsBeforeFinal: 1,
    finalResponse: {
      access_token: "ditto_mcp_headless_approved",
      token_type: "Bearer",
      endpoint: { id: "ep-1", slug: "work-ep" },
      set_default: true,
    },
  });
  let workerPid;
  t.after(async () => {
    if (workerPid && isAlive(workerPid)) {
      try { process.kill(workerPid, "SIGTERM"); } catch {}
    }
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const startedAt = Date.now();
  const res = await runCli(["login", "--json"], { DITTO_API_BASE: stub.base, DITTO_CONFIG_DIR: dir });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(res.code, 0, res.stderr);
  assert.ok(elapsedMs < 5000, `expected immediate return, took ${elapsedMs}ms`);
  assert.ok(!res.stdout.includes("secret-device-code-xyz"), "device_code must never leak to stdout");
  assert.ok(!res.stderr.includes("secret-device-code-xyz"), "device_code must never leak to stderr");

  const payload = JSON.parse(res.stdout);
  workerPid = payload.pid;
  assert.equal(payload.status, "pending");
  assert.equal(payload.userCode, "ABCD-EFGH");
  assert.equal(payload.url, "https://app.heyditto.ai/device?code=ABCD-EFGH");
  assert.equal(payload.configPath, path.join(dir, "config.json"));
  assert.ok(Number.isInteger(workerPid) && workerPid > 0);

  const saved = await waitUntil(() => existsSync(path.join(dir, "config.json")));
  assert.equal(saved, true, "background worker should save config.json upon approval");

  const stored = JSON.parse(readFileSync(path.join(dir, "config.json"), "utf-8"));
  assert.equal(stored.apiKey, "ditto_mcp_headless_approved");
  assert.equal(stored.defaultEndpoint, "work-ep");
  if (process.platform !== "win32") {
    assert.equal(statSync(path.join(dir, "config.json")).mode & 0o777, 0o600);
  }

  const exited = await waitUntil(() => !isAlive(workerPid));
  assert.equal(exited, true, "background worker must exit after saving login");
});

test("headless login background worker self-terminates on denial without saving a key", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "heyditto-headless-denied-"));
  const stub = await startDeviceStub({
    pollsBeforeFinal: 0,
    finalResponse: { error: "access_denied" },
  });
  let workerPid;
  t.after(async () => {
    if (workerPid && isAlive(workerPid)) {
      try { process.kill(workerPid, "SIGTERM"); } catch {}
    }
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const res = await runCli(["login", "--headless", "--keys", "--json"], {
    DITTO_API_BASE: stub.base,
    DITTO_CONFIG_DIR: dir,
  });
  assert.equal(res.code, 0, res.stderr);
  const payload = JSON.parse(res.stdout);
  workerPid = payload.pid;
  assert.equal(stub.calls.find((c) => c.url === "/api/v2/mcp/device-code")?.body.intent, "keys");

  const exited = await waitUntil(() => !isAlive(workerPid));
  assert.equal(exited, true, "background worker must exit on denial");
  assert.equal(existsSync(path.join(dir, "config.json")), false, "no config.json written when denied");
});

test("non-TTY heyditto login --wait polls in the foreground and saves the key", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "heyditto-wait-"));
  const stub = await startDeviceStub({
    pollsBeforeFinal: 1,
    finalResponse: { access_token: "ditto_mcp_wait_approved", token_type: "Bearer" },
  });
  t.after(async () => {
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const res = await runCli(["login", "--wait", "--json"], { DITTO_API_BASE: stub.base, DITTO_CONFIG_DIR: dir });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stderr, /https:\/\/app\.heyditto\.ai\/device\?code=ABCD-EFGH/);
  assert.match(res.stderr, /Code: ABCD-EFGH/);

  const out = JSON.parse(res.stdout);
  assert.equal(out.loggedIn, true);
  assert.equal(out.viaDevice, true);
  const stored = JSON.parse(readFileSync(path.join(dir, "config.json"), "utf-8"));
  assert.equal(stored.apiKey, "ditto_mcp_wait_approved");
});

test("login rejects conflicting headless/wait/key flags before hitting the API", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "heyditto-flags-"));
  try {
    const both = await runCli(["login", "--headless", "--wait"], { DITTO_CONFIG_DIR: dir });
    assert.notEqual(both.code, 0);
    assert.match(both.stderr, /either --headless or --wait, not both/);

    const withKey = await runCli(["login", "ditto_mcp_abc", "--headless"], { DITTO_CONFIG_DIR: dir });
    assert.notEqual(withKey.code, 0);
    assert.match(withKey.stderr, /go with browser device login/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
