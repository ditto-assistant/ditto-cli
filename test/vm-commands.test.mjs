import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { parseDurationSeconds, parseKeyValueArgs } from "../dist/vm-commands.js";
import { startLocalPortForward } from "../dist/vm-forward.js";
import { buildCleanTarGz, listGitSyncFiles } from "../dist/vm-tar.js";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function runCLI(args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: {
        ...process.env,
        DITTO_CLI_AUTO_UPDATE: "0",
        DITTO_CONFIG_DIR: "/tmp/heyditto-vm-tests",
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => err.push(c));
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({
        status,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

function makeTempGitRepo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "heyditto-vm-git-"));
  const git = (...args) => {
    const res = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  };
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(path.join(dir, ".gitignore"), ".env\nnode_modules/\n");
  writeFileSync(path.join(dir, ".env"), "SECRET_KEY=never-send\n");
  writeFileSync(path.join(dir, "main.go"), "package main\nfunc main() {}\n");
  writeFileSync(path.join(dir, "notes.txt"), "untracked-note\n");
  mkdirSync(path.join(dir, "newdir"));
  writeFileSync(path.join(dir, "newdir", "nested.ts"), "export const x = 1;\n");
  mkdirSync(path.join(dir, "nested-repo"));
  spawnSync("git", ["-C", path.join(dir, "nested-repo"), "init", "-q"]);
  writeFileSync(path.join(dir, "nested-repo", "inner.txt"), "do-not-send\n");
  git("add", ".gitignore", "main.go");
  return dir;
}

test("parseDurationSeconds parses integers and units", () => {
  assert.equal(parseDurationSeconds("14400", "--ttl"), 14400);
  assert.equal(parseDurationSeconds("30m", "--ttl"), 1800);
  assert.equal(parseDurationSeconds("4h", "--ttl"), 14400);
  assert.equal(parseDurationSeconds("1d", "--ttl"), 86400);
  assert.throws(() => parseDurationSeconds("nope", "--ttl"), /must be seconds or a duration/);
});

test("parseKeyValueArgs handles KEY=VALUE and env passthrough", () => {
  process.env.DITTO_TEST_ENV_PASS = "secret123";
  try {
    assert.deepEqual(parseKeyValueArgs(["FOO=bar", "DITTO_TEST_ENV_PASS"], "--env"), {
      FOO: "bar",
      DITTO_TEST_ENV_PASS: "secret123",
    });
    assert.throws(() => parseKeyValueArgs(["BADLABEL"], "--label"), /expects KEY=VALUE/);
  } finally {
    delete process.env.DITTO_TEST_ENV_PASS;
  }
});

test("listGitSyncFiles and buildCleanTarGz respect git index, exclude .env & nested repos, and omit xattr spam", async () => {
  const repoDir = makeTempGitRepo();
  try {
    const defaultList = listGitSyncFiles(repoDir, false);
    assert.deepEqual([...defaultList.files].sort(), [".gitignore", "main.go"]);
    assert.deepEqual([...defaultList.untrackedFiles].sort(), ["newdir/nested.ts", "notes.txt"]);
    assert.ok(defaultList.nestedRepos.some((r) => r.startsWith("nested-repo")));

    const withUntracked = listGitSyncFiles(repoDir, true);
    assert.deepEqual([...withUntracked.files].sort(), [".gitignore", "main.go", "newdir/nested.ts", "notes.txt"]);
    assert.ok(!withUntracked.files.includes(".env"));
    assert.ok(!withUntracked.files.some((f) => f.includes("nested-repo")));

    const tarGz = await buildCleanTarGz(repoDir, defaultList.files);
    const tarRaw = gunzipSync(tarGz).toString("latin1");
    assert.ok(tarRaw.includes("main.go"));
    assert.ok(!tarRaw.includes("SECRET_KEY=never-send"));
    assert.ok(!tarRaw.includes("._main.go"));
    assert.ok(!tarRaw.includes("LIBARCHIVE.xattr.com.apple.provenance"));
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("vm and sandbox --help work without auth", async () => {
  const vmHelp = await runCLI(["vm", "--help"], { DITTO_API_KEY: "" });
  assert.equal(vmHelp.status, 0);
  assert.match(vmHelp.stdout, /\bpick\b/);
  assert.match(vmHelp.stdout, /\bpush\b/);
  assert.match(vmHelp.stdout, /\brun\b/);
  assert.match(vmHelp.stdout, /\bprune\b/);
  assert.match(vmHelp.stdout, /\bidle-stop\b/);
  assert.match(vmHelp.stdout, /\bforward\b/);

  const aliasHelp = await runCLI(["sandbox", "--help"], { DITTO_API_KEY: "" });
  assert.equal(aliasHelp.status, 0);
  assert.match(aliasHelp.stdout, /\bpick\b/);
});

test("end-to-end vm CLI commands against mock Compute Router API", async () => {
  const requests = [];
  const vmObj = {
    id: "11111111-2222-3333-4444-555555555555",
    userId: "user-1",
    visibility: "private",
    name: "ditto-build-large-abc123",
    size: "large",
    provider: "cathedral",
    providerSandboxId: "sb-1",
    workDir: "/work",
    state: "running",
    ttlSeconds: 14400,
    idleTimeoutSeconds: 1800,
    expiresAt: "2026-12-13T00:00:00Z",
    lastActiveAt: "2026-12-12T18:00:00Z",
    startedAt: "2026-12-12T17:00:00Z",
    totalActiveSeconds: 3600,
    estimatedCostMicroUsd: 72000,
    estimatedCostUsd: 0.072,
    createdAt: "2026-12-12T17:00:00Z",
    updatedAt: "2026-12-12T18:00:00Z",
  };

  let uploadedTar = null;
  let lastPickBody = null;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const buf = Buffer.concat(chunks);
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      requests.push({ method: req.method, path: url.pathname, search: url.search, auth: req.headers.authorization });

      if (req.method === "POST" && url.pathname === "/api/v5/compute/vms/pick") {
        lastPickBody = JSON.parse(buf.toString("utf8"));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ vm: vmObj, action: "reused", otherRunning: 1, otherStopped: 2 }));
        return;
      }
      if (req.method === "POST" && url.pathname === `/api/v5/compute/vms/${vmObj.id}/sync`) {
        uploadedTar = buf;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            remotePath: "/work/ws/demo-20261212-180000-abcdef",
            workspaceName: "demo-20261212-180000-abcdef",
            files: 2,
            compressedBytes: buf.length,
            uncompressedBytes: 64,
            durationMs: 42,
          }),
        );
        return;
      }
      if (req.method === "POST" && url.pathname === `/api/v5/compute/vms/${vmObj.id}/exec`) {
        const body = JSON.parse(buf.toString("utf8"));
        if (body.stream) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ type: "started", execId: "ex1" })}\n\n`);
          if (body.command?.[0] === "drop-stream") {
            res.write(`data: ${JSON.stringify({ type: "stdout", data: "partial\n" })}\n\n`);
            res.end();
            return;
          }
          if (body.command?.[0] === "hang-stream") {
            // Keep open silently until client timeout or SIGINT cancels the stream.
            return;
          }
          if (body.command?.[0] === "exit-then-hang") {
            res.write(`data: ${JSON.stringify({ type: "stdout", data: "completed-before-eof\n" })}\n\n`);
            res.write(`data: ${JSON.stringify({ type: "exit", exitCode: 7, durationMs: 55 })}\n\n`);
            // Intentionally keep connection open after exit event.
            return;
          }
          if (body.command?.[0] === "slow-unbounded") {
            setTimeout(() => {
              res.write(`data: ${JSON.stringify({ type: "stdout", data: "unbounded-ok\n" })}\n\n`);
              res.write(`data: ${JSON.stringify({ type: "exit", exitCode: 0, durationMs: 120 })}\n\n`);
              res.end();
            }, 120);
            return;
          }
          res.write(`data: ${JSON.stringify({ type: "stdout", data: "running tests...\n" })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: "stderr", data: "FAIL pkg/foo\n" })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: "heartbeat" })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: "exit", exitCode: 42, durationMs: 321 })}\n\n`);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ stdout: "ok\n", stderr: "", exitCode: 0, durationMs: 12 }));
        return;
      }
      if (req.method === "POST" && url.pathname === `/api/v5/compute/vms/${vmObj.id}/ports`) {
        const body = JSON.parse(buf.toString("utf8"));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ port: { port: body.port, proxyPath: `/api/v5/compute/vms/${vmObj.id}/ports/${body.port}/proxy` } }));
        return;
      }
      if (req.method === "DELETE" && url.pathname.startsWith(`/api/v5/compute/vms/${vmObj.id}/ports/`)) {
        const portNum = url.pathname.split("/").pop();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ closed: portNum !== "9999", port: Number(portNum) }));
        return;
      }
      if (req.method === "POST" && url.pathname === `/api/v5/compute/vms/${vmObj.id}/prune`) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            vmId: vmObj.id,
            apply: true,
            beforeFreeGiB: 15.0,
            afterFreeGiB: 42.5,
            workspaces: { inspected: 3, pruned: 2, spared: 1, wouldPrune: 0 },
            containers: { inspected: 1, pruned: 1, spared: 0, wouldPrune: 0 },
            volumes: { inspected: 0, pruned: 0, spared: 0, wouldPrune: 0 },
            caches: { inspected: 1, pruned: 0, spared: 1, wouldPrune: 0 },
            tmpGoBuild: { inspected: 0, pruned: 0, spared: 0, wouldPrune: 0 },
            totalInspected: 5,
            totalPruned: 3,
            totalSpared: 2,
            wouldPrune: 0,
          }),
        );
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/v5/compute/vms/idle-stop") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            apply: true,
            inspected: 2,
            stopped: 1,
            spared: 1,
            failed: 0,
            decisions: [
              { vmId: vmObj.id, name: vmObj.name, action: "stopped", reason: "idle >= 30 min" },
            ],
          }),
        );
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/v5/compute/vms/usage") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            days: 30,
            runningCount: 1,
            stoppedCount: 0,
            totalActiveSeconds: 3600,
            estimatedCostMicroUsd: 72000,
            estimatedCostUsd: 0.072,
            vms: [vmObj],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseEnv = {
    DITTO_API_BASE: `http://127.0.0.1:${port}`,
    DITTO_API_KEY: "ditto_mcp_test_key",
  };
  const repoDir = makeTempGitRepo();

  try {
    // 1. pick prints bare VM ID on stdout
    const pick = await runCLI(["vm", "pick", "--size", "large"], baseEnv);
    assert.equal(pick.status, 0, pick.stderr);
    assert.equal(pick.stdout.trim(), vmObj.id);
    assert.match(pick.stderr, /pick: reused/);

    // 2. push packs clean git index tar.gz and prints remote path on stdout
    const push = await runCLI(["vm", "push", vmObj.id, repoDir, "--slug", "demo"], baseEnv);
    assert.equal(push.status, 0, push.stderr);
    assert.equal(push.stdout.trim(), "/work/ws/demo-20261212-180000-abcdef");
    assert.ok(uploadedTar && uploadedTar.length > 0);
    const unpackedPush = gunzipSync(uploadedTar).toString("latin1");
    assert.ok(unpackedPush.includes("main.go"));
    assert.ok(!unpackedPush.includes("SECRET_KEY=never-send"));

    // 3. streaming run forwards stdout, stderr, and exits with exact remote code 42
    const run = await runCLI(["vm", "run", vmObj.id, "--cwd", "ws/demo", "--", "go", "test", "./..."], baseEnv);
    assert.equal(run.status, 42);
    assert.equal(run.stdout, "running tests...\n");
    assert.equal(run.stderr, "FAIL pkg/foo\n");

    // 4. prune prints inspected=/pruned=/spared=
    const prune = await runCLI(["vm", "prune", vmObj.id, "--apply"], baseEnv);
    assert.equal(prune.status, 0, prune.stderr);
    assert.match(prune.stdout, /inspected=5 pruned=3 spared=2/);
    assert.match(prune.stdout, /free 15\.0 -> 42\.5 GiB/);

    // 5. idle-stop prints inspected=/stopped=/spared=/failed=
    const idle = await runCLI(["vm", "idle-stop", "--minutes", "30", "--apply"], baseEnv);
    assert.equal(idle.status, 0, idle.stderr);
    assert.match(idle.stdout, /idle-stop: inspected=2 stopped=1 spared=1 failed=0/);

    // 6. usage prints JSON cleanly
    const usage = await runCLI(["vm", "usage", "--json"], baseEnv);
    assert.equal(usage.status, 0, usage.stderr);
    const parsedUsage = JSON.parse(usage.stdout);
    assert.equal(parsedUsage.totalActiveSeconds, 3600);
    assert.equal(parsedUsage.estimatedCostMicroUsd, 72000);

    // 7. malformed --hours is rejected client-side without calling API
    const beforeMalformed = requests.length;
    const badExtend = await runCLI(["vm", "extend", vmObj.id, "--hours", "2oops"], baseEnv);
    assert.notEqual(badExtend.status, 0);
    assert.match(badExtend.stderr, /--hours must be a positive number/);
    assert.equal(requests.length, beforeMalformed);

    // 8. SSE EOF without an exit event surfaces a transport error
    const dropped = await runCLI(["vm", "run", vmObj.id, "--", "drop-stream"], baseEnv);
    assert.notEqual(dropped.status, 0);
    assert.match(dropped.stderr, /exec stream ended without an exit event/);

    // 9. forward deletes the remote port if binding the local port fails
    const blocker = http.createServer();
    await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const busyPort = blocker.address().port;
    try {
      const fwdFail = await runCLI(
        ["vm", "forward", vmObj.id, "--remote", "5173", "--local", String(busyPort)],
        baseEnv,
      );
      assert.notEqual(fwdFail.status, 0);
      assert.ok(
        requests.some((r) => r.method === "DELETE" && r.path === `/api/v5/compute/vms/${vmObj.id}/ports/5173`),
        "expected remote port cleanup DELETE on local bind failure",
      );
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }

    // 10. malformed --min-free-gib is rejected before hitting API; 0 still sets skipDiskGuard
    const beforeBadPick = requests.length;
    const badPick = await runCLI(["vm", "pick", "--min-free-gib", "0typo"], baseEnv);
    assert.notEqual(badPick.status, 0);
    assert.match(badPick.stderr, /--min-free-gib must be a non-negative number/);
    assert.equal(requests.length, beforeBadPick);

    const zeroPick = await runCLI(["vm", "pick", "--min-free-gib", "0"], baseEnv);
    assert.equal(zeroPick.status, 0, zeroPick.stderr);
    assert.equal(lastPickBody?.skipDiskGuard, true);

    // 11. vm port close reports clearly when closed=false
    const notOpenClose = await runCLI(["vm", "port", "close", vmObj.id, "9999"], baseEnv);
    assert.equal(notOpenClose.status, 0, notOpenClose.stderr);
    assert.match(notOpenClose.stdout, /was not open/);

    // 12. stalled SSE stream times out instead of hanging forever
    const stalled = await runCLI(
      ["vm", "run", vmObj.id, "--timeout", "1", "--", "hang-stream"],
      { ...baseEnv, DITTO_VM_EXEC_STREAM_GRACE_MS: "50" },
    );
    assert.notEqual(stalled.status, 0);
    assert.match(stalled.stderr, /exec stream timed out/);

    // 13. SIGINT during streamed exec waits for the /exec request and maps to exit code 130
    const beforeSigIntExecs = requests.filter(
      (r) => r.method === "POST" && r.path === `/api/v5/compute/vms/${vmObj.id}/exec`,
    ).length;
    const interrupted = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [cliPath, "vm", "run", vmObj.id, "--timeout", "30", "--", "hang-stream"],
        {
          env: { ...process.env, DITTO_CLI_AUTO_UPDATE: "0", DITTO_CONFIG_DIR: "/tmp/heyditto-vm-tests", ...baseEnv },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const errChunks = [];
      child.stderr.on("data", (c) => errChunks.push(c));
      child.on("error", reject);
      const poll = setInterval(() => {
        const seen = requests.filter(
          (r) => r.method === "POST" && r.path === `/api/v5/compute/vms/${vmObj.id}/exec`,
        ).length;
        if (seen > beforeSigIntExecs) {
          clearInterval(poll);
          child.kill("SIGINT");
        }
      }, 10);
      child.on("close", (status) => {
        clearInterval(poll);
        resolve({ status, stderr: Buffer.concat(errChunks).toString("utf8") });
      });
    });
    assert.equal(interrupted.status, 130, interrupted.stderr);
    assert.match(interrupted.stderr, /interrupted/);

    // 14. SSE exit event received before stream closes returns completed result when deadline fires
    const exitBeforeHang = await runCLI(
      ["vm", "run", vmObj.id, "--timeout", "1", "--", "exit-then-hang"],
      { ...baseEnv, DITTO_VM_EXEC_STREAM_GRACE_MS: "50" },
    );
    assert.equal(exitBeforeHang.status, 7, exitBeforeHang.stderr);
    assert.equal(exitBeforeHang.stdout, "completed-before-eof\n");

    // 15. --timeout 0 leaves the client stream deadline unbounded
    const unbounded = await runCLI(
      ["vm", "run", vmObj.id, "--timeout", "0", "--", "slow-unbounded"],
      { ...baseEnv, DITTO_VM_EXEC_STREAM_GRACE_MS: "10" },
    );
    assert.equal(unbounded.status, 0, unbounded.stderr);
    assert.equal(unbounded.stdout, "unbounded-ok\n");
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
  }
});

test("startLocalPortForward enforces capability token, loopback host/origin checks, strips hop-by-hop headers, and cleans up sockets", async () => {
  let seenAuth = "";
  let seenUrl = "";
  let seenCustomHop = undefined;
  let seenFwdToken = undefined;
  let upstreamHits = 0;
  let upstreamAborted = false;
  let resolveAborted;
  const abortedPromise = new Promise((r) => {
    resolveAborted = r;
  });
  let upgradeClosedUpstream = false;
  let resolveUpgradeClosed;
  const upgradeClosedPromise = new Promise((r) => {
    resolveUpgradeClosed = r;
  });

  const apiServer = http.createServer((req, res) => {
    upstreamHits++;
    seenAuth = req.headers.authorization ?? "";
    seenUrl = req.url ?? "";
    seenCustomHop = req.headers["x-hop-secret"];
    seenFwdToken = req.headers["x-ditto-forward-token"];
    if (req.url?.includes("/slow")) {
      req.on("close", () => {
        if (!res.writableEnded) {
          upstreamAborted = true;
          resolveAborted();
        }
      });
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.write("chunk1");
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/plain",
      Connection: "close, X-Up-Hop",
      "X-Up-Hop": "should-strip",
    });
    res.end("proxied-ok");
  });
  const apiUpgradeSockets = new Set();
  apiServer.on("upgrade", (req, socket) => {
    upstreamHits++;
    seenUrl = req.url ?? "";
    apiUpgradeSockets.add(socket);
    socket.resume();
    socket.on("end", () => {
      socket.write("half-close-reply");
      socket.end();
    });
    socket.on("close", () => {
      apiUpgradeSockets.delete(socket);
      upgradeClosedUpstream = true;
      resolveUpgradeClosed();
    });
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
  });
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  const apiPort = apiServer.address().port;

  const fwd = await startLocalPortForward({
    apiBaseUrl: `http://127.0.0.1:${apiPort}`,
    apiKey: "ditto_mcp_fwd_key",
    vmId: "vm-123",
    remotePort: 5173,
    localPort: 0,
  });

  try {
    // 1. Unauthenticated HTTP request is rejected (401) without reaching upstream.
    const unauth = await fetch(`${fwd.url}/hello`);
    assert.equal(unauth.status, 401);
    assert.equal(upstreamHits, 0);

    // 2. DNS-rebinding Host header is rejected (403) without reaching upstream.
    const badHost = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: fwd.localPort,
          path: "/hello",
          headers: { Host: "evil.example:5173", "X-Ditto-Forward-Token": fwd.token },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(badHost, 403);
    assert.equal(upstreamHits, 0);

    // 3. Browser launch URL exchanges query token for port-scoped SameSite=Strict HttpOnly cookie,
    // even when a stale cookie is already present, and preserves special chars (& and #) in tokens.
    const cookieName = `_ditto_fwd_auth_${fwd.localPort}`;
    const boot = await fetch(fwd.authUrl, {
      redirect: "manual",
      headers: { Cookie: `${cookieName}=stale-old-token` },
    });
    assert.equal(boot.status, 302);
    const setCookie = boot.headers.get("set-cookie") ?? "";
    assert.match(setCookie, new RegExp(`${cookieName}=.*HttpOnly; SameSite=Strict`));
    assert.equal(boot.headers.get("location"), "/");

    // 3b. Malformed absolute-form request target returns 400 without crashing the forwarder.
    const malformedResp = await new Promise((resolve, reject) => {
      const sock = net.connect({ host: "127.0.0.1", port: fwd.localPort }, () => {
        sock.write(`GET http://[ HTTP/1.1\r\nHost: 127.0.0.1:${fwd.localPort}\r\nConnection: close\r\n\r\n`);
      });
      let data = "";
      sock.on("data", (c) => {
        data += c.toString("utf8");
      });
      sock.on("end", () => resolve(data.split("\r\n")[0]));
      sock.on("error", reject);
    });
    assert.match(malformedResp, /400 Bad Request/);

    // 3c. Concurrent forward on a second port with special chars (& and #) in token does not collide cookies.
    const fwd2 = await startLocalPortForward({
      apiBaseUrl: `http://127.0.0.1:${apiPort}`,
      apiKey: "ditto_mcp_fwd_key",
      vmId: "vm-123",
      remotePort: 5174,
      localPort: 0,
      token: "tok&with#special=chars",
    });
    try {
      const boot2 = await fetch(fwd2.authUrl, { redirect: "manual" });
      assert.equal(boot2.status, 302);
      const cookie1Pair = setCookie.split(";")[0];
      const cookie2Pair = (boot2.headers.get("set-cookie") ?? "").split(";")[0];
      const combinedCookies = `${cookie1Pair}; ${cookie2Pair}`;
      const r1 = await fetch(`${fwd.url}/hello`, { headers: { Cookie: combinedCookies } });
      const r2 = await fetch(`${fwd2.url}/hello`, { headers: { Cookie: combinedCookies } });
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
    } finally {
      await fwd2.close();
    }

    // 3d. Raw dot-segment paths are preserved verbatim without URL normalization.
    const dotStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: fwd.localPort,
          path: "/api/../v1/raw?keep=1&_ditto_fwd_token=" + encodeURIComponent(fwd.token),
          headers: { "X-Ditto-Forward-Token": fwd.token },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(dotStatus, 200);
    assert.equal(seenUrl, "/api/v5/compute/vms/vm-123/ports/5173/proxy/api/../v1/raw?keep=1");

    // 4. Authenticated HTTP request strips hop-by-hop headers & forward token before reaching upstream.
    const { status, body, headers } = await new Promise((resolve, reject) => {
      const req = http.request(
        `${fwd.url}/hello?x=1`,
        {
          headers: {
            "X-Ditto-Forward-Token": fwd.token,
            Connection: "X-Hop-Secret",
            "X-Hop-Secret": "strip-me",
            "Keep-Alive": "timeout=5",
          },
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () =>
            resolve({
              status: res.statusCode,
              body: Buffer.concat(chunks).toString("utf8"),
              headers: res.headers,
            }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 200);
    assert.equal(body, "proxied-ok");
    assert.equal(seenAuth, "Bearer ditto_mcp_fwd_key");
    assert.equal(seenUrl, "/api/v5/compute/vms/vm-123/ports/5173/proxy/hello?x=1");
    assert.equal(seenCustomHop, undefined);
    assert.equal(seenFwdToken, undefined);
    assert.equal(headers["x-up-hop"], undefined);

    // 5. Cross-origin and unauthenticated WebSocket upgrades are rejected without reaching upstream.
    const hitsBeforeWs = upstreamHits;
    const sendRawUpgrade = (extraHeaders) =>
      new Promise((resolve, reject) => {
        const sock = net.connect({ host: "127.0.0.1", port: fwd.localPort }, () => {
          sock.write(
            `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${fwd.localPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n${extraHeaders}\r\n`,
          );
        });
        let data = "";
        sock.on("data", (c) => {
          data += c.toString("utf8");
          if (data.includes("\r\n\r\n")) {
            resolve({ header: data.split("\r\n")[0], sock });
          }
        });
        sock.on("error", reject);
      });

    const crossOriginWs = await sendRawUpgrade(`Origin: https://evil.example\r\nX-Ditto-Forward-Token: ${fwd.token}\r\n`);
    assert.match(crossOriginWs.header, /403 Forbidden/);
    crossOriginWs.sock.destroy();

    const unauthWs = await sendRawUpgrade(`Origin: http://127.0.0.1:${fwd.localPort}\r\n`);
    assert.match(unauthWs.header, /401 Unauthorized/);
    unauthWs.sock.destroy();
    assert.equal(upstreamHits, hitsBeforeWs);

    // 6. Same-origin authenticated WebSocket upgrade preserves TCP half-close data delivery and closes upstream.
    const okWs = await sendRawUpgrade(
      `Origin: http://127.0.0.1:${fwd.localPort}\r\nX-Ditto-Forward-Token: ${fwd.token}\r\n`,
    );
    assert.match(okWs.header, /101 Switching Protocols/);
    const halfCloseData = new Promise((resolve) => {
      let buf = "";
      okWs.sock.on("data", (c) => {
        buf += c.toString("utf8");
      });
      okWs.sock.on("end", () => resolve(buf));
    });
    okWs.sock.end();
    const replyAfterHalfClose = await Promise.race([
      halfCloseData,
      new Promise((_, rej) => setTimeout(() => rej(new Error("missing half-close reply")), 2000)),
    ]);
    assert.equal(replyAfterHalfClose, "half-close-reply");
    await Promise.race([
      upgradeClosedPromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error("upstream upgrade socket was not closed")), 2000)),
    ]);
    assert.equal(upgradeClosedUpstream, true);

    // 7. Abort local HTTP client mid-response -> upstream request must be destroyed.
    const ac = new AbortController();
    const slowPromise = fetch(`${fwd.url}/slow`, {
      signal: ac.signal,
      headers: { "X-Ditto-Forward-Token": fwd.token },
    })
      .then((res) => res.text())
      .catch(() => {});
    setTimeout(() => ac.abort(), 40);
    await slowPromise;
    await Promise.race([
      abortedPromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error("upstream was not aborted")), 2000)),
    ]);
    assert.equal(upstreamAborted, true);
  } finally {
    for (const sock of apiUpgradeSockets) {
      sock.destroy();
    }
    await fwd.close();
    await new Promise((resolve) => {
      apiServer.close(resolve);
      apiServer.closeAllConnections?.();
    });
  }
});
