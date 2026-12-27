import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocketServer } from "ws";

import { collectInventory } from "../dist/agents/inventory.js";
import { RemoteSession } from "../dist/remote/controller.js";
import { planSessionStart } from "../dist/remote/start.js";
import { probeT3, readT3Server, T3Client } from "../dist/t3/client.js";
import { chooseT3Model, parseT3Model, T3Thread } from "../dist/t3/thread.js";

const REQUEST = "6f1c2e4a-1b2c-4d5e-8f90-1234567890ab";
const SESSION = "0d9e8f7a-6b5c-4d3e-9f2a-abcdefabcdef";
const until = async (check, what) => {
  for (let i = 0; i < 400; i++) {
    const value = check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
};

/** A T3 server speaking the real wire format (captured from 0.1.19), scripted per test. */
async function fakeT3(t, { protocol = 2, projects } = {}) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "heyditto-t3-")));
  const cwd = path.join(root, "app");
  mkdirSync(path.join(cwd, ".git"), { recursive: true });
  const state = {
    cwd, root, commands: [], launches: [], cli: [], acks: 0, sockets: new Set(), subscribers: [], runs: new Map(), items: new Map(), requests: new Map(),
    projects: projects ?? [{ id: "p1", workspaceRoot: cwd, defaultModelSelection: null }],
    providers: [
      { instanceId: "grok", enabled: true, status: "ready", auth: { status: "unauthenticated" }, models: [{ slug: "grok-4.7" }] },
      { instanceId: "claudeAgent", enabled: true, status: "ready", auth: { status: "authenticated" }, models: [{ slug: "claude-opus-5-6" }] },
    ],
  };
  const server = http.createServer((req, res) => {
    const send = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.url === "/.well-known/t3/environment") return send(200, { serverVersion: "0.1.19", orchestrationProtocolVersion: protocol });
    if (req.headers.authorization !== "Bearer t3-token") return send(401, {});
    if (req.url === "/api/auth/websocket-ticket") return send(200, { ticket: "ticket-1" });
    if (req.url === "/api/projects") return send(200, { projects: state.projects });
    return send(404, {});
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, "http://x");
    if (url.searchParams.get("orchestrationProtocol") !== "2" || url.searchParams.get("wsTicket") !== "ticket-1") return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      state.sockets.add(ws);
      ws.on("close", () => { state.sockets.delete(ws); state.subscribers = state.subscribers.filter((s) => s.ws !== ws); });
      ws.on("message", (raw) => {
        const frame = JSON.parse(raw);
        const ok = (value) => ws.send(JSON.stringify([{ _tag: "Exit", requestId: frame.id, exit: { _tag: "Success", value } }]));
        if (frame._tag === "Ack") return void state.acks++;
        if (frame._tag !== "Request") return;
        if (frame.tag === "server.getConfig") return ok({ providers: state.providers, settings: { defaultModelSelection: null } });
        if (frame.tag === "orchestration.launchThread") {
          state.launches.push(frame.payload);
          state.runs.set("run-1", { id: "run-1", ordinal: 1, status: "running", userMessageId: frame.payload.initialMessage.messageId });
          return ok({ threadId: "thread-1" });
        }
        if (frame.tag === "orchestration.subscribeThread") {
          state.subscribers.push({ ws, id: frame.id });
          return ws.send(JSON.stringify({ _tag: "Chunk", requestId: frame.id, values: [{ kind: "snapshot", snapshotSequence: 1, projection: { runs: [...state.runs.values()], turnItems: [...state.items.values()], runtimeRequests: [...state.requests.values()] } }] }));
        }
        if (frame.tag === "orchestration.dispatchCommand") {
          state.commands.push(frame.payload);
          if (state.refuse) return ws.send(JSON.stringify({ _tag: "Exit", requestId: frame.id, exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { message: state.refuse } }] } }));
          ok({ sequence: 1 });
          if (frame.payload.type === "message.dispatch") state.emit("run.created", { id: "run-2", ordinal: 2, status: "running", userMessageId: frame.payload.messageId });
          if (frame.payload.type === "run.interrupt") state.emit("run.updated", { ...state.runs.get(frame.payload.runId), status: "interrupted" });
        }
      });
    });
  });
  state.emit = (type, payload) => {
    const store = type.startsWith("run.") ? state.runs : type === "turn-item.updated" ? state.items : state.requests;
    store.set(payload.id, payload);
    for (const { ws, id } of state.subscribers) ws.send(JSON.stringify({ _tag: "Chunk", requestId: id, values: [{ kind: "event", sequence: 2, event: { type, payload } }] }));
  };
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  mkdirSync(path.join(root, "userdata"));
  writeFileSync(path.join(root, "userdata", "server-runtime.json"), JSON.stringify({ pid: process.pid, port: server.address().port }));
  t.after(async () => {
    for (const ws of state.sockets) ws.terminate();
    await new Promise((r) => server.close(r));
    rmSync(root, { recursive: true, force: true });
  });
  const cli = async (args) => {
    state.cli.push(args.slice(0, 3).join(" "));
    if (args[2] === "issue") { state.issued = args; return JSON.stringify({ token: "t3-token", sessionId: "s1" }); }
    if (args[0] === "project") state.projects.push({ id: "p-new", workspaceRoot: args[2], defaultModelSelection: null });
    return "";
  };
  state.connect = () => T3Client.connect(readT3Server(root), cli);
  state.finish = (runId, text) => {
    state.emit("turn-item.updated", { id: `item-${runId}`, type: "assistant_message", runId, text });
    state.emit("run.updated", { ...state.runs.get(runId), status: "completed" });
  };
  return state;
}

function thread(state, overrides = {}) {
  const asked = [];
  const ask = (prompt) => { const entry = { ...prompt, withdrawn: false }; asked.push(entry); return () => { entry.withdrawn = true; }; };
  return { asked, thread: new T3Thread({ cwd: state.cwd, permissionMode: "default", connect: state.connect, ask, log: () => {}, reconnectDelaysMs: [5, 20, 50, 100], ...overrides }) };
}

test("a session starts a T3 thread, returns its reply and continues in the same thread", async (t) => {
  const state = await fakeT3(t);
  const { thread: t3 } = thread(state, { worktree: "ditto-abc" });
  const first = t3.runTurn("Fix the test\nplease");
  await until(() => state.subscribers.length, "subscription");
  state.emit("turn-item.updated", { id: "other", type: "assistant_message", runId: "run-0", text: "from another turn" });
  state.finish("run-1", "Fixed.");
  assert.equal(await first.exit, 0);
  assert.equal(first.response, "Fixed.");

  const [launch] = state.launches;
  assert.equal(launch.runtimeMode, "approval-required", "T3's own default is full access, so the mode is always explicit");
  assert.deepEqual(launch.modelSelection, { instanceId: "claudeAgent", model: "claude-opus-5-6" }, "skips the signed-out agent");
  assert.deepEqual(launch.workspaceStrategy, { type: "worktree", branch: "ditto-abc" });
  assert.equal(launch.projectId, "p1");
  assert.equal(launch.title, "Fix the test");
  assert.deepEqual(state.issued.filter((_, i, a) => a[i - 1] === "--scope"), ["orchestration:read", "orchestration:operate"], "asks T3 for nothing else");

  const second = t3.runTurn("And the docs");
  await until(() => state.runs.has("run-2"), "second run");
  state.finish("run-2", "Docs too.");
  assert.equal(await second.exit, 0);
  assert.equal(second.response, "Docs too.");
  assert.equal(state.launches.length, 1);
  assert.equal(state.commands[0].dispatchMode.type, "start_immediately");
  assert.ok(state.acks > 0, "stream chunks are acknowledged");

  await t3.close();
  assert.ok(state.cli.includes("auth session revoke"), "the T3 session is revoked");
});

test("permission modes map to T3's and never rise above the request", async (t) => {
  for (const [mode, expected] of [["default", "approval-required"], ["acceptEdits", "auto-accept-edits"], ["bypass", "full-access"]]) {
    const state = await fakeT3(t);
    const { thread: t3 } = thread(state, { permissionMode: mode });
    const turn = t3.runTurn("go");
    await until(() => state.subscribers.length, "subscription");
    state.finish("run-1", "ok");
    await turn.exit;
    assert.equal(state.launches[0].runtimeMode, expected);
    await t3.close();
  }
});

test("approvals and questions go to the person and the answers back to T3", async (t) => {
  const state = await fakeT3(t);
  const { thread: t3, asked } = thread(state);
  const turn = t3.runTurn("go");
  await until(() => state.subscribers.length, "subscription");
  state.emit("runtime-request.updated", { id: "r1", kind: "command", status: "pending" });
  state.emit("turn-item.updated", { id: "i1", type: "approval_request", runId: "run-1", requestId: "r1", requestKind: "command", prompt: "Run rm -rf build?" });
  const approval = await until(() => asked[0], "approval");
  assert.equal(approval.kind, "permission");
  assert.equal(approval.text, "Allow running this command?\nRun rm -rf build?");
  assert.deepEqual(approval.options.map((o) => o.id), ["accept", "decline"], "never offers a standing approval");
  approval.answer("decline");
  const sent = await until(() => state.commands[0], "decision");
  assert.deepEqual([sent.type, sent.requestId, sent.decision], ["runtime-request.respond", "r1", "decline"]);
  state.emit("runtime-request.updated", { id: "r1", kind: "command", status: "resolved" });

  state.emit("runtime-request.updated", { id: "r2", kind: "user_input", status: "pending" });
  state.emit("turn-item.updated", { id: "i2", type: "user_input_request", runId: "run-1", requestId: "r2", questions: [
    { id: "q1", header: "Style", question: "Which?", options: [{ label: "Tabs", value: "tabs" }, { label: "Spaces" }] },
    { id: "q2", question: "Why?", options: [] },
  ] });
  (await until(() => asked[1], "question")).answer("tabs");
  assert.equal(asked[1].text, "Style: Which?");
  assert.equal(state.commands.length, 1, "waits for every answer");
  (await until(() => asked[2], "second question")).answer("habit");
  assert.deepEqual((await until(() => state.commands[1], "answers")).answers, { q1: "tabs", q2: "habit" });

  state.emit("runtime-request.updated", { id: "r3", kind: "command", status: "pending" });
  state.emit("turn-item.updated", { id: "i3", type: "approval_request", runId: "run-1", requestId: "r3", requestKind: "file-change" });
  await until(() => asked[3], "third request");
  state.emit("runtime-request.updated", { id: "r3", kind: "command", status: "resolved" });
  await until(() => asked[3].withdrawn, "withdrawal of a request answered in T3");
  state.finish("run-1", "done");
  await turn.exit;
  await t3.close();
});

test("an answer T3 refuses is asked again", async (t) => {
  const state = await fakeT3(t);
  const { thread: t3, asked } = thread(state);
  const turn = t3.runTurn("go");
  await until(() => state.subscribers.length, "subscription");
  state.emit("runtime-request.updated", { id: "r1", kind: "command", status: "pending" });
  state.emit("turn-item.updated", { id: "i1", type: "approval_request", runId: "run-1", requestId: "r1", prompt: "Run?" });
  state.refuse = "try later";
  (await until(() => asked[0], "approval")).answer("accept");
  await until(() => asked[1], "the same question again");
  state.refuse = undefined;
  asked[1].answer("accept");
  await until(() => state.commands.length === 2, "second decision");
  state.finish("run-1", "done");
  await turn.exit;
  await t3.close();
});

test("stop interrupts the T3 run, including one requested before the run exists", async (t) => {
  const state = await fakeT3(t);
  const { thread: t3 } = thread(state);
  const turn = t3.runTurn("go");
  await until(() => state.launches.length, "launch");
  turn.interrupt();
  assert.equal(await turn.exit, 130);
  assert.deepEqual(state.commands.map((c) => [c.type, c.runId]), [["run.interrupt", "run-1"]]);
  await t3.close();
});

test("a T3 restart mid-turn reconnects and picks up the result", async (t) => {
  const state = await fakeT3(t);
  const { thread: t3 } = thread(state);
  const turn = t3.runTurn("go");
  await until(() => state.subscribers.length, "subscription");
  for (const ws of state.sockets) ws.terminate();
  state.items.set("i", { id: "i", type: "assistant_message", runId: "run-1", text: "Finished while away." });
  state.runs.set("run-1", { ...state.runs.get("run-1"), status: "completed" });
  assert.equal(await turn.exit, 0);
  assert.equal(turn.response, "Finished while away.");
  assert.equal(state.launches.length, 1, "never launched twice");
  await t3.close();
});

const endStream = (state, exit) => { for (const { ws, id } of state.subscribers.splice(0)) ws.send(JSON.stringify({ _tag: "Exit", requestId: id, exit })); };

test("a subscription that ends is replaced, and one T3 refuses fails the turn", async (t) => {
  const state = await fakeT3(t);
  const { thread: t3 } = thread(state);
  const turn = t3.runTurn("go");
  await until(() => state.subscribers.length, "subscription");
  endStream(state, { _tag: "Success" });
  await until(() => state.subscribers.length, "a new subscription");
  state.finish("run-1", "Still here.");
  assert.equal(await turn.exit, 0);
  assert.equal(turn.response, "Still here.");

  const next = t3.runTurn("again");
  await until(() => state.runs.has("run-2"), "second run");
  endStream(state, { _tag: "Failure", cause: [{ _tag: "Fail", error: { message: "thread is gone" } }] });
  assert.equal(await next.exit, 1);
  assert.equal(next.error, "thread is gone");

  // Later turns subscribe again rather than wait on the dead stream.
  state.runs.delete("run-2");
  const third = t3.runTurn("once more");
  await until(() => state.runs.has("run-2") && state.subscribers.length, "third run");
  state.finish("run-2", "Back.");
  assert.equal(await third.exit, 0);
  await t3.close();
});

test("closing stops a run T3 has not reported yet", async (t) => {
  const state = await fakeT3(t);
  const { thread: t3 } = thread(state);
  t3.runTurn("go");
  await until(() => state.launches.length, "launch");
  await t3.close();
  assert.deepEqual(state.commands.map((c) => [c.type, c.runId]), [["run.interrupt", "run-1"]]);
});

test("closing settles a turn T3 never confirms", async (t) => {
  const state = await fakeT3(t);
  const { thread: t3 } = thread(state, { stopWaitMs: 20 });
  const turn = t3.runTurn("go");
  await until(() => state.subscribers.length, "subscription");
  state.refuse = "busy";
  await t3.close();
  assert.equal(await turn.exit, 1);
  assert.match(turn.error, /may still be running/);
});

test("a server defect drops the connection and the turn recovers", async (t) => {
  const state = await fakeT3(t);
  const { thread: t3 } = thread(state);
  const turn = t3.runTurn("go");
  await until(() => state.subscribers.length, "subscription");
  const [broken] = state.sockets;
  broken.send(JSON.stringify({ _tag: "Defect", defect: "boom" }));
  await until(() => state.subscribers.some((s) => s.ws !== broken), "a new connection");
  state.finish("run-1", "Recovered.");
  assert.equal(await turn.exit, 0);
  assert.equal(turn.response, "Recovered.");
  await t3.close();
});

test("a connection that completes after closing is not left open", async (t) => {
  const state = await fakeT3(t);
  let release;
  const gate = new Promise((r) => { release = r; });
  const { thread: t3 } = thread(state, { stopWaitMs: 10, connect: async () => { await gate; return state.connect(); } });
  t3.runTurn("go");
  await t3.close();
  release();
  await until(() => state.cli.includes("auth session revoke"), "revocation");
  await until(() => state.sockets.size === 0, "socket close");
  assert.equal(state.launches.length, 0);
});

test("a sign-in without a token is still revoked", async (t) => {
  const state = await fakeT3(t);
  const calls = [];
  const cli = async (args) => { calls.push(args); return args[2] === "issue" ? '{"sessionId":"s9"}' : ""; };
  await assert.rejects(T3Client.connect(readT3Server(state.root), cli), /did not issue/);
  assert.deepEqual(calls[1], ["auth", "session", "revoke", "s9"]);
});

test("failures say why", async (t) => {
  const state = await fakeT3(t);
  const failing = thread(state);
  const turn = failing.thread.runTurn("go");
  await until(() => state.subscribers.length, "subscription");
  state.emit("turn-item.updated", { id: "e", type: "error", runId: "run-1", failure: { message: "usage limit reached" } });
  state.emit("run.updated", { ...state.runs.get("run-1"), status: "failed" });
  assert.equal(await turn.exit, 1);
  assert.equal(turn.error, "usage limit reached");
  await failing.thread.close();

  const signedOut = thread(state, { model: "grok/grok-4.7" });
  const refused = signedOut.thread.runTurn("go");
  assert.equal(await refused.exit, 1);
  assert.match(refused.error, /grok is not signed in/);
  await signedOut.thread.close();
});

test("a folder T3 does not know is registered first", async (t) => {
  const state = await fakeT3(t, { projects: [] });
  const { thread: t3 } = thread(state);
  const turn = t3.runTurn("go");
  await until(() => state.subscribers.length, "subscription");
  state.finish("run-1", "ok");
  await turn.exit;
  assert.equal(state.launches[0].projectId, "p-new");
  await t3.close();
});

test("model choice", () => {
  assert.deepEqual(parseT3Model("opencode/openai/gpt-5.5"), { instanceId: "opencode", model: "openai/gpt-5.5" });
  assert.throws(() => parseT3Model("gpt-5.5"), /<provider>\/<model>/);
  const providers = [{ instanceId: "codex", status: "ready", auth: { status: "authenticated" }, models: [{ slug: "gpt-5.5" }] }];
  assert.equal(chooseT3Model(undefined, { defaultModelSelection: { instanceId: "codex", model: "gpt-5.4" } }, { providers }).model, "gpt-5.4");
  assert.throws(() => chooseT3Model("cursor/auto", {}, { providers }), /no agent "cursor"/);
  assert.throws(() => chooseT3Model(undefined, {}, { providers: [] }), /no agent is signed in/);
});

test("the inventory offers T3 Code only while a compatible server runs", async (t) => {
  const state = await fakeT3(t);
  const which = (command) => (command === "t3" ? "/fake/t3" : undefined);
  const env = { PATH: "/fake", T3CODE_HOME: state.root };
  assert.deepEqual(await probeT3(env, "/none", which), { installed: true, running: true, compatible: true, version: "0.1.19" });
  assert.equal((await probeT3({ ...env, T3CODE_HOME: "/none" }, "/none", which)).running, false);
  assert.equal((await probeT3(env, "/none", () => undefined)).installed, false);
  const newer = await fakeT3(t, { protocol: 3 });
  await assert.rejects(newer.connect(), /does not support/);
  assert.equal(newer.cli.length, 0, "no token is created for a server it cannot use");
  // T3 is gone but its recorded process id and port now belong to something else.
  const other = http.createServer((req, res) => { seen.push(req); res.end("{}"); });
  const seen = [];
  await new Promise((r) => other.listen(0, "127.0.0.1", r));
  t.after(() => other.close());
  const reused = realpathSync(mkdtempSync(path.join(os.tmpdir(), "heyditto-t3-")));
  t.after(() => rmSync(reused, { recursive: true, force: true }));
  mkdirSync(path.join(reused, "userdata"));
  writeFileSync(path.join(reused, "userdata", "server-runtime.json"), JSON.stringify({ pid: process.pid, port: other.address().port }));
  const issued = [];
  await assert.rejects(T3Client.connect(readT3Server(reused), async (args) => { issued.push(args); return ""; }), /not responding/);
  assert.equal(issued.length, 0);
  assert.ok(seen.length > 0 && seen.every((req) => !req.headers.authorization), "nothing secret reaches another service");
  assert.equal((await probeT3({ ...env, T3CODE_HOME: reused }, "/none", which)).detail, "T3 Code is not responding on this machine");
  assert.equal((await probeT3({ ...env, T3CODE_HOME: newer.root }, "/none", which)).compatible, false);

  const deps = { env, home: "/none", which, version: async () => undefined, cliproxy: async () => { throw new Error("off"); }, profile: async () => ({ name: "w", inference: "cliproxy" }), dittoSignedIn: async () => true };
  const inv = await collectInventory({ projects: [state.cwd] }, deps);
  const entry = inv.harnesses.find((h) => h.id === "t3code");
  assert.deepEqual([entry.startable, entry.signedIn, entry.inference], [true, null, ["native"]]);
  assert.equal(state.cli.length, 0, "taking inventory never signs in to T3");

  const frame = { type: "session.start", requestId: REQUEST, harness: "t3code", project: "app", inference: "native" };
  assert.deepEqual(planSessionStart({ ...frame, model: "claudeAgent/claude-opus-5-6", worktree: true, permissionMode: "acceptEdits" }, inv, SESSION).args, [
    "t3", "session", "--remote-start-id", REQUEST, "--session", SESSION, "--permission-mode", "acceptEdits", "-m", "claudeAgent/claude-opus-5-6", "--worktree", "ditto-6f1c2e4a",
  ]);
  assert.throws(() => planSessionStart({ ...frame, permissionMode: "bypass" }, inv, SESSION, "default"), (err) => err.code === "disabled", "the machine's cap still applies");
  assert.throws(() => planSessionStart({ ...frame, sessionMode: "chat", project: undefined }, inv, SESSION), /need a project/);
  const stopped = await collectInventory({ projects: [state.cwd] }, { ...deps, t3: async () => ({ installed: true, running: false, compatible: false, detail: "T3 Code is not running on this machine" }) });
  assert.throws(() => planSessionStart(frame, stopped, SESSION), (err) => err.code === "unsupported_inference" || /not running/.test(err.message));
});

test("a headless question is answered over the host connection", () => {
  const session = new RemoteSession({ harness: "t3code", sessionId: SESSION, cwd: "/tmp", mode: "headless", baseUrl: "http://127.0.0.1:1", apiKey: "k", log: () => {} });
  const sent = [];
  session.host.send = (frame) => sent.push(frame);
  session.host.status = (id, status, resolved) => sent.push({ type: "session.status", status, resolved });
  const answers = [];
  session.askHeadless({ kind: "permission", text: "Run?", options: [{ id: "accept", label: "Allow once" }, { id: "decline", label: "Decline" }], answer: (v) => answers.push(v) });
  const { promptId, respond } = sent[0];
  assert.equal(respond, undefined, "the callback stays local");
  const answer = (value, turnId) => session.onTurn({ type: "turn.deliver", turnId, sessionId: SESSION, kind: "answer", text: "", answer: { promptId, value } });
  answer("acceptAlways", "a1");
  assert.deepEqual(answers, []);
  assert.match(sent.find((f) => f.turnId === "a1" && f.type === "turn.finished").error, /offered/);
  answer("allow ONCE", "a2");
  assert.deepEqual(answers, ["accept"]);
  assert.ok(sent.some((f) => f.type === "session.status" && f.resolved === promptId));
  answer("accept", "a3");
  assert.deepEqual(answers, ["accept"], "answered once");
});
