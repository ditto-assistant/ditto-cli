// Loopback btauth/1 signing proxy and hotkey-login launcher for `heyditto claude` / `heyditto codex`.
// Uses only public substrate dev keys (//Alice, //Bob); no real funds or secrets.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { verifyRequest } from "../dist/gamma/btauth.js";
import { discover, InsufficientBalanceError, signedFetch, UntrustedOriginError } from "../dist/gamma/client.js";
import { loadHotkey } from "../dist/gamma/hotkey.js";
import {
  adaptiveClaudeMaxOutputTokens,
  EMPTY_BALANCE_MESSAGE,
  formatBalanceUsd,
  formatInsufficientBalanceMessage,
  gammaStartupLine,
  maskHotkey,
  startGammaProxy,
} from "../dist/gamma/proxy.js";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const ALICE_SR = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const BOB_SR = "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty";
const DEV_PHRASE = "bottom drive obey lake curtain smoke basket hold race lonely fit walk";

function tmpdir(prefix = "heyditto-gamma-proxy-") {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeWallet(root, wallet, hotkey, json) {
  const dir = path.join(root, wallet, "hotkeys");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, hotkey), JSON.stringify(json), { mode: 0o600 });
}

function runCLI(args, env = {}, cwd = undefined) {
  const {
    ANTHROPIC_CUSTOM_HEADERS: _h,
    ANTHROPIC_API_KEY: _k,
    ANTHROPIC_BASE_URL: _b,
    ANTHROPIC_AUTH_TOKEN: _t,
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: _m,
    CLAUDE_CODE_AUTO_MODE_SERVER: _a,
    CLAUDE_CODE_GATEWAY_HINT_HEADERS: _g,
    NO_COLOR: _nc,
    FORCE_COLOR: _fc,
    DITTO_API_KEY: _dk,
    DITTO_HOTKEY_MNEMONIC: _hm,
    DITTO_HOTKEY_SEED: _hs,
    ...parent
  } = process.env;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: { ...parent, ...env },
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

/** Local mock Ditto Router + services/OpenAPI/balance server that verifies btauth/1. */
async function startMockGammaRouter({
  receiver = BOB_SR,
  balanceUsd = "1.47",
  force402 = false,
  body402 = undefined,
  pricingModels = undefined,
  streamDelayMs = 0,
} = {}) {
  const seen = new Set();
  const requests = [];
  let base = "";

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, base);

    if (url.pathname === "/services.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        version: 1,
        name: "Mock Ditto",
        publishers: [{ netuid: 118, hotkey: receiver }],
        payments: [{ type: "gamma", signature: "btauth/1", balance: `${base}/balance` }],
        services: [{ type: "openapi", endpoint: `${base}/openapi.json` }],
        ...(pricingModels ? { pricing: `${base}/pricing.json` } : {}),
      }));
      return;
    }
    if (url.pathname === "/pricing.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ default_model: "openai/gpt-6-luna", models: pricingModels ?? [] }));
      return;
    }
    if (url.pathname === "/openapi.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        openapi: "3.1.0",
        servers: [{ url: base }],
        paths: { "/v1/messages": {}, "/v1/models": {}, "/v1/chat/completions": {} },
      }));
      return;
    }
    if (url.pathname === "/balance") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        hotkey: url.searchParams.get("hotkey") ?? "",
        credited_usd: balanceUsd,
        used_usd: "0",
        remaining_usd: balanceUsd,
      }));
      return;
    }
    if (url.pathname === "/v1/gamma/account") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "not_found", message: "gamma_coldkey_accounts off", status: 404 }));
      return;
    }

    let verified;
    try {
      verified = verifyRequest({
        headers: req.headersDistinct,
        method: req.method,
        target: req.url,
        body,
        receivers: [receiver],
        seen,
      });
    } catch (err) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: err.kind ?? "bad_auth", message: err.message } }));
      return;
    }

    requests.push({
      method: req.method,
      target: req.url,
      headers: { ...req.headers },
      bodyText: body.toString("utf8"),
      verified,
    });

    if (force402 && url.pathname !== "/v1/models") {
      res.writeHead(402, { "content-type": "application/json" });
      res.end(JSON.stringify(body402 ?? { error: "insufficient_balance", message: "This hotkey's Ditto balance is used up." }));
      return;
    }

    if (url.pathname === "/v1/models" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json", "x-ditto-endpoint": "bittensor-hotkey" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "anthropic/claude-sonnet-5.5" }] }));
      return;
    }
    if (url.pathname === "/v1/messages/count_tokens" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ input_tokens: 42 }));
      return;
    }
    if (url.pathname === "/v1/messages" && req.method === "POST") {
      const parsed = JSON.parse(body.toString("utf8"));
      if (parsed.stream) {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          "x-ditto-endpoint": "bittensor-hotkey",
        });
        res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1"}}\n\n');
        if (streamDelayMs > 0) await new Promise((r) => setTimeout(r, streamDelayMs));
        res.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\n');
        res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "x-ditto-endpoint": "bittensor-hotkey" });
      res.end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }] }));
      return;
    }
    if (url.pathname === "/v1/responses" && req.method === "POST") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ok"}\n\n');
      res.write('event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed"}}\n\n');
      res.end();
      return;
    }
    if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "chat_1", choices: [{ message: { role: "assistant", content: "ok" } }] }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  base = `http://127.0.0.1:${port}`;
  return {
    base,
    servicesUrl: `${base}/services.json`,
    requests,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

test("maskHotkey, formatBalanceUsd, and gammaStartupLine never expose full SS58", () => {
  assert.equal(maskHotkey(ALICE_SR), "5Grwva…utQY");
  assert.equal(maskHotkey("short"), "…");
  assert.equal(formatBalanceUsd("1.472146"), "$1.47");
  assert.equal(formatBalanceUsd("0"), "$0.00");
  assert.equal(formatBalanceUsd(""), undefined);
  assert.equal(formatBalanceUsd("not-a-number"), undefined);

  const line = gammaStartupLine("Claude Code", ALICE_SR, "1.472146");
  assert.equal(line, "Claude Code via Ditto Router · billed to hotkey 5Grwva…utQY (gamma) · balance $1.47");
  assert.ok(!line.includes(ALICE_SR), "startup line must not contain the full SS58");

  const noBalance = gammaStartupLine("Codex", ALICE_SR, undefined);
  assert.equal(noBalance, "Codex via Ditto Router · billed to hotkey 5Grwva…utQY (gamma)");
});

test("startGammaProxy binds loopback, enforces per-session bearer, and restricts routes", async () => {
  const router = await startMockGammaRouter();
  try {
    const alice = await loadHotkey({ hotkeyUri: "//Alice" }, true);
    const discovery = await discover({ servicesUrl: router.servicesUrl, allowUntrustedOrigin: true });
    const proxy = await startGammaProxy({
      client: { discovery, signer: alice.signer, hotkeyName: "alice" },
      sessionId: "sess-1",
      harness: "claude",
      harnessVersion: "2.1.330",
    });
    try {
      assert.match(proxy.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.match(proxy.token, /^ditto_gamma_[0-9a-f]{64}$/);

      // Missing auth -> 401 Anthropic envelope on /v1/messages, never calls upstream.
      const noAuth = await fetch(`${proxy.baseUrl}/v1/messages`, { method: "POST", body: "{}" });
      assert.equal(noAuth.status, 401);
      const noAuthBody = await noAuth.json();
      assert.equal(noAuthBody.type, "error");
      assert.equal(noAuthBody.error.type, "authentication_error");

      // Wrong bearer -> 401, even if x-api-key carries the right token (no fallback bypass).
      const wrongAuth = await fetch(`${proxy.baseUrl}/v1/messages`, {
        method: "POST",
        headers: { authorization: "Bearer wrong-token", "x-api-key": proxy.token },
        body: "{}",
      });
      assert.equal(wrongAuth.status, 401);

      // Disallowed paths (account routes, MCP, /api/hello) -> 404, never signed.
      for (const blockedPath of ["/v1/gamma/account", "/v1/mcp/ditto", "/api/hello"]) {
        const res = await fetch(`${proxy.baseUrl}${blockedPath}`, {
          method: "POST",
          headers: { authorization: `Bearer ${proxy.token}` },
          body: "{}",
        });
        assert.equal(res.status, 404, `${blockedPath} must be refused`);
      }

      // Disallowed method on allowed path -> 405 with Allow header.
      const wrongMethod = await fetch(`${proxy.baseUrl}/v1/messages`, {
        method: "GET",
        headers: { authorization: `Bearer ${proxy.token}` },
      });
      assert.equal(wrongMethod.status, 405);
      assert.equal(wrongMethod.headers.get("allow"), "POST");

      assert.equal(router.requests.length, 0, "unauthenticated/blocked requests must never hit upstream");
    } finally {
      await proxy.close();
    }

    // After close, loopback port no longer accepts connections.
    await assert.rejects(() => fetch(`${proxy.baseUrl}/v1/models`, {
      headers: { authorization: `Bearer ${proxy.token}` },
    }));
  } finally {
    await router.close();
  }
});

test("startGammaProxy rejects untrusted upstream origins when allowUntrustedOrigin is false", async () => {
  const alice = await loadHotkey({ hotkeyUri: "//Alice" }, true);
  await assert.rejects(
    () => startGammaProxy({
      client: {
        discovery: {
          servicesUrl: "https://api.heyditto.ai/api/v5/chain-gamma/public/services.json",
          netuid: 118,
          publishers: [BOB_SR],
          receiver: BOB_SR,
          openapiUrl: "https://router.heyditto.ai/v1/gamma/openapi.json",
          apiBase: "https://evil.example.test",
          balanceUrl: "https://api.heyditto.ai/api/v5/chain-gamma/public/balance",
          paths: [],
          allowUntrustedOrigin: false,
        },
        signer: alice.signer,
        hotkeyName: "alice",
      },
    }),
    UntrustedOriginError,
  );
});

test("startGammaProxy signs Messages, count_tokens, models, and Responses with btauth/1 and strips local secrets", async () => {
  const router = await startMockGammaRouter();
  try {
    for (const scheme of ["sr25519", "ed25519"]) {
      const alice = await loadHotkey({ hotkeyUri: "//Alice", crypto: scheme }, true);
      const discovery = await discover({ servicesUrl: router.servicesUrl, allowUntrustedOrigin: true });
      const proxy = await startGammaProxy({
        client: { discovery, signer: alice.signer, hotkeyName: "alice" },
        sessionId: "sess-default",
        harness: "claude",
        harnessVersion: "2.1.330",
      });
      try {
        // 1. POST /v1/messages?beta=true (via Authorization: Bearer) with spoofed headers
        const msgRes = await fetch(`${proxy.baseUrl}/v1/messages?beta=true`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${proxy.token}`,
            "content-type": "application/json",
            "anthropic-version": "2023-06-01",
            "anthropic-beta": "interleaved-thinking-2025-05-14",
            "x-claude-code-request-class": "main",
            "x-bittensor-hotkey": BOB_SR,
            cookie: "secret=do-not-forward",
          },
          body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(msgRes.status, 200);
        assert.equal(msgRes.headers.get("x-ditto-endpoint"), "bittensor-hotkey");
        const msgJson = await msgRes.json();
        assert.equal(msgJson.content[0].text, "ok");

        const last = router.requests.at(-1);
        assert.equal(last.target, "/v1/messages?beta=true");
        assert.equal(last.verified.hotkey, alice.address);
        assert.equal(last.verified.scheme, scheme);
        assert.equal(last.headers.authorization, undefined, "local bearer must not be forwarded");
        assert.equal(last.headers.cookie, undefined, "cookies must not be forwarded");
        assert.equal(last.headers["anthropic-beta"], "interleaved-thinking-2025-05-14");
        assert.equal(last.headers["x-claude-code-request-class"], "main");
        assert.equal(last.headers["x-ditto-session-id"], "sess-default");
        assert.equal(last.headers["x-ditto-harness"], "claude");
        assert.equal(last.headers["x-ditto-harness-version"], "2.1.330");

        // 2. POST /v1/messages/count_tokens (via x-api-key)
        const countRes = await fetch(`${proxy.baseUrl}/v1/messages/count_tokens`, {
          method: "POST",
          headers: { "x-api-key": proxy.token, "content-type": "application/json" },
          body: JSON.stringify({ model: "claude-sonnet-5-5", messages: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(countRes.status, 200);
        assert.deepEqual(await countRes.json(), { input_tokens: 42 });
        assert.equal(router.requests.at(-1).headers["x-api-key"], undefined);

        // 3. GET /v1/models
        const modelsRes = await fetch(`${proxy.baseUrl}/v1/models`, {
          headers: { authorization: `Bearer ${proxy.token}` },
        });
        assert.equal(modelsRes.status, 200);
        const modelsJson = await modelsRes.json();
        assert.equal(modelsJson.data[0].id, "anthropic/claude-sonnet-5.5");

        // 4. POST /v1/responses (Codex)
        const respRes = await fetch(`${proxy.baseUrl}/v1/responses`, {
          method: "POST",
          headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "gpt-6.2-sol", stream: true, input: [] }),
        });
        assert.equal(respRes.status, 200);
        const respSse = await respRes.text();
        assert.match(respSse, /response\.output_text\.delta/);
      } finally {
        await proxy.close();
      }
    }
  } finally {
    await router.close();
  }
});

test("startGammaProxy streams SSE incrementally without buffering until EOF", async () => {
  let releaseSecondChunk;
  const secondChunkGate = new Promise((resolve) => { releaseSecondChunk = resolve; });
  const seen = new Set();
  const alice = await loadHotkey({ hotkeyUri: "//Alice" }, true);

  const upstreamServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    verifyRequest({
      headers: req.headersDistinct,
      method: req.method,
      target: req.url,
      body: Buffer.concat(chunks),
      receivers: [BOB_SR],
      seen,
    });
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write('event: message_start\ndata: {"type":"message_start"}\n\n');
    await secondChunkGate;
    res.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n');
    res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    res.end();
  });
  await new Promise((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
  const upstreamBase = `http://127.0.0.1:${upstreamServer.address().port}`;

  const proxy = await startGammaProxy({
    client: {
      discovery: {
        servicesUrl: `${upstreamBase}/services.json`,
        netuid: 118,
        publishers: [BOB_SR],
        receiver: BOB_SR,
        openapiUrl: `${upstreamBase}/openapi.json`,
        apiBase: upstreamBase,
        balanceUrl: `${upstreamBase}/balance`,
        paths: [],
        allowUntrustedOrigin: true,
      },
      signer: alice.signer,
      hotkeyName: "alice",
    },
  });

  try {
    const res = await fetch(`${proxy.baseUrl}/v1/messages?beta=true`, {
      method: "POST",
      headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/event-stream/);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();

    // First chunk must arrive while the second chunk is still gated!
    const first = await reader.read();
    assert.equal(first.done, false);
    const firstText = decoder.decode(first.value);
    assert.match(firstText, /event: message_start/);

    releaseSecondChunk();
    let rest = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += decoder.decode(value, { stream: true });
    }
    assert.match(rest, /"text":"hi"/);
    assert.match(rest, /event: message_stop/);
  } finally {
    await proxy.close();
    await new Promise((resolve) => {
      upstreamServer.closeAllConnections();
      upstreamServer.close(() => resolve());
    });
  }
});

test("startGammaProxy maps upstream 402 insufficient_balance to clear wire-native errors", async () => {
  const router = await startMockGammaRouter({ balanceUsd: "0", force402: true });
  try {
    const alice = await loadHotkey({ hotkeyUri: "//Alice" }, true);
    const discovery = await discover({ servicesUrl: router.servicesUrl, allowUntrustedOrigin: true });
    const proxy = await startGammaProxy({
      client: { discovery, signer: alice.signer, hotkeyName: "alice" },
    });
    try {
      const claudeRes = await fetch(`${proxy.baseUrl}/v1/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(claudeRes.status, 402);
      const claudeErr = await claudeRes.json();
      assert.equal(claudeErr.type, "error");
      assert.equal(claudeErr.error.message, EMPTY_BALANCE_MESSAGE);
      assert.match(claudeErr.error.message, /heyditto gamma fund <amount> --wallet <wallet> --hotkey <hotkey>/);

      const codexRes = await fetch(`${proxy.baseUrl}/v1/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6.2-sol", input: [] }),
      });
      assert.equal(codexRes.status, 402);
      const codexErr = await codexRes.json();
      assert.equal(codexErr.error.code, "insufficient_balance");
      assert.equal(codexErr.error.message, EMPTY_BALANCE_MESSAGE);
    } finally {
      await proxy.close();
    }
  } finally {
    await router.close();
  }
});

test("startGammaProxy returns 413 for oversized bodies, 502 on signer failure, and SSE error on mid-stream timeout", async () => {
  let upstreamRelease;
  const upstreamHold = new Promise((resolve) => { upstreamRelease = resolve; });
  const upstreamServer = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write('event: message_start\ndata: {"type":"message_start"}\n\n');
    await upstreamHold;
    if (!res.writableEnded) res.end();
  });
  await new Promise((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
  const upstreamBase = `http://127.0.0.1:${upstreamServer.address().port}`;
  const discovery = {
    servicesUrl: `${upstreamBase}/services.json`,
    netuid: 118,
    publishers: [BOB_SR],
    receiver: BOB_SR,
    openapiUrl: `${upstreamBase}/openapi.json`,
    apiBase: upstreamBase,
    balanceUrl: `${upstreamBase}/balance`,
    paths: [],
    allowUntrustedOrigin: true,
  };

  try {
    // 1. Oversized request receives a clean HTTP 413 response rather than a connection reset.
    const alice = await loadHotkey({ hotkeyUri: "//Alice" }, true);
    const sizeProxy = await startGammaProxy({
      client: { discovery, signer: alice.signer, hotkeyName: "alice" },
      maxRequestBytes: 64,
    });
    try {
      const big = await fetch(`${sizeProxy.baseUrl}/v1/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${sizeProxy.token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-5-5", messages: [{ role: "user", content: "x".repeat(512) }] }),
      });
      assert.equal(big.status, 413);
      const err = await big.json();
      assert.equal(err.type, "error");
      assert.match(err.error.message, /maximum size/);
    } finally {
      await sizeProxy.close();
    }

    // 2. Signer failure returns HTTP 502 JSON without crashing the proxy.
    const badSignerProxy = await startGammaProxy({
      client: {
        discovery,
        signer: { address: ALICE_SR, scheme: "sr25519", sign() { throw new Error("hotkey locked"); } },
        hotkeyName: "alice",
      },
    });
    try {
      const res = await fetch(`${badSignerProxy.baseUrl}/v1/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${badSignerProxy.token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(res.status, 502);
      const err = await res.json();
      assert.equal(err.type, "error");
      assert.match(err.error.message, /hotkey locked/);
    } finally {
      await badSignerProxy.close();
    }

    // 3. Mid-stream SSE timeout emits an explicit `event: error` frame before closing.
    const timeoutProxy = await startGammaProxy({
      client: { discovery, signer: alice.signer, hotkeyName: "alice" },
      timeoutMs: 80,
    });
    try {
      const res = await fetch(`${timeoutProxy.baseUrl}/v1/messages?beta=true`, {
        method: "POST",
        headers: { authorization: `Bearer ${timeoutProxy.token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(res.status, 200);
      const body = await res.text();
      assert.match(body, /event: message_start/);
      assert.match(body, /event: error\ndata: \{.*"Ditto Router request timed out"/);

      const respStream = await fetch(`${timeoutProxy.baseUrl}/v1/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${timeoutProxy.token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6.2-sol", stream: true, input: [] }),
      });
      assert.equal(respStream.status, 200);
      const respBody = await respStream.text();
      assert.match(respBody, /event: error\ndata: \{"type":"error","code":"api_error","message":"Ditto Router request timed out"\}/);
    } finally {
      await timeoutProxy.close();
    }
  } finally {
    upstreamRelease();
    await new Promise((resolve) => {
      upstreamServer.closeAllConnections();
      upstreamServer.close(() => resolve());
    });
  }
});

test("heyditto claude and codex --dry-run work with a hotkey login and never expose full SS58", async () => {
  const router = await startMockGammaRouter({ balanceUsd: "1.472146" });
  const home = tmpdir("heyditto-gamma-home-");
  const configDir = path.join(home, ".heyditto");
  const wallets = path.join(home, ".bittensor", "wallets");
  writeWallet(wallets, "w", "h", { secretPhrase: `${DEV_PHRASE}//Alice`, ss58Address: ALICE_SR });
  try {
    const env = { HOME: home, DITTO_CONFIG_DIR: configDir, CLAUDE_CONFIG_DIR: path.join(home, ".claude") };
    const login = await runCLI([
      "login", "--hotkey", "w/h", "--wallet-path", wallets,
      "--services", router.servicesUrl, "--allow-untrusted-origin",
      "--no-bind", "--accept-terms",
    ], env);
    assert.equal(login.status, 0, login.stderr);

    // Claude --dry-run
    const claudeDry = await runCLI(["claude", "--dry-run", "--session", "gamma-sess-1"], env);
    assert.equal(claudeDry.status, 0, claudeDry.stderr);
    assert.match(claudeDry.stderr, /Claude Code via Ditto Router · billed to hotkey 5Grwva…utQY \(gamma\) · balance \$1\.47/);
    assert.ok(!claudeDry.stderr.includes(ALICE_SR), "stderr must not print full SS58");
    assert.ok(!claudeDry.stdout.includes(ALICE_SR), "dry-run JSON must not print full SS58");
    const claudePlan = JSON.parse(claudeDry.stdout);
    assert.equal(claudePlan.command, "claude");
    assert.equal(claudePlan.inference, "gamma");
    assert.equal(claudePlan.toolSurface, "none");
    assert.equal(claudePlan.remoteControl, false);
    assert.equal(claudePlan.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:<gamma-proxy>");
    assert.equal(claudePlan.env.ANTHROPIC_AUTH_TOKEN, "<session-token>");
    assert.equal(claudePlan.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "16384");
    assert.deepEqual(claudePlan.unsetEnv, ["ANTHROPIC_API_KEY"]);
    assert.equal(claudePlan.gamma.hotkey, "5Grwva…utQY");
    assert.equal(claudePlan.gamma.balanceUsd, "$1.47");

    // Codex --dry-run
    const codexDry = await runCLI(["codex", "--dry-run", "--session", "gamma-codex-1"], env);
    assert.equal(codexDry.status, 0, codexDry.stderr);
    assert.match(codexDry.stderr, /Codex via Ditto Router · billed to hotkey 5Grwva…utQY \(gamma\) · balance \$1\.47/);
    const codexPlan = JSON.parse(codexDry.stdout);
    assert.equal(codexPlan.command, "codex");
    assert.equal(codexPlan.inference, "gamma");
    assert.equal(codexPlan.toolSurface, "none");
    assert.equal(codexPlan.remoteControl, false);
    assert.equal(codexPlan.env.DITTO_INFERENCE_API_KEY, "<session-token>");
    assert.ok(codexPlan.args.includes('model_providers.ditto.base_url="http://127.0.0.1:<gamma-proxy>/v1"'));

    // Incompatible flags and unsupported harnesses fail cleanly.
    const headless = await runCLI(["claude", "--dry-run", "--headless"], env);
    assert.equal(headless.status, 1);
    assert.match(headless.stderr, /requires a Ditto API-key login/);

    const withEndpoint = await runCLI(["claude", "--dry-run", "--endpoint", "alpha"], env);
    assert.equal(withEndpoint.status, 1);
    assert.match(withEndpoint.stderr, /--endpoint applies to a Ditto API-key login/);

    const grok = await runCLI(["grok", "--dry-run"], env);
    assert.equal(grok.status, 1);
    assert.match(grok.stderr, /needs a Ditto API key login/);
  } finally {
    await router.close();
  }
});

test("heyditto claude and codex launch real child processes through the btauth/1 loopback proxy and shut it down on exit", async () => {
  const router = await startMockGammaRouter({ balanceUsd: "1.47" });
  const home = tmpdir("heyditto-gamma-launch-");
  const configDir = path.join(home, ".heyditto");
  const wallets = path.join(home, ".bittensor", "wallets");
  const binDir = path.join(home, "bin");
  mkdirSync(binDir, { recursive: true });
  writeWallet(wallets, "w", "h", { secretPhrase: `${DEV_PHRASE}//Alice`, ss58Address: ALICE_SR });

  // Fake `claude` binary that exercises Messages SSE, count_tokens, models, and auth check.
  const fakeClaude = path.join(binDir, "claude");
  writeFileSync(fakeClaude, `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("2.1.330 (Claude Code)"); process.exit(0); }
const base = process.env.ANTHROPIC_BASE_URL;
const token = process.env.ANTHROPIC_AUTH_TOKEN;
if (!base || !token || process.env.ANTHROPIC_API_KEY !== undefined) {
  console.error("bad env", { base, hasToken: Boolean(token), apiKey: process.env.ANTHROPIC_API_KEY });
  process.exit(2);
}
const unauth = await fetch(base + "/v1/messages", { method: "POST", body: "{}" });
if (unauth.status !== 401) { console.error("expected 401 got", unauth.status); process.exit(3); }
const count = await fetch(base + "/v1/messages/count_tokens", {
  method: "POST",
  headers: { authorization: "Bearer " + token, "content-type": "application/json" },
  body: JSON.stringify({ model: "claude-sonnet-5-5", messages: [{ role: "user", content: "hi" }] }),
});
const countJson = await count.json();
const msg = await fetch(base + "/v1/messages?beta=true", {
  method: "POST",
  headers: { authorization: "Bearer " + token, "content-type": "application/json", "anthropic-version": "2023-06-01" },
  body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 16, stream: true, messages: [{ role: "user", content: "ok" }] }),
});
const sse = await msg.text();
console.log(JSON.stringify({ base, count: countJson.input_tokens, hasOk: sse.includes('"text":"ok"') }));
`);
  chmodSync(fakeClaude, 0o755);

  // Fake `codex` binary that extracts base_url from -c args and posts to /v1/responses.
  const fakeCodex = path.join(binDir, "codex");
  writeFileSync(fakeCodex, `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("codex-cli 0.171.0"); process.exit(0); }
const token = process.env.DITTO_INFERENCE_API_KEY;
const baseArg = process.argv.find((a) => a.startsWith("model_providers.ditto.base_url="));
const base = JSON.parse(baseArg.slice("model_providers.ditto.base_url=".length));
const res = await fetch(base + "/responses", {
  method: "POST",
  headers: { authorization: "Bearer " + token, "content-type": "application/json" },
  body: JSON.stringify({ model: "gpt-6.2-sol", stream: true, input: [{ role: "user", content: "ok" }] }),
});
const text = await res.text();
console.log(JSON.stringify({ base, status: res.status, hasOk: text.includes('"delta":"ok"') }));
`);
  chmodSync(fakeCodex, 0o755);

  try {
    const env = {
      HOME: home,
      DITTO_CONFIG_DIR: configDir,
      CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
      PATH: `${binDir}:${process.env.PATH}`,
    };
    const login = await runCLI([
      "login", "--hotkey", "w/h", "--wallet-path", wallets,
      "--services", router.servicesUrl, "--allow-untrusted-origin",
      "--no-bind", "--accept-terms",
    ], env);
    assert.equal(login.status, 0, login.stderr);

    const claudeRun = await runCLI(["claude", "-p", "reply with ok"], env);
    assert.equal(claudeRun.status, 0, claudeRun.stderr);
    assert.match(claudeRun.stderr, /Claude Code via Ditto Router · billed to hotkey 5Grwva…utQY \(gamma\) · balance \$1\.47/);
    const claudeOut = JSON.parse(claudeRun.stdout.trim());
    assert.match(claudeOut.base, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(claudeOut.count, 42);
    assert.equal(claudeOut.hasOk, true);
    // Proxy must be closed after claude exits.
    await assert.rejects(() => fetch(`${claudeOut.base}/v1/models`));

    const codexRun = await runCLI(["codex", "-p", "reply with ok"], env);
    assert.equal(codexRun.status, 0, codexRun.stderr);
    assert.match(codexRun.stderr, /Codex via Ditto Router · billed to hotkey 5Grwva…utQY \(gamma\) · balance \$1\.47/);
    const codexOut = JSON.parse(codexRun.stdout.trim());
    assert.equal(codexOut.status, 200);
    assert.equal(codexOut.hasOk, true);
    await assert.rejects(() => fetch(`${codexOut.base}/models`));

    // Every upstream request was btauth/1-signed by Alice's hotkey.
    assert.equal(router.requests.length, 3);
    assert.deepEqual(router.requests.map((r) => r.target), [
      "/v1/messages/count_tokens",
      "/v1/messages?beta=true",
      "/v1/responses",
    ]);
    assert.ok(router.requests.every((r) => r.verified.hotkey === ALICE_SR));
  } finally {
    await router.close();
  }
});

test("adaptiveClaudeMaxOutputTokens scales cap with balance and model price", () => {
  const pricing = {
    default_model: "openai/gpt-6-luna",
    models: [
      { id: "anthropic/claude-opus-5.5", input_usd: 4.6, output_usd: 23 },
      { id: "anthropic/claude-sonnet-5.5", input_usd: 2.3, output_usd: 11.5 },
      { id: "anthropic/claude-haiku-5.5", input_usd: 0.115, output_usd: 0.575 },
      { id: "anthropic/claude-mythos-5", input_usd: 11.5, output_usd: 57.5 },
    ],
  };
  assert.equal(adaptiveClaudeMaxOutputTokens("2.00", undefined, pricing), 16384);
  assert.equal(adaptiveClaudeMaxOutputTokens("1.47", undefined, pricing), 16384);
  assert.equal(adaptiveClaudeMaxOutputTokens("0.94", undefined, pricing), 11264);
  assert.equal(adaptiveClaudeMaxOutputTokens("0.50", undefined, pricing), 6144);
  assert.equal(adaptiveClaudeMaxOutputTokens("0.20", undefined, pricing), 2048);
  assert.equal(adaptiveClaudeMaxOutputTokens("0.05", undefined, pricing), 1024);
  assert.equal(adaptiveClaudeMaxOutputTokens("0.50", "claude-sonnet-5-5", pricing), 12288);
  assert.equal(adaptiveClaudeMaxOutputTokens("0.50", "claude-haiku-5-5", pricing), 16384);
  assert.equal(adaptiveClaudeMaxOutputTokens("1.32", "anthropic/claude-mythos-5", pricing), 6144);
  assert.equal(adaptiveClaudeMaxOutputTokens(undefined, undefined, pricing), 16384);
  assert.equal(adaptiveClaudeMaxOutputTokens("0.50", undefined, undefined), 6144);
});

test("formatInsufficientBalanceMessage maps hold refusals accurately and never mislabels funded hotkeys as empty", async () => {
  // Truly empty balance keeps fallback empty message.
  assert.equal(
    formatInsufficientBalanceMessage(JSON.stringify({ error: "insufficient_balance", message: "used up", balance_usd: "0", available_usd: "0", required_usd: "0.50", model: "anthropic/claude-opus-5.5" })),
    EMPTY_BALANCE_MESSAGE,
  );
  // Funded hotkey below hold surfaces exact floor balance, ceil hold, model, and smaller-model hint.
  assert.equal(
    formatInsufficientBalanceMessage(JSON.stringify({ error: "insufficient_balance", message: "below", balance_usd: "1.321", available_usd: "1.321", required_usd: "1.324", model: "anthropic/claude-opus-5.5" })),
    "balance $1.32 is below this request's hold of $1.33 (anthropic/claude-opus-5.5). Fund more with `heyditto gamma fund`, or use a smaller model with -m claude-sonnet-5-5",
  );
  // Sub-cent positive balance prints <$0.01 instead of $0.00.
  assert.equal(
    formatInsufficientBalanceMessage(JSON.stringify({ error: "insufficient_balance", message: "below", balance_usd: "0.004", available_usd: "0.004", required_usd: "0.02", model: "anthropic/claude-sonnet-5.5" })),
    "balance <$0.01 is below this request's hold of $0.02 (anthropic/claude-sonnet-5.5). Fund more with `heyditto gamma fund`, or use a smaller model with -m claude-haiku-5-5",
  );
  // Haiku omits smaller-model suggestion.
  assert.equal(
    formatInsufficientBalanceMessage(JSON.stringify({ error: "insufficient_balance", message: "below", balance_usd: "0.01", available_usd: "0.01", required_usd: "0.03", model: "anthropic/claude-haiku-5.5" })),
    "balance $0.01 is below this request's hold of $0.03 (anthropic/claude-haiku-5.5). Fund more with `heyditto gamma fund`",
  );
  // In-flight hold refusal explains available vs held clearly.
  assert.match(
    formatInsufficientBalanceMessage(JSON.stringify({ error: "insufficient_balance", message: "held", balance_usd: "1.00", available_usd: "0.40", held_usd: "0.60", required_usd: "0.55", model: "anthropic/claude-opus-5.5" })),
    /available balance \$0\.40 \(\$0\.60 held by in-flight requests\) is below this request's hold of \$0\.55 \(anthropic\/claude-opus-5\.5\)/,
  );

  // End-to-end through startGammaProxy on both Anthropic and OpenAI wires.
  const router = await startMockGammaRouter({
    balanceUsd: "1.32",
    force402: true,
    body402: {
      error: "insufficient_balance",
      message: "This hotkey's balance ($1.32) is below this request's hold of $1.45 (anthropic/claude-opus-5.5).",
      balance_usd: "1.32",
      available_usd: "1.32",
      required_usd: "1.45",
      model: "anthropic/claude-opus-5.5",
    },
  });
  try {
    const alice = await loadHotkey({ hotkeyUri: "//Alice" }, true);
    const discovery = await discover({ servicesUrl: router.servicesUrl, allowUntrustedOrigin: true });
    const proxy = await startGammaProxy({
      client: { discovery, signer: alice.signer, hotkeyName: "alice" },
    });
    try {
      const claudeRes = await fetch(`${proxy.baseUrl}/v1/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 16384, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(claudeRes.status, 402);
      const claudeErr = await claudeRes.json();
      assert.equal(
        claudeErr.error.message,
        "balance $1.32 is below this request's hold of $1.45 (anthropic/claude-opus-5.5). Fund more with `heyditto gamma fund`, or use a smaller model with -m claude-sonnet-5-5",
      );

      const codexRes = await fetch(`${proxy.baseUrl}/v1/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6.3-astra", input: [] }),
      });
      assert.equal(codexRes.status, 402);
      const codexErr = await codexRes.json();
      assert.match(codexErr.error.message, /balance \$1\.32 is below this request's hold of \$1\.45/);
    } finally {
      await proxy.close();
    }
  } finally {
    await router.close();
  }
});

test("heyditto claude --dry-run sets adaptive CLAUDE_CODE_MAX_OUTPUT_TOKENS for small balances and respects caller overrides", async () => {
  const router = await startMockGammaRouter({
    balanceUsd: "0.50",
    pricingModels: [
      { id: "anthropic/claude-opus-5.5", input_usd: 4.6, output_usd: 23 },
      { id: "anthropic/claude-sonnet-5.5", input_usd: 2.3, output_usd: 11.5 },
    ],
  });
  const home = tmpdir("heyditto-gamma-adaptive-");
  const configDir = path.join(home, ".heyditto");
  const wallets = path.join(home, ".bittensor", "wallets");
  writeWallet(wallets, "w", "h", { secretPhrase: `${DEV_PHRASE}//Alice`, ss58Address: ALICE_SR });
  try {
    const env = { HOME: home, DITTO_CONFIG_DIR: configDir, CLAUDE_CONFIG_DIR: path.join(home, ".claude") };
    const login = await runCLI([
      "login", "--hotkey", "w/h", "--wallet-path", wallets,
      "--services", router.servicesUrl, "--allow-untrusted-origin",
      "--no-bind", "--accept-terms",
    ], env);
    assert.equal(login.status, 0, login.stderr);

    const opusDry = await runCLI(["claude", "--dry-run", "--session", "adapt-1"], env);
    assert.equal(opusDry.status, 0, opusDry.stderr);
    assert.equal(JSON.parse(opusDry.stdout).env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "6144");

    const sonnetDry = await runCLI(["claude", "--dry-run", "--session", "adapt-2", "-m", "claude-sonnet-5-5"], env);
    assert.equal(sonnetDry.status, 0, sonnetDry.stderr);
    assert.equal(JSON.parse(sonnetDry.stdout).env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "12288");

    const explicitDry = await runCLI(["claude", "--dry-run", "--session", "adapt-3"], { ...env, CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4096" });
    assert.equal(explicitDry.status, 0, explicitDry.stderr);
    assert.equal(JSON.parse(explicitDry.stdout).env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, undefined);
  } finally {
    await router.close();
  }
});

test("signedFetch 402 headline distinguishes positive, zero, and unknown balances including nested errors", async () => {
  const alice = await loadHotkey({ hotkeyUri: "//Alice" }, true);
  const cases = [
    {
      name: "flat positive balance",
      body: { error: "insufficient_balance", message: "below hold", balance_usd: "1.32", available_usd: "1.32" },
      want: /does not have enough available Ditto balance/,
    },
    {
      name: "nested object error with positive balance",
      body: { error: { code: "insufficient_balance", message: "below hold" }, balance_usd: "1.32" },
      want: /does not have enough available Ditto balance/,
    },
    {
      name: "explicit zero balance",
      body: { error: "insufficient_balance", message: "used up", balance_usd: "0", available_usd: "0" },
      want: /has no Ditto balance/,
    },
    {
      name: "unknown balance omits empty claim",
      body: { error: "insufficient_balance", message: "cannot pay" },
      want: /could not pay for this request/,
    },
  ];
  for (const tc of cases) {
    const router = await startMockGammaRouter({ balanceUsd: "1.32", force402: true, body402: tc.body });
    try {
      const discovery = await discover({ servicesUrl: router.servicesUrl, allowUntrustedOrigin: true });
      await assert.rejects(
        () => signedFetch({ discovery, signer: alice.signer, hotkeyName: "alice" }, "POST", new URL(`${discovery.apiBase}/v1/chat/completions`), { model: "x", messages: [] }),
        (err) => {
          assert.ok(err instanceof InsufficientBalanceError, tc.name);
          assert.match(err.message, tc.want, `${tc.name}: ${err.message}`);
          return true;
        },
      );
    } finally {
      await router.close();
    }
  }
});
