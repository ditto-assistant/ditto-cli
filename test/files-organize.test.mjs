import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const lib = await import(new URL("../dist/file-organize.js", import.meta.url));

const f = (id, path, revision = 1, agent_id = "main") => ({ id, agent_id, path, title: path, revision, size_bytes: 1 });

test("seriesOf groups numbered file names", () => {
  assert.equal(lib.seriesOf("Premium CD 7 Track 3.mp3"), "Premium CD 7");
  assert.equal(lib.seriesOf("Premium CD 7 Track 12.mp3"), "Premium CD 7");
  assert.equal(lib.seriesOf("Module 1 - Lesson 4.m4a"), "Module 1");
  assert.equal(lib.seriesOf("intro_part_02.wav"), "intro");
  assert.equal(lib.seriesOf("Welcome.pdf"), "");
});

test("suggestFolders proposes one folder per series of two or more", () => {
  const files = [
    f("a", "Premium CD 7 Track 1.mp3"), f("b", "Premium CD 7 Track 2.mp3"),
    f("c", "Premium CD 8 Track 1.mp3"), f("d", "Premium CD 8 Track 2.mp3"),
    f("e", "Welcome.pdf"), f("g", "Lonely 1.mp3"),
    f("h", "Premium CD 9/Premium CD 9 Track 1.mp3"), f("i", "Premium CD 9/Premium CD 9 Track 2.mp3"),
  ];
  const s = lib.suggestFolders(files);
  assert.deepEqual(s.map(x => [x.folder, x.files.map(y => y.id)]), [["Premium CD 7", ["a", "b"]], ["Premium CD 8", ["c", "d"]]]);
  assert.deepEqual(lib.suggestionPlan(s).moves[0], { id: "a", to: "Premium CD 7", baseRevision: 1 });
});

test("resolvePlan refuses unknown, duplicate, colliding and taken destinations", () => {
  const files = [f("a", "a.mp3"), f("b", "b.mp3"), f("c", "Module 1/c.mp3")];
  const ok = lib.resolvePlan({ moves: [{ id: "a", to: "Module 1" }, { id: "c", to: "/Module 1/" }] }, files);
  assert.deepEqual(ok.moves.map(m => m.path), ["Module 1/a.mp3"]);
  assert.equal(ok.unchanged.length, 1);
  assert.throws(() => lib.resolvePlan({ moves: [{ id: "zz", to: "x" }] }, files), /not in this Space/);
  assert.throws(() => lib.resolvePlan({ moves: [{ id: "a", to: "x" }, { id: "a", to: "y" }] }, files), /twice/);
  assert.throws(() => lib.resolvePlan({ moves: [{ id: "a", to: "x", name: "z.mp3" }, { id: "b", to: "x", name: "z.mp3" }] }, files), /both move/);
  assert.throws(() => lib.resolvePlan({ moves: [{ id: "a", to: "Module 1", name: "c.mp3" }] }, files), /already taken/);
  assert.throws(() => lib.resolvePlan({ moves: [{ id: "a", to: "../up" }] }, files), /may not contain/);
  // A path freed by another move in the same plan is usable; that move runs first.
  const freed = lib.resolvePlan({ moves: [{ id: "a", to: "", name: "b.mp3" }, { id: "b", to: "old" }] }, files);
  assert.deepEqual(freed.moves.map(m => m.file.id), ["b", "a"]);
  // A chain runs from its free end: c vacates b's target, b vacates a's.
  const chain = lib.resolvePlan({ moves: [
    { id: "a", to: "", name: "b.mp3" }, { id: "b", to: "Module 1", name: "c.mp3" }, { id: "c", to: "done" },
  ] }, files);
  assert.deepEqual(chain.moves.map(m => m.file.id), ["c", "b", "a"]);
  // Swapping two names cannot be done one move at a time.
  assert.throws(() => lib.resolvePlan({ moves: [{ id: "a", to: "", name: "b.mp3" }, { id: "b", to: "", name: "a.mp3" }] }, files), /cycle/);
  assert.throws(() => lib.parsePlan("{"), /valid JSON/);
  assert.throws(() => lib.parsePlan('{"moves":[]}'), /non-empty/);
  assert.throws(() => lib.parsePlan('{"moves":[{"id":"a"}]}'), /\.to/);
});

test("renderTree nests folders with counts in natural order", () => {
  const out = lib.renderTree([f("1", "Test Course/Module 10/x.mp3"), f("2", "Test Course/Module 2/y.mp3"), f("3", "z.pdf")], x => x.path.split("/").pop());
  assert.equal(out, "Test Course/ (2)\n  Module 2/ (1)\n    y.mp3\n  Module 10/ (1)\n    x.mp3\nz.pdf");
});

test("files move, list --tree and organize talk to the permission-gated move route", async t => {
  const dir = await mkdtemp(join(tmpdir(), "ditto-organize-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rest = [];
  let allowed = true;
  let conflictID = "";
  const files = [
    { id: "f1", agent_id: "main", path: "Premium CD 7 Track 1.mp3", title: "T1", revision: 3, size_bytes: 1 },
    { id: "f2", agent_id: "main", path: "Premium CD 7 Track 2.mp3", title: "T2", revision: 2, size_bytes: 1 },
    { id: "f3", agent_id: "main", path: "Test Course/Module 1/notes.md", title: "N", revision: 1, size_bytes: 1 },
  ];
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    if (req.url.startsWith("/api/v5/agents/")) {
      const parsed = JSON.parse(body || "{}");
      rest.push({ url: req.url, body: parsed });
      if (!allowed) return res.writeHead(403).end(JSON.stringify({ code: "cli_permission_required" }));
      const id = req.url.split("/")[6];
      if (id === conflictID) return res.writeHead(409).end(JSON.stringify({ code: "conflict" }));
      return res.end(JSON.stringify({ id, revision: parsed.baseRevision + 1, path: parsed.path }));
    }
    if (req.method !== "POST") return res.writeHead(405).end();
    const msg = JSON.parse(body);
    const send = result => res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    if (msg.method === "initialize") return send({ protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1" } });
    if (msg.method !== "tools/call") return res.writeHead(202).end();
    const reply = data => send({ content: [{ type: "text", text: JSON.stringify(data) }] });
    const { name, arguments: args } = msg.params;
    if (name === "list_spaces") return reply({ spaces: [{ alias: "acme/course", kgId: "app_course_owner" }] });
    if (name === "list_space_files" && !args.cursor) return reply({ items: files.slice(0, 2), next_cursor: "p2" });
    if (name === "list_space_files") return reply({ items: files.slice(2) });
    return reply({});
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const run = (args, input) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { env: {
      ...process.env, DITTO_API_KEY: "ditto_mcp_test", DITTO_API_BASE: base, DITTO_CONFIG_DIR: dir, DITTO_CLI_AUTO_UPDATE: "0", DITTO_PROFILE: "",
    } });
    let out = "", err = "";
    child.stdout.setEncoding("utf8").on("data", c => out += c);
    child.stderr.setEncoding("utf8").on("data", c => err += c);
    child.on("error", reject);
    child.on("close", code => resolve({ code, out, err }));
    child.stdin.end(input ?? "");
  });

  // The tree reads every page.
  const tree = await run(["files", "list", "--space", "acme/course", "--tree"]);
  assert.equal(tree.code, 0, tree.err);
  assert.match(tree.out, /Test Course\/ \(1\)\n {2}Module 1\/ \(1\)\n {4}notes\.md {2}\[f3 r1\]/);
  const folder = await run(["files", "list", "--space", "acme/course", "--folder", "Test Course", "--output", "json"]);
  assert.deepEqual(JSON.parse(folder.out).items.map(x => x.id), ["f3"]);

  // A dry run posts nothing.
  const dry = await run(["files", "move", "f1", "--space", "acme/course", "--to", "Premium CD 7", "--dry-run"]);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /would move Premium CD 7 Track 1\.mp3 -> Premium CD 7\/Premium CD 7 Track 1\.mp3 \(revision 3\); nothing changed/);
  assert.equal(rest.length, 0);

  const moved = await run(["files", "move", "f1", "--space", "acme/course", "--to", "Test Course/Module 1", "--name", "Lesson 1.mp3"]);
  assert.equal(moved.code, 0, moved.err);
  assert.deepEqual(rest.at(-1), { url: "/api/v5/agents/main/artifacts/f1/move?kg=app_course_owner", body: { baseRevision: 3, path: "Test Course/Module 1/Lesson 1.mp3" } });
  const pinned = await run(["files", "move", "f2", "--space", "acme/course", "--to", "", "--base-revision", "9", "--name", "x.mp3"]);
  assert.equal(pinned.code, 0, pinned.err);
  assert.deepEqual(rest.at(-1).body, { baseRevision: 9, path: "x.mp3" });

  allowed = false;
  const denied = await run(["files", "move", "f1", "--space", "acme/course", "--to", "A"]);
  assert.equal(denied.code, 1);
  assert.match(denied.err, /heyditto login --permission files:organize/);
  allowed = true;

  // Suggest prints a plan; organize applies it after validating all of it.
  const suggested = await run(["files", "organize", "--space", "acme/course", "--suggest"]);
  assert.equal(suggested.code, 0, suggested.err);
  const plan = JSON.parse(suggested.out);
  assert.deepEqual(plan.moves, [{ id: "f1", to: "Premium CD 7", baseRevision: 3 }, { id: "f2", to: "Premium CD 7", baseRevision: 2 }]);
  assert.match(suggested.err, /Premium CD 7\/ {2}<- 2 files/);
  const planFile = join(dir, "plan.json");
  await writeFile(planFile, suggested.out);
  const before = rest.length;
  const dryPlan = await run(["files", "organize", "--space", "acme/course", "--plan", planFile, "--dry-run"]);
  assert.equal(dryPlan.code, 0, dryPlan.err);
  assert.match(dryPlan.out, /would move 2 file\(s\); 0 already in place; nothing changed/);
  assert.equal(rest.length, before);

  conflictID = "f2";
  const applied = await run(["files", "organize", "--space", "acme/course", "--plan", "-", "--output", "json"], suggested.out);
  assert.equal(applied.code, 1);
  const result = JSON.parse(applied.out);
  assert.deepEqual(result.moved.map(m => [m.id, m.path, m.revision]), [["f1", "Premium CD 7/Premium CD 7 Track 1.mp3", 4]]);
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0].error, /changed since it was listed/);

  const bad = await run(["files", "organize", "--space", "acme/course", "--plan", "-"], '{"moves":[{"id":"nope","to":"x"}]}');
  assert.equal(bad.code, 1);
  assert.match(bad.err, /not in this Space/);
  assert.equal((await run(["files", "organize", "--space", "acme/course"])).code, 1, "needs --plan or --suggest");
});
