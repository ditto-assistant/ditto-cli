import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SovereignSpace } from "../dist/sovereign/space.js";
import { createSovereignMcpServer } from "../dist/sovereign/mcp-server.js";
import {
  checkCode,
  connectCode,
  decodeEnvelope,
  newAgentIdentity,
  newChain,
  openGrant,
  requestHeaders,
  sameCheckCode,
  sealEnvelope,
  verifyRoster,
} from "../dist/sovereign/wire.js";

const run = promisify(execFile);
const CLI = path.resolve(import.meta.dirname, "../dist/entry.js");
const pages = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "fixtures/sovereign/relay-pages.json"), "utf8"));
const clone = (value) => structuredClone(value);

/** A relay that serves a recorded space and keeps what is pushed to it. */
async function setUp(t, { confirmed = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sovereign-test-"));
  const relay = { page: clone(pages.approved), refuse: undefined, seen: [], pushes: [], beforePush: undefined };
  const server = http.createServer((req, res) => {
    const json = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      relay.seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (relay.refuse) return json(relay.refuse.status, relay.refuse.body);
      const { envelopes } = relay.page;
      if (req.method === "GET") {
        const after = Number(new URL(req.url, "http://x").searchParams.get("after_cursor"));
        // Small pages, so that every test also reads across several.
        const rows = envelopes.filter((row) => row.relayCursor > after).slice(0, 7);
        return json(200, { ...relay.page, envelopes: rows, nextCursor: rows.at(-1)?.relayCursor ?? after });
      }
      const refusal = relay.beforePush?.();
      if (refusal) return json(refusal.status, refusal.body);
      for (const envelope of JSON.parse(body).envelopes) {
        relay.pushes.push(envelope);
        const parsed = decodeEnvelope(Buffer.from(envelope, "base64"));
        const same = relay.page.envelopes.filter((row) => row.deviceId === parsed.deviceId && row.epoch === parsed.epoch);
        if (same.some((row) => row.envelope === envelope)) continue;
        if (parsed.seq !== Math.max(-1, ...same.map((row) => row.seq)) + 1)
          return json(409, { code: "sovereign_seq_conflict" });
        relay.page.envelopes.push({ envelope, relayCursor: envelopes.at(-1).relayCursor + 1, deviceId: parsed.deviceId, epoch: parsed.epoch, seq: parsed.seq });
      }
      json(200, { results: [] });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const api = `http://127.0.0.1:${server.address().port}`;
  const old = { dir: process.env.DITTO_CONFIG_DIR, api: process.env.DITTO_API_BASE };
  process.env.DITTO_CONFIG_DIR = dir;
  process.env.DITTO_API_BASE = api;
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    for (const [key, value] of [["DITTO_CONFIG_DIR", old.dir], ["DITTO_API_BASE", old.api]])
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  // The recorded agent has written before: its place in the chain is gone, so
  // leave out what it wrote and let it start over.
  relay.page.envelopes = relay.page.envelopes.filter((row) => row.deviceId !== pages.connection.agentId);
  const file = path.join(dir, "sovereign", "default.json");
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ ...pages.connection, apiBase: api }));
  const space = await SovereignSpace.open("default");
  if (confirmed) await space.confirm(pages.checkCode);
  return { relay, space, file, dir, api, env: { ...process.env } };
}

/** The key change that removed the other agent. */
const rotate = (relay) => {
  const pushed = relay.page.envelopes;
  const own = pages.connection.agentId;
  relay.page = clone(pages.rotated);
  relay.page.envelopes = relay.page.envelopes.filter((row) => row.deviceId !== own);
  return pushed;
};

test("signs a request as the backend's Go code does", () => {
  const { signature, body, ...request } = pages.request;
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, 9)]).toString("base64");
  const headers = requestHeaders({ ...newAgentIdentity(), agentId: request.agentId, signKey: pkcs8 }, { ...request, body });
  assert.equal(headers["X-Ditto-Agent-Signature"], signature);
});

test("connect makes a private key file once and prints only public keys", async (t) => {
  const { env, dir } = await setUp(t);
  const first = JSON.parse((await run(process.execPath, [CLI, "sovereign", "connect", "--name", "other", "--output", "json"], { env })).stdout);
  const again = JSON.parse((await run(process.execPath, [CLI, "sovereign", "connect", "--name", "other", "--output", "json"], { env })).stdout);
  assert.deepEqual(again, first);
  assert.match(first.connectCode, /^dac1_[\w-]{112}$/);
  const file = path.join(dir, "sovereign", "other.json");
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(connectCode(saved), first.connectCode);
  const seed = Buffer.from(saved.signKey, "base64").subarray(-32);
  assert.ok(!Buffer.from(first.connectCode.slice(5), "base64url").includes(seed));
});

test("the first connection makes its private directory", async (t) => {
  const { dir } = await setUp(t);
  fs.rmSync(path.join(dir, "sovereign"), { recursive: true });
  await SovereignSpace.create("first");
  assert.ok(fs.existsSync(path.join(dir, "sovereign", "first.json")));
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, "sovereign")).mode & 0o777, 0o700);
});

test("an answer that isn't JSON is a readable error", async (t) => {
  const { relay, space } = await setUp(t);
  relay.refuse = { status: 200, body: undefined };
  await assert.rejects(space.list(), { code: "bad_response" });
});

test("trusts only the space behind the check code", async (t) => {
  const { relay, space } = await setUp(t, { confirmed: false });
  await assert.rejects(space.list(), /isn't confirmed yet/);
  await assert.rejects(space.confirm("0000-0000-0000-0000"), /doesn't match/);
  assert.equal(space.confirmed, false);
  await space.confirm(` ${pages.checkCode.toLowerCase().replaceAll("-", " ")} `);
  relay.page.rootIdentityPub = Buffer.alloc(32, 1).toString("base64");
  await assert.rejects(space.list(), /another account or space/);
});

test("a check code differs for every account, space and agent", () => {
  const root = { userId: "u", rootIdentityPub: Buffer.alloc(32, 1).toString("base64"), namespaceId: "ab".repeat(32) };
  const agent = newAgentIdentity();
  const code = checkCode(root, agent);
  assert.match(code, /^([0-9A-HJKMNP-TV-Z]{4}-){3}[0-9A-HJKMNP-TV-Z]{4}$/);
  for (const other of [{ ...root, userId: "v" }, { ...root, namespaceId: "cd".repeat(32) }]) assert.notEqual(checkCode(other, agent), code);
  assert.notEqual(checkCode(root, newAgentIdentity()), code);
  assert.ok(!sameCheckCode("", code));
});

test("reads what the app and another agent wrote", async (t) => {
  const { space } = await setUp(t);
  const texts = (await space.list()).map((memory) => memory.text);
  assert.ok(texts.includes("The client meets on Tuesday."));
  assert.equal((await space.search("tuesday CLIENT"))[0].text, "The client meets on Tuesday.");
  assert.deepEqual(await space.search("nothing-like-this"), []);
});

test("saves, updates and deletes, and sends no readable text", async (t) => {
  const { relay, space, file } = await setUp(t);
  const before = (await space.list(100)).length;
  const saved = await space.save("The verdict is due on Friday.");
  assert.equal((await space.update(saved.id, "The verdict is due on Monday.")).text, "The verdict is due on Monday.");
  assert.equal((await space.search("verdict")).length, 1);
  await space.remove(saved.id);
  assert.equal((await space.list(100)).length, before);
  await assert.rejects(space.update(saved.id, "x"), /no memory with that id/);
  assert.equal(relay.pushes.length, 3);
  const wire = relay.seen.map((request) => request.body + request.url + Buffer.from(JSON.parse(request.body || '{"envelopes":[""]}').envelopes[0], "base64").toString("latin1")).join();
  assert.doesNotMatch(wire, /verdict/);
  assert.ok(relay.seen.every((request) => !request.headers.authorization));
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).pending, undefined);
});

test("two processes of one agent never use a place in the chain twice", async (t) => {
  const { relay } = await setUp(t);
  const [a, b] = await Promise.all([SovereignSpace.open("default"), SovereignSpace.open("default")]);
  await Promise.all([...Array(8)].map((_, i) => (i % 2 ? a : b).save(`note ${i}`)));
  const own = relay.page.envelopes.filter((row) => row.deviceId === pages.connection.agentId);
  assert.deepEqual(own.map((row) => row.seq), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal((await a.search("note", 100)).filter((memory) => /^note \d$/.test(memory.text)).length >= 8, true);
});

test("sends the same bytes again when an answer was lost", async (t) => {
  const { relay, space } = await setUp(t);
  relay.beforePush = () => {
    relay.beforePush = undefined;
    return { status: 502, body: {} };
  };
  await assert.rejects(space.save("first try"), /refused the request \(502\)/);
  const reopened = await SovereignSpace.open("default");
  await reopened.save("second");
  assert.equal((await reopened.search("first try"))[0].text, "first try");
  assert.equal(relay.pushes.length, 2);
});

test("follows a key change, also in the middle of a write", async (t) => {
  const { relay, space } = await setUp(t);
  await space.list();
  relay.beforePush = () => {
    relay.beforePush = undefined;
    rotate(relay);
    return { status: 409, body: { code: "sovereign_stale_epoch" } };
  };
  const saved = await space.save("written during the change");
  assert.equal(decodeEnvelope(Buffer.from(relay.pushes[0], "base64")).epoch, 2);
  const fresh = await SovereignSpace.open("default");
  const texts = (await fresh.list(100)).map((memory) => memory.text);
  assert.ok(texts.includes("The client meets on Tuesday."), "the old memories are in the new epoch too");
  assert.equal((await fresh.search("written during"))[0].id, saved.id);
});

test("limits how far ahead an agent's write counts, as the app does", async (t) => {
  const { relay, space } = await setUp(t);
  const { userId, envelopes } = relay.page;
  const agent = pages.connection;
  const grant = relay.page.agents.find((row) => row.agentId === agent.agentId);
  const header = { userId, namespaceId: Buffer.from(relay.page.namespaceId, "base64").toString("hex") };
  const { raw } = sealEnvelope({
    agent,
    header: { ...header, table: "memory_pairs", opKind: 1 },
    chain: newChain(openGrant(grant, agent, userId), { ...header, epoch: grant.epoch, deviceId: agent.agentId }),
    ops: [{ id: "memory:ahead", value: { text: "from a wrong clock" } }],
    now: Number.MAX_VALUE,
  });
  envelopes.push({ envelope: raw.toString("base64"), relayCursor: envelopes.at(-1).relayCursor + 1, deviceId: agent.agentId, epoch: grant.epoch, seq: 0 });
  const [ahead] = await space.search("wrong clock");
  assert.equal(ahead.updatedAt, "2100-01-01T00:00:00.000Z");
  // The app would not count a later time, so this can't pretend to work.
  await assert.rejects(space.update(ahead.id, "x"), { code: "too_far_ahead" });
  assert.equal(relay.pushes.length, 0);
});

test("says so when its access ended", async (t) => {
  const { relay, space, env } = await setUp(t);
  relay.refuse = pages.removed;
  await assert.rejects(space.list(), /no longer has access/);
  const { stdout } = await run(process.execPath, [CLI, "sovereign", "status"], { env });
  assert.match(stdout, /default\tThis agent no longer has access/);
});

test("does not believe a relay that changes the device list, the approvals or the history", async (t) => {
  const { relay } = await setUp(t);
  const fresh = async (change) => {
    relay.page = clone(pages.approved);
    change(relay.page);
    return (await SovereignSpace.open("default")).list(100);
  };
  const [genesis] = pages.approved.roster;
  await assert.rejects(fresh((page) => page.roster.push({ ...genesis, entrySeq: 1 })), /could not be verified/);
  await assert.rejects(fresh((page) => (page.roster = [])), /could not be verified/);
  // Its own approval, forged: no key.
  await assert.rejects(fresh((page) => page.agents.forEach((grant) => (grant.signature = Buffer.alloc(64).toString("base64")))), /no key/);
  // Something a device wrote is held back.
  const own = genesis.deviceId;
  const ofDevice = pages.approved.envelopes.filter((row) => row.deviceId === own);
  assert.ok(ofDevice.length > 1);
  await assert.rejects(fresh((page) => (page.envelopes = page.envelopes.filter((row) => row.relayCursor !== ofDevice[0].relayCursor))), /could not be verified/);
  // Another agent's writes don't count once its approval is gone.
  const all = (await fresh(() => {})).length;
  const other = pages.approved.agents.find((grant) => grant.agentId !== pages.connection.agentId).agentId;
  const without = await fresh((page) => (page.agents = page.agents.filter((grant) => grant.agentId !== other)));
  assert.ok(without.length >= all - 1);
  assert.ok(!without.some((memory) => memory.text.endsWith("corrected")));
  assert.throws(() => verifyRoster(pages.approved.roster, pages.approved.rootIdentityPub, "somebody-else"));
});

test("serves the space over MCP, and errors carry no text from it", async (t) => {
  const { relay, space } = await setUp(t);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createSovereignMcpServer(space).connect(serverSide);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(clientSide);
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.equal(tools.length, 5);
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    return { error: result.isError === true, text: result.content[0].text };
  };
  const saved = JSON.parse((await call("save_private_memory", { text: "Bring the blue folder." })).text).saved;
  assert.equal(JSON.parse((await call("search_private_memories", { query: "blue folder" })).text).memories[0].id, saved);
  assert.deepEqual(JSON.parse((await call("delete_private_memory", { id: saved })).text), { deleted: saved });
  assert.ok((await call("save_private_memory", { text: " " })).error);
  assert.match((await call("save_private_memory", { text: "x".repeat(200_001) })).text, /too long/);
  relay.refuse = { status: 200, body: { broken: "secret text" } };
  const broken = await call("list_private_memories", {});
  assert.ok(broken.error);
  assert.doesNotMatch(broken.text, /secret/);
});

test("disconnect deletes the keys", async (t) => {
  const { env, file } = await setUp(t);
  await run(process.execPath, [CLI, "sovereign", "disconnect"], { env });
  assert.equal(fs.existsSync(file), false);
  await assert.rejects(run(process.execPath, [CLI, "sovereign", "mcp"], { env }), /No connection named "default"/);
  await assert.rejects(run(process.execPath, [CLI, "sovereign", "connect", "--name", "../x"], { env }), /lowercase letters/);
});
