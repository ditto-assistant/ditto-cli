import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { resolveInvocation } from "../dist/agents/executable.js";
import { claudeHookSettings, hookScriptPath, hookSocketPath, startHookServer } from "../dist/remote/hooks.js";

const PIPE = /^\\\\\.\\pipe\\heyditto-hook-\d+-[0-9a-f]{8}$/;

test("the hook server listens on a named pipe on Windows and a temp socket elsewhere", () => {
  assert.match(hookSocketPath("win32"), PIPE);
  const posix = hookSocketPath("linux");
  assert.equal(path.dirname(posix), os.tmpdir());
  assert.match(path.basename(posix), /^heyditto-hook-\d+-[0-9a-f]{8}\.sock$/);
});

test("the hook server starts on this platform and receives what the hook script sends", async () => {
  const server = await startHookServer();
  try {
    const received = once(server.events, "hook", { signal: AbortSignal.timeout(10_000) });
    const hook = spawn(process.execPath, [hookScriptPath(), server.socketPath, "claude", "Stop"], { stdio: ["pipe", "ignore", "inherit"] });
    hook.stdin.end(JSON.stringify({ hook_event_name: "Stop", session_id: "s" }));
    const [event] = await received;
    assert.deepEqual(event, { source: "claude", event: "Stop", payload: { hook_event_name: "Stop", session_id: "s" } });
  } finally {
    await server.close();
  }
  if (process.platform !== "win32") assert.equal(existsSync(server.socketPath), false);
});

test("Claude hooks start node without a shell on Windows", () => {
  const args = ["\\\\.\\pipe\\p", "C:\\cli\\hook.js", "C:\\Program Files\\nodejs\\node.exe"];
  const win = JSON.parse(claudeHookSettings(...args, "win32")).hooks;
  assert.deepEqual(win.Stop[0].hooks[0], { type: "command", command: args[2], args: [args[1], args[0], "claude", "Stop"], timeout: 5 });
  assert.ok(Object.values(win).every((groups) => Array.isArray(groups[0].hooks[0].args)));
  const posix = JSON.parse(claudeHookSettings("/tmp/s", "/h.js", "/node", "linux")).hooks;
  assert.deepEqual(posix.Stop[0].hooks[0], { type: "command", command: "'/node' '/h.js' '/tmp/s' claude Stop", timeout: 5 });
});

test("Windows launches resolve the executable, looking through npm and pnpm shims", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "heyditto-win-launch-"));
  const bin = (name) => {
    const d = path.join(dir, name);
    mkdirSync(d);
    return d;
  };
  const env = (d) => ({ Path: d, PATHEXT: ".COM;.EXE;.BAT;.CMD" });
  const args = ["--settings", '{"a":"b c"}'];

  const native = bin("native");
  writeFileSync(path.join(native, "claude.exe"), "");
  assert.deepEqual(resolveInvocation("claude", args, env(native), "win32"), { command: path.join(native, "claude.exe"), args });

  const npmExe = bin("npm-exe");
  writeFileSync(path.join(npmExe, "claude.cmd"), '@ECHO off\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n');
  assert.deepEqual(resolveInvocation("claude", args, env(npmExe), "win32"), {
    command: path.join(npmExe, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
    args,
  });

  const npmJs = bin("npm-js");
  writeFileSync(
    path.join(npmJs, "codex.cmd"),
    'IF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
  );
  assert.deepEqual(resolveInvocation("codex", args, env(npmJs), "win32"), {
    command: process.execPath,
    args: [path.join(npmJs, "node_modules", "@openai", "codex", "bin", "codex.js"), ...args],
  });

  const pnpm = bin("pnpm");
  writeFileSync(path.join(pnpm, "codex.cmd"), '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\global\\5\\codex.js" %*\r\n) ELSE (\r\n  node  "%~dp0\\global\\5\\codex.js" %*\r\n)\r\n');
  assert.deepEqual(resolveInvocation("codex", [], env(pnpm), "win32"), { command: process.execPath, args: [path.join(pnpm, "global", "5", "codex.js")] });

  // Nothing to resolve: the caller reports the bare name as missing.
  assert.deepEqual(resolveInvocation("claude", args, env(bin("empty")), "win32"), { command: "claude", args });
  assert.deepEqual(resolveInvocation("claude", args, env(native), "linux"), { command: "claude", args });
});
