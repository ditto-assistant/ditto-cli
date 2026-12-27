import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { collectInventory, formatInventory, inventoryProjects } from "../dist/agents/inventory.js";
import { remoteAnnounceExtras } from "../dist/agents/launch.js";
import { sameInventory, startSession } from "../dist/remote/daemon.js";
import { hostIdOverride } from "../dist/remote/host.js";
import { CHAT_WORKSPACE_PROJECT, chatWorkspaceDir, inferenceRoute, planSessionStart, resolveProject, supportedRoutes } from "../dist/remote/start.js";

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
  const installed = new Set(overrides.installed ?? ["claude", "codex", "grok", "gemini", "cursor-agent"]);
  return {
    env: overrides.env ?? { PATH: "/fake/bin" },
    home: overrides.home ?? "/nonexistent-home",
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
  assert.deepEqual(supportedRoutes("codex"), ["router", "cliproxy", "native"]);
  assert.deepEqual(supportedRoutes("grok"), ["router", "native"]);
  assert.deepEqual(supportedRoutes("gemini"), ["native"]);
  assert.deepEqual(supportedRoutes("cursor"), ["native"]);
  assert.deepEqual(supportedRoutes("pi"), []);
  assert.equal(inferenceRoute("claude", { cliproxy: true }), "cliproxy");
  assert.equal(inferenceRoute("claude", { mcpOnly: true }), "native");
  assert.equal(inferenceRoute("codex", { mcpOnly: true }), "native");
  assert.equal(inferenceRoute("grok", { mcpOnly: true }), "native");
  assert.equal(inferenceRoute("gemini", {}), "native");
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
  assert.equal(inv.harnesses.find((h) => h.id === "grok").startable, false, "grok has no routes when signed out of both Grok and Ditto");
  assert.equal(inv.harnesses.find((h) => h.id === "gemini").startable, false, "gemini is not startable when signed out of Gemini");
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
  assert.deepEqual(
    planSessionStart(frame({ harness: "codex", inference: "router" }), inv, SESSION).args.slice(0, 1).concat(planSessionStart(frame({ harness: "codex", inference: "router" }), inv, SESSION).args.slice(6)),
    ["codex", "--no-cliproxy", "--no-mcp-only"],
  );
  assert.deepEqual(
    planSessionStart(frame({ harness: "grok", inference: "router" }), inv, SESSION).args.slice(0, 1).concat(planSessionStart(frame({ harness: "grok", inference: "router" }), inv, SESSION).args.slice(6)),
    ["grok", "--no-mcp-only"],
  );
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

// --- review follow-ups ---

import { existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { parseMaxSessions, parseStartFrame } from "../dist/host-commands.js";
import { channelAnnounceExtras } from "../dist/remote/channel-server.js";
import { withChannelServer } from "../dist/remote/channels-plan.js";
import { startOnce } from "../dist/remote/start-store.js";
import { awaitSpawn } from "../dist/remote/daemon.js";

test("the Channels transport announces the start request too", () => {
  const plan = withChannelServer({ command: "claude", args: [], envSet: {}, envUnset: [], installHint: "" }, SESSION, "/tmp", { startRequestId: REQUEST, inference: "native" });
  const config = JSON.parse(plan.args[plan.args.indexOf("--mcp-config") + 1]);
  const env = config.mcpServers["ditto-remote"].env;
  assert.deepEqual(channelAnnounceExtras(env.DITTO_REMOTE_ANNOUNCE), { startRequestId: REQUEST, inference: "native" });
  assert.deepEqual(channelAnnounceExtras(undefined), {});
  assert.deepEqual(channelAnnounceExtras("{not json"), {});
  assert.deepEqual(channelAnnounceExtras(JSON.stringify({ inference: "free credits", model: 3 })), {});
});

test("project names stay unique when parents collide too", (t) => {
  const { root } = tempProjects(t);
  const dirs = ["a", "b", "c"].map((top) => path.join(root, top, "y", "project"));
  for (const dir of dirs) mkdirSync(dir, { recursive: true });
  const projects = inventoryProjects(dirs);
  assert.equal(new Set(projects.map((p) => p.name)).size, 3);
  for (const p of projects) assert.equal(resolveProject(p.name, { projects }).path, p.path);
});

test("host start input is strict: frame type, max sessions", () => {
  assert.equal(parseStartFrame("{oops"), undefined);
  assert.equal(parseStartFrame("null"), undefined);
  assert.equal(parseStartFrame(JSON.stringify({ type: "turn.deliver", requestId: REQUEST })), undefined);
  assert.equal(parseStartFrame(JSON.stringify(frame())).requestId, REQUEST);
  assert.equal(parseMaxSessions("4"), 4);
  for (const bad of ["16x", " 3 ", "0", "33", "", "1.5"]) assert.throws(() => parseMaxSessions(bad), /1 to 32/);
});

test("a retried start request returns the first result instead of launching again", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "heyditto-start-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let launches = 0;
  const run = async () => ({ requestId: REQUEST, ok: true, sessionId: `${SESSION}`, pid: 100 + ++launches });
  const first = await startOnce(REQUEST, dir, 60_000, run);
  const again = await startOnce(REQUEST, dir, 60_000, run);
  assert.equal(launches, 1);
  assert.deepEqual(again, first);

  // A run that is still writing its result answers busy rather than launching.
  const other = "11111111-2222-4333-8444-555555555555";
  writeFileSync(path.join(dir, `${other}.json`), "");
  assert.equal((await startOnce(other, dir, 60_000, run)).error.code, "busy");
  assert.equal(launches, 1);

  // After the retry window the record is forgotten.
  const old = new Date(Date.now() - 120_000);
  utimesSync(path.join(dir, `${REQUEST}.json`), old, old);
  await startOnce(REQUEST, dir, 60_000, run);
  assert.equal(launches, 2);
  assert.ok(existsSync(path.join(dir, `${REQUEST}.json`)));
  assert.ok(!readFileSync(path.join(dir, `${REQUEST}.json`), "utf8").includes("sk-"));

  const thrown = await startOnce("22222222-2222-4333-8444-555555555555", dir, 60_000, async () => { throw new Error("boom"); });
  assert.deepEqual(thrown.error, { code: "launch_failed", message: "boom" });
});

test("a start claim left by a crashed run is taken over instead of answering busy", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "heyditto-start-claim-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let launches = 0;
  const run = async () => ({ requestId: REQUEST, ok: true, sessionId: SESSION, pid: ++launches });
  const file = path.join(dir, `${REQUEST}.json`);

  writeFileSync(file, JSON.stringify({ claim: { pid: 999999, at: Date.now() } }));
  assert.equal((await startOnce(REQUEST, dir, 60_000, run, { alive: () => true })).error.code, "busy", "a live claimer is still starting it");
  assert.equal(launches, 0);
  assert.equal((await startOnce(REQUEST, dir, 60_000, run, { alive: () => false })).ok, true, "a dead claimer's request is started");
  assert.equal(launches, 1);
  assert.equal((await startOnce(REQUEST, dir, 60_000, run, { alive: () => false })).pid, 1, "then its result is remembered");

  const other = "33333333-2222-4333-8444-555555555555";
  const empty = path.join(dir, `${other}.json`);
  writeFileSync(empty, "");
  const stale = new Date(Date.now() - 30_000);
  utimesSync(empty, stale, stale);
  assert.equal((await startOnce(other, dir, 60_000, run)).ok, true, "an empty claim from a crash between create and write is recovered");
  assert.equal(launches, 2);
});

test("a launched session is never started twice, and takeovers are exclusive", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "heyditto-start-takeover-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let launches = 0;
  const run = async () => ({ requestId: REQUEST, ok: true, sessionId: SESSION, pid: ++launches });
  const file = path.join(dir, `${REQUEST}.json`);

  // The owner crashed after spawning: the retry reports that session.
  writeFileSync(file, JSON.stringify({ claim: { pid: 999999, at: 1 }, launched: { sessionId: SESSION, pid: 4242 } }));
  assert.deepEqual(await startOnce(REQUEST, dir, 60_000, run, { alive: () => false }), { requestId: REQUEST, ok: true, sessionId: SESSION, pid: 4242 });
  assert.equal(launches, 0);

  // A dead claim whose takeover is held by a live process: busy, no launch.
  const other = "44444444-2222-4333-8444-555555555555";
  const otherFile = path.join(dir, `${other}.json`);
  writeFileSync(otherFile, JSON.stringify({ claim: { pid: 111, at: 1 } }));
  writeFileSync(`${otherFile}.takeover`, JSON.stringify({ claim: { pid: 222, at: 2 } }));
  assert.equal((await startOnce(other, dir, 60_000, run, { alive: (pid) => pid === 222 })).error.code, "busy");
  assert.equal(launches, 0);
  // Once that taker is gone too, its stale lock is broken and one retry starts it.
  assert.equal((await startOnce(other, dir, 60_000, run, { alive: () => false })).ok, true);
  assert.equal(launches, 1);
  assert.equal(existsSync(`${otherFile}.takeover`), false, "the takeover lock is released");

  // markLaunched is recorded before the outcome is known.
  const third = "55555555-2222-4333-8444-555555555555";
  let seen;
  await startOnce(third, dir, 60_000, async (markLaunched) => {
    markLaunched({ sessionId: SESSION, pid: 7 });
    seen = JSON.parse(readFileSync(path.join(dir, `${third}.json`), "utf8"));
    return { requestId: third, ok: false, error: { code: "launch_failed", message: "spawn ENOENT" } };
  });
  assert.deepEqual(seen.launched, { sessionId: SESSION, pid: 7 });
  assert.equal(JSON.parse(readFileSync(path.join(dir, `${third}.json`), "utf8")).result.ok, false, "the final answer replaces it");
});

test("a start is answered only once the spawn outcome is known", async () => {
  const failing = new EventEmitter();
  setImmediate(() => failing.emit("error", new Error("spawn ENOENT")));
  assert.equal((await awaitSpawn(failing)).message, "spawn ENOENT");
  const ok = new EventEmitter();
  setImmediate(() => ok.emit("spawn"));
  assert.equal(await awaitSpawn(ok), undefined);
  // A later error still has a listener and never crashes the process.
  ok.emit("error", new Error("late"));
  const silent = new EventEmitter();
  assert.equal(await awaitSpawn(silent, 10), undefined, "no news within the timeout counts as started");
});

import { permissionAllowed } from "../dist/remote/start.js";

test("a machine's local permission cap is never raised by the cloud", async (t) => {
  const inv = await inventory(t);
  const code = (f, cap) => {
    try {
      planSessionStart(f, inv, SESSION, cap);
      return "ok";
    } catch (err) {
      return err.code;
    }
  };
  // heyditto host's default cap: ask first.
  assert.equal(code(frame(), "default"), "ok");
  assert.equal(code(frame({ permissionMode: "default" }), "default"), "ok");
  assert.equal(code(frame({ permissionMode: "acceptEdits" }), "default"), "disabled");
  assert.equal(code(frame({ permissionMode: "bypass" }), "default"), "disabled");
  assert.equal(code(frame({ permissionMode: "acceptEdits" }), "acceptEdits"), "ok");
  assert.equal(code(frame({ permissionMode: "bypass" }), "acceptEdits"), "disabled");
  assert.equal(code(frame({ permissionMode: "bypass" }), "bypass"), "ok");
  assert.equal(code(frame({ permissionMode: "yolo" }), "bypass"), "invalid_request");
  assert.equal(permissionAllowed(undefined, "default"), true);
  assert.equal(permissionAllowed("nope", "bypass"), false);
  // startSession carries the cap through.
  const refused = startSession(frame({ permissionMode: "bypass" }), inv, { maxPermission: "default", spawnImpl: () => assert.fail("must not spawn") });
  assert.equal(refused.result.error.code, "disabled");
});

import { codexHeadroom, parseFleetGrant, offerFleet } from "../dist/remote/fleet.js";

test("fleet quota requires fresh complete observations across a subscription-only pool", () => {
  const now = Date.now();
  const row = { provider: "codex", disabled: false, unavailable: false, status: "active", quota: {
    observed_at: new Date(now).toISOString(),
    signals: { "x-codex-primary-used-percent": "16", "X-Codex-Secondary-Used-Percent": "87.9" },
  } };
  assert.equal(codexHeadroom({ files: [row, { ...row, disabled: true }] }, now), 12);
  assert.equal(codexHeadroom({ files: [row] }, now + 301000), 0);
  assert.equal(codexHeadroom({ files: [row] }, now - 1), 0);
  for (const other of [
    null, {}, { ...row, provider: "ditto" }, { ...row, unavailable: true },
    ...["100", "-1", "bogus", "", 0].map((value) => ({ ...row, quota: { ...row.quota, signals: { "x-codex-primary-used-percent": value } } })),
  ]) assert.equal(codexHeadroom({ files: [row, other] }, now), 0);
});

test("fleet grant binds a device's real project and both UUIDs, refuses a stale, elevated or misrouted launch", async (t) => {
  const inv = await inventory(t);
  inv.collectedAt = new Date().toISOString();
  const fleet = { orgId: REQUEST, workflowId: SESSION };
  const grant = parseFleetGrant(REQUEST + ":" + SESSION + ":" + inv.projects[0].path);
  assert.throws(() => parseFleetGrant(REQUEST + ":" + SESSION + ":app"));
  assert.equal(await offerFleet(inv, { ...grant, projectPath: "/bad" }, "", async () => 71), undefined);
  assert.equal(await offerFleet(inv, grant, "", async () => { throw new Error("offline"); }), undefined);
  const request = frame({ type: "session.fleet.start", fleet, inference: "cliproxy", harness: "codex", worktree: true });
  assert.deepEqual(parseStartFrame(JSON.stringify(request)), request);
  assert.throws(() => planSessionStart(request, inv, SESSION), /fleet/);
  inv.fleet = { ...fleet, harness: "codex", inference: "cliproxy", project: "app", quotaRemainingPercent: 70, cpuFreePercent: 50, memoryFreeMiB: 1024 };
  const launched = planSessionStart(request, inv, SESSION);
  assert.equal(launched.cwd, inv.projects[0].path);
  assert.ok(launched.args.includes("--cliproxy"));
  assert.ok(launched.args.includes("--worktree"));
  for (const change of [
    { type: "session.start" }, { fleet: undefined }, { fleet: { ...fleet, workflowId: REQUEST } }, { fleet: { ...fleet, orgId: SESSION } },
    { project: inv.projects[0].path }, { project: "notes" }, { model: "other" }, { endpoint: "other" }, { harness: "claude-code" },
    { inference: "router" }, { worktree: "manual" }, { permissionMode: "acceptEdits" }, { permissionMode: "bypass" },
  ]) assert.throws(() => planSessionStart({ ...request, ...change }, inv, SESSION), /fleet/);
  inv.collectedAt = "invalid";
  assert.throws(() => planSessionStart(request, inv, SESSION), /fleet/);
});

test("native BYOS route (--mcp-only) works across claude-code, codex, grok, and gemini when signed in", async (t) => {
  const { root, app } = tempProjects(t);
  const home = path.join(root, "home");
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  mkdirSync(path.join(home, ".grok"), { recursive: true });
  mkdirSync(path.join(home, ".gemini"), { recursive: true });
  writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ token: "secret-codex-do-not-leak" }));
  writeFileSync(path.join(home, ".grok", "auth.json"), JSON.stringify({ token: "secret-grok-do-not-leak" }));
  writeFileSync(path.join(home, ".gemini", "oauth_creds.json"), JSON.stringify({ access_token: "secret-gemini-do-not-leak" }));

  const inv = await collectInventory({ projects: [app] }, fakeDeps({ home }));
  const serialized = JSON.stringify(inv);
  assert.ok(!serialized.includes("secret-codex-do-not-leak") && !serialized.includes("secret-grok-do-not-leak") && !serialized.includes("secret-gemini-do-not-leak"), "inventory never leaks credential file contents");

  const byId = Object.fromEntries(inv.harnesses.map((h) => [h.id, h]));
  assert.equal(byId.codex.signedIn, true);
  assert.deepEqual(byId.codex.inference, ["router", "cliproxy", "native"]);
  assert.ok(byId.codex.models?.native?.length > 0);
  assert.equal(byId.grok.signedIn, true);
  assert.deepEqual(byId.grok.inference, ["router", "native"]);
  assert.ok(byId.grok.models?.native?.length > 0);
  assert.equal(byId.gemini.name, "Gemini CLI");
  assert.equal(byId.gemini.signedIn, true);
  assert.equal(byId.gemini.startable, true);
  assert.deepEqual(byId.gemini.inference, ["native"]);
  assert.ok(byId.gemini.models?.native?.length > 0);

  for (const [harness, launcher] of [["claude-code", "claude"], ["codex", "codex"], ["grok", "grok"], ["gemini", "gemini"]]) {
    const planned = planSessionStart(frame({ harness, inference: "native" }), inv, SESSION);
    assert.equal(planned.args[0], launcher);
    assert.equal(planned.route, "native");
    assert.ok(planned.args.includes("--mcp-only"), `${harness} native start passes --mcp-only`);
  }
  // Gemini defaults to native even when the profile default is cliproxy and inference is omitted.
  const geminiDefault = planSessionStart(frame({ harness: "gemini" }), inv, SESSION);
  assert.equal(geminiDefault.route, "native");
  assert.ok(geminiDefault.args.includes("--mcp-only"));

  // Gemini also detects sign-in via GEMINI_API_KEY env without reading or leaking it.
  const invEnv = await collectInventory({ projects: [app] }, fakeDeps({ home: "/nonexistent-home", env: { PATH: "/fake/bin", GEMINI_API_KEY: "secret-env-key" } }));
  const gemEnv = invEnv.harnesses.find((h) => h.id === "gemini");
  assert.equal(gemEnv.signedIn, true);
  assert.equal(gemEnv.startable, true);
  assert.ok(!JSON.stringify(invEnv).includes("secret-env-key"));

  // Signed-out codex/grok/gemini refuse native with not_signed_in.
  const invOut = await collectInventory({ projects: [app] }, fakeDeps({ home: "/nonexistent-home" }));
  for (const harness of ["codex", "grok", "gemini"]) {
    assert.throws(
      () => planSessionStart(frame({ harness, inference: "native" }), invOut, SESSION),
      (err) => err.code === "not_signed_in",
      `${harness} signed out refuses native with not_signed_in`,
    );
  }
  assert.throws(
    () => planSessionStart(frame({ harness: "gemini", inference: "router" }), inv, SESSION),
    (err) => err.code === "unsupported_inference",
  );
});

test("zero-repo chat workspace and hybrid coding+chat mode", async (t) => {
  const { root, app } = tempProjects(t);
  const customChatDir = path.join(root, "chat-ws");
  const invZeroProjects = await collectInventory({ projects: [] }, fakeDeps());
  assert.deepEqual(invZeroProjects.projects, []);

  // 1. project: "__ditto_chat__" resolves to the built-in chat workspace even with zero projects.
  const bySentinel = planSessionStart(
    frame({ project: CHAT_WORKSPACE_PROJECT }),
    invZeroProjects,
    SESSION,
    "bypass",
    { chatWorkspace: customChatDir },
  );
  assert.equal(bySentinel.cwd, customChatDir);
  assert.equal(bySentinel.chatWorkspace, true);

  // 2. sessionMode: "chat" with omitted or empty project resolves to the built-in chat workspace.
  const byModeOmitted = planSessionStart(
    frame({ project: undefined, sessionMode: "chat" }),
    invZeroProjects,
    SESSION,
    "bypass",
    { chatWorkspace: customChatDir },
  );
  assert.equal(byModeOmitted.cwd, customChatDir);
  assert.equal(byModeOmitted.chatWorkspace, true);

  const byModeEmpty = planSessionStart(
    frame({ project: "   ", sessionMode: "chat" }),
    invZeroProjects,
    SESSION,
    "bypass",
    { chatWorkspace: customChatDir },
  );
  assert.equal(byModeEmpty.cwd, customChatDir);
  assert.equal(byModeEmpty.chatWorkspace, true);

  // 3. Default chatWorkspaceDir follows XDG_CONFIG_HOME / ~/.config/heyditto/chat-workspace.
  assert.equal(chatWorkspaceDir({ XDG_CONFIG_HOME: "/tmp/xdg" }, "/home/u"), path.join("/tmp/xdg", "heyditto", "chat-workspace"));
  assert.equal(chatWorkspaceDir({}, "/home/u"), path.join("/home/u", ".config", "heyditto", "chat-workspace"));

  // 4. Worktree is refused cleanly in the chat workspace (not a git repo).
  assert.throws(
    () => planSessionStart(frame({ project: CHAT_WORKSPACE_PROJECT, worktree: true }), invZeroProjects, SESSION, "bypass", { chatWorkspace: customChatDir }),
    (err) => err.code === "invalid_request" && /not a git repository/.test(err.message),
  );
  assert.throws(
    () => planSessionStart(frame({ project: undefined, sessionMode: "chat", worktree: "feat" }), invZeroProjects, SESSION, "bypass", { chatWorkspace: customChatDir }),
    (err) => err.code === "invalid_request",
  );

  // 5. Omitting project in default ("code") mode still refuses cleanly.
  assert.throws(
    () => planSessionStart(frame({ project: undefined }), invZeroProjects, SESSION, "bypass", { chatWorkspace: customChatDir }),
    (err) => err.code === "unknown_project",
  );
  assert.throws(
    () => planSessionStart(frame({ sessionMode: "invalid" }), invZeroProjects, SESSION, "bypass", { chatWorkspace: customChatDir }),
    (err) => err.code === "invalid_request",
  );

  // 6. Hybrid mode: sessionMode: "chat" paired with a real project uses that project (and allows worktree).
  const invWithApp = await collectInventory({ projects: [app] }, fakeDeps());
  const hybrid = planSessionStart(
    frame({ project: "app", sessionMode: "chat", worktree: true }),
    invWithApp,
    SESSION,
    "bypass",
    { chatWorkspace: customChatDir },
  );
  assert.equal(hybrid.cwd, app);
  assert.equal(hybrid.chatWorkspace, false);
  assert.ok(hybrid.args.includes("--worktree"));

  // 7. startSession creates the chat workspace directory on demand before spawning.
  assert.equal(existsSync(customChatDir), false);
  const spawned = [];
  const spawnImpl = (command, args, options) => {
    spawned.push({ command, args, options });
    const child = new EventEmitter();
    child.pid = 7777;
    child.unref = () => {};
    return child;
  };
  const logDir = mkdtempSync(path.join(os.tmpdir(), "heyditto-chat-log-"));
  t.after(() => rmSync(logDir, { recursive: true, force: true }));
  const started = startSession(
    frame({ project: undefined, sessionMode: "chat" }),
    invZeroProjects,
    { spawnImpl, entry: "/opt/heyditto/dist/entry.js", logDir, chatWorkspace: customChatDir, newSessionId: () => SESSION },
  );
  assert.equal(started.result.ok, true);
  assert.equal(existsSync(customChatDir), true, "chat workspace created on demand");
  assert.equal(spawned[0].options.cwd, customChatDir);
  if (process.platform !== "win32") {
    chmodSync(customChatDir, 0o755);
    const restarted = startSession(
      frame({ requestId: "22222222-2222-4222-8222-222222222222", project: undefined, sessionMode: "chat" }),
      invZeroProjects,
      { spawnImpl, entry: "/opt/heyditto/dist/entry.js", logDir, chatWorkspace: customChatDir, newSessionId: () => SESSION },
    );
    assert.equal(restarted.result.ok, true);
    assert.equal(statSync(customChatDir).mode & 0o777, 0o700, "existing permissive chat workspace tightened to 0700");
  }
});

import { childEnv } from "../dist/agents/types.js";
import { HostClient, SESSION_ATTACH_TOKEN_ENV, sessionAttachTokenOverride } from "../dist/remote/host.js";
import { isServerFrame } from "../dist/remote/protocol.js";
import { startHostStub } from "./helpers/host-stub.mjs";

test("attachToken: forwarded via DITTO_SESSION_ATTACH_TOKEN env only (never argv, result, or logs) and stripped when absent", async (t) => {
  const inv = await inventory(t);
  const token = "attach_tok_secret_value_12345";
  const parsed = parseStartFrame(JSON.stringify(frame({ attachToken: token })));
  assert.equal(parsed?.attachToken, token);
  assert.equal(isServerFrame(parsed), true);

  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.pid = 5151;
    child.unref = () => {};
    return child;
  };
  const logDir = mkdtempSync(path.join(os.tmpdir(), "heyditto-attach-log-"));
  t.after(() => rmSync(logDir, { recursive: true, force: true }));

  const withToken = startSession(frame({ attachToken: `  ${token}  ` }), inv, {
    spawnImpl,
    entry: "/opt/heyditto/dist/entry.js",
    logDir,
    env: { PATH: "/bin", DITTO_HOST_ID: REQUEST },
    newSessionId: () => SESSION,
  });
  assert.equal(withToken.result.ok, true);
  assert.equal(calls[0].options.env[SESSION_ATTACH_TOKEN_ENV], token);
  assert.equal(calls[0].args.some((arg) => arg.includes(token)), false, "attachToken must never appear in CLI argv");
  assert.equal(JSON.stringify(withToken.result).includes(token), false, "attachToken must never appear in session.start.result");
  const logContents = readFileSync(path.join(logDir, `${SESSION}.log`), "utf8");
  assert.equal(logContents.includes(token), false, "attachToken must never be written to session logs");

  // Backwards compatibility: when attachToken is omitted, non-enrolled hosts work identically
  // and any stale inherited DITTO_SESSION_ATTACH_TOKEN is removed.
  const withoutToken = startSession(frame(), inv, {
    spawnImpl,
    entry: "/opt/heyditto/dist/entry.js",
    logDir,
    env: { PATH: "/bin", [SESSION_ATTACH_TOKEN_ENV]: "stale_token" },
    newSessionId: () => SESSION,
  });
  assert.equal(withoutToken.result.ok, true);
  assert.equal(calls[1].options.env[SESSION_ATTACH_TOKEN_ENV], undefined, "stale attachToken must not leak when omitted");
});

test("attachToken: childEnv strips DITTO_SESSION_ATTACH_TOKEN from inner coding harness env", () => {
  const token = "attach_tok_never_in_harness";
  const env = childEnv(
    { command: "claude", args: [], envSet: { FOO: "bar" }, envUnset: [], installHint: "" },
    { PATH: "/usr/bin", [SESSION_ATTACH_TOKEN_ENV]: token },
  );
  assert.equal(env[SESSION_ATTACH_TOKEN_ENV], undefined);
  assert.equal(env.FOO, "bar");
  assert.equal(sessionAttachTokenOverride({ [SESSION_ATTACH_TOKEN_ENV]: ` ${token} ` }), token);
  assert.equal(sessionAttachTokenOverride({ [SESSION_ATTACH_TOKEN_ENV]: "   " }), undefined);
  assert.equal(sessionAttachTokenOverride({}), undefined);
});

test("attachToken: HostClient sends startRequestId and attachToken in hello when present, omits when absent, and does not persist hostId", async (t) => {
  const stub = await startHostStub();
  t.after(() => stub.close());
  const cfgDir = mkdtempSync(path.join(os.tmpdir(), "heyditto-host-attach-cfg-"));
  t.after(() => rmSync(cfgDir, { recursive: true, force: true }));
  const prevConfigDir = process.env.DITTO_CONFIG_DIR;
  const prevHostId = process.env.DITTO_HOST_ID;
  process.env.DITTO_CONFIG_DIR = cfgDir;
  delete process.env.DITTO_HOST_ID;
  t.after(() => {
    if (prevConfigDir === undefined) delete process.env.DITTO_CONFIG_DIR;
    else process.env.DITTO_CONFIG_DIR = prevConfigDir;
    if (prevHostId === undefined) delete process.env.DITTO_HOST_ID;
    else process.env.DITTO_HOST_ID = prevHostId;
  });

  const noopHandlers = {
    onTurn: () => undefined,
    onInterrupt: () => undefined,
    onCheckpoint: () => undefined,
  };
  const capabilities = { harnesses: ["claude-code"], attachments: true, headless: true, teleport: false };

  // 1. With both startRequestId and attachToken: both sent in hello; auth.json not written.
  const scoped = new HostClient({
    baseUrl: stub.base,
    apiKey: "ditto_mcp_test",
    capabilities,
    handlers: noopHandlers,
    startRequestId: REQUEST,
    attachToken: "attach_tok_scoped_999",
  });
  const okScoped = await scoped.start(3000);
  assert.equal(okScoped, true);
  const hello1 = await stub.waitFor((f) => f.type === "hello");
  assert.equal(hello1.startRequestId, REQUEST);
  assert.equal(hello1.attachToken, "attach_tok_scoped_999");
  scoped.close();
  await scoped.waitForPendingWrites();
  assert.equal(existsSync(path.join(cfgDir, "auth.json")), false, "scoped attachToken session must not persist hostId to auth.json");

  // 2. Without attachToken (backwards compatible): neither field is sent in hello.
  const fromIdx = stub.frames.length;
  const plain = new HostClient({
    baseUrl: stub.base,
    apiKey: "ditto_mcp_test",
    capabilities,
    handlers: noopHandlers,
  });
  const okPlain = await plain.start(3000);
  assert.equal(okPlain, true);
  const hello2 = await stub.waitFor((f) => f.type === "hello", { from: fromIdx });
  assert.equal(hello2.startRequestId, undefined);
  assert.equal(hello2.attachToken, undefined);
  plain.close();
  await plain.waitForPendingWrites();
});

test("a credential file left empty by signing out does not count as signed in", async (t) => {
  const { root, app } = tempProjects(t);
  const home = path.join(root, "home");
  mkdirSync(path.join(home, ".grok"), { recursive: true });
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  const grokAuth = path.join(home, ".grok", "auth.json");
  const read = async (env) => {
    const inv = await collectInventory({ projects: [app] }, fakeDeps({ home, ...(env ? { env } : {}) }));
    return { inv, ...Object.fromEntries(inv.harnesses.map((h) => [h.id, h])) };
  };

  // What `grok logout` (or an expired sign-in) leaves behind.
  for (const signedOut of ["{}", "", '{"session":{"token":null}}']) {
    writeFileSync(grokAuth, signedOut);
    const { inv, grok } = await read();
    assert.equal(grok.signedIn, false, JSON.stringify(signedOut));
    assert.deepEqual(grok.inference, ["router"]);
    assert.throws(
      () => planSessionStart(frame({ harness: "grok", inference: "native" }), inv, SESSION),
      (err) => err.code === "not_signed_in",
    );
  }

  writeFileSync(path.join(home, ".codex", "auth.json"), '{"OPENAI_API_KEY":null,"tokens":null}');
  assert.equal((await read()).codex.signedIn, false);

  writeFileSync(grokAuth, '{"session":{"token":"present"}}');
  assert.equal((await read()).grok.signedIn, true);
  writeFileSync(grokAuth, "{not json");
  assert.equal((await read()).grok.signedIn, null, "an unreadable file is unknown, not signed out");
  writeFileSync(grokAuth, "{}");
  assert.equal((await read({ PATH: "/fake/bin", XAI_API_KEY: "present" })).grok.signedIn, true);
});
