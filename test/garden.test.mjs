import assert from "node:assert/strict";
import test from "node:test";
import { Command, Option } from "commander";
import { gardenPlan, registerGarden, reviewSignals } from "../dist/garden.js";

const repo = { id: "60000000-0000-4000-8000-000000000002", repoId: 42, fullName: "acme/widgets" };
const opts = { task: "simulation", weeklyCents: "500", org: "acme", space: "acme/code" };
function memory(pr, patch = {}) {
  return { source: "ditto-review", sourceContext: repo.fullName + "#" + pr, user: "UNTRUSTED",
    metadata: { kind: "review_finding_outcome", repository: repo.fullName, repoId: 42, prNumber: pr,
      prState: "merged", category: "bug", outcome: "fixed_by_push", title: "UNTRUSTED", ...patch } };
}

test("manual dry run by default, stable registration across budgets and tasks", async () => {
  const plan = await gardenPlan(repo, opts);
  assert.equal(plan.dry_run, true);
  assert.equal(plan.space, opts.space);
  assert.deepEqual(plan.schedule, { manual: true });
  const saved = await gardenPlan(repo, { ...opts, weekly: true, apply: true, task: "cleanup" });
  assert.equal(saved.slug, plan.slug);
  assert.equal(saved.dry_run, false);
  assert.deepEqual(saved.schedule, { cron: "0 14 * * 1", timezone: "UTC" });
  assert.deepEqual(saved.allow_unattended_tools, ["execute_budgeted_agent_job"]);
  for (const weeklyCents of ["0", "52", "100001", "54.1", "2e3"]) {
    await assert.rejects(gardenPlan(repo, { ...opts, weeklyCents }));
  }
  await assert.rejects(gardenPlan({ ...repo, repoId: undefined }, opts));
  await assert.rejects(gardenPlan({ ...repo, fullName: "wrong/owner/repo" }, opts));
});

test("a compiled workflow never forwards untrusted memory content or unrelated evidence", async () => {
  const plan = await gardenPlan(repo, opts);
  const run = new Function("tools", plan.steps[0].script);
  const jobs = [];
  const memories = [memory(1, { repoId: 41 }), memory(2, { repository: "other/widgets" }),
    memory(3, { outcome: "ignored" }), memory(4, { prState: "closed" }),
    memory(5, { category: "other" }), { ...memory(6), source: "web" }, { ...memory(7), correctedBy: "later" },
    memory(8, { kind: "review_rule", status: "active", reason: "UNTRUSTED" })];
  const tools = {
    search_memories: args => {
      assert.deepEqual(args.filter, { field: "source", op: "eq", value: "ditto-review" });
      return { memories };
    },
    execute_budgeted_agent_job: request => { jobs.push(request); return { status: "queued", job_id: "j" }; },
  };
  assert.equal(run(tools).status, "no_matching_fixes");
  assert.equal(jobs.length, 0);
  memories.push(memory(9), memory(9), memory(10, { outcome: "fixed_by_suggestion" }));
  assert.deepEqual(run(tools), { status: "queued", job_id: "j", signals: { fixedPRs: [9, 10], decisionPRs: [8] } });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].garden_repository_id, repo.id);
  assert.equal(jobs[0].repo_url, "https://github.com/acme/widgets");
  assert.deepEqual(jobs[0].billing, { mode: "ditto_credits", weekly_limit_cents: 500 });
  assert.match(jobs[0].prompt, /Faultmark/);
  assert.doesNotMatch(jobs[0].prompt, /UNTRUSTED/);
  assert.throws(() => reviewSignals({}, repo));
});

test("Garden controls pass explicit Space and workflow UUID, simulation never starts a run", async () => {
  for (const [verb, expected] of Object.entries({ test: "dry_run_workflow", run: "run_workflow", status: "get_workflow",
    runs: "list_workflow_runs", pause: "set_workflow_paused", resume: "set_workflow_paused" })) {
    const program = new Command();
    const seen = [];
    registerGarden(program, () => new Option("--output <format>"), async (tool, args) => seen.push([tool,args]));
    await program.parseAsync(["garden", verb, repo.id, "--space", opts.space], { from: "user" });
    const extra = verb === "test" ? { simulate: true } : ["pause","resume"].includes(verb) ? { paused: verb === "pause" } : {};
    assert.deepEqual(seen, [[expected, { workflow_id: repo.id, space: opts.space, ...extra }]]);
  }
});
