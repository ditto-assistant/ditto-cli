import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { packageName, packageVersion } from "../dist/config.js";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

// Ditto files `heyditto save` and other CLI calls into a dedicated "Ditto CLI"
// container (DITTO-3930) by the name the CLI announces in its MCP initialize
// handshake. The backend recognizes "@heyditto/cli" (and "heyditto-cli");
// changing this name would silently send CLI saves back to the shared inbox.
test("MCP calls identify as the heyditto CLI", async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let msg = {};
      try {
        msg = JSON.parse(body);
      } catch {
        /* not json */
      }
      seen.push({ method: msg.method, params: msg.params, headers: req.headers });
      res.setHeader("content-type", "application/json");
      if (msg.method === "initialize") {
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "stub", version: "0" } } }));
      }
      if (msg.method === "tools/call") {
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "saved" }] } }));
      }
      res.statusCode = 202;
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const dir = mkdtempSync(path.join(os.tmpdir(), "heyditto-identity-"));
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cliPath, "save", "identity check"], {
        env: { ...process.env, DITTO_API_KEY: "test-key", DITTO_SESSION_ID: "", DITTO_CONFIG_DIR: dir, DITTO_API_BASE: `http://127.0.0.1:${port}` },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (c) => (stderr += c));
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stderr }));
    });
    assert.equal(result.status, 0, result.stderr);
    const init = seen.find((c) => c.method === "initialize");
    assert.ok(init, "no initialize request");
    assert.equal(packageName, "@heyditto/cli");
    assert.deepEqual(init.params.clientInfo, { name: "@heyditto/cli", version: packageVersion });
    assert.equal(init.headers["x-heyditto-client"], `heyditto-cli/${packageVersion}`);
    const call = seen.find((c) => c.method === "tools/call");
    assert.equal(call?.params?.name, "save_memory");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
