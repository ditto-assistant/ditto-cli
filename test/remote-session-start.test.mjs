import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { collectInventory, formatInventory, inventoryProjects } from "../dist/agents/inventory.js";
import { remoteAnnounceExtras } from "../dist/agents/launch.js";
import { sameInventory, startSession } from "../dist/remote/daemon.js";
import { hostIdOverride } from "../dist/remote/host.js";
import { inferenceRoute, planSessionStart, resolveProject, supportedRoutes } from "../dist/remote/start.js";

const REQUEST = "6f1c2e4a-1b2c-4d5e-8f90-1234567890ab";
const SESSION = "0d9e8f7a-6b5c-4d3e-9f2a-abcdefabcdef";

function tempProjects(t) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "heyditto-start-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "app");
  const notes = path.join(root, "notes");
  mkdirSync(path.join(app, ".git"), { recursive: true });
  mkdirSync(path.join(app, "packages", "web"), { recursive: true });
  mkdirSync(notes);
  return { root, app, notes };
}

function fakeDeps(overrides = {}) {
  const installed = new Set(overrides.installed ?? ["claude", "codex", "grok", "cursor-agent"]);
  return {
    env: { PATH: "/fake/bin" },
    home: "/nonexistent-home",
    which: (command) => (installed.has(command) ? `/fake/bin/${command}` : undefined),
    version: async (command) => (command.endsWith("claude") ? "2.1.40" : "1.0.0"),
    claudeSignedIn: async () => overrides.claudeSignedIn ?? true,
    cliproxy: overrides.cliproxy ?? (async () => ({ models: ["claude-sonnet-4-6", "gpt-5.2", "grok-4.7"] })),
    profile: async () => ({ name: "work", inference: overrides.inference ?? "cliproxy", endpoint: "work-router" }),
    dittoSignedIn: async () => overrides.dittoSignedIn ?? true,
    now: () => new Date("2026-12-11T15:00:00.000Z"),
  };
}

async function inventory(t, overrides = {}) {
  const { app, notes } = tempProjects(t);
  return collectInventory({ projects: [app, notes] }, fakeDeps(overrides));
}

const frame = (overrides = {}) => ({ type: "session.start", requestId: REQUEST, harness: "claude-code", project: "app", ...overrides });

test("routes follow what heyditto can launch for each harness", () => {
  assert.deepEqual(supportedRoutes("claude-code"), ["router", "cliproxy", "native"]);
  assert.deepEqual(supportedRoutes("codex"), ["router", "cliproxy"]);
  assert.deepEqual(supportedRoutes("grok"), ["router"]);
  assert.deepEqual(supportedRoutes("cursor"), ["native"]);
  assert.deepEqual(supportedRoutes("pi"), []);
  assert.equal(inferenceRoute("claude", { cliproxy: true }), "cliproxy");
  assert.equal(inferenceRoute("claude", { mcpOnly: true }), "native");
  assert.equal(inferenceRoute("cursor", {}), "native");
  assert.equal(inferenceRoute("codex", {}), "router");
});

test("inventory reports installs, sign-in, routes, models, profile default and projects", async (t) => {
  const inv = await inventory(t);
  assert.equal(inv.version, 1);
  assert.equal(inv.profile, "work");
  assert.equal(inv.defaultInference, "cliproxy");
  assert.deepEqual(inv.router, { available: true, endpoint: "work-router" });
  assert.equal(inv.cliproxy.available, true);
  assert.deepEqual(inv.projects.map((p) => [p.name, p.git]), [["app", true], ["notes", false]]);
  const byId = Object.fromEntries(inv.harnesses.map((h) => [h.id, h]));
  assert.deepEqual(byId["claude-code"].inference, ["router", "cliproxy", "native"]);
  assert.deepEqual(byId["claude-code"].models, { cliproxy: ["claude-sonnet-4-6"], native: ["sonnet", "opus", "haiku"] });
  assert.equal(byId["claude-code"].startable, true);
  assert.deepEqual(byId.codex.models, { cliproxy: ["gpt-5.2"] });
  assert.equal(byId.cursor.startable, false, "heyditto cannot run Cursor headless yet");
  assert.equal(byId.opencode.installed, false);
  assert.equal(byId.opencode.startable, false);
  assert.match(formatInventory(inv), /Claude Code\s+signed in/);
  assert.ok(!JSON.stringify(inv).includes("sk-"), "no credential in the inventory");
});

test("without CLIProxy or a Ditto sign-in, those routes disappear", async (t) => {
  const inv = await inventory(t, { cliproxy: async () => { throw new Error("CLIProxy is not running"); }, dittoSignedIn: false });
  const claude = inv.harnesses.find((h) => h.id === "claude-code");
  assert.deepEqual(claude.inference, ["native"]);
  assert.equal(inv.cliproxy.detail, "CLIProxy is not running");
  assert.equal(inv.harnesses.find((h) => h.id === "grok").startable, false, "grok has only the Router route");
});

test("a start request becomes the same heyditto launch a terminal would run", async (t) => {
  const inv = await inventory(t);
  const planned = planSessionStart(frame({ model: "claude-sonnet-4-6", worktree: true, permissionMode: "acceptEdits" }), inv, SESSION);
  assert.equal(planned.cwd, inv.projects[0].path);
  assert.equal(planned.route, "cliproxy", "no route given: the profile default");
  assert.deepEqual(planned.args, [
    "claude", "--headless", "--remote-start-id", REQUEST, "--session", SESSION,
    "-m", "claude-sonnet-4-6", "--cliproxy", "--worktree", "ditto-6f1c2e4a", "--yellow",
  ]);
  assert.deepEqual(planSessionStart(frame({ inference: "router", endpoint: "team" }), inv, SESSION).args.slice(6), ["--no-cliproxy", "--no-mcp-only", "--endpoint", "team"]);
  assert.deepEqual(planSessionStart(frame({ endpoint: "team" }), { ...inv, router: { available: true } }, SESSION).args.slice(6), ["--cliproxy", "--endpoint", "team"]);
  assert.throws(() => planSessionStart(frame(), { ...inv, router: { available: true } }, SESSION), (err) => err.code === "router_unavailable" && /no Ditto endpoint/.test(err.message));
  assert.deepEqual(planSessionStart(frame({ inference: "native", permissionMode: "bypass" }), inv, SESSION).args.slice(6), ["--mcp-only", "--yolo"]);
  assert.deepEqual(planSessionStart(frame({ harness: "codex", inference: "router" }), inv, SESSION).args.slice(0, 1).concat(planSessionStart(frame({ harness: "codex", inference: "router" }), inv, SESSION).args.slice(6)), ["codex", "--no-cliproxy"]);
  const sub = planSessionStart(frame({ project: path.join(inv.projects[0].path, "packages", "web") }), inv, SESSION);
  assert.equal(sub.cwd, inv.projects[0].path, "a path inside a project resolves to that project");
});

test("requests that do not fit this machine are refused with the contract's codes", async (t) => {
  const inv = await inventory(t);
  const code = (f, i = inv) => {
    try {
      planSessionStart(f, i, SESSION);
      return "ok";
    } catch (err) {
      return err.code;
    }
  };
  assert.equal(code(frame({ project: "elsewhere" })), "unknown_project");
  assert.equal(code(frame({ project: "/etc" })), "unknown_project");
  assert.equal(code(frame({ harness: "pi" })), "not_installed");
  assert.equal(code(frame({ harness: "cursor" })), "not_startable");
  assert.equal(code(frame({ harness: "nope" })), "unknown_harness");
  assert.equal(code(frame({ harness: "grok", inference: "cliproxy" })), "unsupported_inference");
  assert.equal(code(frame({ worktree: "x", project: "notes" })), "invalid_request");
  assert.equal(code(frame({ model: "a b; rm -rf" })), "invalid_request");
  assert.equal(code(frame({ worktree: "../escape" })), "invalid_request");
  assert.equal(code(frame({ requestId: "1" })), "invalid_request");
  const noProxy = await inventory(t, { cliproxy: async () => { throw new Error("down"); } });
  assert.equal(code(frame({ inference: "cliproxy" }), noProxy), "cliproxy_unavailable");
  const signedOut = await inventory(t, { dittoSignedIn: false });
  assert.equal(code(frame({ inference: "router" }), signedOut), "router_unavailable");
  const claudeOut = await inventory(t, { claudeSignedIn: false });
  assert.equal(code(frame({ inference: "native" }), claudeOut), "not_signed_in");
  assert.equal(code(frame({ inference: "cliproxy" }), claudeOut), "ok", "CLIProxy does not need Claude's own sign-in");
});

test("startSession spawns a detached heyditto and never throws", async (t) => {
  const inv = await inventory(t);
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.pid = 4242;
    child.unref = () => {};
    return child;
  };
  const logDir = mkdtempSync(path.join(os.tmpdir(), "heyditto-start-log-"));
  t.after(() => rmSync(logDir, { recursive: true, force: true }));
  const ok = startSession(frame(), inv, { spawnImpl, entry: "/opt/heyditto/dist/entry.js", logDir, env: { PATH: "/bin", DITTO_HOST_ID: "x" }, newSessionId: () => SESSION });
  assert.deepEqual(ok.result, { requestId: REQUEST, ok: true, sessionId: SESSION });
  assert.equal(ok.pid, 4242, "the local caller gets the pid to stop it; the frame does not");
  assert.equal(calls[0].command, process.execPath);
  assert.equal(calls[0].args[0], "/opt/heyditto/dist/entry.js");
  assert.equal(calls[0].options.detached, true);
  assert.equal(calls[0].options.cwd, inv.projects[0].path);
  assert.equal(calls[0].options.env.DITTO_HOST_ID, "x");

  const refused = startSession(frame({ project: "nope" }), inv, { spawnImpl, logDir });
  assert.equal(refused.result.ok, false);
  assert.equal(refused.result.error.code, "unknown_project");
  const broken = startSession(frame(), inv, { spawnImpl: () => { throw new Error("ENOENT"); }, logDir });
  assert.deepEqual(broken.result.error, { code: "launch_failed", message: "ENOENT" });
  assert.equal(calls.length, 1);
});

test("hosts pin Desktop's machine id; announce extras carry the start request", () => {
  assert.equal(hostIdOverride({ DITTO_HOST_ID: " 6F1C2E4A-1B2C-4D5E-8F90-1234567890AB " }), REQUEST);
  assert.equal(hostIdOverride({ DITTO_HOST_ID: "not-a-uuid" }), undefined);
  assert.equal(hostIdOverride({}), undefined);
  assert.deepEqual(remoteAnnounceExtras("claude", { remoteStartId: REQUEST }, true, "claude-sonnet-4-6"), {
    startRequestId: REQUEST,
    model: "claude-sonnet-4-6",
    inference: "cliproxy",
  });
  assert.deepEqual(remoteAnnounceExtras("codex", {}, false, undefined), { inference: "router" });
});

test("inventory comparison ignores the collection time; project names stay unique", (t) => {
  const { root } = tempProjects(t);
  mkdirSync(path.join(root, "a", "app"), { recursive: true });
  mkdirSync(path.join(root, "b", "app"), { recursive: true });
  assert.deepEqual(inventoryProjects([path.join(root, "a", "app"), path.join(root, "b", "app"), path.join(root, "missing")]).map((p) => p.name), ["app", "b/app"]);
  assert.equal(resolveProject("b/app", { projects: inventoryProjects([path.join(root, "a", "app"), path.join(root, "b", "app")]) }).path, path.join(root, "b", "app"));
  const base = { version: 1, collectedAt: "1", harnesses: [] };
  assert.equal(sameInventory(base, { ...base, collectedAt: "2" }), true);
  assert.equal(sameInventory(base, { ...base, harnesses: [{ id: "codex" }] }), false);
  assert.equal(sameInventory(undefined, base), false);
});
