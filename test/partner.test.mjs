import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

test("partner commands drive the partner_* MCP tools and upload lessons as multipart into the Space", async t => {
  const dir = await mkdtemp(join(tmpdir(), "ditto-partner-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const uploads = [];
  let uploadOrigin = ""; // empty: the API answers 404 for /uploads/config (older backend)
  const directUploads = [];
  const direct = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    directUploads.push({ url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString("latin1") });
    res.setHeader("content-type", "application/json");
    res.writeHead(201).end(JSON.stringify({ artifact: { id: "direct-" + directUploads.length }, ingestJob: { id: "dj", status: "queued" } }));
  });
  await new Promise(resolve => direct.listen(0, "127.0.0.1", resolve));
  t.after(() => direct.close());
  const directBase = `http://127.0.0.1:${direct.address().port}`;
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    if (req.url === "/api/v5/uploads/config") {
      if (!uploadOrigin) return res.writeHead(404).end(JSON.stringify({ message: "not found" }));
      return res.end(JSON.stringify({ uploadBaseUrl: uploadOrigin, maxAudioUploadBytes: 200 * 1024 * 1024, maxAttachmentBytes: 25 * 1024 * 1024 }));
    }
    if (req.url.startsWith("/api/v5/agents/main/artifacts")) {
      uploads.push({ url: req.url, auth: req.headers.authorization, type: req.headers["content-type"], body: raw.toString("latin1") });
      if (req.url.includes("/upload")) return res.writeHead(201).end(JSON.stringify({ artifact: { id: "aud-" + uploads.length }, ingestJob: { id: "job-" + uploads.length, status: "queued" } }));
      return res.writeHead(201).end(JSON.stringify({ id: "doc-1" }));
    }
    if (req.url.startsWith("/api/v5/company-invite-links/")) {
      uploads.push({ url: req.url, auth: req.headers.authorization });
      return res.end(JSON.stringify({ companyName: "Acme", valid: true, isOwnerHandoff: true, stats: { spaceCount: 1, audioLessonCount: 2, documentCount: 1, agentCount: 1 } }));
    }
    if (req.method !== "POST") return res.writeHead(405).end();
    const msg = JSON.parse(raw.toString("utf8"));
    const send = result => res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    if (msg.method === "initialize") return send({ protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1" } });
    if (msg.method !== "tools/call") return res.writeHead(202).end();
    const { name, arguments: args } = msg.params;
    calls.push({ name, args });
    const reply = data => send({ content: [{ type: "text", text: JSON.stringify(data) }] });
    if (name === "partner_create_org" && args.name === "Over limit") return send({ isError: true, content: [{ type: "text", text: "you've reached your company limit" }] });
    if (name === "partner_create_org") return reply({ id: "o1", slug: "acme", name: args.name });
    if (name === "partner_create_course_space") return reply({ appId: "a_1", kgId: "app_a_1_u1", name: args.name, privateMemberThreads: true, adminCanViewPrivateThreads: false });
    if (name === "partner_ingest_media" && args.title === "broken") return send({ isError: true, content: [{ type: "text", text: "Space media ingest is not available right now." }] });
    if (name === "partner_ingest_status") return reply({ appId: "a1", kgId: "app_a1_u1", counts: { queued: 2 }, jobs: [] });
    if (name === "partner_ingest_media") return reply({ job: { id: "job-doc", status: "queued" }, deduplicated: false });
    if (name === "partner_create_owner_handoff") return reply({ url: "https://assistant.heyditto.ai/companies/join/tok123", role: "owner", maxUses: 1 });
    return reply({ ok: true });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const run = args => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "partner", ...args], { env: {
      ...process.env, DITTO_API_KEY: "ditto_mcp_test", DITTO_API_BASE: base, DITTO_CONFIG_DIR: dir,
      DITTO_CLI_AUTO_UPDATE: "0", DITTO_PROFILE: "",
    } });
    let out = "", err = "";
    child.stdout.setEncoding("utf8").on("data", c => out += c);
    child.stderr.setEncoding("utf8").on("data", c => err += c);
    child.on("error", reject);
    child.on("close", code => resolve({ code, out, err }));
  });

  const org = await run(["org", "create", "Acme Course", "--output", "json"]);
  assert.equal(org.code, 0, org.err);
  assert.deepEqual(calls.at(-1), { name: "partner_create_org", args: { name: "Acme Course" } });
  const limited = await run(["org", "create", "Over limit"]);
  assert.equal(limited.code, 1);
  assert.match(limited.err, /company limit/);

  const space = await run(["space", "create", "Course Vault", "--org", "@acme"]);
  assert.equal(space.code, 0, space.err);
  assert.deepEqual(calls.at(-1).args, { org: "@acme", name: "Course Vault", private_member_threads: true, admin_can_view_private_threads: false });
  assert.match(space.out, /appId: a_1\n  kgId:  app_a_1_u1/);
  assert.doesNotMatch(space.out, /undefined/);

  const lesson1 = join(dir, "Lesson 1  Intro.mp3");
  const lesson2 = join(dir, "Lesson 2.mp3");
  const guide = join(dir, "guide.pdf");
  await writeFile(lesson1, Buffer.from("ID3fakeaudio1"));
  await writeFile(lesson2, Buffer.from("ID3fakeaudio2"));
  await writeFile(guide, Buffer.from("%PDF-1.4 fake"));
  const up = await run(["upload", "--space", "a1", lesson1, lesson2, guide, "--output", "json"]);
  assert.equal(up.code, 0, up.err);
  const rows = JSON.parse(up.out);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map(r => r.status), ["queued", "queued", "queued"]);
  const audio = uploads.filter(u => u.url.includes("/upload"));
  assert.equal(audio.length, 2);
  for (const u of audio) {
    assert.equal(u.url, "/api/v5/agents/main/artifacts/upload?kg=app_a1_u1");
    assert.equal(u.auth, "Bearer ditto_mcp_test");
    assert.match(u.type, /^multipart\/form-data; boundary=/);
    assert.match(u.body, /name="ingestToGraph"\r\n\r\ntrue/);
  }
  assert.match(audio[0].body, /name="title"\r\n\r\nLesson 1 Intro\r\n/);
  const doc = uploads.find(u => u.url === "/api/v5/agents/main/artifacts?kg=app_a1_u1");
  assert.equal(JSON.parse(doc.body).contentType, "application/pdf");
  assert.deepEqual(calls.at(-1), { name: "partner_ingest_media", args: { space: "a1", artifact_id: "doc-1", media_type: "document", title: "guide" } });

  // An app id with "_" is resolved by the server, not parsed as a graph id.
  calls.length = 0;
  const broken = join(dir, "broken.pdf");
  await writeFile(broken, Buffer.from("%PDF-1.4 fake"));
  const kept = await run(["upload", "--space", "a_1", broken]);
  assert.equal(kept.code, 1);
  assert.equal(calls[0].name, "partner_ingest_status");
  assert.deepEqual(calls[0].args, { space: "a_1", limit: 1 });
  assert.match(kept.out, /ingest-failed: .*broken\.pdf.*uploaded as doc-1; retry: heyditto partner ingest add --space a_1 --artifact doc-1 --document/);

  const before = uploads.length;
  assert.equal((await run(["upload", "--space", "a1", lesson1, lesson1])).code, 1, "duplicate lesson");
  assert.equal((await run(["upload", "--space", "a1", join(dir, "notes.docx")])).code, 1, "unsupported type");
  assert.equal(uploads.length, before);

  // A backend that advertises a DNS-only upload origin gets the audio there,
  // with the same key; documents and tool calls stay on the API host.
  uploadOrigin = directBase;
  const viaDirect = await run(["upload", "--space", "a1", lesson1, "--output", "json"]);
  assert.equal(viaDirect.code, 0, viaDirect.err);
  assert.equal(directUploads.length, 1);
  assert.equal(directUploads[0].url, "/api/v5/agents/main/artifacts/upload?kg=app_a1_u1");
  assert.equal(directUploads[0].auth, "Bearer ditto_mcp_test");
  assert.match(directUploads[0].body, /name="ingestToGraph"\r\n\r\ntrue/);
  assert.equal(JSON.parse(viaDirect.out)[0].artifactId, "direct-1");
  assert.doesNotMatch(directUploads[0].body, /name="replace"/);
  const replaced = await run(["upload", "--space", "a1", "--replace", lesson1, "--output", "json"]);
  assert.equal(replaced.code, 0, replaced.err);
  assert.match(directUploads.at(-1).body, /name="replace"\r\n\r\ntrue/);
  // A plain-http origin off this machine would carry the key in the clear:
  // refused before anything is sent.
  uploadOrigin = "http://198.51.100.7:9";
  const directBefore = directUploads.length;
  const insecure = await run(["upload", "--space", "a1", lesson1]);
  assert.equal(insecure.code, 1);
  assert.match(insecure.err, /not https/);
  assert.equal(directUploads.length, directBefore);
  // A dry run reports the same refusal instead of planning with local limits.
  const insecureDry = await run(["upload", "--space", "a1", "--dry-run", lesson1]);
  assert.equal(insecureDry.code, 1);
  assert.match(insecureDry.err, /not https/);
  uploadOrigin = "";

  // A dry run never needs the API: unreachable config still plans locally.
  const offline = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "partner", "upload", "--space", "a1", "--dry-run", lesson1], { env: {
      ...process.env, DITTO_API_KEY: "ditto_mcp_test", DITTO_API_BASE: "http://127.0.0.1:9", DITTO_CONFIG_DIR: dir,
      DITTO_CLI_AUTO_UPDATE: "0", DITTO_PROFILE: "",
    } });
    let out = "", err = "";
    child.stdout.setEncoding("utf8").on("data", c => out += c);
    child.stderr.setEncoding("utf8").on("data", c => err += c);
    child.on("error", reject);
    child.on("close", code => resolve({ code, out, err }));
  });
  assert.equal(offline.code, 0, offline.err);
  assert.match(offline.out, /Lesson 1 Intro/);

  const showcase = join(dir, "showcase.json");
  await writeFile(showcase, JSON.stringify({ headline: "Your vault", highlights: [{ title: "Private" }] }));
  const ho = await run(["handoff", "create", "--org", "@acme", "--email", "owner@example.com", "--showcase-file", showcase]);
  assert.equal(ho.code, 0, ho.err);
  assert.match(ho.out, /companies\/join\/tok123/);
  assert.deepEqual(calls.at(-1).args, { headline: "Your vault", highlights: [{ title: "Private" }], org: "@acme", email: "owner@example.com", show_org_stats: true });

  const inspect = await run(["handoff", "inspect", "https://assistant.heyditto.ai/companies/join/tok123"]);
  assert.equal(inspect.code, 0, inspect.err);
  assert.equal(uploads.at(-1).url, "/api/v5/company-invite-links/tok123");
  assert.equal(uploads.at(-1).auth, undefined, "inspect must be unauthenticated");
  assert.match(inspect.out, /audio lessons 2/);
});

test("upload origins: https or loopback only, and same-origin non-loopback hosts count as proxied", async () => {
  const { safeUploadOrigin, sharesProxiedApiOrigin } = await import(new URL("../dist/partner-commands.js", import.meta.url));
  assert.equal(safeUploadOrigin("https://upload.dittousercontent.com"), true);
  assert.equal(safeUploadOrigin("http://127.0.0.1:3400"), true);
  assert.equal(safeUploadOrigin("http://localhost:3400"), true);
  assert.equal(safeUploadOrigin("http://upload.example.com"), false);
  assert.equal(safeUploadOrigin("ftp://x"), false);
  assert.equal(safeUploadOrigin("not a url"), false);
  // The advertised origin is the API host itself: still behind its proxy,
  // whatever the host name (custom proxied hosts included).
  assert.equal(sharesProxiedApiOrigin("https://api.heyditto.ai", "https://api.heyditto.ai"), true);
  assert.equal(sharesProxiedApiOrigin("https://api.custom.example", "https://api.custom.example/"), true);
  assert.equal(sharesProxiedApiOrigin("https://upload.dittousercontent.com", "https://api.heyditto.ai"), false);
  assert.equal(sharesProxiedApiOrigin("http://127.0.0.1:3400", "http://127.0.0.1:3400"), false);
});
