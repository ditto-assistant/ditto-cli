import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

test("files commands use the account MCP server for reads and copies, and Ditto tools for writes", async t => {
  const dir = await mkdtemp(join(tmpdir(), "ditto-files-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = {
    id: "doc", revision: 3, agent_id: "main", title: "Team\n\x1b[1mmap", path: "map.html",
    size_bytes: 8, url: "https://app.heyditto.ai/files/docs?artifact=doc",
  };
  const calls = [];
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/mcp" && req.method === "GET") {
      res.end(JSON.stringify({ servers: [{
        name: "ditto", url: base + "/v1/mcp/ditto", tools: [{ name: "save_artifact" }, { name: "update_artifact" }],
      }] }));
      return;
    }
    if (req.method !== "POST") return res.writeHead(405).end();
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    const msg = JSON.parse(body);
    const send = result => res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    if (msg.method === "initialize") return send({
      protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1" },
    });
    if (msg.method === "tools/list") return send({ tools: [] });
    if (msg.method !== "tools/call") return res.writeHead(202).end();
    const { name, arguments: args } = msg.params;
    calls.push({ name, args, url: req.url });
    const reply = data => send({ content: [{ type: "text", text: JSON.stringify(data) }] });
    if (args.space === "denied") return send({ isError: true, content: [{ type: "text", text: "Access denied" }] });
    if (name === "list_space_files") return reply({ items: [file], next_cursor: "cursor2" });
    if (name === "read_space_file") {
      if (args.space === "huge") return reply({ ...file, size_bytes: 25 * 1024 * 1024 + 1, content: "a界", next_offset: 4 });
      if (args.offset && args.space === "drift") return reply({ ...file, content: "a", size_bytes: 5 });
      if (args.offset) return reply({ ...file, content: "🚀", revision: args.space === "conflict" ? 4 : 3 });
      return reply({ ...file, content: "a界", next_offset: args.space === "broken" ? 3 : 4 });
    }
    return reply({ ...file, id: "new", title: "Map" });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const run = (args, input = "") => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "files", ...args], { env: {
      ...process.env, DITTO_API_KEY: "ditto_mcp_test", DITTO_API_BASE: base, DITTO_CONFIG_DIR: dir,
      DITTO_CLI_AUTO_UPDATE: "0", DITTO_PROFILE: "",
    } });
    let out = "", err = "";
    child.stdout.setEncoding("utf8").on("data", chunk => out += chunk);
    child.stderr.setEncoding("utf8").on("data", chunk => err += chunk);
    child.on("error", reject);
    child.on("close", code => resolve({ code, out, err }));
    child.stdin.end(input);
  });

  const list = await run(["list", "--space", "acme/docs", "-q", "map", "--limit", "5", "--cursor", "cursor1"]);
  assert.equal(list.code, 0, list.err);
  assert.deepEqual(calls.at(-1), { url: "/mcp", name: "list_space_files",
    args: { account: "primary", space: "acme/docs", query: "map", limit: 5, cursor: "cursor1" } });
  assert.match(list.out, /map\.html/);
  assert.doesNotMatch(list.out, /\x1b|Team\n/);
  assert.match(list.err, /cursor2/);
  const partial = await run(["read", "doc", "--limit", "4", "--output", "json"]);
  assert.equal(partial.code, 0, partial.err);
  assert.equal(JSON.parse(partial.out).next_offset, 4);
  const full = await run(["read", "doc", "--all", "--space", "acme/docs", "--agent", "main"]);
  assert.deepEqual(full, { code: 0, out: "a界🚀", err: "" });
  assert.deepEqual(calls.at(-1), { url: "/mcp", name: "read_space_file",
    args: { account: "primary", artifact_id: "doc", space: "acme/docs", agent_id: "main", offset: 4, base_revision: 3, limit: 65536 } });
  for (const space of ["conflict", "broken", "denied", "drift", "huge"]) {
    const res = await run(["read", "doc", "--all", "--space", space]);
    assert.equal(res.code, 1, space);
    assert.equal(res.out, "");
    assert.match(res.err, /revision changed|Invalid file byte range|Access denied|exceeds 25 MiB/);
  }

  const copy = await run(["copy", "doc", "--space", "main", "--to", "acme", "--path", "team/map.html", "--base-revision", "3", "--output", "json"]);
  assert.equal(copy.code, 0, copy.err);
  assert.equal(JSON.parse(copy.out).id, "new");
  assert.deepEqual(calls.at(-1), { url: "/mcp", name: "copy_space_file",
    args: { account: "primary", artifact_id: "doc", space: "main", destination_space: "acme", path: "team/map.html", base_revision: 3 } });

  const save = await run(["save", "map.html", "--space", "acme", "--from", "-"], "<div>🌎</div>\n");
  assert.equal(save.code, 0, save.err);
  assert.deepEqual(calls.at(-1), { url: "/v1/mcp/ditto", name: "save_artifact",
    args: { path: "map.html", space: "acme", content: "<div>🌎</div>\n" } });
  const path = join(dir, "source.html");
  await writeFile(path, "<b>Ready</b>");
  const update = await run(["update", "doc", "--space", "acme", "--base-revision", "3", "--from", path, "--title", "Map"]);
  assert.equal(update.code, 0, update.err);
  assert.deepEqual(calls.at(-1), { url: "/v1/mcp/ditto", name: "update_artifact",
    args: { artifact_id: "doc", space: "acme", content: "<b>Ready</b>", title: "Map", base_revision: 3 } });

  const before = calls.length;
  for (const args of [
    ["copy", "doc", "--space", "a", "--to", "b"],
    ["copy", "doc", "--space", "a", "--to", " ", "--base-revision", "1"],
    ["update", "doc", "--space", "acme", "--from", path, "--base-revision", "0"],
    ["list", "--limit", "101"],
    ["read", "doc", "--all", "--offset", "3"],
    ["read", "doc", "--offset", "3"],
  ]) assert.notEqual((await run(args)).code, 0, args.join(" "));
  assert.equal(calls.length, before);
});
