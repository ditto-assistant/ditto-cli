import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { detectAgent, memoryLabelArgs, memoryLabelFilterArgs } from "../dist/memory-labels.js";
import { applyBeforeSaveResult, applyBeforeUpdateResult } from "../dist/dittoconfig/memory-hooks.js";
import { generateMemoryHookTypes } from "../dist/dittoconfig/memory-types.js";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

test("labels are sent only when given", () => {
  assert.deepEqual(memoryLabelArgs({}), {});
  assert.deepEqual(memoryLabelArgs({ importance: "10", kind: "Standing-Rule", repo: ["o/a", "o/b"] }), {
    importance: 10,
    kind: "standing_rule",
    repos: ["o/a", "o/b"],
  });
  assert.deepEqual(memoryLabelArgs({ importance: "0", clearRepos: true }), { importance: 0, repos: [] });
});

test("bad labels are refused before anything is sent", () => {
  for (const importance of ["11", "-1", "7.5", "8x", "high", ""]) {
    assert.throws(() => memoryLabelArgs({ importance }), /whole number/, importance);
  }
  assert.throws(() => memoryLabelArgs({ kind: "urgent" }), /--kind must be one of/);
  assert.throws(() => memoryLabelArgs({ repo: ["o/a"], clearRepos: true }), /only one/);
});

test("list filters", () => {
  assert.deepEqual(memoryLabelFilterArgs({}), {});
  assert.deepEqual(memoryLabelFilterArgs({ minImportance: "8", repo: ["o/a"], onlyRepos: true }), {
    minImportance: 8,
    repos: ["o/a"],
    onlyRepos: true,
  });
  assert.throws(() => memoryLabelFilterArgs({ minImportance: "0" }), /from 1 to 10/);
  assert.throws(() => memoryLabelFilterArgs({ onlyRepos: true }), /needs --repo/);
});

test("the calling agent is named from its environment", () => {
  assert.equal(detectAgent({}), undefined);
  assert.equal(detectAgent({ CLAUDECODE: "1" }), "Claude Code");
  assert.equal(detectAgent({ CODEX_THREAD_ID: "t" }), "Codex");
  assert.equal(detectAgent({ CURSOR_AGENT: "1" }), "Cursor");
  assert.equal(detectAgent({ CLAUDECODE: "1", DITTO_AGENT_CALLER: "Release bot" }), "Release bot");
});

test("hooks can read and change the labels", () => {
  const save = { content: "c", source: "cli", importance: 3, repos: ["o/a"], authorAgent: "Codex" };
  assert.deepEqual(applyBeforeSaveResult(save, { importance: 9, kind: "decision" }).input, { ...save, importance: 9, kind: "decision" });
  assert.deepEqual(applyBeforeUpdateResult({ memoryId: "m" }, { repos: [], importance: 0 }).input, { memoryId: "m", repos: [], importance: 0 });
  assert.throws(() => applyBeforeSaveResult(save, { importance: 11 }), /before_save hook: importance must be a whole number/);
  assert.throws(() => applyBeforeSaveResult(save, { importance: "9" }), /before_save hook: importance must be a number/);
  assert.throws(() => applyBeforeUpdateResult({ memoryId: "m" }, { kind: "urgent" }), /before_update hook: kind must be one of/);
  assert.throws(() => applyBeforeSaveResult(save, { repos: "o/a" }), /before_save hook: repos must be a string\[\]/);
  const types = generateMemoryHookTypes();
  for (const line of ["  importance?: number;", "  kind?: string;", "  repos?: string[];", "  authorAgent?: string;"]) {
    assert.equal(types.split(line).length - 1, 2, line);
  }
});

test("help offers the labels", () => {
  for (const [command, flags] of [
    ["save", ["--importance", "--kind", "--repo", "--agent", "--metadata"]],
    ["update", ["--importance", "--kind", "--repo", "--clear-repos"]],
    ["list", ["--min-importance", "--kind", "--repo", "--only-repos"]],
  ]) {
    const { stdout, status } = spawnSync(process.execPath, [cliPath, command, "--help"], { encoding: "utf8" });
    assert.equal(status, 0);
    for (const flag of flags) assert.ok(stdout.includes(flag), `${command} ${flag}`);
  }
});
