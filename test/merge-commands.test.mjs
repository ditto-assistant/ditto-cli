import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const COMPANY = { id: "22222222-2222-2222-2222-222222222222", slug: "acme", name: "Acme", kind: "company", role: "owner" };
const BASE = "/api/v5/review/merge-queue";
const WAITING = { pr: 303, status: "queued", state: "waiting", position: 2, reason: "Ditto Review is running." };
const HOLD = { since: "2026-12-31T00:00:00Z", reason: "Rollout failed on abc1234.", step: "Rollout" };

async function withStub(entries, fn) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = new URL(req.url, "http://127.0.0.1");
      calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: body ? JSON.parse(body) : undefined });
      res.setHeader("content-type", "application/json");
      const json = (status, payload) => { res.statusCode = status; res.end(JSON.stringify(payload)); };
      if (url.pathname === "/api/v5/companies") return json(200, { companies: [COMPANY] });
      if (url.pathname === BASE) {
        const pr = Number(url.searchParams.get("pr"));
        if (pr) return json(200, { repository: "acme/api", entry: entries[pr], hold: HOLD });
        return json(200, { repository: "acme/api", hold: HOLD, line: [WAITING], recent: [entries[1]] });
      }
      if (url.pathname === `${BASE}/entries`) return json(200, { repository: "acme/api", entry: WAITING });
      if (url.pathname === `${BASE}/leave`) return json(200, { pr: 303, status: "left" });
      if (url.pathname === `${BASE}/resume`) return json(200, { held: false });
      return json(404, { message: "no route" });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const run = (...args) => new Promise((resolve) => {
    const home = mkdtempSync(path.join(os.tmpdir(), "ditto-merge-"));
    const child = spawn(process.execPath, [cliPath, "merge", ...args, "--repository", "acme/api", "--org", "acme"], {
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, DITTO_API_KEY: "ditto_mcp_test", DITTO_API_BASE: `http://127.0.0.1:${server.address().port}` },
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
  try { await fn(run, calls); } finally { server.close(); }
}

const MERGED = { pr: 1, status: "merged", mergeCommit: "abcdef1234", after: "passed" };

test("merge <pr> adds the pull request and says that nobody has to wait", async () => {
  await withStub({ 1: MERGED }, async (run, calls) => {
    const out = await run("303");
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /#303\s+2\. in line, waiting\n\s+Ditto Review is running\./);
    const post = calls.find((c) => c.method === "POST");
    assert.deepEqual(post.body, { repository: "acme/api", pr: 303 });
    assert.equal(post.query.company, COMPANY.id);
    await run("add", "#303", "--urgent", "--fixes-base", "--head", "a".repeat(40));
    assert.deepEqual(calls.at(-1).body, { repository: "acme/api", pr: 303, urgent: true, fixesBase: true, head: "a".repeat(40) });
    const before = calls.length;
    assert.notEqual((await run("add", "303", "--head", "abc")).status, 0);
    assert.equal(calls.length, before, "a short commit id is refused before any request");
  });
});

test("merge status of one pull request tells a script what to do", async () => {
  const entries = {
    1: MERGED,
    2: WAITING,
    3: { pr: 3, status: "queued", state: "blocked", position: 1, reason: "A check failed." },
    4: { pr: 4, status: "left", reason: "Somebody took it out." },
    5: { pr: 5, status: "merged", after: "failed" },
  };
  await withStub(entries, async (run) => {
    for (const [pr, want] of [["1", 0], ["2", 2], ["3", 1], ["4", 1], ["5", 1]]) {
      const out = await run("status", pr);
      assert.equal(out.status, want, `#${pr}: ${out.stdout}${out.stderr}`);
      assert.equal(/HELD/.test(out.stdout), pr === "2" || pr === "3", `#${pr}: a hold matters only to those in line`);
    }
  });
});

test("merge status shows the line, leave and resume change it", async () => {
  await withStub({ 1: MERGED }, async (run, calls) => {
    const line = await run("status");
    assert.equal(line.status, 0, line.stderr);
    assert.match(line.stdout, /HELD: Rollout failed on abc1234\./);
    assert.match(line.stdout, /#303[\s\S]*Recently\n#1\s+merged as abcdef1/);
    assert.equal(JSON.parse((await run("status", "--output", "json")).stdout).line.length, 1);
    assert.match((await run("leave", "303")).stdout, /#303 is out/);
    assert.notEqual((await run("resume")).status, 0, "resume needs a reason");
    await run("resume", "--reason", "fixed by hand");
    assert.deepEqual(calls.at(-1), { method: "POST", path: `${BASE}/resume`, query: { company: COMPANY.id }, body: { repository: "acme/api", reason: "fixed by hand" } });
  });
});
