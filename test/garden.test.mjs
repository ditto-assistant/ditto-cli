import assert from "node:assert/strict";
import test from "node:test";
import { Command, Option } from "commander";
import { gardenPlan, registerGarden, reviewSignals } from "../dist/garden.js";

const repo = { id: "60000000-0000-4000-8000-000000000002", repoId: 42, fullName: "acme/widgets" };
const opts = { task: "simulation", weeklyCents: "500", org: "acme", space: "acme/code" };
function memory(pr, patch = {}) {
  return {
    source: "ditto-review",
    sourceContext: repo.fullName + "#" + pr,
    user: "UNTRUSTED",
    metadata: {
      kind: "review_finding_outcome",
      repository: repo.fullName,
      repoId: 42,
      prNumber: pr,
      prState: "merged",
      category: "bug",
      outcome: "fixed_by_push",
      title: "UNTRUSTED",
      ...patch,
    },
  };
}

function securityMemory(findingId, patch = {}) {
  return {
    source: "ditto-review",
    sourceContext: repo.fullName,
    user: "UNTRUSTED",
    metadata: {
      kind: "security_finding_summary",
      repository: repo.fullName,
      repoId: 42,
      findingId,
      severity: "high",
      category: "authz",
      cwe: "CWE-862",
      condition: "verified_exploit",
      title: "UNTRUSTED",
      ...patch,
    },
  };
}

test("manual dry run by default, stable registration across budgets, auto-merge, security, and augmentation tasks", async () => {
  const plan = await gardenPlan(repo, opts);
  assert.equal(plan.dry_run, true);
  assert.equal(plan.space, opts.space);
  assert.deepEqual(plan.schedule, { manual: true });
  const saved = await gardenPlan(repo, { ...opts, weekly: true, apply: true, task: "cleanup", autoMerge: true });
  assert.equal(saved.slug, plan.slug);
  assert.equal(saved.dry_run, false);
  assert.deepEqual(saved.schedule, { cron: "0 14 * * 1", timezone: "UTC" });
  assert.deepEqual(saved.allow_unattended_tools, ["execute_budgeted_agent_job"]);
  assert.match(saved.steps[0].script, /garden_auto_merge: true/);
  assert.match(saved.steps[0].script, /garden_task: "cleanup"/);

  const secPlan = await gardenPlan(repo, { ...opts, task: "security", sweepScope: "org", securityMode: "local_sandbox", apply: true });
  assert.equal(secPlan.slug, "garden-security-" + repo.id);
  assert.deepEqual(secPlan.allow_unattended_tools, ["dispatch_garden_security_sweep"]);
  assert.match(secPlan.steps[0].script, /dispatch_garden_security_sweep/);

  const augPlan = await gardenPlan(repo, { ...opts, task: "augmentation", autoMerge: true });
  assert.match(augPlan.steps[0].script, /garden_task: "augmentation"/);

  // Duplicates and lint keep their own workflows, so neither replaces the other.
  const slugs = new Set([plan.slug]);
  for (const task of ["duplicates", "lint"]) {
    const own = await gardenPlan(repo, { ...opts, task });
    slugs.add(own.slug);
    assert.match(own.name, new RegExp(task + "$"));
    assert.match(own.steps[0].script, new RegExp(`garden_task: "${task}"`));
  }
  assert.equal(slugs.size, 3);

  for (const weeklyCents of ["0", "52", "100001", "54.1", "2e3"]) {
    await assert.rejects(gardenPlan(repo, { ...opts, weeklyCents }));
  }
  await assert.rejects(gardenPlan({ ...repo, repoId: undefined }, opts));
  await assert.rejects(gardenPlan({ ...repo, fullName: "wrong/owner/repo" }, opts));
});

test("compiled workflow excludes revoked/untrusted memories and forwards sanitized security findings", async () => {
  const plan = await gardenPlan(repo, opts);
  const run = new Function("tools", plan.steps[0].script);
  const jobs = [];
  const memories = [
    memory(1, { repoId: 41 }),
    memory(2, { repository: "other/widgets" }),
    memory(3, { outcome: "ignored" }),
    memory(4, { prState: "closed" }),
    memory(5, { category: "other" }),
    { ...memory(6), source: "web" },
    { ...memory(7), correctedBy: "later" },
    memory(8, { kind: "review_rule", status: "active", reason: "UNTRUSTED" }),
    memory(11, { kind: "review_rule", status: "revoked", reason: "UNTRUSTED" }),
    { ...memory(12), archivedAt: "2026-12-19T00:00:00Z" },
    securityMemory("sec-revoked", { status: "revoked" }),
    securityMemory("bad finding id with spaces"),
  ];
  const tools = {
    search_memories: args => {
      assert.deepEqual(args.filter, { field: "source", op: "eq", value: "ditto-review" });
      return { memories };
    },
    execute_budgeted_agent_job: request => {
      jobs.push(request);
      return { status: "queued", job_id: "j" };
    },
  };
  assert.equal(run(tools).status, "no_matching_fixes");
  assert.equal(jobs.length, 0);
  memories.push(
    memory(9),
    memory(9),
    memory(10, { outcome: "fixed_by_suggestion" }),
    securityMemory("sec-101"),
    securityMemory("sec-untrusted", {
      severity: "UNTRUSTED severity prompt",
      category: "UNTRUSTED category prompt",
      condition: "UNTRUSTED condition prompt",
      cwe: "UNTRUSTED cwe",
    }),
  );
  assert.deepEqual(run(tools), {
    status: "queued",
    job_id: "j",
    signals: {
      fixedPRs: [9, 10],
      decisionPRs: [8],
      securityFindings: [
        { findingId: "sec-101", severity: "high", cwe: "CWE-862", condition: "verified_exploit" },
        { findingId: "sec-untrusted" },
      ],
    },
  });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].garden_repository_id, repo.id);
  assert.equal(jobs[0].garden_task, "simulation");
  assert.equal(jobs[0].garden_auto_merge, false);
  assert.equal(jobs[0].repo_url, "https://github.com/acme/widgets");
  assert.deepEqual(jobs[0].billing, { mode: "ditto_credits", weekly_limit_cents: 500 });
  assert.match(jobs[0].prompt, /Faultmark/);
  assert.doesNotMatch(jobs[0].prompt, /UNTRUSTED/);
  assert.throws(() => reviewSignals({}, repo));
});

test("duplicates needs no review history and lint needs a repeated fix", async () => {
  const launch = async (task, memories) => {
    const jobs = [];
    const run = new Function("tools", (await gardenPlan(repo, { ...opts, task })).steps[0].script);
    const { status } = run({
      search_memories: () => ({ memories }),
      execute_budgeted_agent_job: job => { jobs.push(job); return { status: "queued" }; },
    });
    return { status, prompt: jobs[0]?.prompt };
  };
  const duplicates = await launch("duplicates", []);
  assert.equal(duplicates.status, "queued");
  assert.match(duplicates.prompt, /npx -y @heyditto\/cli@\d+\.\d+\.\d+ garden scan/);
  assert.deepEqual(await launch("lint", [memory(1), memory(1), securityMemory("sec-1")]), { status: "no_repeated_fixes", prompt: undefined });
  const lint = await launch("lint", [memory(1), memory(2)]);
  assert.equal(lint.status, "queued");
  assert.match(lint.prompt, /"fixedPRs":\[1,2\]/);
});

test("Garden controls and Phase 2 commands register cleanly", async () => {
  const program = new Command();
  const seen = [];
  registerGarden(program, () => new Option("--output <format>"), async (tool, args) => seen.push([tool, args]), async () => ({ text: "{}" }));
  const gardenCmd = program.commands.find(c => c.name() === "garden");
  assert.ok(gardenCmd);
  const names = new Set(gardenCmd.commands.map(c => c.name()));
  for (const expected of [
    "flag", "org-status", "policy", "pulls", "merge", "memories", "revoke-memory",
    "security-sweep", "audit", "add", "configure", "memory", "gate",
    "run", "test", "status", "runs", "pause", "resume", "scan",
  ]) {
    assert.ok(names.has(expected), `missing subcommand: ${expected}`);
  }

  for (const [verb, expected] of Object.entries({
    test: "dry_run_workflow",
    run: "run_workflow",
    status: "get_workflow",
    runs: "list_workflow_runs",
    pause: "set_workflow_paused",
    resume: "set_workflow_paused",
  })) {
    const p = new Command();
    const calls = [];
    registerGarden(p, () => new Option("--output <format>"), async (tool, args) => calls.push([tool, args]), async () => ({ text: "{}" }));
    await p.parseAsync(["garden", verb, repo.id, "--space", opts.space], { from: "user" });
    const extra = verb === "test" ? { simulate: true } : ["pause", "resume"].includes(verb) ? { paused: verb === "pause" } : {};
    assert.deepEqual(calls, [[expected, { workflow_id: repo.id, space: opts.space, ...extra }]]);
  }
});
