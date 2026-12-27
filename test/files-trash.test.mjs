import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

test("files trash resolves the Space and file, then posts to the permission-gated trash route", async t => {
  const dir = await mkdtemp(join(tmpdir(), "ditto-trash-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rest = [];
  let allowed = true;
  let endless = false;
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    if (req.url.startsWith("/api/v5/agents/")) {
      rest.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body || "{}") });
      if (!allowed) return res.writeHead(403).end(JSON.stringify({ message: "nope", code: "cli_permission_required", action: "sign_in" }));
      return res.end(JSON.stringify({ id: "f1", revision: 4 }));
    }
    if (req.method !== "POST") return res.writeHead(405).end();
    const msg = JSON.parse(body);
    const send = result => res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    if (msg.method === "initialize") return send({ protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1" } });
    if (msg.method !== "tools/call") return res.writeHead(202).end();
    const reply = data => send({ content: [{ type: "text", text: JSON.stringify(data) }] });
    const { name } = msg.params;
    if (name === "list_spaces") return reply({ spaces: [{ alias: "acme/course", kgId: "app_course_owner" }, { alias: "main" }] });
    if (name === "list_space_files" && endless) return reply({ items: [{ id: "other", agent_id: "main", path: "b", title: "B", revision: 1, size_bytes: 1 }], next_cursor: "more" });
    if (name === "list_space_files") return reply({ items: [{ id: "f1", agent_id: "main", path: "a.mp3", title: "A", revision: 3, size_bytes: 1 }] });
    return reply({});
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const run = args => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { env: {
      ...process.env, DITTO_API_KEY: "ditto_mcp_test", DITTO_API_BASE: base, DITTO_CONFIG_DIR: dir, DITTO_CLI_AUTO_UPDATE: "0", DITTO_PROFILE: "",
    } });
    let out = "", err = "";
    child.stdout.setEncoding("utf8").on("data", c => out += c);
    child.stderr.setEncoding("utf8").on("data", c => err += c);
    child.on("error", reject);
    child.on("close", code => resolve({ code, out, err }));
  });

  const ok = await run(["files", "trash", "f1", "--space", "acme/course"]);
  assert.equal(ok.code, 0, ok.err);
  assert.deepEqual(rest.at(-1), { url: "/api/v5/agents/main/artifacts/f1/trash?kg=app_course_owner", auth: "Bearer ditto_mcp_test", body: { baseRevision: 3 } });
  assert.match(ok.out, /moved f1 to the trash/);

  allowed = false;
  const denied = await run(["files", "trash", "f1", "--space", "acme/course"]);
  assert.equal(denied.code, 1);
  assert.match(denied.err, /heyditto login --permission files:trash/);

  const before = rest.length;
  assert.equal((await run(["files", "trash", "f1", "--space", "main"])).code, 1, "main is not a Space");
  assert.equal((await run(["files", "trash", "f1", "--space", "nope"])).code, 1, "unknown Space");
  // --agent narrows the lookup instead of being ignored.
  const wrongAgent = await run(["files", "trash", "f1", "--space", "acme/course", "--agent", "coach"]);
  assert.equal(wrongAgent.code, 1);
  assert.match(wrongAgent.err, /for agent coach/);
  // A lookup that runs out of pages says so and how to skip it.
  endless = true;
  const capped = await run(["files", "trash", "f1", "--space", "acme/course"]);
  assert.equal(capped.code, 1);
  assert.match(capped.err, /first 5000 files.*--agent and --base-revision/);
  assert.equal(rest.length, before);

  // --permission is refused where no browser consent screen is shown.
  for (const args of [["login", "--approve", "AAAA-BBBB", "--permission", "files:trash"], ["login", "--hotkey-env", "--permission", "files:trash"]]) {
    const r = await run(args);
    assert.equal(r.code, 1, args.join(" "));
    assert.match(r.err, /--permission goes with a browser sign-in/);
  }
});

test("login --permission is validated, expands group wildcards, and is sent on the device-code request", async t => {
  const { parseCLIPermissions, CLI_PERMISSION_GROUPS } = await import(new URL("../dist/api.js", import.meta.url));
  assert.deepEqual(parseCLIPermissions([" Files:Trash ", "files:trash"]), ["files:trash"]);
  assert.deepEqual(parseCLIPermissions(["files:*"]), ["files:read", "files:write", "files:organize", "files:trash", "files:purge"]);
  assert.deepEqual(parseCLIPermissions(["billing:read", "files:*", "files:trash"]), [
    "files:read",
    "files:write",
    "files:organize",
    "files:trash",
    "files:purge",
    "billing:read",
  ]);
  assert.deepEqual(parseCLIPermissions(["memories:import_todos"]), ["memories:import_todos"]);
  assert.throws(() => parseCLIPermissions(["files:nonexistent"]), /unknown --permission/);
  assert.throws(() => parseCLIPermissions(["nope:*"]), /unknown --permission group/);
  assert.equal(parseCLIPermissions(undefined), undefined);

  // `heyditto login --help` lists every scope group and wildcard syntax.
  const help = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "login", "--help"], {
      env: { ...process.env, DITTO_CLI_AUTO_UPDATE: "0", DITTO_PROFILE: "" },
    });
    let out = "", err = "";
    child.stdout.setEncoding("utf8").on("data", c => out += c);
    child.stderr.setEncoding("utf8").on("data", c => err += c);
    child.on("error", reject);
    child.on("close", code => resolve({ code, out, err }));
  });
  assert.equal(help.code, 0, help.err);
  for (const group of CLI_PERMISSION_GROUPS) {
    assert.match(help.out, new RegExp(`${group.id}:\\*`));
  }

  const bodies = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    bodies.push(JSON.parse(body));
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ device_code: "d", user_code: "AAAA-BBBB", verification_url: "https://auth.example/device", expires_in: 60, interval: 5 }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  process.env.DITTO_API_BASE = `http://127.0.0.1:${server.address().port}`;
  const { requestDeviceCode } = await import(new URL("../dist/api.js", import.meta.url));
  await requestDeviceCode({ intent: "login", permissions: ["files:trash"] });
  await requestDeviceCode({ intent: "login" });
  assert.deepEqual(bodies[0].permissions, ["files:trash"]);
  assert.equal("permissions" in bodies[1], false);
});
