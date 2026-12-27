// btauth/1 hotkey client (Gamma Integration Standard V1.3, DITTO-2803).
// Keys are the public substrate dev keys only (//Alice, //Bob, //Charlie and
// the well-known dev mnemonic): nothing here is or can hold real funds.
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Keyring } from "@polkadot/keyring";
import { u8aToHex, hexToU8a } from "@polkadot/util";
import { cryptoWaitReady, mnemonicToMiniSecret, sr25519PairFromSeed } from "@polkadot/util-crypto";
import {
  BtauthRefusal, bodyHash, buildPayload, requestTarget, signRequest, verifyRequest, verifySignature,
} from "../dist/gamma/btauth.js";
import { loadHotkey } from "../dist/gamma/hotkey.js";
import { MAX_TIMER_MS, StreamTimeoutError, UntrustedOriginError, chat, discover, isTrustedOrigin, parseTimerLimit, signedFetch, sseData, streamLimits } from "../dist/gamma/client.js";
import { isSafeKeyName } from "../dist/gamma/hotkey.js";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const ALICE_SR = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const ALICE_ED = "5FA9nQDVg267DEd8m1ZypXLBnvN7SFxYwV7ndqSYGiN9TTpu";
const BOB_SR = "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty";
const GOLDEN_NONCE = "1752076800000000000";
const GOLDEN_BODY = '{"prompt": "hello"}';
const GOLDEN_HASH = "341c57448e531310fbbe83f44cea2a5e838bd9e8a6b82b269f01d0dbbc23c3cc";
const GOLDEN_ED_SIG = "0x1a6b631988bf1f7ea093ab9d5acf61f05c316d0b0e428b24b487b75a5f6ee0e1a56a26918fdf871b6cf09437e6588023a4ce423cf622621b2a7feee17612f704";
// The public substrate development phrase (//Alice is this phrase + //Alice).
const DEV_PHRASE = "bottom drive obey lake curtain smoke basket hold race lonely fit walk";
const API_KEY_CANARY = "ditto_inf_GAMMA_MUST_NEVER_SEND_zz42";

const goldenPayload = (scheme, sender) => [
  "btauth/1", scheme, "POST", "/generate?stream=false", GOLDEN_HASH, GOLDEN_NONCE, sender, BOB_SR,
].join("\n");

test("golden vector: sha256 and exact sr25519 payload bytes", () => {
  assert.equal(GOLDEN_BODY.length, 19);
  assert.equal(bodyHash(GOLDEN_BODY), GOLDEN_HASH);
  const payload = buildPayload({ scheme: "sr25519", method: "post", target: "/generate?stream=false", bodySha256: GOLDEN_HASH, nonce: GOLDEN_NONCE, sender: ALICE_SR, receiver: BOB_SR });
  assert.equal(Buffer.from(payload).toString("utf8"), goldenPayload("sr25519", ALICE_SR));
  assert.equal(Buffer.from(payload).at(-1) !== 0x0a, true, "no trailing newline");
});

test("golden vector: ed25519 //Alice signature is exactly the pinned bytes", async () => {
  const alice = await loadHotkey({ hotkeyUri: "//Alice", crypto: "ed25519" }, true);
  assert.equal(alice.address, ALICE_ED);
  const headers = signRequest(alice.signer, { method: "POST", url: "http://miner.test/generate?stream=false", body: GOLDEN_BODY, receiver: BOB_SR, nonce: GOLDEN_NONCE });
  assert.equal(headers["X-Bittensor-Signature"], GOLDEN_ED_SIG);
  assert.equal(headers["X-Bittensor-Crypto"], "ed25519");
  assert.equal(headers["X-Bittensor-Version"], "1");
  assert.equal(headers["X-Bittensor-Hotkey"], ALICE_ED);
  assert.equal(headers["X-Bittensor-Receiver"], BOB_SR);
  assert.equal(headers["X-Bittensor-Nonce"], GOLDEN_NONCE);
  // The signature is over the raw payload, not a <Bytes>-wrapped form.
  const raw = new TextEncoder().encode(goldenPayload("ed25519", ALICE_ED));
  assert.equal(verifySignature("ed25519", raw, hexToU8a(GOLDEN_ED_SIG), ALICE_ED), true);
  const wrapped = new TextEncoder().encode(`<Bytes>${goldenPayload("ed25519", ALICE_ED)}</Bytes>`);
  assert.equal(verifySignature("ed25519", wrapped, hexToU8a(GOLDEN_ED_SIG), ALICE_ED), false);
});

test("sr25519 round trip over the golden payload, with no crypto header", async () => {
  const alice = await loadHotkey({ hotkeyUri: "//Alice" }, true);
  assert.equal(alice.address, ALICE_SR);
  const headers = signRequest(alice.signer, { method: "POST", url: "http://miner.test/generate?stream=false", body: GOLDEN_BODY, receiver: BOB_SR, nonce: GOLDEN_NONCE });
  assert.equal("X-Bittensor-Crypto" in headers, false);
  const payload = new TextEncoder().encode(goldenPayload("sr25519", ALICE_SR));
  assert.equal(verifySignature("sr25519", payload, hexToU8a(headers["X-Bittensor-Signature"]), ALICE_SR), true);
  // An independent sr25519 implementation's signature verifies too (substrate context).
  await cryptoWaitReady();
  const other = new Keyring({ type: "sr25519" }).addFromUri("//Alice").sign(payload);
  assert.equal(verifySignature("sr25519", payload, other, ALICE_SR), true);
  // Never another scheme as a fallback.
  assert.equal(verifySignature("ed25519", payload, hexToU8a(headers["X-Bittensor-Signature"]), ALICE_SR), false);
});

const lower = (h) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));

test("the request target keeps percent-encoding and the query", async () => {
  const url = new URL("http://api.test/v1/a%20b/c%2Fd?x=1&y=%41&z=a+b");
  assert.equal(requestTarget(url), "/v1/a%20b/c%2Fd?x=1&y=%41&z=a+b");
  assert.equal(requestTarget(new URL("http://api.test/v1/a b?q=x y")), "/v1/a%20b?q=x%20y");
  const bob = await loadHotkey({ hotkeyUri: "//Bob" }, true);
  const headers = lower(signRequest(bob.signer, { method: "get", url, receiver: ALICE_SR }));
  const ok = verifyRequest({ headers, method: "GET", target: "/v1/a%20b/c%2Fd?x=1&y=%41&z=a+b", body: "", receivers: [ALICE_SR], seen: new Set() });
  assert.equal(ok.hotkey, BOB_SR);
  for (const target of ["/v1/a b/c/d?x=1&y=A&z=a+b", "/v1/a%20b/c%2Fd", "/v1/a%20b/c%2Fd?x=1&y=%41"]) {
    assert.throws(() => verifyRequest({ headers, method: "GET", target, body: "", receivers: [ALICE_SR], seen: new Set() }), (e) => e instanceof BtauthRefusal && e.kind === "bad_signature");
  }
});

test("a changed body, method or receiver breaks the signature; replays and stale nonces are refused", async () => {
  const bob = await loadHotkey({ hotkeyUri: "//Bob" }, true);
  const body = Buffer.from('{"model":"m","messages":[]}');
  const headers = lower(signRequest(bob.signer, { method: "POST", url: "http://api.test/v1/chat/completions", body, receiver: ALICE_SR }));
  const base = { headers, method: "POST", target: "/v1/chat/completions", body, receivers: [ALICE_SR] };
  const kind = (k) => (e) => e instanceof BtauthRefusal && e.kind === k;
  assert.throws(() => verifyRequest({ ...base, body: Buffer.from('{"model":"m","messages":[] }'), seen: new Set() }), kind("bad_signature"));
  assert.throws(() => verifyRequest({ ...base, method: "PUT", seen: new Set() }), kind("bad_signature"));
  assert.throws(() => verifyRequest({ ...base, receivers: [BOB_SR], seen: new Set() }), kind("wrong_receiver"));
  assert.throws(() => verifyRequest({ ...base, trusted: "ed25519", seen: new Set() }), kind("bad_signature"));
  assert.throws(() => verifyRequest({ ...base, seen: new Set(), nowMs: Date.now() + 11_000 }), kind("stale_request"));
  const seen = new Set();
  verifyRequest({ ...base, seen });
  assert.throws(() => verifyRequest({ ...base, seen }), kind("replayed_request"));
  // Every attempt gets a fresh, increasing nonce.
  const again = lower(signRequest(bob.signer, { method: "POST", url: "http://api.test/v1/chat/completions", body, receiver: ALICE_SR }));
  assert.ok(BigInt(again["x-bittensor-nonce"]) > BigInt(headers["x-bittensor-nonce"]));
  verifyRequest({ ...base, headers: again, seen });
  assert.throws(() => signRequest(bob.signer, { method: "GET", url: "http://api.test/v1/models", receiver: "-" }));
});

// ---------------------------------------------------------------------------
// btcli hotkey files

function tmpdir() { return mkdtempSync(path.join(os.tmpdir(), "heyditto-gamma-")); }

function writeWallet(root, wallet, hotkey, json) {
  const dir = path.join(root, wallet, "hotkeys");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, hotkey);
  writeFileSync(file, typeof json === "string" ? json : JSON.stringify(json));
  return file;
}

test("btcli hotkey files: phrase, seed, private key, ed25519, mismatches and encrypted files", async () => {
  await cryptoWaitReady();
  const root = tmpdir();
  const phraseAddr = new Keyring({ type: "sr25519" }).addFromUri(DEV_PHRASE).address;
  writeWallet(root, "default", "default", { secretPhrase: DEV_PHRASE, ss58Address: phraseAddr, cryptoType: 1 });
  const byDefault = await loadHotkey({ walletPath: root }, true, {});
  assert.equal(byDefault.address, phraseAddr);
  assert.equal(byDefault.scheme, "sr25519");
  assert.deepEqual(byDefault.btcliName, { wallet: "default", hotkey: "default" });

  const seed = mnemonicToMiniSecret(DEV_PHRASE);
  writeWallet(root, "w", "seed", { secretSeed: u8aToHex(seed), ss58Address: phraseAddr });
  assert.equal((await loadHotkey({ walletPath: root, wallet: "w", hotkey: "seed" }, true, {})).address, phraseAddr);

  // privateKey only: polkadot's expanded form and schnorrkel's canonical form (scalar / 8).
  const pair = sr25519PairFromSeed(seed);
  const canonical = new Uint8Array(pair.secretKey);
  let carry = 0;
  for (let i = 31; i >= 0; i--) { const v = canonical[i]; canonical[i] = (v >> 3) | (carry << 5); carry = v & 7; }
  for (const [name, secret] of [["expanded", pair.secretKey], ["canonical", canonical]]) {
    writeWallet(root, "w", name, { privateKey: u8aToHex(secret), publicKey: u8aToHex(pair.publicKey), ss58Address: phraseAddr });
    assert.equal((await loadHotkey({ walletPath: root, wallet: "w", hotkey: name }, true, {})).address, phraseAddr, name);
  }

  const edAddr = new Keyring({ type: "ed25519" }).addFromUri(DEV_PHRASE).address;
  writeWallet(root, "w", "ed", { secretPhrase: DEV_PHRASE, ss58Address: edAddr, cryptoType: 0 });
  const ed = await loadHotkey({ walletPath: root, wallet: "w", hotkey: "ed" }, true, {});
  assert.equal(ed.scheme, "ed25519");
  assert.equal(ed.address, edAddr);

  writeWallet(root, "w", "mismatch", { secretPhrase: DEV_PHRASE, ss58Address: ALICE_SR });
  await assert.rejects(loadHotkey({ walletPath: root, wallet: "w", hotkey: "mismatch" }, true, {}), /does not match/);

  writeWallet(root, "w", "locked", "$NACL" + "x".repeat(80));
  await assert.rejects(loadHotkey({ walletPath: root, wallet: "w", hotkey: "locked" }, true, {}), /encrypted/);

  writeWallet(root, "w", "public", { ss58Address: phraseAddr, publicKey: u8aToHex(pair.publicKey) });
  await assert.rejects(loadHotkey({ walletPath: root, wallet: "w", hotkey: "public" }, true, {}), /cannot sign/);
  assert.equal((await loadHotkey({ walletPath: root, wallet: "w", hotkey: "public" }, false, {})).address, phraseAddr);

  writeWallet(root, "w", "hashed", { secretPhrase: DEV_PHRASE, cryptoType: 2 });
  await assert.rejects(loadHotkey({ walletPath: root, wallet: "w", hotkey: "hashed" }, true, {}), /unsupported key type/);

  await assert.rejects(loadHotkey({ walletPath: root, wallet: "nope" }, true, {}), /btcli wallet new-hotkey/);
  await assert.rejects(loadHotkey({ walletPath: root, hotkey: "../x" }, true, {}), /not paths/);
  await assert.rejects(loadHotkey({ hotkey: ALICE_SR }, true, {}), /cannot sign/);

  // Env sources, and no secret in any error.
  assert.equal((await loadHotkey({}, true, { DITTO_HOTKEY_MNEMONIC: DEV_PHRASE })).address, phraseAddr);
  assert.equal((await loadHotkey({}, true, { DITTO_HOTKEY_SEED: u8aToHex(seed) })).address, phraseAddr);
  const bad = "zebra ".repeat(11) + "secretword";
  await assert.rejects(loadHotkey({}, true, { DITTO_HOTKEY_MNEMONIC: bad }), (e) => !e.message.includes("secretword") && !e.message.includes("zebra"));
  await assert.rejects(loadHotkey({}, true, { DITTO_HOTKEY_SEED: "0x1234" }), (e) => !e.message.includes("1234"));
});

// ---------------------------------------------------------------------------
// The commands against a local mock of the services document and Router.

const BALANCES = new Map([[BOB_SR, { credited_usd: "5.00", used_usd: "1.25", remaining_usd: "3.75" }]]);

async function mockRouter(t, { memoryTool = true, mcpSessionId } = {}) {
  const requests = [];
  let mcpInitialized = false;
  const seen = new Set();
  let base;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: body.toString("utf8") });
      const json = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      const u = new URL(req.url, base);
      if (u.pathname === "/services.json") {
        return json(200, {
          name: "Ditto", publishers: [{ netuid: 118, hotkey: ALICE_SR }],
          services: [{ type: "openapi", endpoint: `${base}/openapi.json` }],
          payments: [{ type: "gamma", signature: "btauth/1", balance: `${base}/balance` }],
          pricing: `${base}/pricing.json`,
        });
      }
      if (u.pathname === "/openapi.json") return json(200, { openapi: "3.1.0", servers: [{ url: base }], paths: { "/v1/chat/completions": {}, "/v1/models": {}, "/v1/messages": {} } });
      if (u.pathname === "/pricing.json") return json(200, { currency: "USD", default_model: "test/default", models: [] });
      if (u.pathname === "/balance") {
        const hk = u.searchParams.get("hotkey");
        return json(200, { hotkey: hk, ...(BALANCES.get(hk) ?? { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" }) });
      }
      // Paid routes: the gateway's btauth/1 rules, then the balance.
      let caller;
      try {
        caller = verifyRequest({ headers: req.headers, method: req.method, target: req.url, body, receivers: [ALICE_SR], seen });
      } catch (e) {
        return json(401, { error: { code: e.kind ?? "malformed_auth", message: e.message } });
      }
      if (!BALANCES.has(caller.hotkey)) return json(402, { error: "insufficient_balance", message: "This hotkey has no Ditto balance." });
      if (u.pathname === "/v1/models" && req.method === "GET") return json(200, { object: "list", data: [{ id: "test/default" }, { id: "test/other" }] });
      if (u.pathname === "/v1/chat/completions" && req.method === "POST") {
        const parsed = JSON.parse(body);
        const answer = `echo(${parsed.model}): ${parsed.messages[0].content}`;
        if (parsed.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          for (const piece of [answer.slice(0, 5), answer.slice(5)]) {
            res.write(`data: ${JSON.stringify({ model: parsed.model, choices: [{ delta: { content: piece } }] })}\n\n`);
          }
          return res.end("data: [DONE]\n\n");
        }
        return json(200, { model: parsed.model, choices: [{ message: { role: "assistant", content: answer } }] });
      }
      if (u.pathname === "/v1/mcp/ditto" && req.method === "POST") {
        const msg = JSON.parse(body);
        // A conformant streamable-HTTP server: a session id it assigns must come back,
        // and normal requests wait for notifications/initialized.
        if (msg.method !== "initialize" && mcpSessionId && req.headers["mcp-session-id"] !== mcpSessionId) {
          return json(400, { jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32000, message: "missing or wrong Mcp-Session-Id" } });
        }
        if (msg.method === "notifications/initialized") { mcpInitialized = true; res.writeHead(202); return res.end(); }
        if (msg.method !== "initialize" && !mcpInitialized) return json(200, { jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "server not initialized" } });
        if (msg.method === "initialize" && mcpSessionId) res.setHeader("Mcp-Session-Id", mcpSessionId);
        if (msg.method === "initialize") return json(200, { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "ditto-ditto", version: "1" } } });
        if (msg.method === "tools/list") return json(200, { jsonrpc: "2.0", id: msg.id, result: { tools: memoryTool ? [{ name: "search_memories" }] : [] } });
        if (msg.method === "tools/call") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          return res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `memories for ${msg.params.arguments.queries[0]}` }] } })}\n\n`);
        }
      }
      json(404, { error: { message: "no route" } });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { base, services: `${base}/services.json`, requests };
}

function run(args, extraEnv = {}) {
  const home = tmpdir();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: {
        ...process.env, HOME: home, DITTO_CONFIG_DIR: path.join(home, "cfg"), DITTO_API_KEY: API_KEY_CANARY,
        DITTO_HOTKEY_MNEMONIC: "", DITTO_HOTKEY_SEED: "", BT_WALLET_PATH: "", BT_WALLET_NAME: "", BT_WALLET_HOTKEY: "",
        DITTO_GAMMA_SERVICES_URL: "", DITTO_GAMMA_RECEIVER: "", NO_COLOR: "1",
        // The mock runs on loopback, outside heyditto.ai; the pinning tests unset this.
        DITTO_GAMMA_ALLOW_UNTRUSTED_ORIGIN: "1", ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function assertNoCredentials(requests) {
  assert.ok(requests.length > 0);
  for (const r of requests) {
    for (const h of ["authorization", "x-api-key", "cookie", "proxy-authorization"]) assert.equal(r.headers[h], undefined, `${r.url} sent ${h}`);
    assert.equal(JSON.stringify(r.headers).includes(API_KEY_CANARY), false, `${r.url} leaked the API key`);
    assert.equal(r.body.includes(API_KEY_CANARY), false);
  }
}

test("gamma chat: signed with the hotkey alone, streamed and not, in one session", async (t) => {
  const m = await mockRouter(t);
  const streamed = await run(["gamma", "chat", "hello there", "--hotkey-uri", "//Bob", "--services", m.services]);
  assert.equal(streamed.status, 0, streamed.stderr);
  assert.equal(streamed.stdout, "echo(test/default): hello there\n");
  const plain = await run(["gamma", "chat", "again", "--model", "test/other", "--no-stream", "--hotkey-uri", "//Bob", "--services", m.services]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, "echo(test/other): again\n");
  const chats = m.requests.filter((r) => r.url === "/v1/chat/completions");
  assert.equal(chats.length, 2);
  for (const r of chats) {
    assert.equal(r.headers["x-ditto-session-id"], "heyditto-gamma-cli");
    assert.equal(r.headers["x-bittensor-hotkey"], BOB_SR);
    assert.equal(r.headers["x-bittensor-receiver"], ALICE_SR);
    assert.equal(r.headers["x-bittensor-crypto"], undefined);
  }
  assert.notEqual(chats[0].headers["x-bittensor-nonce"], chats[1].headers["x-bittensor-nonce"]);
  assertNoCredentials(m.requests);
});

test("gamma chat with an ed25519 hotkey sends the crypto header", async (t) => {
  const m = await mockRouter(t);
  BALANCES.set(ALICE_ED, { credited_usd: "1.00", used_usd: "0.00", remaining_usd: "1.00" });
  t.after(() => BALANCES.delete(ALICE_ED));
  const r = await run(["gamma", "chat", "hi", "--crypto", "ed25519", "--hotkey-uri", "//Alice", "--services", m.services, "--no-stream"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(m.requests.find((q) => q.url === "/v1/chat/completions").headers["x-bittensor-crypto"], "ed25519");
});

test("gamma models and balance", async (t) => {
  const m = await mockRouter(t);
  const models = await run(["gamma", "models", "--hotkey-uri", "//Bob", "--services", m.services]);
  assert.equal(models.status, 0, models.stderr);
  assert.equal(models.stdout, "test/default\ntest/other\n");
  const balance = await run(["gamma", "balance", "--hotkey", BOB_SR, "--services", m.services, "--output", "json"]);
  assert.equal(balance.status, 0, balance.stderr);
  assert.deepEqual(JSON.parse(balance.stdout), { hotkey: BOB_SR, credited_usd: "5.00", used_usd: "1.25", remaining_usd: "3.75" });
  const text = await run(["gamma", "balance", "--hotkey-uri", "//Bob", "--services", m.services]);
  assert.match(text.stdout, /remaining_usd\s+3\.75/);
  assertNoCredentials(m.requests);
});

test("an unfunded hotkey gets the fund-it guidance and exit status 3", async (t) => {
  const m = await mockRouter(t);
  for (const args of [["chat", "hi"], ["models"], ["memories", "search", "x"]]) {
    const r = await run(["gamma", ...args, "--hotkey-uri", "//Charlie", "--services", m.services]);
    assert.equal(r.status, 3, `${args[0]}: ${r.stderr}`);
    assert.match(r.stderr, /HTTP 402 insufficient_balance/);
    assert.match(r.stderr, new RegExp(`btcli gamma spend --netuid 118 --service-hotkey ${ALICE_SR} --amount-gamma GAMMA_AMOUNT -H HOTKEY_NAME`));
    assert.match(r.stderr, /btcli gamma mint --netuid 118/);
    assert.equal(r.stdout, "");
  }
  assertNoCredentials(m.requests);
});

test("a receiver that is not a listed publisher is refused before anything is signed", async (t) => {
  const m = await mockRouter(t);
  const r = await run(["gamma", "chat", "hi", "--hotkey-uri", "//Bob", "--services", m.services, "--receiver", BOB_SR]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /refusing to sign for receiver/);
  assert.equal(m.requests.some((q) => q.headers["x-bittensor-signature"]), false);
  const http = await run(["gamma", "info", "--hotkey-uri", "//Bob", "--services", "http://example.com/services.json"]);
  assert.equal(http.status, 1);
  assert.match(http.stderr, /must be https/);
});

test("gamma memories search goes over the signed MCP surface", async (t) => {
  const m = await mockRouter(t);
  const r = await run(["gamma", "memories", "search", "trips", "--hotkey-uri", "//Bob", "--services", m.services]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "memories for trips\n");
  const mcp = m.requests.filter((q) => q.url === "/v1/mcp/ditto");
  assert.deepEqual(mcp.map((q) => JSON.parse(q.body).method), ["initialize", "notifications/initialized", "tools/list", "tools/call"]);
  assert.equal(new Set(mcp.map((q) => q.headers["x-bittensor-nonce"])).size, 4);
  assert.equal("id" in JSON.parse(mcp[1].body), false, "a notification carries no id");
  assertNoCredentials(m.requests);
  const none = await mockRouter(t, { memoryTool: false });
  const missing = await run(["gamma", "memories", "search", "trips", "--hotkey-uri", "//Bob", "--services", none.services]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /does not offer memory search yet/);
});

test("gamma info prints the hotkey, publisher, URLs and btcli funding steps without secrets", async (t) => {
  const m = await mockRouter(t);
  const home = tmpdir();
  const wallets = path.join(home, "wallets");
  await cryptoWaitReady();
  const addr = new Keyring({ type: "sr25519" }).addFromUri(DEV_PHRASE).address;
  writeWallet(wallets, "default", "ditto_pay", { secretPhrase: DEV_PHRASE, secretSeed: u8aToHex(mnemonicToMiniSecret(DEV_PHRASE)), ss58Address: addr });
  const r = await run(["gamma", "info", "--wallet-path", wallets, "--hotkey", "ditto_pay", "--services", m.services]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`Hotkey:\\s+${addr} \\(sr25519`));
  assert.match(r.stdout, new RegExp(`Publisher hotkey:\\s+${ALICE_SR}`));
  assert.match(r.stdout, new RegExp(`API base:\\s+${m.base.replace(/[.]/g, "\\.")}`));
  assert.match(r.stdout, /heyditto gamma fund 2 --wallet default --hotkey ditto_pay/);
  assert.match(r.stdout, /btcli gamma mint --netuid 118 --hotkey ditto_pay --amount-tao TAO_AMOUNT/);
  assert.match(r.stdout, new RegExp(`btcli gamma spend --netuid 118 --service-hotkey ${ALICE_SR} --amount-gamma GAMMA_AMOUNT -H ditto_pay`));
  assert.match(r.stdout, /Ditto Desktop/);
  // info, chat and a failing call never print secret material.
  const chat = await run(["gamma", "chat", "hi", "--wallet-path", wallets, "--hotkey", "ditto_pay", "--services", m.services]);
  assert.equal(chat.status, 3);
  for (const out of [r.stdout + r.stderr, chat.stdout + chat.stderr]) {
    assert.equal(out.includes("bottom drive"), false);
    assert.equal(out.includes(u8aToHex(mnemonicToMiniSecret(DEV_PHRASE)).slice(2, 20)), false);
  }
  assertNoCredentials(m.requests);
});

test("gamma info shell-quotes wallet and hotkey names only when needed", async (t) => {
  const m = await mockRouter(t);
  const home = tmpdir();
  const wallets = path.join(home, "wallets");
  await cryptoWaitReady();
  const addr = new Keyring({ type: "sr25519" }).addFromUri(DEV_PHRASE).address;

  // Plain names stay unquoted.
  writeWallet(wallets, "demo", "ditto", { secretPhrase: DEV_PHRASE, ss58Address: addr });
  const plain = await run(["gamma", "info", "--wallet-path", wallets, "--wallet", "demo", "--hotkey", "ditto", "--services", m.services]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /^  heyditto gamma fund 2 --wallet demo --hotkey ditto$/m);

  // Names with whitespace, single quotes, and shell metacharacters are single-quoted and round-trip through /bin/sh.
  const trickyWallet = "my wallet's $HOME; echo pwn";
  const trickyHotkey = "ditto's $(uname) `id` key";
  writeWallet(wallets, trickyWallet, trickyHotkey, { secretPhrase: DEV_PHRASE, ss58Address: addr });
  const quoted = await run(["gamma", "info", "--wallet-path", wallets, "--wallet", trickyWallet, "--hotkey", trickyHotkey, "--services", m.services]);
  assert.equal(quoted.status, 0, quoted.stderr);
  const fundLine = quoted.stdout.split("\n").map((l) => l.trim()).find((l) => l.startsWith("heyditto gamma fund "));
  assert.ok(fundLine, `expected suggested fund command in:\n${quoted.stdout}`);
  assert.equal(
    fundLine,
    "heyditto gamma fund 2 --wallet 'my wallet'\\''s $HOME; echo pwn' --hotkey 'ditto'\\''s $(uname) `id` key'",
  );
  if (process.platform !== "win32") {
    const parsed = spawnSync("/bin/sh", ["-c", `heyditto() { printf '%s\\0' "$@"; }; ${fundLine}`], { encoding: "utf8" });
    assert.equal(parsed.status, 0, parsed.stderr);
    const argv = parsed.stdout.split("\0").slice(0, -1);
    assert.deepEqual(argv, ["gamma", "fund", "2", "--wallet", trickyWallet, "--hotkey", trickyHotkey]);
  }
});

test("gamma --help works without any key or network", async () => {
  const r = await run(["gamma", "--help"]);
  assert.equal(r.status, 0);
  for (const cmd of ["fund", "info", "balance", "models"]) assert.match(r.stdout, new RegExp(`\\b${cmd}\\b`));
  // chat and memories search moved to `heyditto chat` / `search` (DITTO-3520); the aliases stay, hidden.
  assert.match(r.stdout, /heyditto gamma fund 2/);
  assert.match(r.stdout, /heyditto login --hotkey/);
  assert.match(r.stdout, /Exit status: 0 ok, 3/);
});

// ---------------------------------------------------------------------------
// Origin pinning: requests are signed only for https heyditto.ai hosts.

test("trusted origins are https heyditto.ai and its subdomains only", () => {
  for (const ok of ["https://heyditto.ai/x", "https://api.heyditto.ai/v1", "https://router.heyditto.ai", "https://pr-12-api.heyditto.ai/v1/models?x=1", "https://API.HeyDitto.ai:443/"]) {
    assert.equal(isTrustedOrigin(ok), true, ok);
  }
  for (const bad of ["http://api.heyditto.ai", "https://heyditto.ai.evil.example", "https://evilheyditto.ai", "https://api.heyditto.ai:8443",
    "https://user:pw@api.heyditto.ai", "http://127.0.0.1:3400", "https://heyditto.com", "not a url"]) {
    assert.equal(isTrustedOrigin(bad), false, bad);
  }
});

// The real fetch, captured once: t.after hooks run in registration order, so a
// per-stub "previous fetch" would restore a stub and leak it into later tests.
const REAL_FETCH = globalThis.fetch;

function stubFetch(t, docs) {
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, headers: init.headers ?? {} });
    const key = url.split("?")[0];
    if (!(key in docs)) return new Response(JSON.stringify({ error: { message: "no route" } }), { status: 404 });
    return new Response(JSON.stringify(docs[key]), { status: 200, headers: { "content-type": "application/json" } });
  };
  t.after(() => { globalThis.fetch = REAL_FETCH; });
  return calls;
}

const heydittoDocs = (apiBase, balance = "https://api.heyditto.ai/api/v5/chain-gamma/public/balance") => ({
  "https://api.heyditto.ai/services.json": {
    publishers: [{ netuid: 118, hotkey: ALICE_SR }],
    services: [{ type: "openapi", endpoint: "https://router.heyditto.ai/v1/gamma/openapi.json" }],
    payments: [{ type: "gamma", signature: "btauth/1", balance }],
  },
  "https://router.heyditto.ai/v1/gamma/openapi.json": { servers: [{ url: apiBase }], paths: {} },
  [`${apiBase}/v1/models`]: { data: [{ id: "m" }] },
});

test("heyditto subdomains pass discovery and are signed for", async (t) => {
  stubFetch(t, heydittoDocs("https://router.heyditto.ai"));
  const d = await discover({ servicesUrl: "https://api.heyditto.ai/services.json" }, {});
  assert.equal(d.apiBase, "https://router.heyditto.ai");
  assert.equal(d.allowUntrustedOrigin, false);
  const bob = await loadHotkey({ hotkeyUri: "//Bob" }, true);
  let signs = 0;
  const signer = { ...bob.signer, sign: (m) => { signs++; return bob.signer.sign(m); } };
  const calls = stubFetch(t, heydittoDocs("https://router.heyditto.ai"));
  const res = await signedFetch({ discovery: d, signer, hotkeyName: "x" }, "GET", new URL("https://router.heyditto.ai/v1/models"));
  assert.equal(res.status, 200);
  assert.equal(signs, 1);
  assert.equal(calls[0].headers["X-Bittensor-Receiver"], ALICE_SR);
});

test("a foreign API base or balance URL is refused in discovery, before any signature", async (t) => {
  for (const [api, balance, what] of [
    ["https://router.evil.example", undefined, /API base/],
    ["https://heyditto.ai.evil.example", undefined, /API base/],
    ["https://router.heyditto.ai", "https://balance.evil.example/b", /balance URL/],
  ]) {
    stubFetch(t, heydittoDocs(api, balance));
    await assert.rejects(discover({ servicesUrl: "https://api.heyditto.ai/services.json" }, {}), (e) => e instanceof UntrustedOriginError && what.test(e.message));
  }
  // The signing point checks too: no signature is computed for a foreign URL.
  stubFetch(t, heydittoDocs("https://router.heyditto.ai"));
  const d = await discover({ servicesUrl: "https://api.heyditto.ai/services.json" }, {});
  const bob = await loadHotkey({ hotkeyUri: "//Bob" }, true);
  let signs = 0;
  const signer = { ...bob.signer, sign: (m) => { signs++; return bob.signer.sign(m); } };
  const calls = stubFetch(t, {});
  await assert.rejects(signedFetch({ discovery: d, signer, hotkeyName: "x" }, "POST", new URL("https://router.evil.example/v1/mcp/ditto"), {}), UntrustedOriginError);
  assert.equal(signs, 0);
  assert.equal(calls.length, 0);
});

test("the CLI refuses a foreign API base unless --allow-untrusted-origin, which warns with the host", async (t) => {
  const m = await mockRouter(t);
  const strict = { DITTO_GAMMA_ALLOW_UNTRUSTED_ORIGIN: "" };
  for (const args of [["chat", "hi", "--hotkey-uri", "//Bob"], ["models", "--hotkey-uri", "//Bob"], ["balance", "--hotkey", BOB_SR], ["memories", "search", "q", "--hotkey-uri", "//Bob"]]) {
    const r = await run(["gamma", ...args, "--services", m.services], strict);
    assert.equal(r.status, 1, `${args[0]}: ${r.stderr}`);
    assert.match(r.stderr, /refusing to use the (API base|balance URL)/);
    assert.match(r.stderr, /--allow-untrusted-origin/);
  }
  assert.equal(m.requests.some((q) => q.headers["x-bittensor-signature"] || q.url.startsWith("/v1/") || q.url.startsWith("/balance")), false);
  const host = new URL(m.base).host;
  const allowed = await run(["gamma", "chat", "hi", "--hotkey-uri", "//Bob", "--services", m.services, "--allow-untrusted-origin", "--no-stream"], strict);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout, "echo(test/default): hi\n");
  assert.match(allowed.stderr, new RegExp(`warning: --allow-untrusted-origin: using ${host.replace(/[.]/g, "\\.")}`));
  const viaEnv = await run(["gamma", "models", "--hotkey-uri", "//Bob", "--services", m.services], { DITTO_GAMMA_ALLOW_UNTRUSTED_ORIGIN: "1" });
  assert.equal(viaEnv.status, 0, viaEnv.stderr);
  assert.match(viaEnv.stderr, /warning: --allow-untrusted-origin/);
});

// ---------------------------------------------------------------------------
// Review round 1 (ditto-cli#173).

test("MCP lifecycle: initialized notification first, and an assigned Mcp-Session-Id is carried", async (t) => {
  const m = await mockRouter(t, { mcpSessionId: "sess-123" });
  const r = await run(["gamma", "memories", "search", "trips", "--hotkey-uri", "//Bob", "--services", m.services]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "memories for trips\n");
  const mcp = m.requests.filter((q) => q.url === "/v1/mcp/ditto");
  assert.equal(mcp.length, 4);
  assert.equal(mcp[0].headers["mcp-session-id"], undefined);
  for (const q of mcp.slice(1)) {
    assert.equal(q.headers["mcp-session-id"], "sess-123");
    assert.ok(q.headers["x-bittensor-signature"], "every MCP message is signed");
  }
});

test("read-only loading refuses a hashed key instead of calling it sr25519", async () => {
  const root = tmpdir();
  writeWallet(root, "w", "hashed", { ss58Address: ALICE_SR, cryptoType: 2 });
  await assert.rejects(loadHotkey({ walletPath: root, wallet: "w", hotkey: "hashed" }, false, {}), /unsupported key type/);
  writeWallet(root, "w", "ed", { ss58Address: ALICE_ED, cryptoType: 0 });
  assert.equal((await loadHotkey({ walletPath: root, wallet: "w", hotkey: "ed" }, false, {})).scheme, "ed25519");
});

test("an SS58 --hotkey with a secret source is refused rather than silently ignored", async () => {
  const root = tmpdir();
  const file = writeWallet(root, "w", "k", { secretPhrase: DEV_PHRASE });
  for (const needSigner of [true, false]) {
    await assert.rejects(loadHotkey({ hotkey: BOB_SR, hotkeyUri: "//Alice" }, needSigner, {}), /cannot be combined/);
    await assert.rejects(loadHotkey({ hotkey: BOB_SR, hotkeyFile: file }, needSigner, {}), /cannot be combined/);
  }
});

test("wallet and hotkey names come from the injected env, never process.env", async () => {
  await cryptoWaitReady();
  const root = tmpdir();
  const addr = new Keyring({ type: "sr25519" }).addFromUri(DEV_PHRASE).address;
  writeWallet(root, "default", "default", { secretPhrase: DEV_PHRASE });
  writeWallet(root, "w", "seed", { secretSeed: u8aToHex(mnemonicToMiniSecret(DEV_PHRASE)) });
  const saved = { name: process.env.BT_WALLET_NAME, hotkey: process.env.BT_WALLET_HOTKEY, path: process.env.BT_WALLET_PATH };
  process.env.BT_WALLET_NAME = "elsewhere"; process.env.BT_WALLET_HOTKEY = "elsewhere"; process.env.BT_WALLET_PATH = "/nonexistent";
  try {
    const isolated = await loadHotkey({ walletPath: root }, true, {});
    assert.deepEqual(isolated.btcliName, { wallet: "default", hotkey: "default" });
    assert.equal(isolated.address, addr);
    const viaEnv = await loadHotkey({}, true, { BT_WALLET_PATH: root, BT_WALLET_NAME: "w", BT_WALLET_HOTKEY: "seed" });
    assert.deepEqual(viaEnv.btcliName, { wallet: "w", hotkey: "seed" });
  } finally {
    for (const [k, v] of [["BT_WALLET_NAME", saved.name], ["BT_WALLET_HOTKEY", saved.hotkey], ["BT_WALLET_PATH", saved.path]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test("wallet and hotkey names reject every path separator on every OS", async () => {
  for (const bad of ["x\\..\\..\\secret", "a/b", "..", ".hidden", "C:evil", "a\0b", ""]) assert.equal(isSafeKeyName(bad), false, JSON.stringify(bad));
  for (const ok of ["default", "ditto_pay", "my-hotkey.2"]) assert.equal(isSafeKeyName(ok), true, ok);
  const root = tmpdir();
  await assert.rejects(loadHotkey({ walletPath: root, hotkey: "x\\..\\..\\secret" }, true, {}), /not paths/);
  await assert.rejects(loadHotkey({ walletPath: root, wallet: "w\\..\\.." }, false, {}), /not paths/);
});

test("an undecodable configured receiver is a non-match, not a raw error", async () => {
  const bob = await loadHotkey({ hotkeyUri: "//Bob" }, true);
  const headers = lower(signRequest(bob.signer, { method: "GET", url: "http://api.test/v1/models", receiver: ALICE_SR }));
  const base = { headers, method: "GET", target: "/v1/models", body: "" };
  assert.equal(verifyRequest({ ...base, receivers: ["not-an-address", ALICE_SR], seen: new Set() }).hotkey, BOB_SR);
  assert.throws(() => verifyRequest({ ...base, receivers: ["not-an-address"], seen: new Set() }), (e) => e instanceof BtauthRefusal && e.kind === "wrong_receiver");
});

// In-process streaming against a server that misbehaves on purpose.
async function streamServer(t, behave) {
  const closed = [];
  const timers = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.on("close", () => closed.push(Date.now()));
      res.writeHead(200, { "content-type": "text/event-stream" });
      behave(res, (fn, ms) => { const id = setInterval(fn, ms); timers.push(id); return id; });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { timers.forEach(clearInterval); server.closeAllConnections(); server.close(); });
  const bob = await loadHotkey({ hotkeyUri: "//Bob" }, true);
  const client = {
    signer: bob.signer, hotkeyName: "x",
    discovery: { servicesUrl: "", netuid: 118, publishers: [ALICE_SR], receiver: ALICE_SR, openapiUrl: "", apiBase: `http://127.0.0.1:${server.address().port}`, balanceUrl: "", paths: [], allowUntrustedOrigin: true },
  };
  return { client, closed };
}

const delta = (text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;
const waitFor = async (cond, ms = 3000) => { const end = Date.now() + ms; while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20)); return cond(); };

test("the SSE body is cancelled when the stream stops early on [DONE] or an error", async (t) => {
  const done = await streamServer(t, (res) => { res.write(delta("hi")); res.write("data: [DONE]\n\n"); /* never ends */ });
  const r = await chat(done.client, { model: "m", prompt: "p", session: "s", stream: true, limits: { totalMs: 10_000, idleMs: 10_000 } });
  assert.equal(r.text, "hi");
  assert.equal(await waitFor(() => done.closed.length > 0), true, "the open response was cancelled after [DONE]");
  const failed = await streamServer(t, (res) => { res.write(`data: ${JSON.stringify({ error: { code: "upstream_error", message: "boom" } })}\n\n`); });
  await assert.rejects(chat(failed.client, { model: "m", prompt: "p", session: "s", stream: true, limits: { totalMs: 10_000, idleMs: 10_000 } }), /upstream_error/);
  assert.equal(await waitFor(() => failed.closed.length > 0), true, "the open response was cancelled after an error event");
});

test("streamed answers are bounded by an idle timeout and an overall timeout", async (t) => {
  const stalled = await streamServer(t, (res) => { res.write(delta("partial")); /* then silence */ });
  const started = Date.now();
  await assert.rejects(chat(stalled.client, { model: "m", prompt: "p", session: "s", stream: true, limits: { totalMs: 10_000, idleMs: 300 } }),
    (e) => e instanceof StreamTimeoutError && /sent nothing for 0.3s/.test(e.message));
  assert.ok(Date.now() - started < 3000);
  assert.equal(await waitFor(() => stalled.closed.length > 0), true);
  const trickle = await streamServer(t, (res, every) => { every(() => res.write(delta(".")), 50); });
  await assert.rejects(chat(trickle.client, { model: "m", prompt: "p", session: "s", stream: true, limits: { totalMs: 500, idleMs: 5_000 } }),
    (e) => e instanceof StreamTimeoutError && /longer than 0.5s/.test(e.message));
  assert.equal(await waitFor(() => trickle.closed.length > 0), true);
  const bad = await run(["gamma", "chat", "hi", "--hotkey-uri", "//Bob", "--idle-timeout", "0"]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--idle-timeout \(seconds\) must be a positive number/);
});

test("sseData itself cancels the body when its consumer stops early", async (t) => {
  const open = await streamServer(t, (res) => { res.write(delta("a")); res.write(delta("b")); /* never ends */ });
  const res = await fetch(`${open.client.discovery.apiBase}/x`, { method: "POST" });
  for await (const data of sseData(res)) { assert.match(data, /"a"/); break; }
  assert.equal(await waitFor(() => open.closed.length > 0), true, "breaking out of sseData cancelled the response");
});

// Review round 2: timer limits.

test("stream limits are whole milliseconds within Node's timer range", () => {
  assert.equal(MAX_TIMER_MS, 2147483647);
  assert.equal(parseTimerLimit("2147483.647", 1000, "--stream-timeout"), MAX_TIMER_MS);
  assert.equal(parseTimerLimit("0.001", 1000, "--idle-timeout"), 1);
  assert.equal(parseTimerLimit("1.5", 1000, "--idle-timeout"), 1500);
  assert.throws(() => parseTimerLimit("0.0005", 1000, "--idle-timeout"), /below 1 ms \(at least 0.001 seconds\)/);
  assert.throws(() => parseTimerLimit("2147483.648", 1000, "--stream-timeout"), /exceeds the timer maximum of 2147483647 ms/);
  for (const bad of ["0", "-1", "abc", "", "Infinity"]) assert.throws(() => parseTimerLimit(bad, 1000, "--x"), /must be a positive number/, bad);
  // The env vars get the same checks.
  assert.deepEqual(streamLimits({ DITTO_GAMMA_STREAM_TIMEOUT_MS: "2147483647", DITTO_GAMMA_STREAM_IDLE_MS: "1" }), { totalMs: MAX_TIMER_MS, idleMs: 1 });
  assert.throws(() => streamLimits({ DITTO_GAMMA_STREAM_TIMEOUT_MS: "2147483648" }), /DITTO_GAMMA_STREAM_TIMEOUT_MS exceeds the timer maximum/);
  assert.throws(() => streamLimits({ DITTO_GAMMA_STREAM_IDLE_MS: "0.5" }), /DITTO_GAMMA_STREAM_IDLE_MS is below 1 ms/);
  assert.deepEqual(streamLimits({}), { totalMs: 900000, idleMs: 120000 });
});

test("chat refuses out-of-range limits on the streaming path before any request", async () => {
  const bob = await loadHotkey({ hotkeyUri: "//Bob" }, true);
  const client = { signer: bob.signer, hotkeyName: "x", discovery: { receiver: ALICE_SR, apiBase: "http://127.0.0.1:9", allowUntrustedOrigin: true } };
  await assert.rejects(chat(client, { model: "m", prompt: "p", session: "s", stream: true, limits: { totalMs: MAX_TIMER_MS + 1, idleMs: 1000 } }), /stream timeout must be between 1 ms and 2147483647 ms/);
  await assert.rejects(chat(client, { model: "m", prompt: "p", session: "s", stream: true, limits: { totalMs: 1000, idleMs: 0 } }), /idle timeout must be between/);
});

test("invalid streaming settings never break a non-streaming chat, and fail a streaming one before sending", async (t) => {
  const m = await mockRouter(t);
  const badEnv = { DITTO_GAMMA_STREAM_TIMEOUT_MS: "not-a-number", DITTO_GAMMA_STREAM_IDLE_MS: "99999999999" };
  const plain = await run(["gamma", "chat", "hi", "--no-stream", "--idle-timeout", "0.0001", "--stream-timeout", "99999999", "--hotkey-uri", "//Bob", "--services", m.services], badEnv);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, "echo(test/default): hi\n");
  const asJson = await run(["gamma", "chat", "hi", "--output", "json", "--hotkey-uri", "//Bob", "--services", m.services], badEnv);
  assert.equal(asJson.status, 0, asJson.stderr);
  const before = m.requests.filter((q) => q.url === "/v1/chat/completions").length;
  for (const [args, env, message] of [
    [["--stream-timeout", "2147484"], {}, /--stream-timeout \(seconds\) exceeds the timer maximum/],
    [["--idle-timeout", "0.0001"], {}, /--idle-timeout \(seconds\) is below 1 ms/],
    [[], badEnv, /DITTO_GAMMA_STREAM_TIMEOUT_MS must be a positive number/],
  ]) {
    const r = await run(["gamma", "chat", "hi", ...args, "--hotkey-uri", "//Bob", "--services", m.services], env);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, message);
  }
  assert.equal(m.requests.filter((q) => q.url === "/v1/chat/completions").length, before, "no streaming chat was sent");
});
