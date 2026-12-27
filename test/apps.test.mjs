import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createFakeCLIs } from "./helpers/fake-cli.mjs";
import { listEndpointsStubHandler } from "./helpers/stub-api.mjs";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const SECRET = "app-secret-PLAINTEXT-MUST-NEVER-PRINT-77";

const APP = {
  appID: "dittobench-3f9a",
  name: "DittoBench",
  slug: "dittobench",
  kind: "app",
  enabled: true,
  archived: false,
  createdAt: "2026-09-12T00:00:00Z",
  metadata: { description: "Bittensor subnet 118" },
  consentRationale: { "credits:spend": "Pays for the inference your miner uses." },
};
const ENDPOINT = { id: "11111111-1111-1111-1111-111111111111", slug: "screener", name: "Screener", model: "openai/gpt-5.6-luna", status: "active", spendPeriod: "monthly" };

function startStub({ failRevoke = false, failMint = false } = {}) {
  const calls = [];
  let minted;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : undefined });
      res.setHeader("content-type", "application/json");
      const json = (status, payload) => {
        res.statusCode = status;
        res.end(payload === undefined ? "" : JSON.stringify(payload));
      };
      const u = req.url;
      if (u.startsWith("/api/v5/admin/apps") && req.headers.authorization !== "Bearer ditto_mcp_test") return json(401, { message: "unauthorized" });
      if (u === "/api/v5/admin/apps" && req.method === "GET") return json(200, { apps: [APP] });
      if (u === "/api/v5/admin/apps" && req.method === "POST") return json(200, { ...APP, appID: "newapp-1a2b", name: JSON.parse(body).name, appSecret: SECRET, consentRationale: undefined });
      if (u === "/api/v5/admin/apps?company=org-1") return json(200, { apps: [APP] });
      const base = `/api/v5/admin/apps/${APP.appID}`;
      const key = { id: 17, name: "server", scopes: ["admin:users:write"], createdAt: APP.createdAt, revoked: false };
      if (u === `${base}/keys` && req.method === "GET") return minted ? json(200, { keys: [{ ...minted, key: SECRET }] }) : json(204);
      if (u === `${base}/keys` && req.method === "POST") {
        minted = { ...key, ...JSON.parse(body) };
        if (failMint) return json(500, { message: SECRET });
        return json(200, { ...minted, key: SECRET, unexpected: SECRET });
      }
      if (u === `${base}/keys/17/revoke` && req.method === "POST") {
        return failRevoke ? json(403, { message: SECRET }) : json(200, { id: 17, revoked: true });
      }
      if (u === `${base}/provisioning` && req.method === "GET") return json(200, { sponsorMemory: false, allowMemoryLinks: true });
      if (u === `${base}/provisioning` && req.method === "PUT") return json(200, JSON.parse(body));
      if (u === `/api/v5/admin/apps/${APP.appID}` && req.method === "PATCH") return json(200, { ...APP, ...JSON.parse(body) });
      if (u === `/api/v5/admin/apps/${APP.appID}/rotate-secret` && req.method === "POST") return json(200, { appID: APP.appID, appSecret: SECRET });
      if (u === `/api/v5/admin/apps/${APP.appID}/verify-callback-origin` && req.method === "POST") {
        const input = JSON.parse(body);
        return input.confirm
          ? json(200, { origin: input.origin, verified: true, callbackOrigins: [input.origin] })
          : json(200, { origin: input.origin, verified: false, token: "tok-123", wellKnown: `${input.origin}/.well-known/ditto-callback-challenge` });
      }
      if (u === `/api/v5/admin/apps/${APP.appID}/endpoints` && req.method === "GET") return json(200, { endpoints: [{ ...ENDPOINT, appBilling: "sponsor" }], baseUrl: "https://api.example.test/v1", onBehalfOfHeader: "X-Ditto-On-Behalf-Of" });
      if (u === `/api/v5/admin/apps/${APP.appID}/endpoints` && req.method === "POST") return json(201, { ...ENDPOINT, appBilling: JSON.parse(body).billing });
      if (u === `/api/v5/admin/apps/${APP.appID}/endpoints/${ENDPOINT.id}` && req.method === "DELETE") { res.writeHead(204); return res.end(); }
      if (u === "/api/v5/inference/endpoints" && req.method === "GET") return json(200, { baseUrl: "https://api.example.test/v1", endpoints: [ENDPOINT], limit: 5, used: 1 });
      if (u === `/api/v5/consent-profile/${APP.appID}`) return json(200, { appID: APP.appID, name: APP.name, enabled: true, rationale: APP.consentRationale, endpoints: [], callbackOrigins: ["https://dittobench.ai"], iconUrl: "https://cdn.example.test/icon.png" });
      if (u.startsWith("/api/v5/me/receipts")) return json(200, { since: "2026-08-13T00:00:00Z", receipts: [{ id: 1, timestamp: "2026-09-12T10:00:00Z", leg: "ditto", appID: APP.appID, model: "openai/gpt-5.6-luna", billing: "user", dittoTokens: 25000000, estimatedTokens: 0, inputTokens: 10, outputTokens: 5, totalTokens: 15 }], summary: [{ leg: "ditto", appID: APP.appID, appName: APP.name, calls: 1, dittoTokens: 25000000, estimatedTokens: 0 }] });
      if (listEndpointsStubHandler(req, json)) return;
      json(404, {});
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ base: `http://127.0.0.1:${port}`, calls, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

function run(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function baseEnv(stub) {
  return { DITTO_API_BASE: stub.base, DITTO_API_KEY: "ditto_mcp_test", DITTO_CONFIG_DIR: mkdtempSync(path.join(os.tmpdir(), "heyditto-apps-")), NO_COLOR: "1" };
}

test("apps list uses the first-party key against the admin apps route", async () => {
  const stub = await startStub();
  try {
    const out = await run(["apps", "list", "--output", "json"], baseEnv(stub));
    assert.equal(out.code, 0, out.stderr);
    assert.equal(JSON.parse(out.stdout).apps[0].appID, APP.appID);
    assert.equal(stub.calls[0].auth, "Bearer ditto_mcp_test");
  } finally {
    await stub.close();
  }
});

test("apps create forwards the app secret to the store over stdin and never prints it", async () => {
  const stub = await startStub();
  const fake = createFakeCLIs(["gh"]);
  try {
    const out = await run(
      ["apps", "create", "DittoBench", "--gh-secret", "DITTO_OIDC_CLIENT_SECRET", "--repo", "ditto-assistant/ditto-subnet", "--yes", "--output", "json"],
      { ...baseEnv(stub), ...fake.env() },
    );
    assert.equal(out.code, 0, out.stderr);
    assert.ok(!out.stdout.includes(SECRET) && !out.stderr.includes(SECRET), "secret must never reach stdout/stderr");
    const parsed = JSON.parse(out.stdout);
    assert.equal(parsed.app.appSecret, undefined);
    assert.equal(parsed.oidc.DITTO_OIDC_CLIENT_ID, "newapp-1a2b");
    assert.equal(parsed.secretStored.secretName, "DITTO_OIDC_CLIENT_SECRET");
    const ghWrite = fake.writes().find((c) => c.bin === "gh");
    assert.ok(ghWrite, "gh must have received the secret");
    assert.ok(ghWrite.stdin.includes(SECRET), "secret travels on stdin");
    assert.ok(fake.calls().every((c) => !c.args.join(" ").includes(SECRET)), "secret never in argv");
  } finally {
    await stub.close();
  }
});

test("apps create without a store keeps the secret hidden and says how to rotate it", async () => {
  const stub = await startStub();
  try {
    const out = await run(["apps", "create", "DittoBench"], baseEnv(stub));
    assert.equal(out.code, 0, out.stderr);
    assert.ok(!out.stdout.includes(SECRET) && !out.stderr.includes(SECRET));
    assert.match(out.stdout, /DITTO_OIDC_CLIENT_ID=newapp-1a2b/);
    assert.match(out.stderr, /apps secret rotate/);
  } finally {
    await stub.close();
  }
});

test("apps secret rotate refuses without a destination and forwards with one", async () => {
  const stub = await startStub();
  const fake = createFakeCLIs(["gh"]);
  try {
    const refused = await run(["apps", "secret", "rotate", "dittobench", "--yes"], baseEnv(stub));
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /never printed/);
    assert.ok(!stub.calls.some((c) => c.url.endsWith("/rotate-secret")), "no rotation without a destination");

    const out = await run(["apps", "secret", "rotate", "dittobench", "--gh-secret", "DITTO_OIDC_CLIENT_SECRET", "--repo", "a/b", "--yes"], { ...baseEnv(stub), ...fake.env() });
    assert.equal(out.code, 0, out.stderr);
    assert.ok(!out.stdout.includes(SECRET) && !out.stderr.includes(SECRET));
    assert.ok(fake.calls().some((c) => c.bin === "gh" && c.stdin.includes(SECRET)));
  } finally {
    await stub.close();
  }
});

test("apps consent set patches the whole rationale map and rejects unknown scopes", async () => {
  const stub = await startStub();
  try {
    const bad = await run(["apps", "consent", "set", "dittobench", "admin:everything", "no"], baseEnv(stub));
    assert.notEqual(bad.code, 0);
    assert.match(bad.stderr, /unknown scope/);
    const out = await run(["apps", "consent", "set", "dittobench", "openid", "Links your miner hotkeys to your Ditto account."], baseEnv(stub));
    assert.equal(out.code, 0, out.stderr);
    const patch = stub.calls.find((c) => c.method === "PATCH");
    assert.deepEqual(patch.body.consentRationale, {
      "credits:spend": "Pays for the inference your miner uses.",
      openid: "Links your miner hotkeys to your Ditto account.",
    });
  } finally {
    await stub.close();
  }
});

test("apps oidc prints env lines with the client id and no secret; origins verify walks the challenge", async () => {
  const stub = await startStub();
  try {
    const oidc = await run(["apps", "oidc", "dittobench", "--callback", "https://dittobench.ai/auth/ditto/callback"], baseEnv(stub));
    assert.equal(oidc.code, 0, oidc.stderr);
    assert.match(oidc.stdout, new RegExp(`DITTO_OIDC_CLIENT_ID=${APP.appID}`));
    assert.match(oidc.stdout, /DITTO_OIDC_TOKEN_ENDPOINT=.*\/token/);
    assert.match(oidc.stdout, /DITTO_OIDC_REDIRECT_URI=https:\/\/dittobench.ai\/auth\/ditto\/callback/);
    assert.ok(!/SECRET=/.test(oidc.stdout));

    const challenge = await run(["apps", "origins", "verify", "dittobench", "https://dittobench.ai"], baseEnv(stub));
    assert.equal(challenge.code, 0, challenge.stderr);
    assert.match(challenge.stdout, /tok-123/);
    const confirmed = await run(["apps", "origins", "verify", "dittobench", "https://dittobench.ai", "--confirm"], baseEnv(stub));
    assert.match(confirmed.stdout, /Verified https:\/\/dittobench.ai/);
  } finally {
    await stub.close();
  }
});

test("apps endpoints attach sends the endpoint id and billing choice", async () => {
  const stub = await startStub();
  try {
    const out = await run(["apps", "endpoints", "attach", "dittobench", "screener", "--billing", "user", "--output", "json"], baseEnv(stub));
    assert.equal(out.code, 0, out.stderr);
    const post = stub.calls.find((c) => c.method === "POST" && c.url.endsWith("/endpoints"));
    assert.deepEqual(post.body, { endpointId: ENDPOINT.id, billing: "user" });
    const list = await run(["apps", "endpoints", "list", "dittobench"], baseEnv(stub));
    assert.match(list.stdout, /screener.*sponsor/);
    assert.match(list.stdout, /X-Ditto-On-Behalf-Of/);
  } finally {
    await stub.close();
  }
});

test("receipts renders the summary and lines with app attribution", async () => {
  const stub = await startStub();
  try {
    const out = await run(["receipts", "--app", APP.appID], baseEnv(stub));
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.stdout, /DittoBench/);
    assert.match(out.stdout, /\$0\.0250/);
    assert.ok(stub.calls[0].url.includes(`app=${APP.appID}`));
  } finally {
    await stub.close();
  }
});

test("apps secret rotate: a failed delivery never prints the secret and says the old one is dead", async () => {
  const stub = await startStub();
  const fake = createFakeCLIs(["gh"]);
  try {
    const out = await run(
      ["apps", "secret", "rotate", "dittobench", "--gh-secret", "DITTO_OIDC_CLIENT_SECRET", "--repo", "ditto-assistant/ditto-subnet", "--yes"],
      { ...baseEnv(stub), ...fake.env(), FAKE_CLI_FAIL: "secret set" },
    );
    assert.notEqual(out.code, 0);
    assert.ok(!out.stdout.includes(SECRET) && !out.stderr.includes(SECRET), "secret must never reach stdout/stderr on failure");
    assert.match(out.stderr, /rotated but could NOT be stored/);
    assert.match(out.stderr, /previous secret no longer works/);
    assert.match(out.stderr, /apps secret rotate dittobench/);
  } finally {
    await stub.close();
  }
});

test("apps create preflights the store before the app exists", async () => {
  const stub = await startStub();
  try {
    // No fake gh on PATH: preflight fails, so no app may be created.
    const out = await run(
      ["apps", "create", "DittoBench", "--gh-secret", "DITTO_OIDC_CLIENT_SECRET", "--repo", "ditto-assistant/ditto-subnet", "--yes"],
      { ...baseEnv(stub), PATH: "/nonexistent" },
    );
    assert.notEqual(out.code, 0);
    assert.ok(!stub.calls.some((c) => c.method === "POST" && c.url === "/api/v5/admin/apps"), "the app must not be created when the store is unusable");
  } finally {
    await stub.close();
  }
});

test("apps endpoints detach asks for the slug unless --yes", async () => {
  const stub = await startStub();
  try {
    const refused = await run(["apps", "endpoints", "detach", "dittobench", "screener"], baseEnv(stub));
    assert.notEqual(refused.code, 0);
    assert.ok(!stub.calls.some((c) => c.method === "DELETE"), "nothing detached without confirmation");
    const done = await run(["apps", "endpoints", "detach", "dittobench", "screener", "--yes"], baseEnv(stub));
    assert.equal(done.code, 0, done.stderr);
    assert.ok(stub.calls.some((c) => c.method === "DELETE" && c.url.endsWith("/endpoints/11111111-1111-1111-1111-111111111111")));
  } finally {
    await stub.close();
  }
});

const mint = ["apps", "admin-keys", "create", APP.appID, "--name", "server", "--scopes", "admin:users:write,admin:agents:write,admin:memory-links:write"];
const destination = ["--store", "github", "--repo", "acme/server"];

test("apps admin-keys uses scoped keys and exposes only metadata, even in JSON", async (t) => {
  const stub = await startStub();
  t.after(stub.close);
  const fake = createFakeCLIs(["gh"]);
  const env = { ...baseEnv(stub), ...fake.env() };
  const issued = await run([...mint, ...destination, "--company", "org-1", "--yes", "--output", "json"], env);
  assert.equal(issued.code, 0, issued.stderr);
  assert.ok(!(issued.stdout + issued.stderr).includes(SECRET));
  assert.equal(JSON.parse(issued.stdout).id, 17);
  assert.equal(stub.calls[0].url, "/api/v5/admin/apps?company=org-1");
  assert.deepEqual(stub.calls[2].body, { name: "server", scopes: mint.at(-1).split(",") });
  assert.equal(fake.writes()[0].stdin, SECRET);
  assert.ok(fake.writes()[0].args.includes("DITTO_ADMIN_KEY"));
  assert.ok(fake.calls().every(c => !c.args.join(" ").includes(SECRET)));
  const listed = await run(["apps", "admin-keys", "list", APP.appID, "--output", "json"], env);
  assert.equal(listed.code, 0, listed.stderr);
  assert.ok(!listed.stdout.includes(SECRET));
  assert.equal(JSON.parse(listed.stdout).keys[0].id, 17);
  const revoked = await run(["apps", "admin-keys", "revoke", APP.appID, "17", "--yes", "--output", "json"], env);
  assert.equal(revoked.code, 0, revoked.stderr);
  assert.equal(JSON.parse(revoked.stdout).revoked, true);
  assert.equal(stub.calls.at(-1).method, "POST");
  assert.equal(stub.calls.at(-1).url, `/api/v5/admin/apps/${APP.appID}/keys/17/revoke`);
});

test("apps admin-keys rejects unconfirmed writes, missing stores, invalid scopes and IDs before mutation", async (t) => {
  const stub = await startStub();
  t.after(stub.close);
  const env = { ...baseEnv(stub), ...createFakeCLIs(["gh"]).env() };
  for (const args of [
    [...mint, ...destination], [...mint, "--yes"], [...mint.slice(0, -1), "*", ...destination, "--yes"],
    ["apps", "admin-keys", "revoke", APP.appID, "17"],
    ["apps", "admin-keys", "revoke", APP.appID, "17/../1", "--yes"],
  ]) {
    assert.notEqual((await run(args, env)).code, 0);
  }
  assert.ok(stub.calls.every(c => c.method === "GET"));
});

test("apps admin-keys revokes undelivered keys and never prints error bodies", async (t) => {
  for (const scenario of [{}, { failRevoke: true }, { failMint: true }]) {
    const stub = await startStub(scenario);
    t.after(stub.close);
    const fake = createFakeCLIs(["gh"]);
    const out = await run([...mint, ...destination, "--yes"], { ...baseEnv(stub), ...fake.env({ FAKE_CLI_FAIL: "secret set" }) });
    assert.notEqual(out.code, 0);
    assert.ok(!(out.stdout + out.stderr).includes(SECRET));
    if (scenario.failMint) {
      assert.match(out.stderr, /HTTP 500.*Matching active key IDs: 17/);
      const retry = await run([...mint, ...destination, "--yes"], { ...baseEnv(stub), ...fake.env() });
      assert.notEqual(retry.code, 0);
      assert.match(retry.stderr, /already uses this name/);
      assert.equal(stub.calls.filter(c => c.method === "POST").length, 1);
    } else {
      assert.match(stub.calls.at(-1).url, /keys\/17\/revoke$/);
      assert.match(out.stderr, scenario.failRevoke ? /admin-keys revoke .* 17/ : /revoked/i);
    }
  }
});

test("apps provisioning requires explicit policy and owner confirmation before spending", async (t) => {
  const stub = await startStub();
  t.after(stub.close);
  const env = baseEnv(stub);
  const shown = await run(["apps", "provisioning", "show", APP.appID, "--output", "json"], env);
  assert.equal(shown.code, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).sponsorMemory, false);
  const set = ["apps", "provisioning", "set", APP.appID, "--sponsor-memory", "on", "--allow-memory-links", "off"];
  assert.match((await run(set, env)).stderr, /--yes/);
  assert.notEqual((await run([...set.slice(0, -2), "--yes"], env)).code, 0);
  assert.notEqual((await run([...set.slice(0, -1), "maybe", "--yes"], env)).code, 0);
  assert.ok(stub.calls.every(c => c.method === "GET"));
  const updated = await run([...set, "--yes", "--output", "json"], env);
  assert.equal(updated.code, 0, updated.stderr);
  assert.equal(stub.calls.at(-1).method, "PUT");
  assert.deepEqual(stub.calls.at(-1).body, { sponsorMemory: true, allowMemoryLinks: false });
  assert.equal(JSON.parse(updated.stdout).sponsorMemory, true);
});
