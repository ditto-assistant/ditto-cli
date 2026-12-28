import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const COMPANY = { id: "22222222-2222-2222-2222-222222222222", slug: "omni-aura", name: "Omni Aura", kind: "company", role: "owner" };
const REPO = {
  id: "33333333-3333-3333-3333-333333333333", fullName: "ditto-assistant/console", endpointId: "44444444-4444-4444-4444-444444444444",
  revision: 7, enabled: true, verify: true, reviewDrafts: false, postSummary: true, autofixCi: false, allowFixCommand: true,
  resolveFixedThreads: true, reviewVerdicts: true, blockingSeverity: "high", instructions: "be strict", mode: "suggest",
  trigger: "push", minSeverity: "medium", pathFilters: ["!docs/**"], pathInstructions: [], budgetCents: 200, maxMinutes: 10,
  minConfidence: 70, maxComments: 30, autofixMaxPushes: 2, monthlyBudgetUsd: null, lastPolledAt: "x", spend: { cents: 1 },
};

const RUN = { id: "55555555-5555-5555-5555-555555555555", repositoryId: REPO.id, prNumber: 88,
  status: "completed", headSha: "a".repeat(40), attempts: 0, summary: { posted: 1 },
  reviewUrl: "https://github.com/ditto-assistant/console/pull/88#pullrequestreview-1" };


const FRUN = { id: "66666666-6666-6666-6666-666666666666", prNumber: 12, headSha: "abcdef1234567890", status: "completed", reviewUrl: "https://github.com/ditto-assistant/console/pull/12#pullrequestreview-1", prTitle: "feat: thing" };
const FINDING_OPEN = {
  id: "f_6eb378e97faaaf48", path: "pkg/a.go", line: 358, severity: "medium", category: "bug", title: "Preserve precision when canonicalizing numeric arguments",
  status: "posted", confidence: 96, commentUrl: "https://github.com/ditto-assistant/console/pull/12#discussion_r4171976534", feedback: { mine: null }, canFeedback: true, canDismiss: true,
};
const FINDING_DISMISSED = { id: "f_0a073e36dfb26698", path: "pkg/b.go", line: 7, severity: "low", title: "Old one", status: "withheld", withheldReason: "dismissed", dismissed: true, dismissReason: "no", feedback: { mine: "wrong" } };
const DETAIL = { run: FRUN, result: { findings: [FINDING_OPEN, FINDING_DISMISSED] }, repository: { id: REPO.id, fullName: REPO.fullName } };
const LATEST = `/api/v5/review/runs/latest?repository=${encodeURIComponent(REPO.fullName)}&pr=12`;
// An earlier run of the same PR, whose thread a later push left behind (DITTO-690).
const ORUN = { ...FRUN, id: "77777777-7777-7777-7777-777777777777", headSha: "1234567890abcdef" };
const FINDING_EARLIER = { ...FINDING_OPEN, id: "f_earlier", title: "Raised on the earlier head", commentUrl: "https://github.com/ditto-assistant/console/pull/12#discussion_r777" };
const EARLIER_DETAIL = { run: ORUN, result: { findings: [FINDING_EARLIER] }, repository: DETAIL.repository };
const FINDING_BASE = `/api/v5/review/runs/${FRUN.id}/findings/${FINDING_OPEN.id}`;

function startStub({ statuses = ["completed"], refusal, detailDelay = 0, skipEcho = "saved", keepMode = false } = {}) {
  let detailReads = 0;
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      calls.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : undefined });
      res.setHeader("content-type", "application/json");
      const json = (status, payload) => { res.statusCode = status; res.end(JSON.stringify(payload)); };
      if (req.url === "/api/v5/companies") return json(200, { companies: [COMPANY] });
      if (req.url === `/api/v5/review?company=${COMPANY.id}&queue=true&repository=ditto-assistant%2Fconsole` && req.method === "GET")
        return json(200, { queue: ["review","security"].map(kind => ({kind, id: RUN.id, status: "queued", fullName: REPO.fullName, prNumber: 88, headSha: RUN.headSha, source: "poll", createdAt: new Date().toISOString()})), truncated: true, automaticIntervalSeconds: 12, securityVisible: true });
      if (req.url === `/api/v5/review?company=${COMPANY.id}` && req.method === "GET") return json(200, { repositories: [REPO], runs: [RUN] });
      if (req.url === `/api/v5/review/repositories?company=${COMPANY.id}` && req.method === "PUT") {
        const saved = { ...REPO, ...JSON.parse(body), revision: 8 };
        if (skipEcho === "null") saved.skipRules = null;
        if (skipEcho === "omitted") delete saved.skipRules;
        if (keepMode) Object.assign(saved, { mode: REPO.mode, autofixMaxPushes: REPO.autofixMaxPushes });
        return json(200, saved);
      }
      const query = `?company=${COMPANY.id}`;
      const pullsRoute = `/api/v5/review/repositories/${REPO.id}/pulls`;
      if (req.url === pullsRoute + query && req.method === "GET") return json(200, { pulls: [{ number: 88, title: "review picker", draft: false, url: "https://github.com/ditto-assistant/console/pull/88" }] });
      if (req.url === pullsRoute + "/88/review" + query && req.method === "POST") {
        if (refusal) return json(refusal, { message: "only managers may start reviews" });
        return json(202, { runId: RUN.id, status: "queued", alreadyReviewed: { attempt: 1 } });
      }
      const runRoute = `/api/v5/review/runs/${RUN.id}`;
      if (req.url === runRoute + query && req.method === "GET") {
        const status = statuses[Math.min(detailReads++, statuses.length - 1)];
        const reply = () => json(200, { run: { ...RUN, status }, repository: REPO, result: { findings: [{ title: "finding" }] }, attempts: [] });
        if (detailDelay) setTimeout(reply, detailDelay); else reply();
        return;
      }
      if (req.url === runRoute + "/retry" + query && req.method === "POST") return json(202, { status: "queued", reusedResult: true });
      if (req.url === runRoute + "/cancel" + query && req.method === "POST") return json(200, { runId: RUN.id, status: "running", cancelRequested: true });
      // The PR's newest run: 404 in the personal workspace, found in the organization.
      if (req.url === LATEST && req.method === "GET") return json(404, { message: "not found" });
      if (req.url === `${LATEST}&company=${COMPANY.id}` && req.method === "GET") return json(200, DETAIL);
      // The backend's comment lookup (backend#3352) knows only the earlier
      // run's thread; any other comment is 404, as on an older backend.
      if (req.url === `${LATEST}&comment=777&company=${COMPANY.id}` && req.method === "GET") return json(200, EARLIER_DETAIL);
      if (req.url === `/api/v5/review/runs/${ORUN.id}/findings/f_earlier/dismiss?company=${COMPANY.id}` && req.method === "POST") {
        return json(200, { runId: ORUN.id, findingId: "f_earlier", githubStatus: "updated", githubUpdated: true, threadResolved: true, alreadyDismissed: false, dismissal: { id: "d2", reason: JSON.parse(body).reason } });
      }
      if (req.url === `/api/v5/review/runs/${FRUN.id}?company=${COMPANY.id}` && req.method === "GET") return json(200, DETAIL);
      if (req.url === `${FINDING_BASE}/dismiss?company=${COMPANY.id}` && req.method === "POST") {
        return json(200, { runId: FRUN.id, findingId: FINDING_OPEN.id, githubStatus: "updated", githubUpdated: true, threadResolved: true, alreadyDismissed: false, replyUrl: `${FINDING_OPEN.commentUrl}0`, dismissal: { id: "d1", reason: JSON.parse(body).reason } });
      }
      if (req.url === `${FINDING_BASE}/dismiss?company=${COMPANY.id}` && req.method === "DELETE") {
        return json(200, { runId: FRUN.id, findingId: FINDING_OPEN.id, wasDismissed: true, dismissed: false, githubNote: "Ditto does not reopen the review thread on GitHub." });
      }
      if (req.url === `${FINDING_BASE}/feedback?company=${COMPANY.id}` && req.method === "POST") {
        return json(200, { runId: FRUN.id, findingId: FINDING_OPEN.id, attempt: 1, feedback: { mine: JSON.parse(body).verdict, counts: {} } });
      }
      if (req.url?.startsWith("/api/v5/review/pr-gate?") && req.method === "GET") {
        const u = new URL(req.url, "http://127.0.0.1");
        const prNum = Number(u.searchParams.get("pr"));
        const status = prNum === 101 ? "READY" : prNum === 102 ? "WAITING" : "BLOCKED";
        return json(200, {
          repository: u.searchParams.get("repository"),
          pr: prNum,
          status,
          headSha: "a".repeat(40),
          baseRef: "main",
          state: "OPEN",
          draft: false,
          mergeable: "MERGEABLE",
          autoMerge: false,
          merge: { methods: ["squash"], deleteBranchOnMerge: true },
          review: {
            exactHeadApproved: status === "READY",
            changesRequested: status === "BLOCKED",
            inProgress: status === "WAITING",
            latestState: status === "READY" ? "APPROVED" : status === "BLOCKED" ? "CHANGES_REQUESTED" : "",
            latestCommit: "a".repeat(40),
            runId: "55555555-5555-5555-5555-555555555555",
            runStatus: status === "WAITING" ? "running" : "completed",
          },
          checks: { required: ["ci/test"], passed: 1, pending: [], failed: [], missing: [], allRuns: 2, nonTerminal: 0, failedAny: [] },
          threads: { unresolved: status === "BLOCKED" ? 1 : 0, total: 1, complete: true },
          branchRules: { requiredApprovals: 1, requireCodeOwnerReview: false, requireThreadResolution: true },
          blocking: status === "BLOCKED" ? ["1 unresolved review thread(s)"] : [],
          waiting: status === "WAITING" ? ["ditto-code review in progress (running) for aaaaaaa"] : [],
        });
      }
      json(404, { message: "no route" });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({
      base: `http://127.0.0.1:${server.address().port}`, calls,
      close: () => { server.closeAllConnections(); server.close(); },
    }));
  });
}

function run(base, args) {
  const child = spawn(process.execPath, [cliPath, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, DITTO_API_KEY: "ditto_mcp_test", DITTO_API_BASE: base, DITTO_CONFIG_DIR: mkdtempSync(path.join(os.tmpdir(), "heyditto-review-")) },
  });
  return new Promise((resolve, reject) => {
    let stdout = "", stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("review repos lists the workspace's repositories", async () => {
  const stub = await startStub();
  try {
    const out = await run(stub.base, ["review", "repos", "--org", "omni-aura"]);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /ditto-assistant\/console\s+on\s+10 min\s+\$2\.00/);
  } finally {
    stub.close();
  }
});

test("review set changes one field and sends every other setting back with the revision", async () => {
  const stub = await startStub();
  try {
    const out = await run(stub.base, ["review", "set", "Ditto-Assistant/Console", "--max-minutes", "20", "--org", "omni-aura"]);
    assert.equal(out.status, 0, out.stderr);
    const put = stub.calls.find((c) => c.method === "PUT");
    assert.ok(put, "no PUT was sent");
    assert.equal(put.body.ifRevision, 7);
    assert.equal(put.body.maxMinutes, 20);
    for (const key of ["fullName", "endpointId", "instructions", "pathFilters", "budgetCents", "mode", "trigger", "verify", "reviewVerdicts", "blockingSeverity", "monthlyBudgetUsd"]) {
      assert.deepEqual(put.body[key], REPO[key], key);
    }
    assert.equal(put.body.revision, undefined, "the read-only revision field is not sent as a setting");
    assert.equal(put.body.spend, undefined);
    assert.match(out.stdout, /time limit\s+10 → 20 min/);
  } finally {
    stub.close();
  }
});

test("review set refuses an out-of-range time limit before any request", async () => {
  const stub = await startStub();
  try {
    const out = await run(stub.base, ["review", "set", "ditto-assistant/console", "--max-minutes", "60", "--org", "omni-aura"]);
    assert.notEqual(out.status, 0);
    assert.match(out.stderr, /--max-minutes must be a whole number from 5 to 45/);
    assert.equal(stub.calls.length, 0);
  } finally {
    stub.close();
  }
});


test("review help exposes lifecycle commands", async () => {
  const out = await run("http://127.0.0.1:1", ["review", "--help"]);
  assert.equal(out.status, 0, out.stderr);
  for (const command of ["repos", "set", "runs", "pulls", "start", "status", "watch", "retry", "cancel"]) assert.match(out.stdout, new RegExp(`\\b${command}\\b`));
});

test("review runs filters by repository and returns JSON", async () => {
  const stub = await startStub();
  try {
    const out = await run(stub.base, ["review", "runs", "Ditto-Assistant/Console", "--org", COMPANY.slug, "--output", "json"]);
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(JSON.parse(out.stdout), { runs: [RUN] });
    assert.ok(stub.calls.every(c => c.method === "GET"));
  } finally { stub.close(); }
});

test("review pulls uses the repository id and organization scope", async () => {
  const stub = await startStub();
  try {
    const out = await run(stub.base, ["review", "pulls", REPO.fullName, "--org", COMPANY.slug]);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /#88.*review picker/);
    assert.ok(stub.calls.some(c => c.url === `/api/v5/review/repositories/${REPO.id}/pulls?company=${COMPANY.id}`));
  } finally { stub.close(); }
});

test("review start queues exactly once and preserves the re-review notice", async () => {
  const stub = await startStub();
  try {
    const out = await run(stub.base, ["review", "start", REPO.fullName, "88", "--org", COMPANY.slug, "--output", "json"]);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(JSON.parse(out.stdout).alreadyReviewed.attempt, 1);
    const writes = stub.calls.filter(c => c.method === "POST");
    assert.equal(writes.length, 1);
    assert.equal(writes[0].url, `/api/v5/review/repositories/${REPO.id}/pulls/88/review?company=${COMPANY.id}`);
  } finally { stub.close(); }
});

test("review start --watch follows the returned run without queuing it again and emits one JSON document", async () => {
  const stub = await startStub({ statuses: ["running", "publishing", "partial"] });
  try {
    const out = await run(stub.base, ["review", "start", REPO.fullName, "88", "--org", COMPANY.slug, "--watch", "--interval", "1", "--timeout", "10", "--output", "json"]);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(JSON.parse(out.stdout).run.status, "partial");
    assert.match(out.stderr, /running[\s\S]*publishing[\s\S]*partial/);
    assert.match(out.stderr, /already reviewed/);
    assert.equal(stub.calls.filter(c => c.method === "POST").length, 1);
  } finally { stub.close(); }
});

test("review status exposes results and uses the scoped run detail", async () => {
  const stub = await startStub();
  try {
    const out = await run(stub.base, ["review", "status", RUN.id, "--org", COMPANY.slug, "--output", "json"]);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(JSON.parse(out.stdout).result.findings[0].title, "finding");
    assert.ok(stub.calls.some(c => c.url === `/api/v5/review/runs/${RUN.id}?company=${COMPANY.id}`));
  } finally { stub.close(); }
});

test("review watch exits on failed, cancelled, skipped, and superseded states without a write", async () => {
  for (const status of ["failed", "cancelled", "skipped", "superseded"]) {
    const stub = await startStub({ statuses: [status] });
    try {
      const out = await run(stub.base, ["review", "watch", RUN.id, "--org", COMPANY.slug, "--output", "json"]);
      assert.equal(out.status, status === "failed" ? 1 : 0, out.stderr);
      assert.equal(JSON.parse(out.stdout).run.status, status);
      assert.ok(stub.calls.every(c => c.method === "GET"));
    } finally { stub.close(); }
  }
});

test("review watch times out without cancelling the server run, including a hung response", async () => {
  for (const detailDelay of [0, 2000]) {
    const stub = await startStub({ statuses: ["running"], detailDelay });
    try {
      const out = await run(stub.base, ["review", "watch", RUN.id, "--org", COMPANY.slug, "--timeout", "1", "--interval", "1"]);
      assert.notEqual(out.status, 0);
      assert.match(out.stderr, /timed out.*review continues on the server/);
      assert.ok(stub.calls.every(c => c.method === "GET"));
    } finally { stub.close(); }
  }
});

test("review lifecycle validates identifiers and watch flags before any request", async () => {
  const stub = await startStub();
  try {
    for (const args of [
      ["start", REPO.fullName, "0"], ["start", REPO.fullName, "1.5"],
      ["start", REPO.fullName, "88", "--watch", "--interval", "0"],
      ["watch", RUN.id, "--timeout", "0"], ["status", "../other"], ["cancel", "invalid"],
    ]) {
      const out = await run(stub.base, ["review", ...args, "--org", COMPANY.slug]);
      assert.notEqual(out.status, 0, JSON.stringify(args));
    }
    assert.equal(stub.calls.length, 0);
  } finally { stub.close(); }
});

test("review actions keep server semantics; start propagates manager refusal without a retry", async () => {
  const stub = await startStub({ refusal: 403 });
  try {
    for (const action of ["retry", "cancel"]) {
      const out = await run(stub.base, ["review", action, RUN.id, "--org", COMPANY.slug, "--output", "json"]);
      assert.equal(out.status, 0, out.stderr);
      assert.equal(JSON.parse(out.stdout)[action === "retry" ? "reusedResult" : "cancelRequested"], true);
      assert.ok(stub.calls.some(c => c.method === "POST" && c.url === `/api/v5/review/runs/${RUN.id}/${action}?company=${COMPANY.id}`));
    }
    const before = stub.calls.filter(c => c.method === "POST").length;
    const out = await run(stub.base, ["review", "start", REPO.fullName, "88", "--org", COMPANY.slug]);
    assert.notEqual(out.status, 0);
    assert.match(out.stderr, /HTTP 403.*only managers/);
    assert.equal(stub.calls.filter(c => c.method === "POST").length, before + 1);
  } finally { stub.close(); }
});

test("review findings finds the PR's newest run across workspaces and lists open findings with their GitHub comments", async () => {
  const stub = await startStub();
  try {
    const out = await run(stub.base, ["review", "findings", "https://github.com/ditto-assistant/console/pull/12"]);
    assert.equal(out.status, 0, out.stderr);
    // Personal workspace first (404), then the organization.
    assert.deepEqual(stub.calls.filter((c) => c.url.startsWith("/api/v5/review/runs/latest")).map((c) => c.url), [LATEST, `${LATEST}&company=${COMPANY.id}`]);
    assert.match(out.stdout, /ditto-assistant\/console#12 feat: thing/);
    assert.match(out.stdout, /f_6eb378e97faaaf48\s+medium\s+96%\s+posted\s+pkg\/a\.go:358\s+Preserve precision/);
    assert.doesNotMatch(out.stdout, /f_0a073e36dfb26698/, "dismissed findings are hidden without --all");
    assert.match(out.stdout, /f_6eb378e97faaaf48\s+https:\/\/github\.com\/ditto-assistant\/console\/pull\/12#discussion_r4171976534/);
  } finally {
    stub.close();
  }
});

test("review findings --all --output json includes dismissed findings and the workspace", async () => {
  const stub = await startStub();
  try {
    const out = await run(stub.base, ["review", "findings", "ditto-assistant/console#12", "--all", "--org", "omni-aura", "--output", "json"]);
    assert.equal(out.status, 0, out.stderr);
    const parsed = JSON.parse(out.stdout);
    assert.equal(parsed.company, "omni-aura");
    assert.equal(parsed.run.id, FRUN.id);
    assert.deepEqual(parsed.findings.map((f) => f.id), [FINDING_OPEN.id, FINDING_DISMISSED.id]);
    // --org asks only that workspace.
    assert.deepEqual(stub.calls.map((c) => c.url), ["/api/v5/companies", `${LATEST}&company=${COMPANY.id}`]);
  } finally {
    stub.close();
  }
});

test("review dismiss by review-comment URL posts the reason and reports the GitHub outcome", async () => {
  const stub = await startStub();
  try {
    const out = await run(stub.base, ["review", "dismiss", FINDING_OPEN.commentUrl, "--reason", "Theoretical: tool arguments never carry integers above 2^53."]);
    assert.equal(out.status, 0, out.stderr);
    const post = stub.calls.find((c) => c.method === "POST");
    assert.equal(post.url, `${FINDING_BASE}/dismiss?company=${COMPANY.id}`);
    assert.deepEqual(post.body, { reason: "Theoretical: tool arguments never carry integers above 2^53." });
    assert.match(out.stdout, /Dismissed f_6eb378e97faaaf48 \(medium, pkg\/a\.go:358\): Preserve precision/);
    assert.match(out.stdout, /GitHub: replied and resolved the thread/);
    assert.match(out.stdout, new RegExp(`Undo: heyditto review undismiss ${FRUN.id}:f_6eb378e97faaaf48 --org omni-aura`));
  } finally {
    stub.close();
  }
});

test("review dismiss needs a reason and a finding, before any request", async () => {
  const stub = await startStub();
  try {
    const noReason = await run(stub.base, ["review", "dismiss", FINDING_OPEN.commentUrl]);
    assert.notEqual(noReason.status, 0);
    assert.match(noReason.stderr, /--reason/);
    const prOnly = await run(stub.base, ["review", "dismiss", "https://github.com/ditto-assistant/console/pull/12", "--reason", "x"]);
    assert.notEqual(prOnly.status, 0);
    assert.match(prOnly.stderr, /names a pull request, not a finding/);
    const bareId = await run(stub.base, ["review", "dismiss", "f_6eb378e97faaaf48", "--reason", "x"]);
    assert.notEqual(bareId.status, 0);
    assert.match(bareId.stderr, /needs --pr/);
    assert.equal(stub.calls.length, 0);
  } finally {
    stub.close();
  }
});

test("review dismiss reports a comment that is not in the newest run", async () => {
  const stub = await startStub();
  try {
    const out = await run(stub.base, ["review", "dismiss", "https://github.com/ditto-assistant/console/pull/12#discussion_r999", "--reason", "x", "--org", "omni-aura"]);
    assert.notEqual(out.status, 0);
    assert.match(out.stderr, /discussion_r999 is not in the newest Ditto Review run of ditto-assistant\/console#12/);
    assert.match(out.stderr, /<run-id>:<finding-id>/);
    assert.equal(stub.calls.some((c) => c.method === "POST"), false);
  } finally {
    stub.close();
  }
});

test("review feedback with a bare finding id and --pr posts the verdict and note", async () => {
  const stub = await startStub();
  try {
    const out = await run(stub.base, ["review", "feedback", FINDING_OPEN.id, "not-useful", "--pr", "ditto-assistant/console#12", "--note", "Cosmetic.", "--org", "omni-aura"]);
    assert.equal(out.status, 0, out.stderr);
    const post = stub.calls.find((c) => c.method === "POST");
    assert.equal(post.url, `${FINDING_BASE}/feedback?company=${COMPANY.id}`);
    assert.deepEqual(post.body, { verdict: "not_useful", note: "Cosmetic." });
    assert.match(out.stdout, /Recorded "not_useful" on f_6eb378e97faaaf48/);
    const bad = await run(stub.base, ["review", "feedback", FINDING_OPEN.commentUrl, "meh"]);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /verdict must be one of useful, wrong, not_useful/);
  } finally {
    stub.close();
  }
});

test("review undismiss by run:finding sends the DELETE and relays the GitHub note", async () => {
  const stub = await startStub();
  try {
    const out = await run(stub.base, ["review", "undismiss", `${FRUN.id}:${FINDING_OPEN.id}`, "--org", "omni-aura"]);
    assert.equal(out.status, 0, out.stderr);
    const del = stub.calls.find((c) => c.method === "DELETE");
    assert.equal(del.url, `${FINDING_BASE}/dismiss?company=${COMPANY.id}`);
    assert.match(out.stdout, /Undismissed f_6eb378e97faaaf48 \(pkg\/a\.go:358\)\.\n  Ditto does not reopen the review thread on GitHub\./);
  } finally {
    stub.close();
  }
});

test("review dismiss by the URL of a thread an earlier run posted dismisses that run's finding", async () => {
  const stub = await startStub();
  try {
    const out = await run(stub.base, ["review", "dismiss", FINDING_EARLIER.commentUrl, "--reason", "Declined: pinned by a test.", "--org", "omni-aura"]);
    assert.equal(out.status, 0, out.stderr);
    assert.ok(stub.calls.some((c) => c.url === `${LATEST}&comment=777&company=${COMPANY.id}`), "the comment lookup was not asked");
    const post = stub.calls.find((c) => c.method === "POST");
    assert.equal(post.url, `/api/v5/review/runs/${ORUN.id}/findings/f_earlier/dismiss?company=${COMPANY.id}`);
    assert.deepEqual(post.body, { reason: "Declined: pinned by a test." });
  } finally {
    stub.close();
  }
});

test("review set --fast on sends fastMode and reports the cost", async () => {
  const stub = await startStub();
  try {
    const out = await run(stub.base, ["review", "set", "ditto-assistant/console", "--fast", "on", "--org", "omni-aura"]);
    assert.equal(out.status, 0, out.stderr);
    const put = stub.calls.find((c) => c.method === "PUT");
    assert.equal(put.body.fastMode, true);
    assert.equal(put.body.maxMinutes, REPO.maxMinutes, "other settings are sent back unchanged");
    assert.match(out.stdout, /fast mode\s+off → on \(GLM-5\.3-FlashX: faster, about 2\.5× the per-token cost\)/);
    const bad = await run(stub.base, ["review", "set", "ditto-assistant/console", "--fast", "yes", "--org", "omni-aura"]);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /--fast must be on or off/);
  } finally {
    stub.close();
  }
});

test("review set --mode turns autofix on and off, keeping every other setting", async () => {
  const stub = await startStub();
  try {
    const on = await run(stub.base, ["review", "set", "ditto-assistant/console", "--mode", "autofix", "--org", "omni-aura"]);
    assert.equal(on.status, 0, on.stderr);
    const put = stub.calls.find((c) => c.method === "PUT");
    assert.equal(put.body.mode, "autofix");
    assert.equal(put.body.ifRevision, REPO.revision);
    assert.equal(put.body.autofixCi, REPO.autofixCi, "other settings are sent back unchanged");
    assert.equal(put.body.maxMinutes, REPO.maxMinutes);
    assert.match(on.stdout, /mode\s+suggest → autofix \(Ditto may push fix commits to pull requests\)/);

    const off = await run(stub.base, ["review", "set", "ditto-assistant/console", "--mode", "suggest", "--org", "omni-aura", "--output", "json"]);
    assert.equal(off.status, 0, off.stderr);
    assert.equal(JSON.parse(off.stdout).mode, "suggest");

    const bad = await run(stub.base, ["review", "set", "ditto-assistant/console", "--mode", "off", "--org", "omni-aura"]);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /--mode.*(suggest|autofix)/);
    assert.equal(stub.calls.filter((c) => c.method === "PUT").length, 2, "an invalid mode sends nothing");
  } finally {
    stub.close();
  }
});

test("review set --mode fails, in text and JSON, when the backend does not save the mode", async () => {
  const stub = await startStub({ keepMode: true });
  try {
    for (const extra of [[], ["--output", "json"]]) {
      const out = await run(stub.base, ["review", "set", "ditto-assistant/console", "--mode", "autofix", "--org", "omni-aura", ...extra]);
      assert.notEqual(out.status, 0, out.stdout);
      assert.match(out.stderr, /Mode was not saved \(the backend kept suggest\)/);
      assert.equal(out.stdout, "", "nothing is reported as saved");
    }
  } finally {
    stub.close();
  }
});

test("review set --autofix-max-pushes saves the push limit, keeping every other setting", async () => {
  const stub = await startStub();
  const set = (...args) => run(stub.base, ["review", "set", REPO.fullName, "--org", "omni-aura", ...args]);
  try {
    const limit = REPO.autofixMaxPushes === 1 ? 2 : 1;
    const out = await set("--autofix-max-pushes", String(limit));
    assert.equal(out.status, 0, out.stderr);
    const put = stub.calls.find((c) => c.method === "PUT");
    assert.equal(put.body.autofixMaxPushes, limit);
    assert.equal(put.body.mode, REPO.mode);
    assert.equal(put.body.ifRevision, REPO.revision);
    assert.ok(out.stdout.includes(`push limit  ${REPO.autofixMaxPushes} → ${limit} per PR`), out.stdout);
    for (const bad of ["0", "6", "1.5", "many"]) {
      const refused = await set("--autofix-max-pushes", bad);
      assert.notEqual(refused.status, 0);
      assert.match(refused.stderr, /--autofix-max-pushes must be a whole number from 1 to 5/);
    }
    assert.equal(stub.calls.filter((c) => c.method === "PUT").length, 1, "an invalid limit sends nothing");
  } finally {
    stub.close();
  }
});

test("review set --autofix-max-pushes fails when the backend does not save it", async () => {
  const stub = await startStub({ keepMode: true });
  try {
    const out = await run(stub.base, ["review", "set", REPO.fullName, "--org", "omni-aura", "--autofix-max-pushes", REPO.autofixMaxPushes === 1 ? "2" : "1"]);
    assert.notEqual(out.status, 0, out.stdout);
    assert.match(out.stderr, /Push limit was not saved/);
  } finally {
    stub.close();
  }
});

test("review repos shows each repository's mode, in the table and in JSON", async () => {
  const stub = await startStub();
  try {
    const table = await run(stub.base, ["review", "repos", "--org", "omni-aura"]);
    assert.equal(table.status, 0, table.stderr);
    assert.match(table.stdout, /MODE/);
    assert.match(table.stdout, /ditto-assistant\/console\s+on\s+10 min\s+\$2\.00\s+suggest\s+push/);
    const json = await run(stub.base, ["review", "repos", "--org", "omni-aura", "--output", "json"]);
    assert.equal(json.status, 0, json.stderr);
    assert.equal(JSON.parse(json.stdout).repositories[0].mode, "suggest");
  } finally {
    stub.close();
  }
});

test("review add sets a repository up with the workspace's review endpoint and the defaults, verdicts on", async () => {
  const stub = await startStub();
  try {
    const out = await run(stub.base, ["review", "add", "ditto-assistant/ditto-cli", "--org", "omni-aura"]);
    assert.equal(out.status, 0, out.stderr);
    const put = stub.calls.find((c) => c.method === "PUT");
    assert.ok(put, "no PUT was sent");
    assert.equal(put.url, `/api/v5/review/repositories?company=${COMPANY.id}`);
    assert.deepEqual(put.body, {
      fullName: "ditto-assistant/ditto-cli", endpointId: REPO.endpointId, enabled: true, verify: true, reviewDrafts: false,
      instructions: "", budgetCents: 100, maxMinutes: 30, reviewVerdicts: true,
    });
    assert.equal(put.body.ifRevision, undefined, "a new repository is not saved at a revision");
    assert.match(out.stdout, /Added ditto-assistant\/ditto-cli to Ditto Review in omni-aura/);
    assert.match(out.stdout, /verdicts\s+on \(approve or request changes\)/);
  } finally {
    stub.close();
  }
});

test("review add takes --endpoint and the limits, and refuses before any write", async () => {
  const stub = await startStub();
  try {
    const out = await run(stub.base, ["review", "add", "acme/api", "--endpoint", "99999999-9999-9999-9999-999999999999", "--max-minutes", "20", "--budget-cents", "300", "--fast", "on", "--org", "omni-aura"]);
    assert.equal(out.status, 0, out.stderr);
    const put = stub.calls.find((c) => c.method === "PUT");
    assert.equal(put.body.endpointId, "99999999-9999-9999-9999-999999999999");
    assert.equal(put.body.maxMinutes, 20);
    assert.equal(put.body.budgetCents, 300);
    assert.equal(put.body.fastMode, true);
    assert.equal(put.body.reviewVerdicts, true, "verdicts are on without --verdicts");
    const writes = () => stub.calls.filter((c) => c.method === "PUT").length;
    const existing = await run(stub.base, ["review", "add", "Ditto-Assistant/Console", "--org", "omni-aura"]);
    assert.notEqual(existing.status, 0);
    assert.match(existing.stderr, /already set up for Ditto Review in omni-aura; change it with `heyditto review set/);
    const badName = await run(stub.base, ["review", "add", "not-a-repo", "--org", "omni-aura"]);
    assert.notEqual(badName.status, 0);
    assert.match(badName.stderr, /pass owner\/name/);
    const badFlag = await run(stub.base, ["review", "add", "acme/api", "--verdicts", "yes", "--org", "omni-aura"]);
    assert.notEqual(badFlag.status, 0);
    assert.match(badFlag.stderr, /--verdicts must be on or off/);
    assert.equal(writes(), 1, "a refused add wrote nothing");
    const off = await run(stub.base, ["review", "add", "acme/docs", "--verdicts", "off", "--org", "omni-aura"]);
    assert.equal(off.status, 0, off.stderr);
    assert.equal(stub.calls.filter((c) => c.method === "PUT").at(-1).body.reviewVerdicts, false);
  } finally {
    stub.close();
  }
});

// Round trips every criterion through the real CLI parser and HTTP request.
test("skip rules file replaces policy with revision guard and can be cleared", async () => {
 const stub = await startStub();
 const rules = {headBranches:["dependabot/*"],baseBranches:["release/*"],titles:["chore(i18n):*"],authors:["dependabot[bot]"],labels:["skip-review"],bots:true};
 const file=path.join(mkdtempSync(path.join(os.tmpdir(),"skip-rules-")),"rules.json");
 writeFileSync(file, JSON.stringify(rules));
 try {
  const out=await run(stub.base,["review","set",REPO.fullName,"--org","omni-aura","--skip-rules-file",file,"--output","json"]);
  assert.equal(out.status,0,out.stderr);
  const put=stub.calls.find(c=>c.method==="PUT");
  assert.deepEqual(put.body.skipRules,rules);assert.equal(put.body.ifRevision,7);assert.equal(put.body.budgetCents,REPO.budgetCents);
  const clear=await run(stub.base,["review","set",REPO.fullName,"--org","omni-aura","--clear-skip-rules"]);
  assert.equal(clear.status,0,clear.stderr);
  assert.deepEqual(stub.calls.filter(c=>c.method==="PUT").at(-1).body.skipRules,{});
 }finally{stub.close();}
});

test("invalid skip policies fail before any request",async()=>{
 const stub=await startStub();
 const file=path.join(mkdtempSync(path.join(os.tmpdir(),"skip-invalid-")),"rules.json");
 try{
  for(const value of [[],{author:["oops"]},{bots:"yes"},{authors:[" "]},{titles:["x".repeat(201)]}]){
   writeFileSync(file,JSON.stringify(value));
   const out=await run(stub.base,["review","set",REPO.fullName,"--skip-rules-file",file]);
   assert.notEqual(out.status,0,JSON.stringify(value));
  }
  assert.equal(stub.calls.length,0);
 }finally{stub.close();}
});

test("null and omitted policy echoes fail clearly, including clears", async () => {
  for (const skipEcho of ["null", "omitted"]) {
    const stub = await startStub({ skipEcho });
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "skip-echo-")), "rules.json");
    writeFileSync(file, JSON.stringify({ authors: ["dependabot[bot]"] }));
    try {
      for (const args of [["--clear-skip-rules"], ["--skip-rules-file", file]]) {
        const out = await run(stub.base, ["review", "set", REPO.fullName, "--org", "omni-aura", ...args]);
        assert.notEqual(out.status, 0);
        assert.match(out.stderr, /Skip rules were not saved by this backend/);
        assert.doesNotMatch(out.stderr, /Cannot read properties/);
      }
    } finally { stub.close(); }
  }
});

test("review set --efficient toggles efficientMode", async () => {
  const stub = await startStub();
  try {
    const off = await run(stub.base, ["review", "set", REPO.fullName, "--org", "omni-aura", "--efficient", "off"]);
    assert.equal(off.status, 0, off.stderr);
    assert.equal(stub.calls.filter((c) => c.method === "PUT").at(-1).body.efficientMode, false);
    assert.match(off.stdout, /efficient\s+on → off/);

    const on = await run(stub.base, ["review", "set", REPO.fullName, "--org", "omni-aura", "--efficient", "on"]);
    assert.equal(on.status, 0, on.stderr);
    assert.equal(stub.calls.filter((c) => c.method === "PUT").at(-1).body.efficientMode, true);
    assert.match(on.stdout, /final-only PR updates/);
  } finally {
    stub.close();
  }
});

test("review gate reports READY/WAITING/BLOCKED with matching exit codes and json output", async () => {
  const stub = await startStub();
  try {
    const ready = await run(stub.base, ["review", "gate", "101", "--repository", REPO.fullName, "--org", "omni-aura"]);
    assert.equal(ready.status, 0, ready.stderr);
    assert.match(ready.stdout, /^STATUS: READY\s+head=a{40}/m);
    assert.match(ready.stdout, /exactHeadApproved=true/);

    const waiting = await run(stub.base, ["review", "gate", "102", "--repository", REPO.fullName, "--org", "omni-aura"]);
    assert.equal(waiting.status, 2, waiting.stderr);
    assert.match(waiting.stdout, /^STATUS: WAITING/m);
    assert.match(waiting.stdout, /WAITING: ditto-code review in progress/);

    const blocked = await run(stub.base, ["review", "gate", "103", "--repository", REPO.fullName, "--org", "omni-aura", "--output", "json"]);
    assert.equal(blocked.status, 1, blocked.stderr);
    const parsed = JSON.parse(blocked.stdout);
    assert.equal(parsed.status, "BLOCKED");
    assert.equal(parsed.threads.unresolved, 1);
  } finally {
    stub.close();
  }
});

test("review queue scopes both lanes, reports truncation", async () => {
  const stub = await startStub();
  try {
    const args = ["review", "queue", REPO.fullName, "--org", COMPANY.slug];
    const text = await run(stub.base, args);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /review  queued.*#88/);
    assert.match(text.stdout, /security  queued.*#88/);
    assert.match(text.stdout, /oldest 500/);
    const out = await run(stub.base, [...args, "--output", "json"]);
    assert.equal(JSON.parse(out.stdout).queue.length, 2);
    assert.ok(stub.calls.every(c => c.method === "GET"));
  } finally { stub.close(); }
});
