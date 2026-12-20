import test from "node:test";
import assert from "node:assert/strict";
import { Command } from "commander";
import { registerTodos } from "../dist/todo-commands.js";

function run(argv, writes = true) {
  const calls = [], output = [], program = new Command().exitOverride();
  registerTodos(program, async (fn) => fn(async (name, args) => {
    calls.push([name,args]);
    return { isError:false, text: JSON.stringify({spaces:[{alias:"missing",canRead:true},{alias:"team/work",kgId:"app_test_owner",canRead:true,canWrite:writes}],todos:[]}) };
  }), (s) => output.push(s));
  return program.parseAsync(["todos",...argv],{from:"user"}).then(()=>({calls,output}));
}
test("routes Space writes to the exact resolved graph", async () => {
  const body = "  Hello 🌎\n".repeat(900);
  const {calls} = await run(["comment","QA-1",body,"--space","team/work"]);
  assert.deepEqual(calls,[["list_spaces",{}],["update_todo",{space:"app_test_owner",id:"QA-1",comment:body}]]);
  await assert.rejects(run(["close","QA-1","--space","team/work"],false),/read only/);
  await assert.rejects(run(["close","QA-1","--space","wrong"]),/accessible/);
});
test("uses native MCP tools and typed arguments", async () => {
  assert.deepEqual((await run(["get","QA-2","--history"])).calls,[["get_todo",{id:"QA-2",history:true}]]);
  assert.deepEqual((await run(["create","Test","--parent","QA-1","--priority","2"])).calls,[["create_todo",{title:"Test",parent:"QA-1",priority:2}]]);
  assert.deepEqual((await run(["list","--offset","300"])).calls,[["list_todos",{offset:300}]]);
  assert.deepEqual((await run(["close","QA-2"])).calls,[["update_todo",{id:"QA-2",status:"done"}]]);
  await assert.rejects(run(["list","--limit","201"]),/integer/);
  await assert.rejects(run(["comment","QA-2"]),/body/);
});
test("validates direct IDs and incomplete rows before calling MCP writes", async () => {
  await assert.rejects(run(["close","QA-1","--space","app_test_owner"],false),/read only/);
  await assert.rejects(run(["close","QA-1","--space","missing"]),/accessible/);
  assert.equal((await run(["close","QA-1","--space","app_test_owner"])).calls[1][1].space,"app_test_owner");
});
test("prints non-JSON list output as received", async () => {
  const output = [], program = new Command();
  registerTodos(program, async (fn) => fn(async () => ({isError:false,text:"No matches"})), s=>output.push(s));
  await program.parseAsync(["todos","list"],{from:"user"});
  assert.deepEqual(output,["No matches"]);
});
