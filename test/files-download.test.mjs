import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

test("files download fetches personal and Space binary artifacts via GET /content", async t => {
  const dir = await mkdtemp(join(tmpdir(), "ditto-download-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const pdf = Buffer.from("%PDF-1.4\nhello space\n", "utf8");
  const rest = [];
  let mode = "ok";

  const server = createServer(async (req, res) => {
    if (req.url.startsWith("/api/v5/agents/")) {
      rest.push({ method: req.method, url: req.url, auth: req.headers.authorization });
      if (mode === "perm_denied") {
        res.writeHead(403, { "content-type": "application/json" });
        return res.end(JSON.stringify({ code: "cli_permission_required", message: "files:read needed" }));
      }
      if (mode === "not_found") {
        res.writeHead(404, { "content-type": "application/json" });
        return res.end(JSON.stringify({ code: "artifact_not_found", message: "artifact not found" }));
      }
      if (req.url.includes("kg=app_course_owner")) {
        res.writeHead(200, {
          "content-type": "application/pdf",
          "content-disposition": 'attachment; filename="syllabus.pdf"',
          "x-artifact-revision": "4",
        });
        return res.end(pdf);
      }
      res.writeHead(200, {
        "content-type": "image/jpeg",
        "content-disposition": 'attachment; filename="photo.jpg"',
        "x-artifact-revision": "1",
      });
      return res.end(jpeg);
    }

    if (req.method !== "POST") return res.writeHead(405).end();
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    const msg = JSON.parse(body);
    const send = result => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    };
    if (msg.method === "initialize") {
      return send({ protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1" } });
    }
    if (msg.method !== "tools/call") return res.writeHead(202).end();
    const reply = data => send({ content: [{ type: "text", text: JSON.stringify(data) }] });
    if (msg.params.name === "list_spaces") {
      return reply({ spaces: [{ alias: "acme/course", kgId: "app_course_owner" }, { alias: "main" }] });
    }
    return reply({});
  });

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const run = (args, cwd = dir) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd,
      env: {
        ...process.env,
        DITTO_API_KEY: "ditto_mcp_test",
        DITTO_API_BASE: base,
        DITTO_CONFIG_DIR: dir,
        DITTO_CLI_AUTO_UPDATE: "0",
        DITTO_PROFILE: "",
      },
    });
    const outChunks = [];
    let err = "";
    child.stdout.on("data", c => outChunks.push(c));
    child.stderr.setEncoding("utf8").on("data", c => err += c);
    child.on("error", reject);
    child.on("close", code => resolve({ code, outBuf: Buffer.concat(outChunks), out: Buffer.concat(outChunks).toString("utf8"), err }));
  });

  // 1. Personal binary JPEG artifact downloaded to explicit --out path (no MCP lookup needed).
  const jpgPath = join(dir, "telegram-photo.jpg");
  const r1 = await run(["files", "download", "art-jpg-1", "-o", jpgPath, "--output", "json"]);
  assert.equal(r1.code, 0, r1.err);
  assert.deepEqual(await readFile(jpgPath), jpeg);
  assert.deepEqual(rest.at(-1), {
    method: "GET",
    url: "/api/v5/agents/main/artifacts/art-jpg-1/content",
    auth: "Bearer ditto_mcp_test",
  });
  const j1 = JSON.parse(r1.out);
  assert.equal(j1.id, "art-jpg-1");
  assert.equal(j1.size_bytes, jpeg.length);
  assert.equal(j1.content_type, "image/jpeg");
  assert.equal(j1.revision, 1);

  // 2. Existing destination refuses overwrite unless --force is passed.
  const rExists = await run(["files", "download", "art-jpg-1", "-o", jpgPath]);
  assert.equal(rExists.code, 1);
  assert.match(rExists.err, /already exists.*--force/);

  await writeFile(jpgPath, "stale");
  const rForce = await run(["files", "download", "art-jpg-1", "-o", jpgPath, "--force"]);
  assert.equal(rForce.code, 0, rForce.err);
  assert.deepEqual(await readFile(jpgPath), jpeg);

  // 3. Space artifact resolves alias via list_spaces and passes ?kg=.
  const pdfPath = join(dir, "syllabus.pdf");
  const rSpace = await run(["files", "download", "art-pdf-1", "--space", "acme/course", "--out", pdfPath]);
  assert.equal(rSpace.code, 0, rSpace.err);
  assert.deepEqual(await readFile(pdfPath), pdf);
  assert.deepEqual(rest.at(-1), {
    method: "GET",
    url: "/api/v5/agents/main/artifacts/art-pdf-1/content?kg=app_course_owner",
    auth: "Bearer ditto_mcp_test",
  });

  // 4. --out - (including padded " - ") writes exact binary bytes to stdout; combining with --output json fails cleanly.
  const rStdout = await run(["files", "download", "art-jpg-1", "-o", "-"]);
  assert.equal(rStdout.code, 0, rStdout.err);
  assert.deepEqual(rStdout.outBuf, jpeg);
  const rStdoutPadded = await run(["files", "download", "art-jpg-1", "--out", " - "]);
  assert.equal(rStdoutPadded.code, 0, rStdoutPadded.err);
  assert.deepEqual(rStdoutPadded.outBuf, jpeg);
  await assert.rejects(() => readFile(join(dir, "-")));
  const rBadCombo = await run(["files", "download", "art-jpg-1", "-o", "-", "--output", "json"]);
  assert.equal(rBadCombo.code, 1);
  assert.match(rBadCombo.err, /cannot combine --out - with --output json/);

  // 5. Default filename from Content-Disposition when --out is omitted.
  const rDefault = await run(["files", "download", "art-jpg-2"]);
  assert.equal(rDefault.code, 0, rDefault.err);
  assert.deepEqual(await readFile(join(dir, "photo.jpg")), jpeg);

  // 6. 403 cli_permission_required gives actionable login command.
  mode = "perm_denied";
  const rDenied = await run(["files", "download", "art-jpg-1", "-o", join(dir, "denied.jpg")]);
  assert.equal(rDenied.code, 1);
  assert.match(rDenied.err, /heyditto login --permission files:read/);

  // 7. 404 surfaces cleanly.
  mode = "not_found";
  const r404 = await run(["files", "download", "missing-id", "-o", join(dir, "missing.jpg")]);
  assert.equal(r404.code, 1);
  assert.match(r404.err, /HTTP 404/);
});
