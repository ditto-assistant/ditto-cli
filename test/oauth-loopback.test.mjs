import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { LOOPBACK_DEFAULT_PORT, relayLocation, startLoopbackRelay } from "../dist/oauth-loopback.js";

function get(port, path) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path }, (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode, location: res.headers.location }));
      })
      .on("error", reject);
  });
}

test("relayLocation forwards the raw authorization response to Ditto's callback", () => {
  assert.equal(
    relayLocation("https://api.heyditto.ai/", "code=a%2Bb&state=s&iss=https%3A%2F%2Fmcp.canva.com"),
    "https://api.heyditto.ai/api/v2/mcp/oauth/callback?code=a%2Bb&state=s&iss=https%3A%2F%2Fmcp.canva.com",
  );
  assert.equal(relayLocation("https://api.heyditto.ai", ""), "https://api.heyditto.ai/api/v2/mcp/oauth/callback");
});

test("the relay answers one /callback with a redirect, then stops", async () => {
  const relay = await startLoopbackRelay("https://api.example.test", { preferredPort: 0 });
  assert.ok(relay.port > 0);
  const missing = await get(relay.port, "/elsewhere?code=c&state=s");
  assert.equal(missing.status, 404);
  const res = await get(relay.port, "/callback?code=c&state=s");
  assert.equal(res.status, 302);
  assert.equal(res.location, "https://api.example.test/api/v2/mcp/oauth/callback?code=c&state=s");
  assert.equal(await relay.done, "relayed");
  await assert.rejects(get(relay.port, "/callback?code=c&state=s"));
});

test("the relay falls back to a free port when the default one is taken", async (t) => {
  const blocker = http.createServer();
  const blocked = await new Promise((resolve) => {
    blocker.once("error", () => resolve(false));
    blocker.listen(LOOPBACK_DEFAULT_PORT, "127.0.0.1", () => resolve(true));
  });
  t.after(() => blocker.close());
  const relay = await startLoopbackRelay("https://api.example.test");
  t.after(() => relay.close());
  if (blocked) assert.notEqual(relay.port, LOOPBACK_DEFAULT_PORT);
  assert.ok(relay.port > 0);
});

test("the relay stops after its timeout", async () => {
  const relay = await startLoopbackRelay("https://api.example.test", { preferredPort: 0, timeoutMs: 20 });
  assert.equal(await relay.done, "timeout");
});
