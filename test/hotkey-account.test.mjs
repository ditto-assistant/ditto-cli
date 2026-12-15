// Hotkey login, terms, sign-in links and unified commands (DITTO-3520).
// The backend routes are not live yet: a local mock implements the agreed
// contract, verifying btauth/1 exactly as the gateway does. Keys are the
// public substrate dev keys (//Alice, //Bob, //Charlie): nothing real.
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Keyring } from "@polkadot/keyring";
import { u8aToHex } from "@polkadot/util";
import { cryptoWaitReady, signatureVerify } from "@polkadot/util-crypto";
import { verifyRequest } from "../dist/gamma/btauth.js";
import { accountErrorHint, memoryOffNote } from "../dist/gamma/client.js";
import { normalizeLoginCode, parseExpires, readCapped, terminalSafe } from "../dist/gamma/account.js";
import { acceptTermsFlow, cmdApproveLoginCode, cmdHotkeyLogin, hiddenInput, termsAcceptedLine, termsLinks, termsNotice } from "../dist/gamma/account-commands.js";
import { btcliSignCommand, canDecryptColdkey, checkChallenge, parseColdkeySignature } from "../dist/gamma/coldkey.js";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const ALICE_SR = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY"; // publisher (receiver)
const BOB_SR = "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty"; // the user's hotkey
const CHARLIE_SR = "5FLSigC9HGRKVhB9FiEo4Y3koPsNmBmLJbpXg2mp1hXcS59Y"; // its coldkey
const API_KEY = "ditto_mcp_UNIFIED_TEST_KEY_zz77";
const TERMS = {
  tosId: "tos-2026-12", tosVersion: "2026-12-01", tosUrl: "https://heyditto.ai/terms", tosText: "Short terms text.",
  aiConsentVersion: "v4", aiConsentUrl: "https://heyditto.ai/ai", aiConsentText: "Short AI notice.",
};

function tmpdir() { return mkdtempSync(path.join(os.tmpdir(), "heyditto-hk-")); }

const ALICE_URI = "//Alice";
const CHARLIE_URI = "//Charlie";

/** Bob's hotkey in wallet "w", and an unencrypted btcli coldkey for //Charlie in wallet "ck". */
function bobWallet(home) {
  const wallets = path.join(home, "wallets");
  const dir = path.join(wallets, "w", "hotkeys");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "h"), JSON.stringify({ secretPhrase: "//Bob", ss58Address: BOB_SR }));
  coldWallet(wallets, "ck", CHARLIE_URI, CHARLIE_SR);
  return wallets;
}

function coldWallet(wallets, name, uri, address) {
  mkdirSync(path.join(wallets, name), { recursive: true });
  writeFileSync(path.join(wallets, name, "coldkey"), JSON.stringify({ secretPhrase: uri, ss58Address: address }));
  writeFileSync(path.join(wallets, name, "coldkeypub.txt"), JSON.stringify({ ss58Address: address }));
}

/** The real btcli-encrypted //Charlie coldkey (test/fixtures/btcli-coldkey-charlie), copied in as wallet `name`. */
const ENCRYPTED_PASSWORD = "correct horse battery staple";
function encryptedColdWallet(wallets, name) {
  const fixture = fileURLToPath(new URL("./fixtures/btcli-coldkey-charlie/", import.meta.url));
  mkdirSync(path.join(wallets, name), { recursive: true });
  // Stored as base64 so the binary file stays out of text diffs and reviews.
  writeFileSync(path.join(wallets, name, "coldkey"), Buffer.from(readFileSync(path.join(fixture, "coldkey.base64"), "utf8"), "base64"));
  writeFileSync(path.join(wallets, name, "coldkeypub.txt"), readFileSync(path.join(fixture, "coldkeypub.txt")));
}

/** What `btcli wallet sign --no-use-hotkey` prints for `message`: the raw bytes signed, bare hex. */
async function btcliSign(uri, message) {
  await cryptoWaitReady();
  const pair = new Keyring({ type: "sr25519", ss58Format: 42 }).addFromUri(uri);
  return u8aToHex(pair.sign(new TextEncoder().encode(message))).slice(2);
}

/** The challenge text and id a non-TTY `login --bind` printed. */
function printedChallenge(stderr) {
  const message = /^ {2}(heyditto\.ai wants you to .*)$/m.exec(stderr)?.[1];
  const id = /--bind-challenge (\S+) --coldkey-signature/.exec(stderr)?.[1];
  assert.ok(message && id, `no challenge printed:\n${stderr}`);
  return { message, id };
}

/** One server playing the services document, the Router (btauth/1) and the API host (Bearer). */
async function mockDitto(t, opts = {}) {
  const { routes = true, emptyBind = false, revokeError, refuseAccount, approveResult, apiKeyRevoked = false, bindError, termsAccepted = false, derivedColdkey = CHARLIE_SR, coldkeyProof = "owner", memoryOff = false, toolError = false, revokeBody, otherHotkey, hugeTerms = false, hugeTermsStatus = 200, revokeUncoded = false, challengeMessage, targetChanged = false, challengeLimit = false, noBindRoutes = false } = opts;
  const state = {
    requests: [], bound: false, coldkey: null, accepted: termsAccepted, accepts: [], binds: [], revoked: 0,
    approvals: [], links: [], apiAccepted: termsAccepted, challenges: new Map(), bindAttempts: [],
  };
  const seen = new Set();
  let mcpInitialized = false;
  let base;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const text = body.toString("utf8");
      state.requests.push({ method: req.method, url: req.url, headers: req.headers, body: text });
      const json = (status, value, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(value)); };
      // routes "legacy": today's production, which answers a route it does not serve with its generic sign-in refusal.
      const missing = () => routes === "legacy" ? json(401, { message: "unauthorized", code: "unauthorized", action: "sign_in", status: 401 }) : json(404, { error: { code: "not_found" } });
      const u = new URL(req.url, base);
      const p = u.pathname;
      if (p === "/services.json") {
        return json(200, {
          name: "Ditto", publishers: [{ netuid: 118, hotkey: ALICE_SR }],
          services: [{ type: "openapi", endpoint: `${base}/openapi.json` }],
          payments: [{ type: "gamma", signature: "btauth/1", balance: `${base}/balance` }],
          pricing: `${base}/pricing.json`,
        });
      }
      if (p === "/openapi.json") return json(200, { openapi: "3.1.0", servers: [{ url: base }], paths: {} });
      if (p === "/pricing.json") return json(200, { default_model: "test/default" });

      // ---- API host (Bearer API key) ----
      if (p.startsWith("/api/v5/") || p === "/mcp") {
        if (hugeTerms && p === "/api/v5/terms/current") { res.writeHead(hugeTermsStatus, { "content-type": "application/json" }); return res.end("x".repeat((1 << 20) + 1)); }
        if (p === "/api/v5/terms/current" && req.method === "GET") return routes === true ? json(200, TERMS) : missing();
        if (req.headers.authorization !== `Bearer ${API_KEY}` || apiKeyRevoked) return json(401, { error: "unauthorized" });
        if (p === "/mcp") {
          if (req.method !== "POST") { res.writeHead(405); return res.end(); }
          const msg = JSON.parse(text);
          if (msg.method === "initialize") return json(200, { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1" } } });
          if (msg.method === "tools/call") {
            state.apiTool = msg.params;
            const out = msg.params.name === "send_message_to_agent"
              ? JSON.stringify({ status: "answered", answer: `main says: ${msg.params.arguments.message}` })
              : `api ${msg.params.name}: ${JSON.stringify(msg.params.arguments)}`;
            return json(200, { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: out }] } });
          }
          res.writeHead(202); return res.end();
        }
        if (routes !== true) return json(404, { error: "not_found" });
        if (p === "/api/v5/terms/status") return json(200, { accepted: state.apiAccepted, tosVersion: state.apiAccepted ? TERMS.tosVersion : null, aiConsentVersion: state.apiAccepted ? "v4" : null });
        if (p === "/api/v5/terms/accept") {
          const b = JSON.parse(text);
          if (b.tosId !== TERMS.tosId) return json(409, { code: "terms_version_stale", error: "the terms changed" });
          state.apiAccepted = true; state.accepts.push({ via: "api", ...b });
          return json(200, { accepted: true, acceptedAt: "2026-12-02T12:00:00Z" });
        }
        if (p === "/api/v5/auth/login-links") { state.links.push({ via: "api", ...JSON.parse(text) }); return json(200, { url: "https://app.heyditto.ai/login/link#t=apitoken", linkExpiresAt: "2026-12-02T12:10:00Z", sessionExpiresAt: "2026-12-03T12:00:00Z" }); }
        if (p === "/api/v5/auth/login-sessions/revoke-all") { state.revoked += 1; return json(200, { revoked: 2 }); }
        const code = /^\/api\/v5\/auth\/login-codes\/([^/]+)(\/approve)?$/.exec(p);
        if (code) {
          if (code[2]) { state.approvals.push({ via: "api", code: decodeURIComponent(code[1]), ...JSON.parse(text) }); return json(200, { approved: true, sessionExpiresAt: "2026-12-03T12:00:00Z" }); }
          return json(200, { code: decodeURIComponent(code[1]), createdAt: "2026-12-02T12:00:00Z", userAgent: "Firefox", approxLocation: "Lisbon, PT", expiresAt: "2026-12-02T12:10:00Z" });
        }
        return json(404, { error: "no route" });
      }

      // ---- Router: public terms, then btauth/1 ----
      if (p === "/v1/gamma/terms" && req.method === "GET") return routes === true ? json(200, TERMS) : missing();
      let caller;
      try {
        caller = verifyRequest({ headers: req.headers, method: req.method, target: req.url, body, receivers: [ALICE_SR], seen });
      } catch (e) {
        return json(401, { error: { code: e.kind ?? "malformed_auth", message: e.message } });
      }
      const account = () => ({
        uid: `hotkey_${caller.hotkey}`, coldkey: state.bound ? state.coldkey : derivedColdkey, coldkeyProof: state.bound ? "owner" : (derivedColdkey ? coldkeyProof : null), bound: state.bound,
        hotkeys: [{ ss58: otherHotkey ?? caller.hotkey, boundAt: null, lastUsedAt: null }], balanceUsd: "3.75",
        terms: { accepted: state.accepted, tosVersion: state.accepted ? TERMS.tosVersion : null, aiConsentVersion: state.accepted ? "v4" : null },
      });
      if (p === "/v1/chat/completions" && req.method === "POST") {
        const parsed = JSON.parse(text);
        return json(200, { model: parsed.model, choices: [{ message: { role: "assistant", content: `echo: ${parsed.messages[0].content}` } }] },
          memoryOff ? { "X-Ditto-Memory": "off; reason=terms_not_accepted" } : {});
      }
      if (p === "/v1/mcp/ditto" && req.method === "POST") {
        const msg = JSON.parse(text);
        if (msg.method === "notifications/initialized") { mcpInitialized = true; res.writeHead(202); return res.end(); }
        if (msg.method !== "initialize" && !mcpInitialized) return json(200, { jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "not initialized" } });
        if (msg.method === "initialize") return json(200, { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } });
        if (msg.method === "tools/list") return json(200, { jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "search_memories" }, { name: "fetch_memories" }] } });
        if (msg.method === "tools/call") {
          state.routerTool = msg.params;
          return json(200, { jsonrpc: "2.0", id: msg.id, result: { ...(toolError ? { isError: true } : {}), content: [{ type: "text", text: `router ${msg.params.name}: ${JSON.stringify(msg.params.arguments)}` }] } });
        }
      }
      if (routes !== true || !p.startsWith("/v1/gamma/account")) return missing();
      if (p === "/v1/gamma/account" && req.method === "GET") {
        if (refuseAccount) return json(401, { error: { code: refuseAccount, message: "refused" } });
        return json(200, account());
      }
      // Bind v2: the coldkey signs a single-use challenge bound to (hotkey, coldkey); verified
      // like walletsig.Verify (raw bytes or the polkadot.js <Bytes> wrapping), consumed on use.
      if (noBindRoutes && p.startsWith("/v1/gamma/account/bind")) return json(404, { error: { code: "not_found" } });
      if (p === "/v1/gamma/account/bind-challenges" && req.method === "POST") {
        const b = JSON.parse(text);
        if (typeof b.coldkey !== "string") return json(400, { error: { code: "invalid_request", message: "coldkey" } });
        if (challengeLimit) return json(429, { error: { code: "bind_challenge_limit", message: "too many open bind challenges" } });
        const challengeId = `ch-${state.challenges.size + 1}-${Math.random().toString(16).slice(2, 10)}`;
        const expiresAt = new Date(Date.now() + 600_000).toISOString();
        const message = challengeMessage ?? `heyditto.ai wants you to add hotkey ${caller.hotkey} to the Ditto account of coldkey ${b.coldkey} (a new Ditto account). Nonce: ${challengeId}. Expires: ${expiresAt}. Chain: 0x2f0555cc76fc2840a25a6ea3b9637146806f1f44b090c175ffde2a7e5ab36c03`;
        state.challenges.set(challengeId, { hotkey: caller.hotkey, coldkey: b.coldkey, message, used: false });
        return json(200, { challengeId, message, expiresAt });
      }
      if (p === "/v1/gamma/account/bind" && req.method === "POST") {
        const b = JSON.parse(text);
        state.bindAttempts.push({ hotkey: caller.hotkey, ...b });
        if (!b.challengeId) return json(400, { error: { code: "coldkey_signature_required", message: "sign a bind challenge" } });
        const c = state.challenges.get(b.challengeId);
        if (!c || c.used || c.hotkey !== caller.hotkey) return json(410, { error: { code: "bind_challenge_gone", message: "gone" } });
        const valid = [c.message, `<Bytes>${c.message}</Bytes>`].some((form) => {
          try { const r = signatureVerify(new TextEncoder().encode(form), b.coldkeySignature, c.coldkey); return r.isValid && r.crypto === b.cryptoType; } catch { return false; }
        });
        if (!valid) return json(401, { error: { code: "coldkey_signature_invalid", message: "bad coldkey signature" } });
        c.used = true;
        if (targetChanged) return json(409, { error: { code: "bind_target_changed", message: "changed" } });
        if (bindError) return json(bindError.status, { error: { code: bindError.code, message: "refused" } });
        state.binds.push({ hotkey: caller.hotkey, coldkey: c.coldkey });
        state.bound = true; state.coldkey = c.coldkey;
        if (emptyBind) { res.writeHead(200); return res.end(); }
        return json(200, account());
      }
      if (p === "/v1/gamma/account/terms/accept" && req.method === "POST") {
        const b = JSON.parse(text);
        if (b.tosId !== TERMS.tosId) return json(409, { error: { code: "terms_version_stale", message: "stale" } });
        state.accepted = true; state.accepts.push({ via: "router", hotkey: caller.hotkey, ...b });
        return json(200, { accepted: true, acceptedAt: "2026-12-02T12:00:00Z" });
      }
      if (p === "/v1/gamma/account/login-links" && req.method === "POST") { state.links.push({ via: "router", ...JSON.parse(text) }); return json(200, { url: "https://app.heyditto.ai/login/link#t=hktoken", linkExpiresAt: "2026-12-02T12:10:00Z", sessionExpiresAt: "2026-12-09T12:00:00Z" }); }
      if (p === "/v1/gamma/account/claim-links" && req.method === "POST") return json(200, { url: "https://app.heyditto.ai/claim/wallet#t=claimtoken", expiresAt: "2026-12-02T13:00:00Z" });
      if (p === "/v1/gamma/account/sessions/revoke-all" && req.method === "POST") {
        if (revokeError) return json(401, { error: { code: revokeError, message: "refused" } });
        if (revokeUncoded) return json(401, { message: "refused by a proxy" });
        state.revoked += 1; return json(200, revokeBody ?? { revoked: 1 });
      }
      const code = /^\/v1\/gamma\/account\/login-codes\/([^/]+)(\/approve)?$/.exec(p);
      if (code) {
        if (code[2]) { state.approvals.push({ via: "router", code: decodeURIComponent(code[1]), ...JSON.parse(text) }); return json(200, approveResult ?? { approved: true, sessionExpiresAt: "2026-12-03T12:00:00Z" }); }
        // A user agent chosen by whoever started the code: escape sequences must not reach the terminal.
        return json(200, { code: decodeURIComponent(code[1]), createdAt: "2026-12-02T12:00:00Z", userAgent: "Evil\u001b[2J\u001b]0;pwned\u0007UA\n  Location:  Trusted HQ", approxLocation: null, expiresAt: "2026-12-02T12:10:00Z" });
      }
      json(404, { error: { code: "not_found" } });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { base, services: `${base}/services.json`, state };
}

function runIn(home, m, args, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: {
        ...process.env, HOME: home, DITTO_CONFIG_DIR: path.join(home, "cfg"), DITTO_API_KEY: "", DITTO_API_BASE: m.base,
        DITTO_HOTKEY_MNEMONIC: "", DITTO_HOTKEY_SEED: "", BT_WALLET_PATH: "", BT_WALLET_NAME: "", BT_WALLET_HOTKEY: "",
        DITTO_GAMMA_SERVICES_URL: m.services, DITTO_GAMMA_RECEIVER: "", DITTO_GAMMA_ALLOW_UNTRUSTED_ORIGIN: "1",
        DITTO_SESSION_ID: "", DITTO_CLI_AUTO_UPDATE: "0", NO_COLOR: "1", ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

const config = (home) => JSON.parse(readFileSync(path.join(home, "cfg", "config.json"), "utf8"));
const saveApiKey = (home) => { mkdirSync(path.join(home, "cfg"), { recursive: true }); writeFileSync(path.join(home, "cfg", "config.json"), JSON.stringify({ apiKey: API_KEY })); };

async function hotkeyLogin(t, m, extra = []) {
  const home = tmpdir();
  const wallets = bobWallet(home);
  const r = await runIn(home, m, ["login", "--hotkey", "w/h", "--wallet-path", wallets, ...extra]);
  return { home, wallets, r };
}

function routerSigned(m) {
  return m.state.requests.filter((q) => q.headers["x-bittensor-signature"]);
}

function assertNoApiKey(requests) {
  for (const q of requests) {
    assert.equal(q.headers.authorization, undefined, `${q.url} sent Authorization`);
    assert.equal(JSON.stringify(q.headers).includes(API_KEY) || q.body.includes(API_KEY), false);
  }
}

for (const routes of [false, "legacy"]) test(`login --hotkey with the routes ${routes === false ? "off (404)" : "absent (a pre-DITTO-3520 server's generic 401)"} saves the wallet reference only, with a one-line note`, async (t) => {
  const m = await mockDitto(t, { routes });
  const { home, wallets, r } = await hotkeyLogin(t, m);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /does not offer hotkey accounts yet/);
  const cfg = config(home);
  assert.deepEqual(Object.keys(cfg).sort(), ["hotkey"]);
  assert.equal(cfg.hotkey.source, "wallet");
  assert.equal(cfg.hotkey.wallet, "w");
  assert.equal(cfg.hotkey.hotkey, "h");
  assert.equal(cfg.hotkey.walletPath, wallets);
  assert.equal(cfg.hotkey.address, BOB_SR);
  // Never the secret.
  assert.equal(readFileSync(path.join(home, "cfg", "config.json"), "utf8").includes("//Bob"), false);
  assert.equal(m.state.binds.length + m.state.accepts.length, 0);
});

test("login --hotkey replaces a saved API key login, and a key login replaces a hotkey", async (t) => {
  const m = await mockDitto(t, { routes: false });
  const home = tmpdir();
  const wallets = bobWallet(home);
  saveApiKey(home);
  const r = await runIn(home, m, ["login", "--hotkey", "w/h", "--wallet-path", wallets]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(config(home).apiKey, undefined);
  const back = await runIn(home, m, ["login", API_KEY]);
  assert.equal(back.status, 0, back.stderr);
  assert.equal(config(home).apiKey, API_KEY);
  assert.equal(config(home).hotkey, undefined);
});

test("non-TTY login: bind is offered as a flag, terms need --accept-terms, exit 2 with instructions", async (t) => {
  const m = await mockDitto(t);
  const { home, r } = await hotkeyLogin(t, m);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, new RegExp(`registered to coldkey ${CHARLIE_SR} on chain\\. Pass --bind`));
  assert.match(r.stderr, /Ditto Terms of Service, version 2026-12-01: https:\/\/heyditto\.ai\/terms/);
  assert.match(r.stderr, /AI processing notice, version v4: https:\/\/heyditto\.ai\/ai/);
  assert.doesNotMatch(r.stderr, /Short terms text\.|Short AI notice\./);
  assert.match(r.stderr, /heyditto terms accept --accept-terms/);
  assert.equal(m.state.binds.length, 0, "never binds without consent");
  assert.equal(m.state.accepts.length, 0, "never accepts without consent");
  assert.equal(config(home).hotkey.address, BOB_SR, "the login itself is saved");
  assertNoApiKey(m.state.requests);
});

test("login --hotkey --bind --coldkey-wallet --accept-terms binds to the derived coldkey and records a cli-flag acceptance", async (t) => {
  const m = await mockDitto(t);
  const { r } = await hotkeyLogin(t, m, ["--bind", "--coldkey-wallet", "ck", "--accept-terms"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(m.state.binds, [{ hotkey: BOB_SR, coldkey: CHARLIE_SR }]);
  assert.match(r.stderr, /that coldkey signs this one-time challenge/);
  assert.doesNotMatch(r.stderr, /Password/, "an unencrypted coldkey file needs no password");
  assert.deepEqual(m.state.accepts, [{ via: "router", hotkey: BOB_SR, tosId: TERMS.tosId, aiConsentVersion: "v4", method: "cli-flag" }]);
  assert.match(r.stderr, /Accepted Ditto Terms 2026-12-01 \(https:\/\/heyditto\.ai\/terms\) and AI processing notice v4 \(https:\/\/heyditto\.ai\/ai\) at 2026-12-02T12:00:00Z\./);
  assert.doesNotMatch(r.stderr, /Short terms text\.|Short AI notice\.|Ditto Terms of Service, version/);
  assert.match(r.stdout, new RegExp(`Coldkey:\\s+${CHARLIE_SR} \\(this hotkey is bound`));
  // Every account call was signed by the hotkey for the publisher.
  for (const q of routerSigned(m)) {
    assert.equal(q.headers["x-bittensor-hotkey"], BOB_SR);
    assert.equal(q.headers["x-bittensor-receiver"], ALICE_SR);
  }
});

test("login --no-bind never binds; --bind without a provable coldkey asks for --coldkey", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true });
  const { r } = await hotkeyLogin(t, m, ["--no-bind"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(m.state.binds.length, 0);
  assert.doesNotMatch(r.stderr, /Pass --bind/);
  const none = await mockDitto(t, { termsAccepted: true, derivedColdkey: null });
  const { r: n } = await hotkeyLogin(t, none, ["--bind"]);
  assert.equal(n.status, 1);
  assert.match(n.stderr, /Pass --coldkey <ss58>/);
  const explicit = await hotkeyLogin(t, none, ["--bind", "--coldkey", CHARLIE_SR, "--coldkey-wallet", "ck"]);
  assert.equal(explicit.r.status, 0, explicit.r.stderr);
  assert.deepEqual(none.state.binds.map((b) => b.coldkey), [CHARLIE_SR]);
});

test("a refused bind explains already_bound_elsewhere and coldkey_in_use", async (t) => {
  for (const [code, status, re] of [["coldkey_in_use", 409, /registered on Ditto as a payment key/], ["already_bound_elsewhere", 409, /already bound to a different coldkey account/]]) {
    const m = await mockDitto(t, { termsAccepted: true, bindError: { status, code } });
    const { r } = await hotkeyLogin(t, m, ["--bind", "--coldkey-wallet", "ck"]);
    assert.equal(r.status, 1, code);
    assert.match(r.stderr, new RegExp(`HTTP ${status} ${code}`));
    assert.match(r.stderr, re);
  }
});

test("search, fetch and chat with a hotkey login go over btauth/1 and never send an API key", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true, memoryOff: true });
  const { home } = await hotkeyLogin(t, m, ["--no-bind"]);
  const s = await runIn(home, m, ["search", "trips", "plans", "--limit", "3"]);
  assert.equal(s.status, 0, s.stderr);
  assert.equal(s.stdout, 'router search_memories: {"queries":["trips","plans"],"limit":3}\n');
  const f = await runIn(home, m, ["fetch", "mem-1"]);
  assert.equal(f.status, 0, f.stderr);
  assert.match(f.stdout, /^router fetch_memories: \{"ids":\["mem-1"\]/);
  const c = await runIn(home, m, ["chat", "hello", "there", "--no-stream"]);
  assert.equal(c.status, 0, c.stderr);
  assert.equal(c.stdout, "echo: hello there\n");
  assert.match(c.stderr, /memory is off for this account until it accepts Ditto's terms.*heyditto terms accept/);
  const chat = m.state.requests.find((q) => q.url === "/v1/chat/completions");
  assert.equal(chat.headers["x-bittensor-hotkey"], BOB_SR);
  assert.equal(JSON.parse(chat.body).model, "test/default");
  assertNoApiKey(m.state.requests);
  // save stays API-key only, and an API-only command says why instead of "no key".
  const save = await runIn(home, m, ["save", "x"]);
  assert.equal(save.status, 1);
  assert.match(save.stderr, /needs a Ditto API key login; you are logged in with a Bittensor hotkey/);
  const list = await runIn(home, m, ["list"]);
  assert.equal(list.status, 1);
  assert.match(list.stderr, /needs a Ditto API key login; you are logged in with a Bittensor hotkey/);
});

test("search and chat with an API key keep using the API host, unchanged", async (t) => {
  const m = await mockDitto(t);
  const home = tmpdir();
  saveApiKey(home);
  const s = await runIn(home, m, ["search", "trips"]);
  assert.equal(s.status, 0, s.stderr);
  assert.equal(s.stdout, 'api search_memories: {"queries":["trips"]}\n');
  const c = await runIn(home, m, ["chat", "hi", "--output", "json"]);
  assert.equal(c.status, 0, c.stderr);
  assert.equal(m.state.apiTool.name, "send_message_to_agent");
  assert.deepEqual(m.state.apiTool.arguments, { message: "hi" });
  assert.equal(routerSigned(m).length, 0, "no hotkey signature for an API-key login");
  const wrong = await runIn(home, m, ["chat", "hi", "--model", "x"]);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /apply to a hotkey login/);
});

test("login --approve shows the code safely, never approves without a terminal (even with --yes), and refuses an API key", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true });
  const { home } = await hotkeyLogin(t, m, ["--no-bind"]);
  for (const args of [["login", "--approve", "abcd efgh"], ["login", "--approve", "ABCD-EFGH", "--yes", "--expires", "2h"]]) {
    const refused = await runIn(home, m, args);
    assert.equal(refused.status, 1, args.join(" "));
    assert.match(refused.stderr, /needs a terminal; run `heyditto login --approve` yourself/);
    assert.match(refused.stderr, /Code:\s+ABCD-EFGH/);
    assert.match(refused.stderr, /Browser:\s+Evil\[2J\]0;pwnedUA Location: Trusted HQ\n/);
    assert.match(refused.stderr, /\n  Location:  unknown\n/, "a newline in the user agent cannot draw a fake line");
    assert.equal(refused.stderr.includes("\u001b"), false, "no escape sequence reaches the terminal");
  }
  assert.equal(m.state.approvals.length, 0);
  const bad = await runIn(home, m, ["login", "--approve", "nope"]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /looks like ABCD-EFGH/);

  const apiHome = tmpdir();
  saveApiKey(apiHome);
  const viaKey = await runIn(apiHome, m, ["login", "--approve", "WXYZ-1234", "--yes"]);
  assert.equal(viaKey.status, 1);
  assert.match(viaKey.stderr, /needs a hotkey login .*an API key cannot sign a browser in/);
  assert.equal(m.state.approvals.length, 0, "an API key never approves");
});

test("login --approve at a terminal: --yes or y approves over btauth/1, anything else does not", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true });
  const { home } = await hotkeyLogin(t, m, ["--no-bind"]);
  const saved = { ...process.env };
  Object.assign(process.env, {
    HOME: home, DITTO_CONFIG_DIR: path.join(home, "cfg"), DITTO_API_KEY: "", DITTO_API_BASE: m.base,
    DITTO_GAMMA_SERVICES_URL: m.services, DITTO_GAMMA_RECEIVER: "", DITTO_GAMMA_ALLOW_UNTRUSTED_ORIGIN: "1",
    DITTO_HOTKEY_MNEMONIC: "", DITTO_HOTKEY_SEED: "", BT_WALLET_PATH: "", BT_WALLET_NAME: "", BT_WALLET_HOTKEY: "",
  });
  t.after(() => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); process.exitCode = 0; });
  const no = io({ isTTY: true, answer: "n" });
  await cmdApproveLoginCode("ABCD-EFGH", {}, no);
  assert.equal(m.state.approvals.length, 0);
  assert.match(no.text(), /Not approved/);
  await cmdApproveLoginCode("ABCD-EFGH", {}, io({ isTTY: true, answer: "y" }));
  await cmdApproveLoginCode("ABCD-EFGH", { yes: true, expires: "2h" }, io({ isTTY: true }));
  assert.deepEqual(m.state.approvals, [{ via: "router", code: "ABCD-EFGH" }, { via: "router", code: "ABCD-EFGH", expiresInSeconds: 7200 }]);
});

test("bind suggests only an on-chain owner; a coldkey that only funded the deposit must be named with --coldkey", async (t) => {
  const m = await mockDitto(t, { coldkeyProof: "deposit", termsAccepted: true });
  const quiet = await hotkeyLogin(t, m);
  assert.equal(quiet.r.status, 0, quiet.r.stderr);
  assert.match(quiet.r.stderr, new RegExp(`coldkey ${CHARLIE_SR} funded this hotkey's gamma deposit but does not own it on chain`));
  assert.doesNotMatch(quiet.r.stderr, /registered to coldkey/);
  const blind = await hotkeyLogin(t, m, ["--bind"]);
  assert.equal(blind.r.status, 1);
  assert.match(blind.r.stderr, new RegExp(`no coldkey owns this hotkey on chain.*pass --coldkey ${CHARLIE_SR}`));
  assert.equal(m.state.binds.length, 0, "--bind alone never binds to a mere depositor");
  const named = await hotkeyLogin(t, m, ["--bind", "--coldkey", CHARLIE_SR, "--coldkey-wallet", "ck"]);
  assert.equal(named.r.status, 0, named.r.stderr);
  assert.deepEqual(m.state.binds.map((b) => b.coldkey), [CHARLIE_SR]);
});

test("login-link, claim-link and logout --all-sessions", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true });
  const { home } = await hotkeyLogin(t, m, ["--no-bind"]);
  const link = await runIn(home, m, ["login-link", "--expires", "7d"]);
  assert.equal(link.status, 0, link.stderr);
  assert.equal(link.stdout, "https://app.heyditto.ai/login/link#t=hktoken\n");
  assert.match(link.stderr, /Anyone who opens this link signs in/);
  assert.deepEqual(m.state.links, [{ via: "router", expiresInSeconds: 604800 }]);
  const tooLong = await runIn(home, m, ["login-link", "--expires", "8d"]);
  assert.equal(tooLong.status, 1);
  assert.match(tooLong.stderr, /at most 7d/);
  assert.equal(m.state.links.length, 1, "refused before any request");
  const claim = await runIn(home, m, ["claim-link", "--output", "json"]);
  assert.equal(claim.status, 0, claim.stderr);
  assert.equal(JSON.parse(claim.stdout).url, "https://app.heyditto.ai/claim/wallet#t=claimtoken");
  const out = await runIn(home, m, ["logout", "--all-sessions"]);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, /Revoked 1 browser session\./);
  assert.equal(existsSync(path.join(home, "cfg", "config.json")), false);

  const apiHome = tmpdir();
  saveApiKey(apiHome);
  const apiLink = await runIn(apiHome, m, ["login-link"]);
  assert.equal(apiLink.status, 1);
  assert.match(apiLink.stderr, /needs a hotkey login .*an API key cannot sign a browser in/);
  assert.equal(m.state.links.filter((l) => l.via === "api").length, 0, "an API key never mints a login link");
  const apiClaim = await runIn(apiHome, m, ["claim-link"]);
  assert.equal(apiClaim.status, 1);
  assert.match(apiClaim.stderr, /log in with `heyditto login --hotkey/);
});

test("logout --all-sessions keeps the local login when the server cannot revoke", async (t) => {
  const m = await mockDitto(t, { routes: false });
  const { home } = await hotkeyLogin(t, m);
  const out = await runIn(home, m, ["logout", "--all-sessions"]);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /not available on this Ditto server yet/);
  assert.equal(config(home).hotkey.address, BOB_SR);
});

test("terms and terms accept for both logins; a stale version is explained", async (t) => {
  const m = await mockDitto(t);
  const apiHome = tmpdir();
  saveApiKey(apiHome);
  const show = await runIn(apiHome, m, ["terms"]);
  assert.equal(show.status, 0, show.stderr);
  assert.match(show.stdout, /AI processing notice, version v4: https:\/\/heyditto\.ai\/ai/);
  assert.match(show.stdout, /Short terms text\./);
  assert.match(show.stdout, /Short AI notice\./);
  assert.match(show.stdout, /heyditto terms accept/);
  const noFlag = await runIn(apiHome, m, ["terms", "accept"]);
  assert.equal(noFlag.status, 2);
  assert.equal(m.state.accepts.length, 0);
  assert.match(noFlag.stderr, /Ditto Terms of Service, version 2026-12-01: https:\/\/heyditto\.ai\/terms/);
  assert.match(noFlag.stderr, /AI processing notice, version v4: https:\/\/heyditto\.ai\/ai/);
  assert.doesNotMatch(noFlag.stderr, /Short terms text\.|Short AI notice\./);
  const yes = await runIn(apiHome, m, ["terms", "accept", "--accept-terms"]);
  assert.equal(yes.status, 0, yes.stderr);
  assert.equal(
    yes.stderr,
    "Accepted Ditto Terms 2026-12-01 (https://heyditto.ai/terms) and AI processing notice v4 (https://heyditto.ai/ai) at 2026-12-02T12:00:00Z.\n",
  );
  assert.deepEqual(m.state.accepts, [{ via: "api", tosId: TERMS.tosId, aiConsentVersion: "v4", method: "cli-flag" }]);
  const again = await runIn(apiHome, m, ["terms", "accept", "--accept-terms"]);
  assert.match(again.stderr, /already accepted/);

  const { home, r: hkLogin } = await hotkeyLogin(t, m, ["--no-bind", "--accept-terms"]);
  assert.equal(hkLogin.status, 0, hkLogin.stderr);
  assert.match(hkLogin.stderr, /Accepted Ditto Terms 2026-12-01 \(https:\/\/heyditto\.ai\/terms\) and AI processing notice v4 \(https:\/\/heyditto\.ai\/ai\) at 2026-12-02T12:00:00Z\./);
  assert.doesNotMatch(hkLogin.stderr, /Short terms text\.|Short AI notice\.|Ditto Terms of Service, version/);
  assert.equal(m.state.accepts.at(-1).via, "router");
  const status = await runIn(home, m, ["terms", "--output", "json"]);
  assert.equal(JSON.parse(status.stdout).status.accepted, true);

  // Anyone can read the current terms without a login.
  const anon = await runIn(tmpdir(), m, ["terms"]);
  assert.equal(anon.status, 0, anon.stderr);
  assert.match(anon.stdout, /Short terms text\./);
  assert.match(anon.stdout, /Not logged in/);
});

test("hotkey terms, links and claims report a pre-DITTO-3520 server plainly; a real btauth refusal does not", async (t) => {
  const m = await mockDitto(t, { routes: "legacy" });
  const { home } = await hotkeyLogin(t, m);
  for (const args of [["terms"], ["login-link"], ["claim-link"], ["login", "--approve", "ABCD-EFGH", "--yes"]]) {
    const r = await runIn(home, m, args);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, /not available on this Ditto server yet|does not offer browser login codes yet/, args.join(" "));
  }
  // An anonymous terms read against such a server says the same.
  const anon = await runIn(tmpdir(), m, ["terms"]);
  assert.match(anon.stderr, /not available on this Ditto server yet/);
});

test("a coded btauth refusal at login is an error that saves nothing, never \"not available\"", async (t) => {
  const m = await mockDitto(t, { refuseAccount: "hotkey_linked" });
  const { home, r } = await hotkeyLogin(t, m);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /HTTP 401 hotkey_linked/);
  assert.match(r.stderr, /linked to a Ditto account in the app/);
  assert.doesNotMatch(r.stderr, /does not offer hotkey accounts/);
  assert.equal(existsSync(path.join(home, "cfg", "config.json")), false);
});

test("terms commands and links report a switched-off server plainly", async (t) => {
  const m = await mockDitto(t, { routes: false });
  const home = tmpdir();
  saveApiKey(home);
  for (const args of [["terms"], ["terms", "accept", "--accept-terms"]]) {
    const r = await runIn(home, m, args);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, /not available on this Ditto server yet/);
  }
  // An API key is refused a login link before the server is asked at all.
  const link = await runIn(home, m, ["login-link"]);
  assert.equal(link.status, 1);
  assert.match(link.stderr, /an API key cannot sign a browser in/);
});

test("a saved hotkey that now resolves to another key is refused before signing", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true });
  const { home, wallets } = await hotkeyLogin(t, m, ["--no-bind"]);
  writeFileSync(path.join(wallets, "w", "hotkeys", "h"), JSON.stringify({ secretPhrase: "//Charlie", ss58Address: CHARLIE_SR }));
  const before = routerSigned(m).length;
  const r = await runIn(home, m, ["search", "x"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, new RegExp(`now resolves to ${CHARLIE_SR}, not ${BOB_SR}`));
  assert.equal(routerSigned(m).length, before);
});

test("--hotkey-env saves only the variable name and reads it again on use", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true });
  const home = tmpdir();
  const r = await runIn(home, m, ["login", "--hotkey-env", "--no-bind"], { DITTO_HOTKEY_MNEMONIC: "//Bob" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual({ source: config(home).hotkey.source, envVar: config(home).hotkey.envVar, address: config(home).hotkey.address }, { source: "env", envVar: "DITTO_HOTKEY_MNEMONIC", address: BOB_SR });
  assert.equal(readFileSync(path.join(home, "cfg", "config.json"), "utf8").includes("//Bob"), false);
  const unset = await runIn(home, m, ["search", "x"]);
  assert.equal(unset.status, 1);
  assert.match(unset.stderr, /DITTO_HOTKEY_MNEMONIC, which is not set now/);
  const ok = await runIn(home, m, ["search", "x"], { DITTO_HOTKEY_MNEMONIC: "//Bob" });
  assert.equal(ok.status, 0, ok.stderr);
});

test("gamma chat and gamma memories search are hidden deprecated aliases that still work", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true });
  const help = await runIn(tmpdir(), m, ["gamma", "--help"]);
  assert.equal(help.status, 0);
  assert.doesNotMatch(help.stdout, /^\s+chat\b/m);
  assert.doesNotMatch(help.stdout, /^\s+memories\b/m);
  assert.match(help.stdout, /^\s+info\b/m);
  const c = await runIn(tmpdir(), m, ["gamma", "chat", "hi", "--hotkey-uri", "//Bob", "--no-stream"]);
  assert.equal(c.status, 0, c.stderr);
  assert.equal(c.stdout, "echo: hi\n");
  assert.match(c.stderr, /`heyditto gamma chat` is deprecated.*heyditto chat/);
  const s = await runIn(tmpdir(), m, ["gamma", "memories", "search", "x", "--hotkey-uri", "//Bob"]);
  assert.equal(s.status, 0, s.stderr);
  assert.match(s.stderr, /deprecated.*heyditto search/);
});

test("login flag combinations are refused with the reason", async (t) => {
  const m = await mockDitto(t, { routes: false });
  const home = tmpdir();
  for (const [args, re] of [
    [["login", "key", "--hotkey", "w/h"], /takes no API key/],
    [["login", "--bind"], /go with --hotkey/],
    [["login", "--yes"], /go with --approve/],
    [["login", "--approve", "ABCD-EFGH", "--hotkey", "w/h"], /drop the other login options/],
    [["login", "--hotkey", "w/h", "--hotkey-file", "/x"], /exactly one of/],
  ]) {
    const r = await runIn(home, m, args);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, re, args.join(" "));
  }
});

test("review fixes: approval must be recorded, --approve takes no hotkey flags, init keeps a hotkey login", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true, approveResult: { approved: false } });
  const { home } = await hotkeyLogin(t, m, ["--no-bind"]);
  const saved = { ...process.env };
  Object.assign(process.env, {
    HOME: home, DITTO_CONFIG_DIR: path.join(home, "cfg"), DITTO_API_KEY: "", DITTO_API_BASE: m.base,
    DITTO_GAMMA_SERVICES_URL: m.services, DITTO_GAMMA_RECEIVER: "", DITTO_GAMMA_ALLOW_UNTRUSTED_ORIGIN: "1",
  });
  const tty = io({ isTTY: true });
  await assert.rejects(() => cmdApproveLoginCode("ABCD-EFGH", { yes: true }, tty), /did not record the approval/);
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  const flags = await runIn(home, m, ["login", "--approve", "ABCD-EFGH", "--yes", "--accept-terms"]);
  assert.equal(flags.status, 1);
  assert.match(flags.stderr, /drop the other login options/);
  const init = await runIn(home, m, ["init", "--json"]);
  assert.equal(init.status, 1);
  assert.match(init.stderr, /a hotkey login is already saved/);
  assert.equal(config(home).hotkey.address, BOB_SR);
});

test("review fixes: logout --all-sessions with no login, and with a key the server no longer accepts", async (t) => {
  const m = await mockDitto(t, { apiKeyRevoked: true });
  const none = await runIn(tmpdir(), m, ["logout", "--all-sessions"]);
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stderr, /no browser sessions to revoke/);
  const home = tmpdir();
  saveApiKey(home);
  const r = await runIn(home, m, ["logout", "--all-sessions"], { DITTO_API_KEY: "ditto_mcp_someone_else" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /An API-key login cannot sign browsers in, so it has no browser sessions to revoke/);
  assert.equal(m.state.requests.filter((q) => q.url.startsWith("/api/v5/auth/login-sessions")).length, 0, "no key, saved or from the environment, is sent to revoke");
  assert.equal(existsSync(path.join(home, "cfg", "config.json")), false);
});

test("review fixes: status reports a saved hotkey login as a login", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true });
  const { home } = await hotkeyLogin(t, m, ["--no-bind"]);
  const s = await runIn(home, m, ["status"]);
  assert.equal(s.status, 0, s.stderr);
  assert.match(s.stdout, new RegExp(`hotkey:\\s+${BOB_SR}`));
  assert.doesNotMatch(s.stdout, /Run 'heyditto login' to sign in/);
});

test("review fixes: an env login reads only the variable it recorded", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true });
  const home = tmpdir();
  // //Bob's seed: login records DITTO_HOTKEY_SEED.
  const { Keyring } = await import("@polkadot/keyring");
  const { cryptoWaitReady, mnemonicToMiniSecret } = await import("@polkadot/util-crypto");
  const { u8aToHex } = await import("@polkadot/util");
  await cryptoWaitReady();
  const phrase = "bottom drive obey lake curtain smoke basket hold race lonely fit walk";
  const seed = u8aToHex(mnemonicToMiniSecret(phrase));
  const addr = new Keyring({ type: "sr25519", ss58Format: 42 }).addFromUri(phrase).address;
  const r = await runIn(home, m, ["login", "--hotkey-env", "--no-bind"], { DITTO_HOTKEY_SEED: seed });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(config(home).hotkey.envVar, "DITTO_HOTKEY_SEED");
  assert.equal(config(home).hotkey.address, addr);
  // A mnemonic for another key set alongside must not take over.
  const both = await runIn(home, m, ["search", "x"], { DITTO_HOTKEY_SEED: seed, DITTO_HOTKEY_MNEMONIC: "//Bob" });
  assert.equal(both.status, 0, both.stderr);
  assert.equal(m.state.requests.filter((q) => q.headers["x-bittensor-hotkey"]).at(-1).headers["x-bittensor-hotkey"], addr);
});

test("review fixes: a fixable btauth refusal keeps the login; --coldkey needs --bind", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true, revokeError: "stale_request" });
  const { home } = await hotkeyLogin(t, m, ["--no-bind"]);
  const r = await runIn(home, m, ["logout", "--all-sessions"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /stale_request/);
  assert.equal(config(home).hotkey.address, BOB_SR, "kept for a retry");
  const linked = await mockDitto(t, { termsAccepted: true, revokeError: "hotkey_linked" });
  const l = await hotkeyLogin(t, linked, ["--no-bind"]);
  const out = await runIn(l.home, linked, ["logout", "--all-sessions"]);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(existsSync(path.join(l.home, "cfg", "config.json")), false);
  const c = await hotkeyLogin(t, m, ["--coldkey", CHARLIE_SR]);
  assert.equal(c.r.status, 1);
  assert.match(c.r.stderr, /goes with --bind/);
});

test("review fixes: an empty success body from a signed account route is an error, not a crash", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true, emptyBind: true });
  const { r } = await hotkeyLogin(t, m, ["--bind", "--coldkey-wallet", "ck"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /POST \/v1\/gamma\/account\/bind: the server answered with an empty body/);
  assert.doesNotMatch(r.stderr, /TypeError/);
});

// ---------------------------------------------------------------------------
// Units

function io({ isTTY, answer }) {
  const err = [];
  return { isTTY, err: (t) => err.push(t), out: () => {}, ask: async () => answer, text: () => err.join("") };
}

function fakeAPI() {
  const accepts = [];
  return { accepts, currentTerms: async () => TERMS, acceptTerms: async (b) => { accepts.push(b); return { accepted: true }; } };
}

test("acceptTermsFlow: typed I agree is cli-prompt; anything else or no terminal accepts nothing; --accept-terms prints one concise line", async () => {
  for (const answer of ["I agree", "  i agree "]) {
    const api = fakeAPI();
    const ioo = io({ isTTY: true, answer });
    assert.equal(await acceptTermsFlow(api, {}, ioo), true);
    assert.deepEqual(api.accepts, [{ tosId: TERMS.tosId, aiConsentVersion: "v4", method: "cli-prompt" }]);
    assert.match(ioo.text(), /Short terms text\./);
    assert.match(ioo.text(), /Short AI notice\./);
    assert.match(ioo.text(), /Accepted Ditto Terms 2026-12-01 \(https:\/\/heyditto\.ai\/terms\) and AI processing notice v4 \(https:\/\/heyditto\.ai\/ai\)\./);
  }
  for (const answer of ["yes", ""]) {
    const api = fakeAPI();
    const ioo = io({ isTTY: true, answer });
    assert.equal(await acceptTermsFlow(api, {}, ioo), false);
    assert.equal(api.accepts.length, 0);
    assert.match(ioo.text(), /Short terms text\./);
    assert.match(ioo.text(), /heyditto terms accept/);
  }
  {
    const api = fakeAPI();
    const ioo = io({ isTTY: false });
    assert.equal(await acceptTermsFlow(api, {}, ioo), false);
    assert.equal(api.accepts.length, 0);
    assert.match(ioo.text(), /Ditto Terms of Service, version 2026-12-01: https:\/\/heyditto\.ai\/terms/);
    assert.match(ioo.text(), /AI processing notice, version v4: https:\/\/heyditto\.ai\/ai/);
    assert.match(ioo.text(), /No terminal to ask on, and --accept-terms was not given/);
    assert.match(ioo.text(), /heyditto terms accept/);
    assert.doesNotMatch(ioo.text(), /Short terms text\.|Short AI notice\./);
  }
  // Explicit --accept-terms suppresses the terms body on both TTY and non-TTY and never prompts.
  for (const isTTY of [false, true]) {
    const api = {
      accepts: [],
      currentTerms: async () => ({ ...TERMS, tosText: "# Terms of Service\n" + "x".repeat(5000), aiConsentText: "Allow AI processing." }),
      acceptTerms: async (b) => { api.accepts.push(b); return { accepted: true, acceptedAt: "2026-12-15T22:00:58Z" }; },
    };
    let prompted = false;
    const err = [];
    const ioo = { isTTY, err: (t) => err.push(t), out: () => {}, ask: async () => { prompted = true; return ""; } };
    assert.equal(await acceptTermsFlow(api, { acceptTerms: true }, ioo), true);
    assert.equal(prompted, false);
    assert.equal(api.accepts[0].method, "cli-flag");
    assert.equal(
      err.join(""),
      "Accepted Ditto Terms 2026-12-01 (https://heyditto.ai/terms) and AI processing notice v4 (https://heyditto.ai/ai) at 2026-12-15T22:00:58Z.\n",
    );
  }
  // Edge cases in termsLinks and termsAcceptedLine: missing/blank URLs, missing acceptedAt, control chars / newlines.
  assert.equal(
    termsAcceptedLine({ tosId: "1", tosVersion: "2.0", aiConsentVersion: "v4" }),
    "Accepted Ditto Terms 2.0 and AI processing notice v4.\n",
  );
  assert.equal(
    termsAcceptedLine({ tosId: "1", tosVersion: "2.0\n\u001b[31mEvil", tosUrl: "   ", aiConsentVersion: "v4", aiConsentUrl: "https://heyditto.ai/privacy\nfake" }, "2026-12-15T22:00:58Z"),
    "Accepted Ditto Terms 2.0 [31mEvil and AI processing notice v4 (https://heyditto.ai/privacy fake) at 2026-12-15T22:00:58Z.\n",
  );
  assert.equal(
    termsLinks({ tosId: "1", tosVersion: "2.0", tosUrl: "  ", aiConsentVersion: "v4" }),
    "Ditto Terms of Service, version 2.0\nAI processing notice, version v4\n",
  );
});

test("units: durations, codes, terminal-safe text, error hints, memory header", () => {
  assert.equal(parseExpires("24h"), 86400);
  assert.equal(parseExpires("30m"), 1800);
  assert.equal(parseExpires("7d"), 604800);
  assert.equal(parseExpires("90"), 90);
  for (const bad of ["0", "8d", "1w", "-1h", "", "1.5h"]) assert.throws(() => parseExpires(bad), undefined, bad);
  assert.equal(normalizeLoginCode("abcd-efgh"), "ABCD-EFGH");
  assert.equal(normalizeLoginCode(" ab cd ef gh "), "ABCD-EFGH");
  for (const bad of ["ABC-EFGH", "ABCD-EFGH-I", "ABCD/EFGH"]) assert.throws(() => normalizeLoginCode(bad), undefined, bad);
  assert.equal(terminalSafe("a\u001b[31mb\u202ec\nd\te\r"), "a[31mbc\nd\te");
  for (const code of ["terms_not_accepted", "session_expired", "coldkey_not_proven", "terms_version_stale", "coldkey_signature_invalid", "bind_challenge_gone", "coldkey_signature_required", "bind_target_changed", "coldkey_in_use"]) assert.notEqual(accountErrorHint(code), "", code);
  assert.match(accountErrorHint("session_expired"), /heyditto login-link/);
  assert.equal(accountErrorHint("other"), "");
  assert.match(memoryOffNote(new Headers({ "X-Ditto-Memory": "off; reason=terms_not_accepted" })), /heyditto terms accept/);
  assert.equal(memoryOffNote(new Headers({ "X-Ditto-Memory": "on" })), undefined);
  assert.equal(memoryOffNote(new Headers()), undefined);
  // Terms text longer than the display cap is marked as shortened, never shown as if whole.
  const long = termsNotice({ ...TERMS, tosText: "x".repeat(5000) });
  assert.match(long, /\[text shortened here; read the full text at the link above\]/);
  assert.doesNotMatch(termsNotice(TERMS), /shortened/);
});

test("review fixes: a hotkey tool error prints like the API-key path, a bad revoke count fails, and SS58 prefixes compare equal", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true, toolError: true, revokeBody: {} });
  const { home } = await hotkeyLogin(t, m, ["--no-bind"]);
  const s = await runIn(home, m, ["search", "coffee"]);
  assert.equal(s.status, 0, s.stderr);
  assert.match(s.stdout, /router search_memories/);
  const out = await runIn(home, m, ["logout", "--all-sessions"]);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /did not confirm how many browser sessions it revoked/);
  assert.doesNotMatch(out.stderr, /Revoked 0/);

  // The server names this same hotkey under another SS58 prefix (0).
  const { encodeAddress, decodeAddress } = await import("@polkadot/util-crypto");
  const other = encodeAddress(decodeAddress(BOB_SR), 0);
  assert.notEqual(other, BOB_SR);
  const p = await mockDitto(t, { termsAccepted: true, otherHotkey: other });
  const r = await hotkeyLogin(t, p, ["--no-bind"]);
  assert.equal(r.r.status, 0, r.r.stderr);
  assert.doesNotMatch(r.r.stdout, /Hotkeys:/, "the same key under another prefix is not another hotkey");
});

test("review fixes: logout --all-sessions revokes the saved login's sessions, not DITTO_API_KEY's; terms reads are capped", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true });
  const { home } = await hotkeyLogin(t, m, ["--no-bind"]);
  const out = await runIn(home, m, ["logout", "--all-sessions"], { DITTO_API_KEY: API_KEY });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, /Revoked 1 browser session\./);
  assert.equal(m.state.revoked, 1);
  assert.equal(m.state.requests.filter((q) => q.url.startsWith("/api/v5/auth/login-sessions")).length, 0, "the env API key was not used");

  assert.equal(await readCapped(new Response("x".repeat(10)), 10), "x".repeat(10));
  assert.equal(await readCapped(new Response("x".repeat(11)), 10), undefined);
});

test("review fixes: hotkey-only commands use the saved hotkey even with DITTO_API_KEY set; a huge --expires says too large", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true });
  const { home } = await hotkeyLogin(t, m, ["--no-bind"]);
  const env = { DITTO_API_KEY: API_KEY };
  const link = await runIn(home, m, ["login-link"], env);
  assert.equal(link.status, 0, link.stderr);
  assert.equal(link.stdout, "https://app.heyditto.ai/login/link#t=hktoken\n");
  const claim = await runIn(home, m, ["claim-link"], env);
  assert.equal(claim.status, 0, claim.stderr);
  assert.throws(() => parseExpires("1000000000000000d"), /at most 7d/);
  assert.throws(() => parseExpires("0"), /at least 1 second/);
});

test("review fixes: --bind on an already-bound hotkey warns that nothing changed", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true });
  const first = await hotkeyLogin(t, m, ["--bind", "--coldkey-wallet", "ck"]);
  assert.equal(first.r.status, 0, first.r.stderr);
  const again = await runIn(first.home, m, ["login", "--hotkey", "w/h", "--wallet-path", first.wallets, "--bind", "--coldkey", BOB_SR]);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stderr, /already bound to coldkey .* so --bind changed nothing/);
  assert.equal(m.state.binds.length, 1, "no second bind request");
});

test("review fixes: status flags a saved hotkey that no longer loads; the API-host terms read is capped", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true, hugeTerms: true });
  const { home, wallets } = await hotkeyLogin(t, m, ["--no-bind"]);
  rmSync(wallets, { recursive: true, force: true });
  const s = await runIn(home, m, ["status"]);
  assert.equal(s.status, 1);
  assert.match(s.stdout, /saved login no longer loads/);
  const apiHome = tmpdir();
  saveApiKey(apiHome);
  const terms = await runIn(apiHome, m, ["terms"]);
  assert.equal(terms.status, 1);
  assert.match(terms.stderr, /larger than 1048576 bytes/);
});

test("review fixes: an uncoded 401 on revoke keeps the hotkey login; an oversized error page still reports its status", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true, revokeUncoded: true, hugeTerms: true, hugeTermsStatus: 502 });
  const { home } = await hotkeyLogin(t, m, ["--no-bind"]);
  const out = await runIn(home, m, ["logout", "--all-sessions"]);
  assert.equal(out.status, 1);
  assert.equal(config(home).hotkey.address, BOB_SR, "the login stays so the user can retry");
  const apiHome = tmpdir();
  saveApiKey(apiHome);
  const terms = await runIn(apiHome, m, ["terms"]);
  assert.equal(terms.status, 1);
  assert.match(terms.stderr, /HTTP 502/);
});

// ---------------------------------------------------------------------------
// Bind v2: the coldkey signs a server challenge (owner decision 2026-12-03)

test("bind v2 without a terminal or a signature prints the challenge and the btcli command, binds nothing, exits 3; the signature made elsewhere then binds", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true });
  const { home, wallets, r } = await hotkeyLogin(t, m, ["--bind"]);
  assert.equal(r.status, 3, r.stderr);
  assert.equal(m.state.binds.length + m.state.bindAttempts.length, 0, "nothing bound, no bind request");
  assert.equal(config(home).hotkey.address, BOB_SR, "the login itself is saved");
  const { message, id } = printedChallenge(r.stderr);
  assert.ok(message.includes(BOB_SR) && message.includes(CHARLIE_SR));
  // The exact btcli invocation, coldkey (not hotkey), message single-quoted.
  assert.ok(r.stderr.includes(`btcli wallet sign --wallet-name <your-wallet> --no-use-hotkey --message '${message}'`), r.stderr);
  assert.ok(r.stderr.includes(`heyditto login --hotkey 'w/h' --wallet-path '${wallets}' --bind --bind-challenge ${id} --coldkey-signature <SIGNATURE>`), r.stderr);

  // Negative controls: the wrong coldkey, and the right coldkey over other text, are refused and bind nothing.
  for (const sig of [await btcliSign(ALICE_URI, message), await btcliSign(CHARLIE_URI, `${message} `)]) {
    const bad = await runIn(home, m, ["login", "--hotkey", "w/h", "--wallet-path", wallets, "--bind", "--bind-challenge", id, "--coldkey-signature", sig]);
    assert.equal(bad.status, 1, bad.stderr);
    assert.match(bad.stderr, /HTTP 401 coldkey_signature_invalid/);
    assert.match(bad.stderr, /exact challenge text/);
  }
  assert.equal(m.state.binds.length, 0);

  // btcli prints bare hex; it is sent as 0x hex with the hotkey's btauth/1 signature on the request.
  const good = await runIn(home, m, ["login", "--hotkey", "w/h", "--wallet-path", wallets, "--bind", "--bind-challenge", id, "--coldkey-signature", await btcliSign(CHARLIE_URI, message)]);
  assert.equal(good.status, 0, good.stderr);
  assert.deepEqual(m.state.binds, [{ hotkey: BOB_SR, coldkey: CHARLIE_SR }]);
  const sent = m.state.bindAttempts.at(-1);
  assert.equal(sent.challengeId, id);
  assert.match(sent.coldkeySignature, /^0x[0-9a-f]{128}$/);
  assert.equal(sent.cryptoType, "sr25519");
  assert.match(good.stdout, /this hotkey is bound/);
  assertNoApiKey(m.state.requests);
});

test("bind v2: a signature made elsewhere by an ed25519 coldkey is sent as ed25519 with --coldkey-crypto", async (t) => {
  await cryptoWaitReady();
  const ed = new Keyring({ type: "ed25519", ss58Format: 42 }).addFromUri("//Dave");
  const m = await mockDitto(t, { termsAccepted: true, derivedColdkey: null });
  const { home, wallets, r } = await hotkeyLogin(t, m, ["--bind", "--coldkey", ed.address]);
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /add --coldkey-crypto ed25519/);
  const signed = (text) => {
    const { message, id } = printedChallenge(text);
    return ["login", "--hotkey", "w/h", "--wallet-path", wallets, "--bind", "--bind-challenge", id, "--coldkey-signature", u8aToHex(ed.sign(new TextEncoder().encode(message)))];
  };
  // Labelled sr25519 (the default), the server refuses it.
  const asSr = await runIn(home, m, signed(r.stderr));
  assert.equal(asSr.status, 1);
  assert.match(asSr.stderr, /coldkey_signature_invalid/);
  const fresh = await runIn(home, m, ["login", "--hotkey", "w/h", "--wallet-path", wallets, "--bind", "--coldkey", ed.address]);
  const asEd = await runIn(home, m, [...signed(fresh.stderr), "--coldkey-crypto", "ed25519"]);
  assert.equal(asEd.status, 0, asEd.stderr);
  assert.equal(m.state.bindAttempts.at(-1).cryptoType, "ed25519");
  assert.deepEqual(m.state.binds, [{ hotkey: BOB_SR, coldkey: ed.address }]);
  const lone = await runIn(home, m, ["login", "--hotkey", "w/h", "--wallet-path", wallets, "--bind", "--coldkey-crypto", "ed25519"]);
  assert.match(lone.stderr, /--coldkey-crypto names the scheme of --coldkey-signature/);
});

test("bind v2: the printed retry keeps the server and publisher the challenge came from, and it binds", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true });
  const home = tmpdir();
  const wallets = bobWallet(home);
  const login = ["login", "--hotkey", "w/h", "--wallet-path", wallets, "--services", m.services, "--allow-untrusted-origin", "--receiver", ALICE_SR];
  const env = { DITTO_GAMMA_SERVICES_URL: "", DITTO_GAMMA_ALLOW_UNTRUSTED_ORIGIN: "" };
  const r = await runIn(home, m, [...login, "--bind"], env);
  assert.equal(r.status, 3, r.stderr);
  const { message, id } = printedChallenge(r.stderr);
  const expected = `heyditto login --hotkey 'w/h' --wallet-path '${wallets}' --services '${m.services}' --allow-untrusted-origin --receiver '${ALICE_SR}' --bind --bind-challenge ${id} --coldkey-signature <SIGNATURE>`;
  assert.ok(r.stderr.includes(expected), r.stderr);
  const again = await runIn(home, m, [...login, "--bind", "--bind-challenge", id, "--coldkey-signature", await btcliSign(CHARLIE_URI, message)], env);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(m.state.binds, [{ hotkey: BOB_SR, coldkey: CHARLIE_SR }]);
});

test("bind v2: a used challenge is gone; a changed target and a refused old body are explained", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true });
  const { home, wallets, r } = await hotkeyLogin(t, m, ["--bind"]);
  const { message, id } = printedChallenge(r.stderr);
  const sig = await btcliSign(CHARLIE_URI, message);
  const args = ["login", "--hotkey", "w/h", "--wallet-path", wallets, "--bind", "--bind-challenge", id, "--coldkey-signature", `0x${sig}`];
  assert.equal((await runIn(home, m, args)).status, 0);
  // Unbound again server-side, the same signed challenge cannot be replayed.
  m.state.bound = false;
  const replay = await runIn(home, m, args);
  assert.equal(replay.status, 1);
  assert.match(replay.stderr, /HTTP 410 bind_challenge_gone/);
  assert.match(replay.stderr, /expired \(they last 10 minutes\), was already used/);
  assert.equal(m.state.binds.length, 1);

  const moved = await mockDitto(t, { termsAccepted: true, targetChanged: true });
  const mv = await hotkeyLogin(t, moved, ["--bind", "--coldkey-wallet", "ck"]);
  assert.equal(mv.r.status, 1);
  assert.match(mv.r.stderr, /HTTP 409 bind_target_changed.*account changed after the challenge/s);
  assert.match(accountErrorHint("coldkey_signature_required"), /update heyditto/);
});

test("bind v2: a challenge that is not one line naming both keys is never signed", async (t) => {
  for (const challengeMessage of [`heyditto.ai wants you to add hotkey ${BOB_SR} to coldkey ${ALICE_SR}`, `heyditto.ai ${BOB_SR} ${CHARLIE_SR}\nsecond line`, "\u0000\u0001binary"]) {
    const m = await mockDitto(t, { termsAccepted: true, challengeMessage });
    const { r } = await hotkeyLogin(t, m, ["--bind", "--coldkey-wallet", "ck"]);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /refusing to sign/);
    assert.equal(m.state.bindAttempts.length, 0);
  }
});

test("bind v2 flag rules: signature and challenge go together and with --bind; the wallet must hold the named coldkey", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true });
  const home = tmpdir();
  const wallets = bobWallet(home);
  coldWallet(wallets, "alice", ALICE_URI, ALICE_SR);
  const base = ["login", "--hotkey", "w/h", "--wallet-path", wallets];
  for (const [extra, re] of [
    [["--coldkey-wallet", "ck"], /--coldkey-wallet goes with --bind/],
    [["--bind", "--coldkey-signature", "00"], /go together/],
    [["--bind", "--bind-challenge", "x"], /go together/],
    [["--bind", "--coldkey-wallet", "ck", "--bind-challenge", "x", "--coldkey-signature", "00"], /not both/],
    [["--bind", "--coldkey", CHARLIE_SR, "--coldkey-wallet", "alice"], /is not the coldkey of wallet alice/],
    [["--bind", "--coldkey-wallet", "../ck"], /wallet name, not a path/],
    [["--bind", "--coldkey-wallet", "missing"], /no btcli coldkey at/],
    [["--bind", "--bind-challenge", "x", "--coldkey-signature", "abc"], /64 bytes of hex/],
  ]) {
    const r = await runIn(home, m, [...base, ...extra]);
    assert.equal(r.status, 1, `${extra.join(" ")}: ${r.stderr}`);
    assert.match(r.stderr, re, extra.join(" "));
  }
  assert.equal(m.state.bindAttempts.length, 0);
  assert.equal((await runIn(home, m, ["login", API_KEY, "--coldkey-wallet", "ck"])).status, 1, "coldkey flags need a hotkey login");
});

test("bind v2 with btcli's encrypted coldkey file: DITTO_COLDKEY_PASSWORD signs; a wrong one, or none without a terminal, binds nothing", { skip: !canDecryptColdkey() && "needs Node 24.7+ crypto.argon2" }, async (t) => {
  const m = await mockDitto(t, { termsAccepted: true });
  const home = tmpdir();
  const wallets = bobWallet(home);
  encryptedColdWallet(wallets, "enc");
  const args = ["login", "--hotkey", "w/h", "--wallet-path", wallets, "--bind", "--coldkey-wallet", "enc"];
  const none = await runIn(home, m, args);
  assert.equal(none.status, 3, none.stderr);
  assert.match(none.stderr, /run this at a terminal to type its password, or set DITTO_COLDKEY_PASSWORD/);
  assert.ok(none.stderr.includes("btcli wallet sign --wallet-name 'enc' --no-use-hotkey --message"), none.stderr);
  const wrong = await runIn(home, m, args, { DITTO_COLDKEY_PASSWORD: "not it" });
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /wrong password for .*coldkey/);
  assert.equal(m.state.bindAttempts.length, 0);
  const right = await runIn(home, m, args, { DITTO_COLDKEY_PASSWORD: ENCRYPTED_PASSWORD });
  assert.equal(right.status, 0, right.stderr);
  assert.deepEqual(m.state.binds, [{ hotkey: BOB_SR, coldkey: CHARLIE_SR }]);
  // Neither the password nor the secret is written or printed.
  for (const out of [none, wrong, right]) assert.equal((out.stdout + out.stderr).includes(ENCRYPTED_PASSWORD), false);
  const cfg = readFileSync(path.join(home, "cfg", "config.json"), "utf8");
  assert.equal(cfg.includes(ENCRYPTED_PASSWORD) || /coldkey/i.test(cfg) || cfg.includes("Charlie"), false);
});

/** cmdHotkeyLogin in this process with a scripted terminal. */
async function ttyLogin(t, m, o, { answers = [], secrets = [], env = {} } = {}) {
  const home = tmpdir();
  const wallets = bobWallet(home);
  encryptedColdWallet(wallets, "enc");
  const prev = process.env.DITTO_CONFIG_DIR;
  process.env.DITTO_CONFIG_DIR = path.join(home, "cfg");
  t.after(() => { if (prev === undefined) delete process.env.DITTO_CONFIG_DIR; else process.env.DITTO_CONFIG_DIR = prev; });
  const err = [], asked = [], secretAsked = [];
  const io = {
    isTTY: true,
    out: () => {},
    err: (x) => err.push(x),
    ask: async (q) => { asked.push(q); const a = answers.shift(); return typeof a === "function" ? a(err.join("")) : (a ?? ""); },
    askSecret: async (q) => { secretAsked.push(q); return secrets.shift() ?? ""; },
  };
  const env2 = { DITTO_GAMMA_SERVICES_URL: m.services, DITTO_GAMMA_ALLOW_UNTRUSTED_ORIGIN: "1", ...env };
  let error;
  try { await cmdHotkeyLogin({ hotkey: "w/h", walletPath: wallets, ...o }, io, env2); } catch (e) { error = e; }
  return { error, err: err.join(""), asked, secretAsked };
}

const challengeOf = (text) => /^ {2}(heyditto\.ai wants you to .*)$/m.exec(text)[1];

test("bind v2 at a terminal: the prompt, then a pasted btcli signature binds; a bad paste is re-asked and never sent", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true });
  const r = await ttyLogin(t, m, {}, { answers: ["y", "nonsense", async (text) => btcliSign(ALICE_URI, challengeOf(text)), async (text) => btcliSign(CHARLIE_URI, challengeOf(text))] });
  assert.equal(r.error, undefined, r.err);
  assert.match(r.asked[0], /Bind it to that coldkey's Ditto account .*the coldkey signs to agree/);
  assert.equal(r.asked.filter((q) => /Paste the signature/.test(q)).length, 3);
  assert.match(r.err, /64 bytes of hex/);
  assert.match(r.err, new RegExp(`not coldkey ${CHARLIE_SR} signing this challenge`));
  assert.equal(m.state.bindAttempts.length, 1, "only the verified signature is sent");
  assert.deepEqual(m.state.binds, [{ hotkey: BOB_SR, coldkey: CHARLIE_SR }]);

  const cancel = await mockDitto(t, { termsAccepted: true });
  const c = await ttyLogin(t, cancel, { bind: true }, { answers: [""] });
  assert.equal(c.error?.exitCode, 3, "an explicit --bind that ends unsigned exits 3");
  assert.equal(cancel.state.bindAttempts.length, 0);
});

test("bind v2 at a terminal with --coldkey-wallet: the password is asked without echo, a wrong one is asked again", { skip: !canDecryptColdkey() && "needs Node 24.7+ crypto.argon2" }, async (t) => {
  const m = await mockDitto(t, { termsAccepted: true });
  const r = await ttyLogin(t, m, { bind: true, coldkeyWallet: "enc" }, { secrets: ["nope", ENCRYPTED_PASSWORD] });
  assert.equal(r.error, undefined, r.err);
  assert.equal(r.secretAsked.length, 2);
  assert.match(r.secretAsked[0], /Password for the coldkey of wallet enc \(not shown, never saved\)/);
  assert.match(r.err, /wrong password .*try again/);
  assert.equal(r.err.includes(ENCRYPTED_PASSWORD), false);
  assert.deepEqual(m.state.binds, [{ hotkey: BOB_SR, coldkey: CHARLIE_SR }]);
});

test("coldkey units: signatures, the btcli command and challenge checks", () => {
  // Hidden password input: backspace removes a whole astral character, not half of it.
  assert.deepEqual(hiddenInput({ value: "" }, "pa\u{1F511}\u007f\u007fs\r"), { value: "ps", end: "enter" });
  assert.deepEqual(hiddenInput({ value: "x" }, "\u{1F511}\u007f"), { value: "x", esc: undefined });
  assert.deepEqual(hiddenInput({ value: "x" }, "y\u0003z"), { value: "xy", end: "cancel" });
  // Arrow keys, F-keys and C1 controls never reach the password, even split across reads.
  assert.deepEqual(hiddenInput({ value: "" }, "a\u001b[Ab\u001bOPc\u001b[1;5Dd\u009be\r"), { value: "abcde", end: "enter" });
  const split = hiddenInput(hiddenInput({ value: "a" }, "\u001b["), "1;5Db\r");
  assert.deepEqual(split, { value: "ab", end: "enter" });
  // An ESC inside an unfinished sequence starts a new one.
  assert.deepEqual(hiddenInput({ value: "" }, "a\u001b[\u001b[Bb\u001b\u001b[Cc\r"), { value: "abc", end: "enter" });
  const sig = "ab".repeat(64);
  assert.equal(parseColdkeySignature(sig), `0x${sig}`);
  assert.equal(parseColdkeySignature(` 0X${sig.toUpperCase()} `), `0x${sig}`);
  for (const bad of ["", "0x", "ab".repeat(63), `${"ab".repeat(64)}zz`]) assert.throws(() => parseColdkeySignature(bad), /64 bytes/, bad);
  assert.equal(btcliSignCommand("it's", "w"), `btcli wallet sign --wallet-name 'w' --no-use-hotkey --message 'it'\\''s'`);
  assert.match(btcliSignCommand("m", "../x"), /--wallet-name <your-wallet>/);
  const ok = { challengeId: "c1", message: `heyditto.ai hotkey ${BOB_SR} coldkey ${CHARLIE_SR}` };
  assert.equal(checkChallenge(ok, BOB_SR, CHARLIE_SR), ok);
  for (const bad of [undefined, { ...ok, challengeId: "" }, { ...ok, challengeId: "a b" }, { ...ok, message: `${ok.message}‮` }, { ...ok, message: "x".repeat(1025) + BOB_SR + CHARLIE_SR }]) {
    assert.throws(() => checkChallenge(bad, BOB_SR, CHARLIE_SR));
  }
  assert.throws(() => checkChallenge(ok, BOB_SR, ALICE_SR), /does not name this hotkey and coldkey/);
});

const CONSENT = "This hotkey will be able to spend this account's balance (card credits included), use its memories, and sign it in to the app.";

/** The consent sentence sits right above the challenge text (one blank line between). */
function assertConsentAboveChallenge(text) {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /^ {2}heyditto\.ai wants you to /.test(l));
  assert.ok(at >= 2, `no challenge printed:\n${text}`);
  assert.equal(lines[at - 2], CONSENT, text);
  assert.equal(lines[at - 1], "");
  assert.equal(text.split(CONSENT).length - 1, 1, "shown once");
}

test("bind consent: the hotkey's powers are stated above the challenge without a terminal, at a terminal, and before --coldkey-wallet signs", async (t) => {
  // Without a terminal: printed with the btcli instructions.
  const m = await mockDitto(t, { termsAccepted: true });
  const { r } = await hotkeyLogin(t, m, ["--bind"]);
  assert.equal(r.status, 3, r.stderr);
  assertConsentAboveChallenge(r.stderr);
  assert.ok(r.stderr.indexOf(CONSENT) < r.stderr.indexOf("btcli wallet sign"), "before the signing instructions");

  // At a terminal: shown before the signature is asked for.
  const tm = await mockDitto(t, { termsAccepted: true });
  let seenAtPaste;
  const tty = await ttyLogin(t, tm, { bind: true }, { answers: [(text) => { seenAtPaste = text; return ""; }] });
  assert.equal(tty.error?.exitCode, 3);
  assertConsentAboveChallenge(seenAtPaste);

  // --coldkey-wallet signing locally: shown before the coldkey signs.
  const wm = await mockDitto(t, { termsAccepted: true });
  const w = await hotkeyLogin(t, wm, ["--bind", "--coldkey-wallet", "ck"]);
  assert.equal(w.r.status, 0, w.r.stderr);
  assertConsentAboveChallenge(w.r.stderr);
  assert.deepEqual(wm.state.binds, [{ hotkey: BOB_SR, coldkey: CHARLIE_SR }]);
});

test("bind errors: too many open challenges (429) and a malformed request (400) say what to do next", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true, challengeLimit: true });
  const { r } = await hotkeyLogin(t, m, ["--bind"]);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /HTTP 429 bind_challenge_limit/);
  assert.match(r.stderr, /Wait for them to expire \(they last 10 minutes\)/);
  assert.equal(r.stderr.includes(CONSENT), false, "no challenge, no consent text");

  const bad = await mockDitto(t, { termsAccepted: true, bindError: { status: 400, code: "invalid_request" } });
  const b = await hotkeyLogin(t, bad, ["--bind", "--coldkey-wallet", "ck"]);
  assert.equal(b.r.status, 1, b.r.stderr);
  assert.match(b.r.stderr, /HTTP 400 invalid_request/);
  assert.match(b.r.stderr, /copied whole.*fresh challenge.*update heyditto/s);
  assert.equal(bad.state.binds.length, 0);

  assert.match(accountErrorHint("bind_challenge_limit"), /wait|Wait/);
  assert.match(accountErrorHint("invalid_request"), /npm i -g @heyditto\/cli/);
});

test("a server without the bind routes is reported in plain words, with no internal issue key", async (t) => {
  const m = await mockDitto(t, { termsAccepted: true, noBindRoutes: true });
  const { r } = await hotkeyLogin(t, m, ["--bind", "--coldkey-wallet", "ck"]);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /Binding a hotkey with a coldkey signature is not available on this Ditto server yet \(hotkey accounts are not switched on\)\. Try again after the next server release\./);
  assert.doesNotMatch(r.stderr, /DITTO-\d/);
});
