import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const COMPANY = { id: "22222222-2222-2222-2222-222222222222", slug: "omniaura", name: "Omni Aura", kind: "company", role: "owner" };
const REPO = { id: "33333333-3333-3333-3333-333333333333", fullName: "ditto-assistant/backend" };
const RUN_ID = "44444444-4444-4444-4444-444444444444";

const POLICY_BASE = {
  repositoryId: REPO.id,
  fullName: REPO.fullName,
  memoryKgId: "",
  pentestEnabled: false,
  pentestMode: "local_sandbox",
  pentestVerifiedOrigins: [],
};

const RUN_SAMPLE = {
  id: RUN_ID,
  repositoryId: REPO.id,
  prNumber: 42,
  headSha: "abcdef1234567890abcdef1234567890abcdef12",
  headRef: "feat/demo",
  triggerKind: "manual",
  status: "queued",
  mode: "local_sandbox",
  findingsCount: 0,
  memoryWrittenCount: 0,
  createdAt: "2026-12-13T00:00:00Z",
  updatedAt: "2026-12-13T00:00:00Z",
};

function startStub() {
  const calls = [];
  let policy = { ...POLICY_BASE };
  let orgPolicy = {
    scopeKey: `company:${COMPANY.id}`,
    enabled: false,
    mode: "local_sandbox",
    memoryKgId: "",
    verifiedOrigins: [],
    prodDeniedPaths: [],
    prodMaxRps: 2,
    prodMaxRequests: 120,
    includeAllRepos: true,
    includedRepoIds: [],
  };
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const parsed = raw ? JSON.parse(raw) : undefined;
      calls.push({ method: req.method, url: req.url, body: parsed });
      res.setHeader("content-type", "application/json");
      const json = (status, payload) => {
        res.statusCode = status;
        res.end(JSON.stringify(payload));
      };
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/api/v5/companies") return json(200, { companies: [COMPANY] });
      if (url.pathname === "/api/v5/review" && req.method === "GET") return json(200, { repositories: [REPO], runs: [] });
      if (url.pathname === `/api/v5/review/repositories/${REPO.id}/pentest` && req.method === "GET") {
        const resp = {
          policy,
          runs: [RUN_SAMPLE],
          repoConfig: {
            found: true,
            enabled: true,
            mode: "local_sandbox",
            scaffoldPr: true,
            scaffoldDir: ".ditto/scaffolds",
            stubs: ["stripe", "postgres"],
          },
        };
        const vo = url.searchParams.get("verify_origin");
        if (vo) {
          resp.verificationChallenge = {
            origin: vo,
            token: "ditto-pentest-verify-abc",
            dnsTxtHost: "_ditto-pentest.staging.example.com",
            dnsTxtValue: "ditto-pentest-verify-abc",
            wellKnownUrl: `${vo}/.well-known/ditto-pentest.txt`,
          };
        }
        return json(200, resp);
      }
      if (url.pathname === `/api/v5/review/repositories/${REPO.id}/pentest` && req.method === "PATCH") {
        policy = { ...policy, ...parsed };
        return json(200, { policy });
      }
      if (url.pathname === `/api/v5/review/repositories/${REPO.id}/pentest/runs` && req.method === "POST") {
        return json(202, {
          run: {
            ...RUN_SAMPLE,
            prNumber: parsed.prNumber ?? 0,
            triggerKind: parsed.kind ?? "manual",
            headRef: parsed.prNumber ? "feat/demo" : "main",
          },
        });
      }
      if (url.pathname === `/api/v5/review/pentest/runs/${RUN_ID}` && req.method === "GET") {
        return json(200, { run: { ...RUN_SAMPLE, status: "completed", conclusion: "success", findingsCount: 2, memoryWrittenCount: 2 } });
      }
      if (url.pathname === "/api/v5/review/pentest/org" && req.method === "GET") {
        const repoEntry = {
          repositoryId: REPO.id,
          fullName: REPO.fullName,
          githubRepoId: 101,
          installationId: 5001,
          pentestEnabled: true,
          pentestMode: orgPolicy.mode,
        };
        const resp = {
          policy: orgPolicy,
          runs: [
            {
              ...RUN_SAMPLE,
              id: "55555555-5555-5555-5555-555555555555",
              triggerKind: "org_sweep",
              mode: orgPolicy.mode,
              orgScopeRepos: [repoEntry],
            },
          ],
          repositories: [repoEntry],
          selectedRepositories: [repoEntry],
        };
        const vo = url.searchParams.get("verify_origin");
        if (vo) {
          resp.verificationChallenge = {
            origin: vo,
            token: "ditto-pentest-org-verify-xyz",
            dnsTxtHost: "_ditto-pentest.prod.example.com",
            dnsTxtValue: "ditto-pentest-org-verify-xyz",
            wellKnownUrl: `${vo}/.well-known/ditto-pentest.txt`,
          };
        }
        return json(200, resp);
      }
      if (url.pathname === "/api/v5/review/pentest/org" && req.method === "PATCH") {
        orgPolicy = { ...orgPolicy, ...parsed };
        return json(200, { policy: orgPolicy });
      }
      if (url.pathname === "/api/v5/review/pentest/org/runs" && req.method === "POST") {
        const repoEntry = {
          repositoryId: REPO.id,
          fullName: REPO.fullName,
          githubRepoId: 101,
          installationId: 5001,
        };
        return json(202, {
          run: {
            ...RUN_SAMPLE,
            id: "66666666-6666-6666-6666-666666666666",
            triggerKind: "org_sweep",
            mode: parsed.mode ?? orgPolicy.mode,
            orgScopeRepos: [repoEntry],
          },
          repositories: [repoEntry],
        });
      }
      if (url.pathname === "/api/v5/review/pentest/stubs" && req.method === "GET") {
        const resp = {
          defaultScaffoldDir: ".ditto/scaffolds",
          supportedLanguages: ["go", "typescript", "python"],
          stubs: [
            {
              id: "stripe",
              displayName: "Stripe API",
              service: "Stripe",
              protocol: "http-json",
              defaultFileStem: "stripe_stub",
              endpoints: ["/v1/customers"],
              faultKnobs: ["rate_limit_429", "idempotency_conflict"],
              securityInvariants: ["webhook HMAC"],
              syntheticFixtureNote: "synthetic only",
              boilerplateHint: "net/http",
            },
          ],
        };
        if (url.searchParams.get("stub") === "stripe") {
          resp.template = {
            stubId: "stripe",
            language: url.searchParams.get("lang") || "go",
            filename: "stripe_stub.go",
            content: "package scaffolds\n",
          };
        }
        return json(200, resp);
      }
      return json(404, { message: `unexpected ${req.method} ${req.url}` });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        calls,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function runCLI(baseUrl, args) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "heyditto-sec-"));
  writeFileSync(path.join(dir, "config.json"), JSON.stringify({ apiKey: "ditto_mcp_test" }));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: { ...process.env, DITTO_API_BASE: baseUrl, DITTO_CONFIG_DIR: dir, DITTO_NO_AUTO_UPDATE: "1" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("heyditto review security status, set, run, run-status, stubs, and pentest alias", async () => {
  const stub = await startStub();
  try {
    const setRes = await runCLI(stub.baseUrl, [
      "review", "security", "set", "ditto-assistant/backend",
      "--enabled", "on", "--mode", "local_sandbox", "--org", "omniaura",
    ]);
    assert.equal(setRes.code, 0, setRes.stderr);
    assert.match(setRes.stdout, /Saved HeyDitto Security Review for ditto-assistant\/backend:/);
    assert.match(setRes.stdout, /server opt-in\s+on/);
    const patchCall = stub.calls.find((c) => c.method === "PATCH");
    assert.deepEqual(patchCall.body, { pentestEnabled: true, pentestMode: "local_sandbox" });

    const statusRes = await runCLI(stub.baseUrl, [
      "review", "pentest", "status", "ditto-assistant/backend",
      "--verify-origin", "https://staging.example.com", "--org", "omniaura",
    ]);
    assert.equal(statusRes.code, 0, statusRes.stderr);
    assert.match(statusRes.stdout, /server opt-in\s+on/);
    assert.match(statusRes.stdout, /scaffold_dir=\.ditto\/scaffolds/);
    assert.match(statusRes.stdout, /ditto-pentest-verify-abc/);

    const runRes = await runCLI(stub.baseUrl, [
      "review", "security", "run", "ditto-assistant/backend", "--pr", "42", "--kind", "manual", "--org", "omniaura",
    ]);
    assert.equal(runRes.code, 0, runRes.stderr);
    assert.match(runRes.stdout, /Queued HeyDitto Security Review \(manual, local_sandbox\) for ditto-assistant\/backend #42/);

    const detailRes = await runCLI(stub.baseUrl, [
      "review", "security", "run-status", RUN_ID, "--org", "omniaura",
    ]);
    assert.equal(detailRes.code, 0, detailRes.stderr);
    assert.match(detailRes.stdout, /completed \(success\)/);
    assert.match(detailRes.stdout, /findings\s+2/);

    const stubsRes = await runCLI(stub.baseUrl, [
      "review", "security", "stubs", "--org", "omniaura",
    ]);
    assert.equal(stubsRes.code, 0, stubsRes.stderr);
    assert.match(stubsRes.stdout, /default scaffold_dir: \.ditto\/scaffolds/);
    assert.match(stubsRes.stdout, /stripe\s+Stripe API/);

    const tmplRes = await runCLI(stub.baseUrl, [
      "review", "security", "stubs", "--stub", "stripe", "--lang", "go", "--org", "omniaura",
    ]);
    assert.equal(tmplRes.code, 0, tmplRes.stderr);
    assert.match(tmplRes.stdout, /package scaffolds/);

    const badSet = await runCLI(stub.baseUrl, ["review", "security", "set", "ditto-assistant/backend", "--org", "omniaura"]);
    assert.notEqual(badSet.code, 0);
    assert.match(badSet.stderr, /nothing to change/);

    const badStub = await runCLI(stub.baseUrl, ["review", "security", "stubs", "--lang", "go", "--org", "omniaura"]);
    assert.notEqual(badStub.code, 0);
    assert.match(badStub.stderr, /--stub is required/);

    const orgSet = await runCLI(stub.baseUrl, [
      "review", "security", "org", "set",
      "--enabled", "on", "--mode", "authorized_prod_readonly",
      "--verified-origins", "https://prod.example.com",
      "--prod-denied-paths", "/admin,/billing",
      "--prod-max-rps", "3",
      "--prod-max-requests", "150",
      "--org", "omniaura",
    ]);
    assert.equal(orgSet.code, 0, orgSet.stderr);
    assert.match(orgSet.stdout, /Saved HeyDitto Whole-Org Security Review for company:/);
    assert.match(orgSet.stdout, /authorized_prod_readonly/);
    const orgPatch = stub.calls.find((c) => c.method === "PATCH" && c.url.startsWith("/api/v5/review/pentest/org"));
    assert.deepEqual(orgPatch.body, {
      enabled: true,
      mode: "authorized_prod_readonly",
      verifiedOrigins: ["https://prod.example.com"],
      prodDeniedPaths: ["/admin", "/billing"],
      prodMaxRps: 3,
      prodMaxRequests: 150,
    });

    const orgStatus = await runCLI(stub.baseUrl, [
      "review", "security", "org", "status",
      "--verify-origin", "https://prod.example.com",
      "--org", "omniaura",
    ]);
    assert.equal(orgStatus.code, 0, orgStatus.stderr);
    assert.match(orgStatus.stdout, /authorized_prod_readonly/);
    assert.match(orgStatus.stdout, /max_rps=3\s+max_requests=150/);
    assert.match(orgStatus.stdout, /ditto-pentest-org-verify-xyz/);

    const orgRun = await runCLI(stub.baseUrl, [
      "review", "security", "org", "run", "--mode", "authorized_prod_readonly", "--org", "omniaura",
    ]);
    assert.equal(orgRun.code, 0, orgRun.stderr);
    assert.match(orgRun.stdout, /Queued HeyDitto Whole-Org Security Sweep \(authorized_prod_readonly\) across 1 repos/);
  } finally {
    await stub.close();
  }
});
