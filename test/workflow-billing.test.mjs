import assert from "node:assert/strict";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadDittoConfig } from "../dist/dittoconfig/load.js";
import { parseWorkflowFile, workflowApplyArgs } from "../dist/dittoconfig/workflows.js";
import { generateWorkflowTypes } from "../dist/workflow-types.js";

const task = `name = "Update"
[billing]
from = "config"

[[steps]]
name = "Repair"
key = "repair"
kind = "script"
allowed_tools = ["execute_budgeted_agent_job"]
script = 'return tools.execute_budgeted_agent_job({prompt:"repair", billing:workflowBilling});'
`;
const vault = `[vault.ci]
provider = "openrouter"
key_name = "release"
org_id = "00000000-0000-4000-8000-000000000077"
[workflow.billing]
mode = "byok"
vault = "ci"
weekly_limit_cents = 500`;

async function setup(config, workflow = task) {
  const root = await mkdtemp(path.join(os.tmpdir(), "billing-test-"));
  const dir = path.join(root, ".ditto");
  await mkdir(path.join(dir, "workflows"), {recursive:true});
  const file = path.join(dir, "workflows/update.toml");
  if (config) await writeFile(path.join(dir,"config.toml"), "version = 1\n" + config);
  await writeFile(file, workflow);
  return {root, dir, file};
}

test("billing config compiles only the selected vault reference into a native job call", async () => {
  const {root, dir, file} = await setup(vault);
  const config = await loadDittoConfig(root);
  assert.equal(config.config.vault, undefined);
  const parsed = await parseWorkflowFile(file, dir);
  const args = await workflowApplyArgs(parsed, file, dir, true);
  const call = new Function("tools",args.steps[0].script)({execute_budgeted_agent_job: x => x});
  assert.deepEqual(call.billing, { mode:"byok", weekly_limit_cents:500, provider:"openrouter", key_name:"release", org_id:"00000000-0000-4000-8000-000000000077" });
  assert.equal(Object.isFrozen(call.billing), true);
  assert.equal(JSON.stringify(args).includes('"vault"'), false);
});

test("inline credit billing needs no repository config",async()=>{
  const {dir,file}=await setup("",task.replace('from = "config"','mode = "ditto_credits"\nweekly_limit_cents = 500'));
  const args=await workflowApplyArgs(await parseWorkflowFile(file,dir),file,dir,false);
  assert.match(args.steps[0].script,/ditto_credits/);
});

test("billing fails closed before apply on invalid refs, raw secrets, scope or limits",async()=>{
  for(const config of [vault.replace('"ci"','"unknown"'),vault.replace("500","52"),vault.replace("500","1.2"),vault.replace('key_name','api_key'),vault.replace('"release"','"sk-"'.replace('-"', '-'+'x'.repeat(26)+'"')),vault.replace('byok','ditto_credits'),vault.replace('openrouter','unknown'),vault.replace('00000000-','x-')]){
    const {root,dir,file}=await setup(config);
    await assert.rejects(loadDittoConfig(root));
    await assert.rejects(parseWorkflowFile(file,dir));
  }
  const {root,dir,file}=await setup("");
  await writeFile(path.join(root,"external.toml"),vault);
  await symlink("../external.toml",path.join(dir,"config.toml"));
  await assert.rejects(parseWorkflowFile(file,dir),/inside .ditto/);
});

test("types expose the budgeted job billing argument only when present",()=>{
  assert.doesNotMatch(generateWorkflowTypes([]),/workflowBilling/);
  const types=generateWorkflowTypes([{name:"execute_budgeted_agent_job",parameters:{type:"object",properties:{billing:{type:"object"}}}}]);
  assert.match(types,/declare const workflowBilling: Readonly<DittoToolArgs\["execute_budgeted_agent_job"\]\["billing"\]>/);
});
