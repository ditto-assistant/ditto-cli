// Unit and integration tests for `heyditto gamma fund` (chain and HTTP mocked).
// Keys are the public substrate dev keys (//Alice, //Bob, //Charlie) and the
// test-only btcli-encrypted //Charlie fixture: nothing real or funded.
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { cryptoWaitReady, signatureVerify } from "@polkadot/util-crypto";
import { verifyRequest } from "../dist/gamma/btauth.js";
import {
  ChainDispatchError,
  ChainPoolRejectionError,
  ChainSubmissionUncertainError,
  FINNEY_ENDPOINT,
  GAMMA_UNIT,
  LOCAL_ENDPOINT,
  TAO_UNIT,
  TESTNET_ENDPOINT,
  findExtrinsicOutcomeOnApi,
  formatUnits,
  getHotkeyOwnerOnApi,
  isExplicitPoolRejectionError,
  parseDecimalUnits,
  resolveNetworkEndpoint,
  submitExtrinsicAndWait,
} from "../dist/gamma/chain.js";
import { canDecryptColdkey } from "../dist/gamma/coldkey.js";
import {
  cmdGammaFund,
  computeFundPlan,
  confirmationLine,
  formatDryRunJson,
  formatDryRunText,
  formatElapsed,
  formatFundSummaryJson,
  formatFundSummaryText,
  formatGammaApprox,
  formatTaoShort,
  formatUsd,
  parseRateTolerance,
  parseWaitTimeoutSeconds,
  quoteMintForGamma,
  readPendingGammaTxs,
  redactSS58InText,
  truncateHash,
  truncateSS58,
  waitForCredit,
} from "../dist/gamma/fund.js";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const ALICE_SR = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY"; // publisher
const BOB_SR = "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty"; // hotkey
const CHARLIE_SR = "5FLSigC9HGRKVhB9FiEo4Y3koPsNmBmLJbpXg2mp1hXcS59Y"; // coldkey
const DAVE_SR = "5DAAnrj7VHTznn2AWBemMuyBwZWs6FNFjdyVXUeYum3PTXFy"; // other coldkey
const ENCRYPTED_PASSWORD = "correct horse battery staple";
const MINT_TX = "0xabf3483c88dd8d505a6dfe5627cd15904d325f8aa8fa736c4f8cd4abfdeddc30";
const MINT_BLOCK = "0x1111111111111111111111111111111111111111111111111111111111111111";
const SPEND_TX = "0x8afaab44423072f7540a7712d1d160e69c9bd19ee480dac6388550f65d89dd60";
const SPEND_BLOCK = "0x2222222222222222222222222222222222222222222222222222222222222222";

const TERMS = {
  tosId: "tos-2026-12",
  tosVersion: "2026-12-01",
  tosUrl: "https://heyditto.ai/terms",
  tosText: "Short terms.",
  aiConsentVersion: "v4",
  aiConsentUrl: "https://heyditto.ai/ai",
  aiConsentText: "Short AI notice.",
};

function tmpdir() {
  return mkdtempSync(path.join(os.tmpdir(), "heyditto-gamma-fund-"));
}

function makeWallet(root, { encrypted = false } = {}) {
  const wallets = path.join(root, "wallets");
  const hotkeysDir = path.join(wallets, "demo", "hotkeys");
  mkdirSync(hotkeysDir, { recursive: true });
  writeFileSync(path.join(hotkeysDir, "ditto"), JSON.stringify({ secretPhrase: "//Bob", ss58Address: BOB_SR }));
  if (encrypted) {
    const fixture = fileURLToPath(new URL("./fixtures/btcli-coldkey-charlie/", import.meta.url));
    writeFileSync(path.join(wallets, "demo", "coldkey"), Buffer.from(readFileSync(path.join(fixture, "coldkey.base64"), "utf8"), "base64"));
    writeFileSync(path.join(wallets, "demo", "coldkeypub.txt"), readFileSync(path.join(fixture, "coldkeypub.txt")));
  } else {
    writeFileSync(path.join(wallets, "demo", "coldkey"), JSON.stringify({ secretPhrase: "//Charlie", ss58Address: CHARLIE_SR }));
    writeFileSync(path.join(wallets, "demo", "coldkeypub.txt"), JSON.stringify({ ss58Address: CHARLIE_SR }));
  }
  return wallets;
}

/** Deterministic mock GammaChain with configurable deposit, price curve, fees, and failures. */
function mockChain(opts = {}) {
  const {
    endpoint = FINNEY_ENDPOINT,
    deposit = null,
    getDepositFn = null,
    gammaSpent = 0n,
    getGammaSpentFn = null,
    hasService = true,
    hotkeyOwner = null,
    taoUsdPriceScaled = 144_000_000_000n, // $144/TAO
    freeTaoRao = 5_000_000_000n, // 5 TAO
    feeRao = 663_046n,
    minTaoRaoForSim = 700_000n, // below ~0.1 gamma -> AmountTooLow
    simError = null,
    mintError = null,
    mintBroadcastInfo = null,
    spendError = null,
    spendBroadcastInfo = null,
    findExtrinsicOutcomeFn = null,
    slippageBpsPerTao = 0n,
  } = opts;

  const calls = {
    simMintGamma: [],
    estimateMintFeeRao: [],
    submitMintGamma: [],
    submitSpendGamma: [],
    findExtrinsicOutcome: [],
    getGammaSpent: [],
    disconnected: 0,
  };

  return {
    calls,
    chain: {
      endpoint,
      async getDeposit(netuid, hotkey, queryOpts) {
        if (getDepositFn) return getDepositFn(netuid, hotkey, queryOpts);
        return deposit;
      },
      async getGammaSpent(netuid, serviceHotkey, hotkey, queryOpts) {
        calls.getGammaSpent.push({ netuid, serviceHotkey, hotkey, queryOpts });
        if (getGammaSpentFn) return getGammaSpentFn(netuid, serviceHotkey, hotkey, queryOpts);
        return gammaSpent;
      },
      async hasService() { return hasService; },
      async getHotkeyOwner() { return hotkeyOwner; },
      async getTaoUsdPriceScaled() { return taoUsdPriceScaled; },
      async getFreeTaoRao() { return freeTaoRao; },
      async simMintGamma(netuid, taoRao) {
        calls.simMintGamma.push({ netuid, taoRao });
        if (simError) throw simError;
        if (taoRao < minTaoRaoForSim) {
          throw new ChainDispatchError("AmountTooLow", "chain rejected mint quote (subtensorModule.AmountTooLow: Stake amount is too low.)");
        }
        const price = taoUsdPriceScaled ?? 144_000_000_000n;
        // 0.16% swap fee + optional slippage concavity.
        const effectiveTao = (taoRao * 9984n) / 10000n;
        const slippageDenom = 10_000n + (slippageBpsPerTao * taoRao) / TAO_UNIT;
        const gammaUnits = (effectiveTao * price * 10_000n) / (TAO_UNIT * slippageDenom);
        return {
          alphaBurnedRao: taoRao * 355n,
          taoValueRao: effectiveTao,
          gammaUnits,
        };
      },
      async estimateMintFeeRao(params) {
        calls.estimateMintFeeRao.push(params);
        return feeRao;
      },
      async submitMintGamma(params) {
        calls.submitMintGamma.push({
          signer: params.coldkeyPair.address,
          hotkey: params.hotkey,
          netuid: params.netuid,
          taoRao: params.taoRao,
          minGammaOut: params.minGammaOut,
        });
        if (mintBroadcastInfo && params.onBroadcast) await params.onBroadcast(mintBroadcastInfo);
        if (mintError) throw typeof mintError === "function" ? mintError(params) : mintError;
        const q = await this.simMintGamma(params.netuid, params.taoRao);
        return {
          txHash: MINT_TX,
          blockHash: MINT_BLOCK,
          blockNumber: 9729482,
          minted: {
            taoRao: params.taoRao,
            alphaRao: q.alphaBurnedRao,
            valueRao: q.taoValueRao,
            gammaUnits: q.gammaUnits,
          },
        };
      },
      async submitSpendGamma(params) {
        calls.submitSpendGamma.push({
          signer: params.hotkeyPair.address,
          serviceHotkey: params.serviceHotkey,
          netuid: params.netuid,
          gammaUnits: params.gammaUnits,
        });
        if (spendBroadcastInfo && params.onBroadcast) await params.onBroadcast(spendBroadcastInfo);
        if (spendError) throw typeof spendError === "function" ? spendError(params) : spendError;
        return {
          txHash: SPEND_TX,
          blockHash: SPEND_BLOCK,
          blockNumber: 9729483,
          spent: { gammaUnits: params.gammaUnits },
        };
      },
      async findExtrinsicOutcome(params) {
        calls.findExtrinsicOutcome.push(params);
        if (findExtrinsicOutcomeFn) return findExtrinsicOutcomeFn(params);
        return { status: "pending", finalizedBlockNumber: 9729485, scannedUpToBlockNumber: 9729485, completeRange: true };
      },
      async disconnect() {
        calls.disconnected += 1;
      },
    },
  };
}

/** Local HTTP server playing services.json, public balance (stepped per poll), and Router account routes. */
async function mockDittoServer(t, opts = {}) {
  const {
    routes = false,
    balanceSequence = [{ credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" }],
    termsAccepted = false,
    coldkeyProof = "owner",
    accountError = null,
  } = opts;

  let balanceIdx = 0;
  const seen = new Set();
  const state = { requests: [], bound: false, coldkey: null, accepted: termsAccepted, challenges: new Map() };
  let base;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const text = body.toString("utf8");
      state.requests.push({ method: req.method, url: req.url, body: text });
      const json = (status, value) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      const u = new URL(req.url, base);
      if (u.pathname === "/services.json") {
        return json(200, {
          name: "Ditto",
          publishers: [{ netuid: 118, hotkey: ALICE_SR }],
          services: [{ type: "openapi", endpoint: `${base}/openapi.json` }],
          payments: [{ type: "gamma", signature: "btauth/1", balance: `${base}/balance` }],
          pricing: `${base}/pricing.json`,
        });
      }
      if (u.pathname === "/openapi.json") return json(200, { openapi: "3.1.0", servers: [{ url: base }], paths: {} });
      if (u.pathname === "/pricing.json") return json(200, { default_model: "test/default" });
      if (u.pathname === "/balance") {
        const hk = u.searchParams.get("hotkey");
        const entry = balanceSequence[Math.min(balanceIdx, balanceSequence.length - 1)];
        balanceIdx += 1;
        return json(200, { hotkey: hk, ...entry });
      }
      if (u.pathname === "/v1/gamma/terms" && req.method === "GET") {
        return routes ? json(200, TERMS) : json(404, { error: { code: "not_found" } });
      }
      if (!routes) return json(404, { error: { code: "not_found" } });

      let caller;
      try {
        caller = verifyRequest({ headers: req.headers, method: req.method, target: req.url, body, receivers: [ALICE_SR], seen });
      } catch (e) {
        return json(401, { error: { code: e.kind ?? "malformed_auth", message: e.message } });
      }
      const account = () => ({
        uid: `hotkey_${caller.hotkey}`,
        coldkey: state.bound ? state.coldkey : CHARLIE_SR,
        coldkeyProof: state.bound ? "owner" : coldkeyProof,
        bound: state.bound,
        hotkeys: [{ ss58: caller.hotkey }],
        balanceUsd: "2.00",
        terms: { accepted: state.accepted, tosVersion: state.accepted ? TERMS.tosVersion : null, aiConsentVersion: state.accepted ? "v4" : null },
      });
      if (u.pathname === "/v1/gamma/account" && req.method === "GET") {
        if (accountError) {
          return json(accountError.status, { error: { code: accountError.code, message: accountError.message } });
        }
        return json(200, account());
      }
      if (u.pathname === "/v1/gamma/account/bind-challenges" && req.method === "POST") {
        const b = JSON.parse(text);
        const challengeId = `ch-${state.challenges.size + 1}`;
        const message = `heyditto.ai wants you to add hotkey ${caller.hotkey} to the Ditto account of coldkey ${b.coldkey}. Nonce: ${challengeId}.`;
        state.challenges.set(challengeId, { hotkey: caller.hotkey, coldkey: b.coldkey, message });
        return json(200, { challengeId, message, expiresAt: new Date(Date.now() + 600_000).toISOString() });
      }
      if (u.pathname === "/v1/gamma/account/bind" && req.method === "POST") {
        const b = JSON.parse(text);
        const c = state.challenges.get(b.challengeId);
        const r = signatureVerify(new TextEncoder().encode(c.message), b.coldkeySignature, c.coldkey);
        if (!r.isValid) return json(401, { error: { code: "coldkey_signature_invalid" } });
        state.bound = true;
        state.coldkey = c.coldkey;
        return json(200, account());
      }
      if (u.pathname === "/v1/gamma/account/terms/accept" && req.method === "POST") {
        state.accepted = true;
        return json(200, { accepted: true, acceptedAt: "2026-12-15T12:00:00Z" });
      }
      json(404, { error: { code: "not_found" } });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { base, services: `${base}/services.json`, state };
}

function captureIO({ isTTY = false, answers = [], secrets = [] } = {}) {
  let stdout = "";
  let stderr = "";
  const asked = [];
  const secretPrompts = [];
  let answerIdx = 0;
  let secretIdx = 0;
  return {
    io: {
      isTTY,
      async ask(question) {
        asked.push(question);
        return answers[answerIdx++] ?? "";
      },
      async askSecret(question) {
        secretPrompts.push(question);
        return secrets[secretIdx++] ?? "";
      },
      out(text) { stdout += text; },
      err(text) { stderr += text; },
    },
    get stdout() { return stdout; },
    get stderr() { return stderr; },
    asked,
    secretPrompts,
  };
}

function withTempConfigDir(t, root) {
  const prev = process.env.DITTO_CONFIG_DIR;
  const cfgDir = path.join(root, "cfg");
  process.env.DITTO_CONFIG_DIR = cfgDir;
  t.after(() => {
    if (prev === undefined) delete process.env.DITTO_CONFIG_DIR;
    else process.env.DITTO_CONFIG_DIR = prev;
  });
  return cfgDir;
}

function assertNoFullSS58(text) {
  for (const addr of [ALICE_SR, BOB_SR, CHARLIE_SR, DAVE_SR]) {
    assert.equal(text.includes(addr), false, `full SS58 ${addr} leaked into default output:\n${text}`);
  }
}

// ---------------------------------------------------------------------------
// Formatting, truncation, and parsing

test("formatting and truncation helpers produce camera-friendly output", () => {
  assert.equal(truncateSS58(BOB_SR), "5FHneW…94ty");
  assert.equal(truncateSS58(ALICE_SR), "5Grwva…utQY");
  assert.equal(truncateSS58("short"), "short");

  assert.equal(truncateHash(MINT_TX), "0xabf348…dc30");
  assert.equal(truncateHash(SPEND_TX), "0x8afaab…dd60");

  const redacted = redactSS58InText(`Hotkey ${BOB_SR} bound to ${CHARLIE_SR}; tx ${MINT_TX}`);
  assert.equal(redacted, `Hotkey 5FHneW…94ty bound to 5FLSig…S59Y; tx ${MINT_TX}`);

  assert.equal(formatUsd("2"), "$2.00");
  assert.equal(formatUsd("2.000000000"), "$2.00");
  assert.equal(formatUsd("3.75"), "$3.75");
  assert.equal(formatUsd("0.052375068"), "$0.05");
  assert.equal(formatUsd("0.005"), "$0.005");

  assert.equal(formatTaoShort(13_900_000n), "0.0139");
  assert.equal(formatTaoShort(663_046n), "0.0007");
  assert.equal(formatTaoShort(50_000n), "0.00005");
  assert.equal(formatGammaApprox(2_000_000_000n), "2.0");
  assert.equal(formatGammaApprox(2_020_000_000n), "2.02");
  assert.equal(formatElapsed(0), "0s");
  assert.equal(formatElapsed(12_400), "12s");
  assert.equal(formatElapsed(74_900), "1m 14s");

  assert.equal(parseDecimalUnits("2", "amount"), 2_000_000_000n);
  assert.equal(parseDecimalUnits("0.1", "amount"), 100_000_000n);
  assert.equal(parseDecimalUnits("1.23456789", "amount"), 1_234_567_890n);
  assert.equal(formatUnits(1_234_567_890n), "1.23456789");
  for (const bad of ["", "0", "-1", "1e2", "abc", "1.0000000001"]) {
    assert.throws(() => parseDecimalUnits(bad, "amount"), /amount/, bad);
  }
});

test("network resolution and option validation", () => {
  assert.equal(resolveNetworkEndpoint(undefined, {}), FINNEY_ENDPOINT);
  assert.equal(resolveNetworkEndpoint("finney", {}), FINNEY_ENDPOINT);
  assert.equal(resolveNetworkEndpoint(FINNEY_ENDPOINT, {}), FINNEY_ENDPOINT);
  assert.equal(resolveNetworkEndpoint("test", {}), TESTNET_ENDPOINT);
  assert.equal(resolveNetworkEndpoint("local", {}), LOCAL_ENDPOINT);
  assert.equal(resolveNetworkEndpoint(undefined, { BT_SUBTENSOR_CHAIN_ENDPOINT: "ws://127.0.0.1:9944" }), LOCAL_ENDPOINT);
  assert.equal(resolveNetworkEndpoint("wss://custom.node.example/ws", {}), "wss://custom.node.example/ws");
  assert.throws(() => resolveNetworkEndpoint("https://finney.example"), /wss:\/\/ or ws:\/\//);
  assert.throws(() => resolveNetworkEndpoint("wss://user:pass@node.example"), /credentials/);
  assert.throws(() => resolveNetworkEndpoint("not-a-network"), /finney, test, local/);

  assert.equal(parseRateTolerance(undefined), 0.05);
  assert.equal(parseRateTolerance("0.02"), 0.02);
  for (const bad of ["0", "1", "-0.1", "abc", ""]) assert.throws(() => parseRateTolerance(bad), /--rate-tolerance/);

  assert.equal(parseWaitTimeoutSeconds(undefined), 240);
  assert.equal(parseWaitTimeoutSeconds("60"), 60);
  for (const bad of ["0", "-5", "9999", "abc"]) assert.throws(() => parseWaitTimeoutSeconds(bad), /--wait-timeout/);
});

// ---------------------------------------------------------------------------
// Plan computation and mint quoting

test("computeFundPlan quotes the shortfall with margin, tolerance, and fee", async () => {
  const { chain } = mockChain({
    deposit: { netuid: 118, hotkey: BOB_SR, coldkey: CHARLIE_SR, balanceUnits: 500_000_000n, dailySpendCapUnits: null, spendableUnits: 500_000_000n },
  });
  const plan = await computeFundPlan({
    chain,
    netuid: 118,
    hotkeyAddress: BOB_SR,
    publisherAddress: ALICE_SR,
    spendGammaUnits: 2n * GAMMA_UNIT,
    coldkeyAddress: CHARLIE_SR,
    rateTolerance: 0.05,
  });
  assert.ok(plan.mint);
  assert.equal(plan.mint.shortfallUnits, 1_500_000_000n);
  assert.equal(plan.mint.effectiveShortfallUnits, 1_500_000_000n);
  // 1% margin on 1.5 gamma = 1.515 gamma.
  assert.equal(plan.mint.targetGammaUnits, 1_515_000_000n);
  assert.ok(plan.mint.quotedGammaUnits >= plan.mint.targetGammaUnits);
  // minGammaOut is never below shortfall, so spend_gamma cannot fail after burning TAO.
  assert.ok(plan.mint.minGammaOutUnits >= plan.mint.shortfallUnits);
  assert.equal(plan.mint.feeRao, 663_046n);
  assert.equal(plan.mint.totalTaoRao, plan.mint.taoRao + 663_046n);
  assert.equal(plan.insufficientTao, false);
  assert.match(confirmationLine(plan), /^Mint ≈1\.5\d gamma for τ0\.010\d \(fee τ0\.0007\) and spend 2 gamma at Ditto\? \[Y\/n\] $/);

  // Tight rate tolerance raises minGammaOut above shortfall.
  const tight = await computeFundPlan({
    chain,
    netuid: 118,
    hotkeyAddress: BOB_SR,
    publisherAddress: ALICE_SR,
    spendGammaUnits: 2n * GAMMA_UNIT,
    coldkeyAddress: CHARLIE_SR,
    rateTolerance: 0.002,
  });
  assert.ok(tight.mint.minGammaOutUnits > tight.mint.shortfallUnits);
});

test("computeFundPlan bumps tiny shortfalls (<0.1 gamma) to the 0.1 gamma chain minimum", async () => {
  const { chain } = mockChain({
    deposit: { netuid: 118, hotkey: BOB_SR, coldkey: CHARLIE_SR, balanceUnits: 1_950_000_000n, dailySpendCapUnits: null, spendableUnits: 1_950_000_000n },
  });
  const plan = await computeFundPlan({
    chain,
    netuid: 118,
    hotkeyAddress: BOB_SR,
    publisherAddress: ALICE_SR,
    spendGammaUnits: 2n * GAMMA_UNIT,
    coldkeyAddress: CHARLIE_SR,
    rateTolerance: 0.05,
  });
  assert.ok(plan.mint);
  assert.equal(plan.mint.shortfallUnits, 50_000_000n);
  assert.equal(plan.mint.effectiveShortfallUnits, 100_000_000n);
  assert.ok(plan.mint.quotedGammaUnits >= 101_000_000n);
  assert.ok(plan.mint.minGammaOutUnits >= 100_000_000n);
});

test("quoteMintForGamma handles missing oracle guess, AmountTooLow probes, and AMM concavity", async () => {
  const { chain, calls } = mockChain({
    taoUsdPriceScaled: null,
    minTaoRaoForSim: 10_000_000n,
    slippageBpsPerTao: 500n,
  });
  const q = await quoteMintForGamma(chain, 118, 2n * GAMMA_UNIT, 0.05, 0.01);
  assert.ok(calls.simMintGamma.length >= 2);
  assert.ok(q.quote.gammaUnits >= q.targetGammaUnits);
  assert.ok(q.minGammaOutUnits >= 2n * GAMMA_UNIT);

  const failing = mockChain({
    simError: new ChainDispatchError("TaoUsdPriceUnavailable", "chain rejected mint quote (subtensorModule.TaoUsdPriceUnavailable)"),
  });
  await assert.rejects(quoteMintForGamma(failing.chain, 118, 2n * GAMMA_UNIT), /TaoUsdPriceUnavailable/);
});

test("computeFundPlan skips the mint when the deposit already holds enough spendable gamma", async () => {
  const { chain, calls } = mockChain({
    deposit: { netuid: 118, hotkey: BOB_SR, coldkey: CHARLIE_SR, balanceUnits: 5n * GAMMA_UNIT, dailySpendCapUnits: null, spendableUnits: 5n * GAMMA_UNIT },
  });
  const plan = await computeFundPlan({
    chain,
    netuid: 118,
    hotkeyAddress: BOB_SR,
    publisherAddress: ALICE_SR,
    spendGammaUnits: 2n * GAMMA_UNIT,
    coldkeyAddress: CHARLIE_SR,
    rateTolerance: 0.05,
  });
  assert.equal(plan.mint, null);
  assert.equal(calls.simMintGamma.length, 0);
  assert.equal(calls.estimateMintFeeRao.length, 0);
  assert.equal(confirmationLine(plan), "Spend 2 gamma from on-chain deposit at Ditto (no mint needed)? [Y/n] ");

  // Dust spend (<0.1) is allowed only when emptying the exact deposit balance.
  const dust = mockChain({
    deposit: { netuid: 118, hotkey: BOB_SR, coldkey: CHARLIE_SR, balanceUnits: 50_000_000n, dailySpendCapUnits: null, spendableUnits: 50_000_000n },
  });
  const dustPlan = await computeFundPlan({
    chain: dust.chain, netuid: 118, hotkeyAddress: BOB_SR, publisherAddress: ALICE_SR,
    spendGammaUnits: 50_000_000n, coldkeyAddress: CHARLIE_SR, rateTolerance: 0.05,
  });
  assert.equal(dustPlan.mint, null);

  await assert.rejects(computeFundPlan({
    chain, netuid: 118, hotkeyAddress: BOB_SR, publisherAddress: ALICE_SR,
    spendGammaUnits: 50_000_000n, coldkeyAddress: CHARLIE_SR, rateTolerance: 0.05,
  }), /at least 0\.1 gamma/);
});

test("computeFundPlan blocks invalid services, wrong owners, and restrictive daily spend caps", async () => {
  await assert.rejects(computeFundPlan({
    chain: mockChain({ hasService: false }).chain,
    netuid: 118, hotkeyAddress: BOB_SR, publisherAddress: ALICE_SR,
    spendGammaUnits: 2n * GAMMA_UNIT, coldkeyAddress: CHARLIE_SR, rateTolerance: 0.05,
  }), /no service registered/);

  await assert.rejects(computeFundPlan({
    chain: mockChain({
      deposit: { netuid: 118, hotkey: BOB_SR, coldkey: DAVE_SR, balanceUnits: 0n, dailySpendCapUnits: null, spendableUnits: 0n },
    }).chain,
    netuid: 118, hotkeyAddress: BOB_SR, publisherAddress: ALICE_SR,
    spendGammaUnits: 2n * GAMMA_UNIT, coldkeyAddress: CHARLIE_SR, rateTolerance: 0.05,
  }), /belongs to another coldkey/);

  await assert.rejects(computeFundPlan({
    chain: mockChain({ hotkeyOwner: DAVE_SR }).chain,
    netuid: 118, hotkeyAddress: BOB_SR, publisherAddress: ALICE_SR,
    spendGammaUnits: 2n * GAMMA_UNIT, coldkeyAddress: CHARLIE_SR, rateTolerance: 0.05,
  }), /owned on chain by coldkey/);

  await assert.rejects(computeFundPlan({
    chain: mockChain({
      deposit: { netuid: 118, hotkey: BOB_SR, coldkey: CHARLIE_SR, balanceUnits: 0n, dailySpendCapUnits: 0n, spendableUnits: 0n },
    }).chain,
    netuid: 118, hotkeyAddress: BOB_SR, publisherAddress: ALICE_SR,
    spendGammaUnits: 2n * GAMMA_UNIT, coldkeyAddress: CHARLIE_SR, rateTolerance: 0.05,
  }), /daily spend cap of 0/);

  await assert.rejects(computeFundPlan({
    chain: mockChain({
      deposit: { netuid: 118, hotkey: BOB_SR, coldkey: CHARLIE_SR, balanceUnits: 0n, dailySpendCapUnits: 1n * GAMMA_UNIT, spendableUnits: 0n },
    }).chain,
    netuid: 118, hotkeyAddress: BOB_SR, publisherAddress: ALICE_SR,
    spendGammaUnits: 2n * GAMMA_UNIT, coldkeyAddress: CHARLIE_SR, rateTolerance: 0.05,
  }), /daily spend cap is 1 gamma/);

  await assert.rejects(computeFundPlan({
    chain: mockChain({
      deposit: { netuid: 118, hotkey: BOB_SR, coldkey: CHARLIE_SR, balanceUnits: 3n * GAMMA_UNIT, dailySpendCapUnits: 5n * GAMMA_UNIT, spendableUnits: 1n * GAMMA_UNIT },
    }).chain,
    netuid: 118, hotkeyAddress: BOB_SR, publisherAddress: ALICE_SR,
    spendGammaUnits: 2n * GAMMA_UNIT, coldkeyAddress: CHARLIE_SR, rateTolerance: 0.05,
  }), /allows spending only 1 gamma/);
});

// ---------------------------------------------------------------------------
// Summary truncation and JSON output

test("summary and dry-run text never print a full SS58 while JSON includes full values", async () => {
  const { chain } = mockChain();
  const plan = await computeFundPlan({
    chain, netuid: 118, hotkeyAddress: BOB_SR, publisherAddress: ALICE_SR,
    spendGammaUnits: 2n * GAMMA_UNIT, coldkeyAddress: CHARLIE_SR, rateTolerance: 0.05,
  });

  const dryText = formatDryRunText(plan, "demo/ditto");
  assertNoFullSS58(dryText);
  assert.match(dryText, /Hotkey:\s+5FHneW…94ty \(demo\/ditto\)/);
  assert.match(dryText, /Ditto:\s+5Grwva…utQY \(netuid 118\)/);

  const dryJson = formatDryRunJson(plan);
  assert.equal(dryJson.hotkey, BOB_SR);
  assert.equal(dryJson.coldkey, CHARLIE_SR);
  assert.equal(dryJson.publisher, ALICE_SR);
  assert.equal(dryJson.mint.skipped, false);

  const summary = {
    network: FINNEY_ENDPOINT,
    netuid: 118,
    hotkeyAddress: BOB_SR,
    coldkeyAddress: CHARLIE_SR,
    publisherAddress: ALICE_SR,
    walletLabel: "demo/ditto",
    depositBeforeSpendableUnits: 0n,
    mint: {
      skipped: false,
      taoRao: 13_900_000n,
      feeRao: 800_000n,
      gammaUnits: 2_020_000_000n,
      txHash: MINT_TX,
      blockHash: MINT_BLOCK,
      blockNumber: 9729482,
    },
    spend: {
      gammaUnits: 2n * GAMMA_UNIT,
      txHash: SPEND_TX,
      blockHash: SPEND_BLOCK,
      blockNumber: 9729483,
    },
    balance: { hotkey: BOB_SR, credited_usd: "2.00", used_usd: "0.00", remaining_usd: "2.00" },
    login: { saved: true, bound: false, hotkeyAccountsEnabled: false, notes: [] },
  };

  const text = formatFundSummaryText(summary);
  assertNoFullSS58(text);
  assert.match(text, /Hotkey:\s+5FHneW…94ty \(demo\/ditto\)/);
  assert.match(text, /Mint:\s+2\.02 gamma for τ0\.0139 \(fee τ0\.0008\) · 0xabf348…dc30 \(#9729482\)/);
  assert.match(text, /Spend:\s+2 gamma at Ditto · 0x8afaab…dd60 \(#9729483\)/);
  assert.match(text, /Balance: \$2\.00/);
  assert.match(text, /Next:\s+heyditto claude/);

  const json = formatFundSummaryJson(summary);
  assert.equal(json.hotkey, BOB_SR);
  assert.equal(json.coldkey, CHARLIE_SR);
  assert.equal(json.publisher, ALICE_SR);
  assert.equal(json.mint.txHash, MINT_TX);
  assert.equal(json.spend.txHash, SPEND_TX);
  assert.equal(json.balance.remaining_usd, "2.00");
  assert.equal(json.next, "heyditto claude");
});

// ---------------------------------------------------------------------------
// End-to-end cmdGammaFund with mocked chain and local HTTP server

test("cmdGammaFund full flow: mint, spend, poll credit, save login, camera-friendly output with no full SS58", async (t) => {
  await cryptoWaitReady();
  const root = tmpdir();
  const cfgDir = withTempConfigDir(t, root);
  const wallets = makeWallet(root);
  const server = await mockDittoServer(t, {
    routes: false,
    balanceSequence: [
      { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" }, // baseline
      { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" }, // poll 1
      { credited_usd: "2.00", used_usd: "0.00", remaining_usd: "2.00" }, // poll 2
    ],
  });
  const { chain, calls } = mockChain();
  const cap = captureIO({ isTTY: true, answers: [""] });

  await cmdGammaFund("2", {
    wallet: "demo",
    hotkey: "ditto",
    walletPath: wallets,
    services: server.services,
    allowUntrustedOrigin: true,
  }, cap.io, {}, {
    connectChain: async () => chain,
    pollIntervalMs: 1,
    spinnerIntervalMs: 5,
  });

  assert.equal(cap.asked.length, 1);
  assert.match(cap.asked[0], /^Mint ≈2\.0\d gamma for τ0\.01\d\d \(fee τ0\.0007\) and spend 2 gamma at Ditto\? \[Y\/n\] $/);
  assert.equal(calls.submitMintGamma.length, 1);
  assert.equal(calls.submitMintGamma[0].signer, CHARLIE_SR);
  assert.equal(calls.submitMintGamma[0].hotkey, BOB_SR);
  assert.equal(calls.submitMintGamma[0].netuid, 118);
  assert.equal(calls.submitSpendGamma.length, 1);
  assert.equal(calls.submitSpendGamma[0].signer, BOB_SR);
  assert.equal(calls.submitSpendGamma[0].serviceHotkey, ALICE_SR);
  assert.equal(calls.submitSpendGamma[0].gammaUnits, 2n * GAMMA_UNIT);
  assert.equal(calls.disconnected, 1);

  assertNoFullSS58(cap.stdout);
  assertNoFullSS58(cap.stderr);
  assert.match(cap.stdout, /Hotkey:\s+5FHneW…94ty \(demo\/ditto\)/);
  assert.match(cap.stdout, /Balance: \$2\.00/);
  assert.match(cap.stdout, /Next:\s+heyditto claude/);
  assert.match(cap.stderr, /Waiting for Ditto credit/);
  assert.match(cap.stderr, /does not offer hotkey accounts yet/);

  const saved = JSON.parse(readFileSync(path.join(cfgDir, "config.json"), "utf8"));
  assert.equal(saved.hotkey.source, "wallet");
  assert.equal(saved.hotkey.wallet, "demo");
  assert.equal(saved.hotkey.hotkey, "ditto");
  assert.equal(saved.hotkey.address, BOB_SR);
});

test("cmdGammaFund skips mint when deposit already has enough gamma and never touches coldkey", async (t) => {
  await cryptoWaitReady();
  const root = tmpdir();
  const cfgDir = withTempConfigDir(t, root);
  const wallets = path.join(root, "wallets");
  const hotkeysDir = path.join(wallets, "demo", "hotkeys");
  mkdirSync(hotkeysDir, { recursive: true });
  writeFileSync(path.join(hotkeysDir, "ditto"), JSON.stringify({ secretPhrase: "//Bob", ss58Address: BOB_SR }));
  // Intentionally NO coldkey file at all.

  const server = await mockDittoServer(t, {
    routes: false,
    balanceSequence: [
      { credited_usd: "1.00", used_usd: "0.25", remaining_usd: "0.75" },
      { credited_usd: "3.00", used_usd: "0.25", remaining_usd: "2.75" },
    ],
  });
  const { chain, calls } = mockChain({
    deposit: { netuid: 118, hotkey: BOB_SR, coldkey: CHARLIE_SR, balanceUnits: 5n * GAMMA_UNIT, dailySpendCapUnits: null, spendableUnits: 5n * GAMMA_UNIT },
  });
  const cap = captureIO();

  await cmdGammaFund("2", {
    wallet: "demo",
    hotkey: "ditto",
    walletPath: wallets,
    services: server.services,
    allowUntrustedOrigin: true,
    yes: true,
  }, cap.io, {}, {
    connectChain: async () => chain,
    pollIntervalMs: 1,
  });

  assert.equal(calls.submitMintGamma.length, 0);
  assert.equal(calls.submitSpendGamma.length, 1);
  assertNoFullSS58(cap.stdout);
  assertNoFullSS58(cap.stderr);
  assert.match(cap.stdout, /Mint:\s+skipped \(on-chain deposit had 5 gamma\)/);
  assert.match(cap.stdout, /Balance: \$2\.75/);
  assert.equal(existsSync(path.join(cfgDir, "config.json")), true);
});

test("cmdGammaFund --output json returns full addresses, tx hashes, and balance with clean stdout", async (t) => {
  await cryptoWaitReady();
  const root = tmpdir();
  withTempConfigDir(t, root);
  const wallets = makeWallet(root);
  const server = await mockDittoServer(t, {
    routes: false,
    balanceSequence: [
      { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" },
      { credited_usd: "2.00", used_usd: "0.00", remaining_usd: "2.00" },
    ],
  });
  const { chain } = mockChain();
  const cap = captureIO();

  await cmdGammaFund("2", {
    wallet: "demo",
    hotkey: "ditto",
    walletPath: wallets,
    services: server.services,
    allowUntrustedOrigin: true,
    yes: true,
    output: "json",
  }, cap.io, {}, {
    connectChain: async () => chain,
    pollIntervalMs: 1,
  });

  const parsed = JSON.parse(cap.stdout);
  assert.equal(parsed.dryRun, false);
  assert.equal(parsed.hotkey, BOB_SR);
  assert.equal(parsed.coldkey, CHARLIE_SR);
  assert.equal(parsed.publisher, ALICE_SR);
  assert.equal(parsed.mint.skipped, false);
  assert.equal(parsed.mint.txHash, MINT_TX);
  assert.equal(parsed.spend.txHash, SPEND_TX);
  assert.equal(parsed.balance.remaining_usd, "2.00");
  assert.equal(parsed.login.saved, true);
  assert.equal(parsed.login.hotkeyAccountsEnabled, false);
  assert.equal(parsed.next, "heyditto claude");
});

test("cmdGammaFund --dry-run prints plan and never submits or writes config", async (t) => {
  const root = tmpdir();
  const cfgDir = withTempConfigDir(t, root);
  const wallets = makeWallet(root);
  const server = await mockDittoServer(t);
  const { chain, calls } = mockChain({ freeTaoRao: 100n }); // insufficient TAO shows warning in dry-run
  const cap = captureIO();

  await cmdGammaFund("2", {
    wallet: "demo",
    hotkey: "ditto",
    walletPath: wallets,
    services: server.services,
    allowUntrustedOrigin: true,
    dryRun: true,
  }, cap.io, {}, { connectChain: async () => chain });

  assert.equal(calls.submitMintGamma.length, 0);
  assert.equal(calls.submitSpendGamma.length, 0);
  assert.equal(calls.disconnected, 1);
  assert.equal(existsSync(path.join(cfgDir, "config.json")), false);
  assertNoFullSS58(cap.stdout);
  assertNoFullSS58(cap.stderr);
  assert.match(cap.stdout, /Dry run — nothing submitted/);
  assert.match(cap.stdout, /Warning: coldkey 5FLSig…S59Y/);
});

test("cmdGammaFund confirmation cancel and non-TTY refusal submit nothing", async (t) => {
  const root = tmpdir();
  withTempConfigDir(t, root);
  const wallets = makeWallet(root);
  const server = await mockDittoServer(t);

  // Non-TTY without --yes refuses before signing.
  const m1 = mockChain();
  const cap1 = captureIO({ isTTY: false });
  await assert.rejects(cmdGammaFund("2", {
    wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services, allowUntrustedOrigin: true,
  }, cap1.io, {}, { connectChain: async () => m1.chain }), /pass --yes/);
  assert.equal(m1.calls.submitMintGamma.length + m1.calls.submitSpendGamma.length, 0);

  // TTY answering "n" cancels cleanly with exitCode 1.
  const m2 = mockChain();
  const cap2 = captureIO({ isTTY: true, answers: ["n"] });
  const prevExit = process.exitCode;
  try {
    await cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services, allowUntrustedOrigin: true,
    }, cap2.io, {}, { connectChain: async () => m2.chain });
    assert.equal(process.exitCode, 1);
    assert.match(cap2.stderr, /Cancelled/);
    assert.equal(m2.calls.submitMintGamma.length + m2.calls.submitSpendGamma.length, 0);
  } finally {
    process.exitCode = prevExit;
  }
});

test("cmdGammaFund password handling with encrypted btcli coldkey ($NACL): env var, terminal retry, and zero leaks", {
  skip: !canDecryptColdkey() && "needs Node 24.7+ crypto.argon2",
}, async (t) => {
  const root = tmpdir();
  withTempConfigDir(t, root);
  const wallets = makeWallet(root, { encrypted: true });
  let creditedUsd = 0;
  const server = await mockDittoServer(t, {
    routes: false,
    balanceSequence: [{ credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" }],
  });
  const fetchBalanceFn = async (_d, hk) => ({
    hotkey: hk,
    credited_usd: creditedUsd.toFixed(2),
    used_usd: "0.00",
    remaining_usd: creditedUsd.toFixed(2),
  });
  const creditOnSpend = (m) => {
    const orig = m.chain.submitSpendGamma.bind(m.chain);
    m.chain.submitSpendGamma = async (params) => {
      const res = await orig(params);
      creditedUsd += Number(params.gammaUnits) / 1e9;
      return res;
    };
    return m;
  };

  // 1. Non-TTY with no DITTO_COLDKEY_PASSWORD fails clearly.
  const mNoPw = creditOnSpend(mockChain());
  const capNoPw = captureIO({ isTTY: false });
  await assert.rejects(cmdGammaFund("2", {
    wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services, allowUntrustedOrigin: true, yes: true, waitTimeout: "5",
  }, capNoPw.io, {}, { connectChain: async () => mNoPw.chain, fetchBalance: fetchBalanceFn }), /DITTO_COLDKEY_PASSWORD/);
  assert.equal(mNoPw.calls.submitMintGamma.length, 0);

  // 2. Wrong DITTO_COLDKEY_PASSWORD fails cleanly and never leaks the password.
  const mBadPw = creditOnSpend(mockChain());
  const capBadPw = captureIO({ isTTY: false });
  const wrongPw = "super-secret-wrong-password-999";
  await assert.rejects(cmdGammaFund("2", {
    wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services, allowUntrustedOrigin: true, yes: true, waitTimeout: "5",
  }, capBadPw.io, { DITTO_COLDKEY_PASSWORD: wrongPw }, { connectChain: async () => mBadPw.chain, fetchBalance: fetchBalanceFn }), (e) => {
    assert.match(e.message, /wrong password/);
    assert.equal(e.message.includes(wrongPw), false);
    return true;
  });
  assert.equal(mBadPw.calls.submitMintGamma.length, 0);

  // 3. Correct DITTO_COLDKEY_PASSWORD unlocks and submits mint_gamma signed by //Charlie.
  const mEnvOk = creditOnSpend(mockChain());
  const capEnvOk = captureIO({ isTTY: false });
  await cmdGammaFund("2", {
    wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services, allowUntrustedOrigin: true, yes: true, waitTimeout: "5",
  }, capEnvOk.io, { DITTO_COLDKEY_PASSWORD: ENCRYPTED_PASSWORD }, { connectChain: async () => mEnvOk.chain, fetchBalance: fetchBalanceFn, pollIntervalMs: 1 });
  assert.equal(mEnvOk.calls.submitMintGamma.length, 1);
  assert.equal(mEnvOk.calls.submitMintGamma[0].signer, CHARLIE_SR);
  assert.equal((capEnvOk.stdout + capEnvOk.stderr).includes(ENCRYPTED_PASSWORD), false);

  // 4. Interactive TTY: retries once after wrong password, succeeds on second try, never leaks password.
  const mTty = creditOnSpend(mockChain());
  const capTty = captureIO({ isTTY: true, answers: ["y"], secrets: ["nope", ENCRYPTED_PASSWORD] });
  await cmdGammaFund("2", {
    wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services, allowUntrustedOrigin: true, waitTimeout: "5",
  }, capTty.io, {}, { connectChain: async () => mTty.chain, fetchBalance: fetchBalanceFn, pollIntervalMs: 1 });
  assert.equal(capTty.secretPrompts.length, 2);
  assert.equal(mTty.calls.submitMintGamma.length, 1);
  assert.equal((capTty.stdout + capTty.stderr).includes(ENCRYPTED_PASSWORD), false);
  assert.equal((capTty.stdout + capTty.stderr).includes("nope"), false);
});

test("waitForCredit times out with a clear message including both tx hashes", async () => {
  let clock = 1000;
  const cap = captureIO({ isTTY: false });
  await assert.rejects(waitForCredit({
    discovery: { balanceUrl: "https://api.heyditto.ai/balance", allowUntrustedOrigin: false },
    hotkeyAddress: BOB_SR,
    baselineCreditedUsd: "0.00",
    expectedIncreaseUnits: 2n * GAMMA_UNIT,
    mintTxHash: MINT_TX,
    spendTxHash: SPEND_TX,
    timeoutMs: 5000,
    pollIntervalMs: 2000,
    io: cap.io,
    fetchBalanceFn: async () => ({ hotkey: BOB_SR, credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" }),
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
  }), (e) => {
    assert.match(e.message, /timed out/);
    assert.ok(e.message.includes(MINT_TX));
    assert.ok(e.message.includes(SPEND_TX));
    assertNoFullSS58(e.message);
    return true;
  });
});

test("cmdGammaFund forwards --accept-terms and --bind, and prints summary even when terms exit 2", async (t) => {
  await cryptoWaitReady();
  const root = tmpdir();
  withTempConfigDir(t, root);
  const wallets = makeWallet(root);

  // 1. Hotkey accounts ON, default --no-bind, --accept-terms passed -> accepts terms concisely (no body), does not bind, exit 0.
  const s1 = await mockDittoServer(t, {
    routes: true,
    balanceSequence: [
      { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" },
      { credited_usd: "2.00", used_usd: "0.00", remaining_usd: "2.00" },
    ],
  });
  const m1 = mockChain();
  const cap1 = captureIO({ isTTY: false });
  await cmdGammaFund("2", {
    wallet: "demo", hotkey: "ditto", walletPath: wallets, services: s1.services,
    allowUntrustedOrigin: true, yes: true, acceptTerms: true,
  }, cap1.io, {}, { connectChain: async () => m1.chain, pollIntervalMs: 1 });
  assert.equal(s1.state.bound, false);
  assert.equal(s1.state.accepted, true);
  assert.match(cap1.stderr, /Accepted Ditto Terms 2026-12-01 \(https:\/\/heyditto\.ai\/terms\) and AI processing notice v4 \(https:\/\/heyditto\.ai\/ai\) at 2026-12-15T12:00:00Z\./);
  assert.doesNotMatch(cap1.stderr, /Short terms\.|Short AI notice\.|Ditto Terms of Service, version/);
  assertNoFullSS58(cap1.stdout);
  assertNoFullSS58(cap1.stderr);

  // 2. --bind + --accept-terms passed on a TTY -> binds with wallet coldkey, accepts terms concisely (no body, no prompt), no full SS58 in default output.
  const s2 = await mockDittoServer(t, {
    routes: true,
    balanceSequence: [
      { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" },
      { credited_usd: "2.00", used_usd: "0.00", remaining_usd: "2.00" },
    ],
  });
  const m2 = mockChain();
  const cap2 = captureIO({ isTTY: true });
  await cmdGammaFund("2", {
    wallet: "demo", hotkey: "ditto", walletPath: wallets, services: s2.services,
    allowUntrustedOrigin: true, yes: true, bind: true, acceptTerms: true,
  }, cap2.io, {}, { connectChain: async () => m2.chain, pollIntervalMs: 1 });
  assert.equal(s2.state.bound, true);
  assert.equal(s2.state.coldkey, CHARLIE_SR);
  assert.equal(s2.state.accepted, true);
  assert.match(cap2.stderr, /Accepted Ditto Terms 2026-12-01 \(https:\/\/heyditto\.ai\/terms\) and AI processing notice v4 \(https:\/\/heyditto\.ai\/ai\) at 2026-12-15T12:00:00Z\./);
  assert.doesNotMatch(cap2.stderr, /Short terms\.|Short AI notice\.|Ditto Terms of Service, version/);
  assertNoFullSS58(cap2.stdout);
  assertNoFullSS58(cap2.stderr);

  // 3. Hotkey accounts ON, non-TTY without --accept-terms -> STILL prints summary and sets exitCode = 2; keeps links without body.
  const s3 = await mockDittoServer(t, {
    routes: true,
    balanceSequence: [
      { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" },
      { credited_usd: "2.00", used_usd: "0.00", remaining_usd: "2.00" },
    ],
  });
  const m3 = mockChain();
  const cap3 = captureIO({ isTTY: false });
  const prevExit = process.exitCode;
  try {
    process.exitCode = undefined;
    await cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: s3.services,
      allowUntrustedOrigin: true, yes: true,
    }, cap3.io, {}, { connectChain: async () => m3.chain, pollIntervalMs: 1 });
    assert.equal(process.exitCode, 2);
    assert.match(cap3.stdout, /Balance: \$2\.00/);
    assert.match(cap3.stderr, /Ditto Terms of Service, version 2026-12-01: https:\/\/heyditto\.ai\/terms/);
    assert.match(cap3.stderr, /AI processing notice, version v4: https:\/\/heyditto\.ai\/ai/);
    assert.match(cap3.stderr, /heyditto terms accept --accept-terms/);
    assert.doesNotMatch(cap3.stderr, /Short terms\.|Short AI notice\./);
    assertNoFullSS58(cap3.stdout);
    assertNoFullSS58(cap3.stderr);
  } finally {
    process.exitCode = prevExit;
  }

  // 4. --accept-terms with --output json records only the single concise line in login.notes (no terms body).
  const s4 = await mockDittoServer(t, {
    routes: true,
    balanceSequence: [
      { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" },
      { credited_usd: "2.00", used_usd: "0.00", remaining_usd: "2.00" },
    ],
  });
  const m4 = mockChain();
  const cap4 = captureIO({ isTTY: false });
  await cmdGammaFund("2", {
    wallet: "demo", hotkey: "ditto", walletPath: wallets, services: s4.services,
    allowUntrustedOrigin: true, yes: true, acceptTerms: true, output: "json",
  }, cap4.io, {}, { connectChain: async () => m4.chain, pollIntervalMs: 1 });
  assert.equal(cap4.stderr, "");
  const jsonOut = JSON.parse(cap4.stdout);
  assert.deepEqual(jsonOut.login.notes, [
    "Accepted Ditto Terms 2026-12-01 (https://heyditto.ai/terms) and AI processing notice v4 (https://heyditto.ai/ai) at 2026-12-15T12:00:00Z.",
  ]);
});

test("cmdGammaFund reports mint tx hash and allows rerun ONLY when spend_gamma is proven rejected or reverted", async (t) => {
  const root = tmpdir();
  withTempConfigDir(t, root);
  const wallets = makeWallet(root);
  const server = await mockDittoServer(t, {
    balanceSequence: [{ credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" }],
  });

  // 1. Pre-broadcast pool rejection proves nothing was spent.
  const mPool = mockChain({
    spendError: new ChainPoolRejectionError("spend_gamma was rejected by the transaction pool (1010: Invalid Transaction)", "rpc_pool_rejected"),
  });
  const cap1 = captureIO();
  await assert.rejects(cmdGammaFund("2", {
    wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
    allowUntrustedOrigin: true, yes: true,
  }, cap1.io, {}, { connectChain: async () => mPool.chain }), (e) => {
    assert.match(e.message, /spend_gamma did not land after mint_gamma succeeded/);
    assert.ok(e.message.includes(MINT_TX));
    assert.match(e.message, /rerun `heyditto gamma fund 2`/);
    return true;
  });
  assert.equal(mPool.calls.findExtrinsicOutcome.length, 0);
  assert.equal((await readPendingGammaTxs()).length, 0);

  // 2. On-chain dispatch failure proves nothing was spent.
  const mDispatch = mockChain({
    spendError: new ChainDispatchError("InsufficientGammaDeposit", `spend_gamma failed on chain (subtensorModule.InsufficientGammaDeposit; tx ${SPEND_TX})`, SPEND_TX, SPEND_BLOCK),
  });
  const cap2 = captureIO();
  await assert.rejects(cmdGammaFund("2", {
    wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
    allowUntrustedOrigin: true, yes: true,
  }, cap2.io, {}, { connectChain: async () => mDispatch.chain }), (e) => {
    assert.match(e.message, /spend_gamma did not land after mint_gamma succeeded/);
    assert.ok(e.message.includes(MINT_TX));
    assert.match(e.message, /rerun `heyditto gamma fund 2`/);
    return true;
  });
  assert.equal(mDispatch.calls.findExtrinsicOutcome.length, 0);
  assert.equal((await readPendingGammaTxs()).length, 0);
});

test("cmdGammaFund reconciles spend_gamma timeout/disconnect after broadcast: landed, did not land, and unknown + rerun guard", async (t) => {
  await cryptoWaitReady();

  // Case A: connection drops after spend_gamma broadcast; reconnect + finalized block scan proves it LANDED -> finishes without second spend.
  {
    const root = tmpdir();
    withTempConfigDir(t, root);
    const wallets = makeWallet(root);
    const server = await mockDittoServer(t, {
      routes: false,
      balanceSequence: [
        { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" },
        { credited_usd: "2.00", used_usd: "0.00", remaining_usd: "2.00" },
      ],
    });
    let connectCount = 0;
    const dropped = mockChain({
      spendBroadcastInfo: { label: "spend_gamma", txHash: SPEND_TX, signerAddress: BOB_SR, nonce: 1n, startBlockNumber: 9729482, deathBlockNumber: 9729546, broadcast: false },
      spendError: new ChainSubmissionUncertainError(
        { label: "spend_gamma", txHash: SPEND_TX, signerAddress: BOB_SR, nonce: 1n, startBlockNumber: 9729482, deathBlockNumber: 9729546, broadcast: true },
        `spend_gamma lost chain connection while waiting for confirmation (tx ${SPEND_TX})`,
      ),
      findExtrinsicOutcomeFn: async () => { throw new Error("socket closed"); },
    });
    const reconnected = mockChain({
      findExtrinsicOutcomeFn: async (params) => {
        assert.equal(params.txHash, SPEND_TX);
        return {
          status: "landed",
          finalizedBlockNumber: 9729483,
          submission: { txHash: SPEND_TX, blockHash: SPEND_BLOCK, blockNumber: 9729483, spent: { gammaUnits: 2n * GAMMA_UNIT } },
        };
      },
    });
    const cap = captureIO();
    await cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
      allowUntrustedOrigin: true, yes: true,
    }, cap.io, {}, {
      connectChain: async () => (++connectCount === 1 ? dropped.chain : reconnected.chain),
      pollIntervalMs: 1,
      reconcileTimeoutMs: 50,
      reconcilePollIntervalMs: 5,
    });

    assert.equal(connectCount, 2);
    assert.equal(dropped.calls.submitSpendGamma.length, 1);
    assert.equal(reconnected.calls.submitSpendGamma.length, 0);
    assert.match(cap.stderr, /Reconciled spend_gamma 0x8afaab…dd60: landed \(#9729483\)/);
    assert.match(cap.stdout, /Balance: \$2\.00/);
    assertNoFullSS58(cap.stdout);
    assertNoFullSS58(cap.stderr);
    assert.equal((await readPendingGammaTxs()).length, 0);
  }

  // Case B: timeout after broadcast; block scan returns pending (pruned), but finalized GammaSpent delta proves it LANDED.
  {
    const root = tmpdir();
    withTempConfigDir(t, root);
    const wallets = makeWallet(root);
    const server = await mockDittoServer(t, {
      routes: false,
      balanceSequence: [
        { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" },
        { credited_usd: "2.00", used_usd: "0.00", remaining_usd: "2.00" },
      ],
    });
    let spentCounter = 0n;
    const m = mockChain({
      deposit: { netuid: 118, hotkey: BOB_SR, coldkey: CHARLIE_SR, balanceUnits: 5n * GAMMA_UNIT, dailySpendCapUnits: null, spendableUnits: 5n * GAMMA_UNIT },
      getGammaSpentFn: async () => spentCounter,
      spendError: () => {
        spentCounter = 2n * GAMMA_UNIT;
        return new ChainSubmissionUncertainError(
          { label: "spend_gamma", txHash: SPEND_TX, signerAddress: BOB_SR, nonce: 1n, startBlockNumber: 9729482, broadcast: true },
          `spend_gamma timed out after 120s waiting for block inclusion (tx ${SPEND_TX})`,
        );
      },
      findExtrinsicOutcomeFn: async () => ({ status: "pending", finalizedBlockNumber: 9729484, scannedUpToBlockNumber: 9729481, completeRange: false }),
    });
    const cap = captureIO();
    await cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
      allowUntrustedOrigin: true, yes: true,
    }, cap.io, {}, {
      connectChain: async () => m.chain,
      pollIntervalMs: 1,
      reconcileTimeoutMs: 50,
      reconcilePollIntervalMs: 5,
    });
    assert.equal(m.calls.submitSpendGamma.length, 1);
    assert.match(cap.stderr, /Reconciled spend_gamma 0x8afaab…dd60: landed/);
    assert.match(cap.stdout, /Balance: \$2\.00/);
    assert.equal((await readPendingGammaTxs()).length, 0);
  }

  // Case C: timeout after broadcast; finalized reconciliation proves it DID NOT LAND (mortality expired, GammaSpent unchanged).
  {
    const root = tmpdir();
    withTempConfigDir(t, root);
    const wallets = makeWallet(root);
    const server = await mockDittoServer(t, {
      balanceSequence: [{ credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" }],
    });
    const m = mockChain({
      spendError: new ChainSubmissionUncertainError(
        { label: "spend_gamma", txHash: SPEND_TX, signerAddress: BOB_SR, nonce: 1n, startBlockNumber: 9729482, deathBlockNumber: 9729546, broadcast: true },
        `spend_gamma timed out (tx ${SPEND_TX})`,
      ),
      findExtrinsicOutcomeFn: async () => ({
        status: "not_landed",
        reason: "extrinsic mortality expired at finalized block #9729546 without inclusion",
        finalizedBlockNumber: 9729546,
      }),
    });
    const cap = captureIO();
    await assert.rejects(cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
      allowUntrustedOrigin: true, yes: true,
    }, cap.io, {}, {
      connectChain: async () => m.chain,
      reconcileTimeoutMs: 50,
      reconcilePollIntervalMs: 5,
    }), (e) => {
      assert.match(e.message, /spend_gamma did not land after mint_gamma succeeded/);
      assert.ok(e.message.includes(SPEND_TX));
      assert.ok(e.message.includes(MINT_TX));
      return true;
    });
    assert.equal((await readPendingGammaTxs()).length, 0);
  }

  // Case D: timeout after broadcast and reconciliation remains UNKNOWN -> never advises blind rerun, blocks rerun until reconciled or --force.
  {
    const root = tmpdir();
    withTempConfigDir(t, root);
    const wallets = makeWallet(root);
    const server = await mockDittoServer(t, {
      routes: false,
      balanceSequence: [
        { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" },
        { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" },
        { credited_usd: "2.00", used_usd: "0.00", remaining_usd: "2.00" },
      ],
    });
    let clock = 1_700_000_000_000;
    const sleep = async (ms) => { clock += ms; };
    const mUnknown = mockChain({
      spendError: new ChainSubmissionUncertainError(
        { label: "spend_gamma", txHash: SPEND_TX, signerAddress: BOB_SR, nonce: 1n, startBlockNumber: 9729482, deathBlockNumber: 9729546, broadcast: true },
        `spend_gamma timed out after 120s waiting for block inclusion (tx ${SPEND_TX})`,
      ),
      findExtrinsicOutcomeFn: async () => ({ status: "pending", finalizedBlockNumber: 9729485, scannedUpToBlockNumber: 9729485, completeRange: true }),
    });
    const cap1 = captureIO();
    await assert.rejects(cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
      allowUntrustedOrigin: true, yes: true,
    }, cap1.io, {}, {
      connectChain: async () => mUnknown.chain,
      reconcileTimeoutMs: 100,
      reconcilePollIntervalMs: 50,
      now: () => clock,
      sleep,
    }), (e) => {
      assert.match(e.message, new RegExp(`unknown: check ${SPEND_TX} before retrying`));
      assert.ok(e.message.includes(MINT_TX));
      assert.equal(/rerun `heyditto gamma fund/.test(e.message), false, `must not advise blind rerun:\n${e.message}`);
      assertNoFullSS58(e.message);
      return true;
    });
    const pendingAfter = await readPendingGammaTxs(() => clock);
    assert.equal(pendingAfter.length, 1);
    assert.equal(pendingAfter[0].kind, "spend_gamma");
    assert.equal(pendingAfter[0].txHash, SPEND_TX);

    // Dry-run warns about the pending tx without failing or mutating it.
    const capDry = captureIO();
    await cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
      allowUntrustedOrigin: true, dryRun: true,
    }, capDry.io, {}, { connectChain: async () => mUnknown.chain, now: () => clock });
    assert.match(capDry.stdout, new RegExp(`Warning: recent unreconciled spend_gamma.*${SPEND_TX}`));

    // Rerun #1 while still unknown -> refuses without --force and submits nothing.
    const mRetryStillUnknown = mockChain({
      findExtrinsicOutcomeFn: async () => ({ status: "pending", finalizedBlockNumber: 9729486, scannedUpToBlockNumber: 9729486, completeRange: true }),
    });
    await assert.rejects(cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
      allowUntrustedOrigin: true, yes: true,
    }, captureIO().io, {}, { connectChain: async () => mRetryStillUnknown.chain, now: () => clock, sleep }), (e) => {
      assert.match(e.message, new RegExp(`unknown: check ${SPEND_TX} before retrying`));
      assert.match(e.message, /--force/);
      return true;
    });
    assert.equal(mRetryStillUnknown.calls.submitMintGamma.length, 0);
    assert.equal(mRetryStillUnknown.calls.submitSpendGamma.length, 0);

    // Rerun #2 once the original spend actually LANDED on chain -> refuses to double-spend!
    const mRetryLanded = mockChain({
      findExtrinsicOutcomeFn: async () => ({
        status: "landed",
        finalizedBlockNumber: 9729487,
        submission: { txHash: SPEND_TX, blockHash: SPEND_BLOCK, blockNumber: 9729487, spent: { gammaUnits: 2n * GAMMA_UNIT } },
      }),
    });
    await assert.rejects(cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
      allowUntrustedOrigin: true, yes: true,
    }, captureIO().io, {}, { connectChain: async () => mRetryLanded.chain, now: () => clock, sleep }), (e) => {
      assert.match(e.message, /previous spend_gamma.*landed on chain \(#9729487\)/);
      assert.match(e.message, /Refusing to spend again without --force/);
      return true;
    });
    assert.equal(mRetryLanded.calls.submitMintGamma.length, 0);
    assert.equal(mRetryLanded.calls.submitSpendGamma.length, 0);

    // Rerun #3 (repeated retry without --force) STILL refuses to double-spend!
    const mRetryAgain = mockChain();
    await assert.rejects(cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
      allowUntrustedOrigin: true, yes: true,
    }, captureIO().io, {}, { connectChain: async () => mRetryAgain.chain, now: () => clock, sleep }), /Refusing to spend again without --force/);
    assert.equal(mRetryAgain.calls.submitSpendGamma.length, 0);

    // Rerun #4 with --force explicitly clears the guard and proceeds.
    const mForced = mockChain({
      deposit: { netuid: 118, hotkey: BOB_SR, coldkey: CHARLIE_SR, balanceUnits: 5n * GAMMA_UNIT, dailySpendCapUnits: null, spendableUnits: 5n * GAMMA_UNIT },
    });
    await cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
      allowUntrustedOrigin: true, yes: true, force: true,
    }, captureIO().io, {}, { connectChain: async () => mForced.chain, pollIntervalMs: 1, now: () => clock, sleep });
    assert.equal(mForced.calls.submitSpendGamma.length, 1);
    assert.equal((await readPendingGammaTxs(() => clock)).length, 0);
  }
});

test("cmdGammaFund reconciles mint_gamma timeout/disconnect after broadcast without double-minting", async (t) => {
  await cryptoWaitReady();

  // Case A: mint_gamma disconnects after broadcast -> reconciles as landed -> proceeds to spend_gamma without minting again.
  {
    const root = tmpdir();
    withTempConfigDir(t, root);
    const wallets = makeWallet(root);
    const server = await mockDittoServer(t, {
      routes: false,
      balanceSequence: [
        { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" },
        { credited_usd: "2.00", used_usd: "0.00", remaining_usd: "2.00" },
      ],
    });
    let connectCount = 0;
    const m1 = mockChain({
      mintError: new ChainSubmissionUncertainError(
        { label: "mint_gamma", txHash: MINT_TX, signerAddress: CHARLIE_SR, nonce: 4n, startBlockNumber: 9729480, deathBlockNumber: 9729544, broadcast: true },
        `mint_gamma lost chain connection (tx ${MINT_TX})`,
      ),
      findExtrinsicOutcomeFn: async () => { throw new Error("socket closed"); },
    });
    const m2 = mockChain({
      findExtrinsicOutcomeFn: async (params) => {
        assert.equal(params.txHash, MINT_TX);
        return {
          status: "landed",
          finalizedBlockNumber: 9729482,
          submission: {
            txHash: MINT_TX,
            blockHash: MINT_BLOCK,
            blockNumber: 9729482,
            minted: { taoRao: 14_000_000n, alphaRao: 1n, valueRao: 14_000_000n, gammaUnits: 2_020_000_000n },
          },
        };
      },
    });
    const cap = captureIO();
    await cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
      allowUntrustedOrigin: true, yes: true,
    }, cap.io, {}, {
      connectChain: async () => (++connectCount === 1 ? m1.chain : m2.chain),
      pollIntervalMs: 1,
      reconcileTimeoutMs: 50,
      reconcilePollIntervalMs: 5,
    });
    assert.equal(m1.calls.submitMintGamma.length, 1);
    assert.equal(m2.calls.submitMintGamma.length, 0);
    assert.equal(m2.calls.submitSpendGamma.length, 1);
    assert.match(cap.stderr, /Reconciled mint_gamma 0xabf348…dc30: landed \(#9729482\)/);
    assert.match(cap.stdout, /Balance: \$2\.00/);
  }

  // Case B: mint_gamma times out and remains unknown -> does NOT call spend_gamma, reports unknown + hash, blocks rerun without --force.
  {
    const root = tmpdir();
    withTempConfigDir(t, root);
    const wallets = makeWallet(root);
    const server = await mockDittoServer(t);
    let clock = 1_700_000_000_000;
    const sleep = async (ms) => { clock += ms; };
    const m = mockChain({
      mintError: new ChainSubmissionUncertainError(
        { label: "mint_gamma", txHash: MINT_TX, signerAddress: CHARLIE_SR, nonce: 4n, startBlockNumber: 9729480, deathBlockNumber: 9729544, broadcast: true },
        `mint_gamma timed out (tx ${MINT_TX})`,
      ),
      findExtrinsicOutcomeFn: async () => ({ status: "pending", finalizedBlockNumber: 9729481, scannedUpToBlockNumber: 9729481, completeRange: true }),
    });
    await assert.rejects(cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
      allowUntrustedOrigin: true, yes: true,
    }, captureIO().io, {}, {
      connectChain: async () => m.chain,
      reconcileTimeoutMs: 100,
      reconcilePollIntervalMs: 50,
      now: () => clock,
      sleep,
    }), (e) => {
      assert.match(e.message, new RegExp(`mint_gamma outcome is unknown: check ${MINT_TX} before retrying`));
      assert.equal(/rerun `heyditto gamma fund/.test(e.message), false);
      return true;
    });
    assert.equal(m.calls.submitSpendGamma.length, 0);
    assert.equal((await readPendingGammaTxs(() => clock)).length, 1);

    // On rerun when previous mint_gamma is proved not_landed, pending guard clears cleanly and allows funding to proceed.
    const server2 = await mockDittoServer(t, {
      routes: false,
      balanceSequence: [
        { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" },
        { credited_usd: "2.00", used_usd: "0.00", remaining_usd: "2.00" },
      ],
    });
    const mCleared = mockChain({
      findExtrinsicOutcomeFn: async () => ({
        status: "not_landed",
        reason: "extrinsic mortality expired at finalized block #9729544 without inclusion",
        finalizedBlockNumber: 9729544,
      }),
    });
    const capClear = captureIO();
    await cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server2.services,
      allowUntrustedOrigin: true, yes: true,
    }, capClear.io, {}, { connectChain: async () => mCleared.chain, pollIntervalMs: 1, now: () => clock, sleep });
    assert.match(capClear.stderr, /Reconciled previous mint_gamma.*did not land; proceeding/);
    assert.equal(mCleared.calls.submitMintGamma.length, 1);
    assert.equal(mCleared.calls.submitSpendGamma.length, 1);
    assert.equal((await readPendingGammaTxs(() => clock)).length, 0);
  }
});

test("submitExtrinsicAndWait separates pre-broadcast pool rejections, dispatch errors, and post-broadcast disconnects/timeouts", async () => {
  const makeApi = () => {
    const listeners = new Map();
    return {
      listeners,
      emit(event) {
        for (const fn of [...(listeners.get(event) ?? [])]) fn();
      },
      api: {
        registry: {
          findMetaError: () => ({ section: "subtensorModule", name: "AmountTooLow", docs: ["Too low."] }),
        },
        rpc: {
          chain: {
            async getFinalizedHead() { return { toHex: () => MINT_BLOCK }; },
            async getHeader() { return { number: { toNumber: () => 100 } }; },
          },
        },
        on(event, fn) {
          if (!listeners.has(event)) listeners.set(event, new Set());
          listeners.get(event).add(fn);
        },
        off(event, fn) {
          listeners.get(event)?.delete(fn);
        },
      },
    };
  };

  const makeSignedTx = (sendImpl, signImpl) => {
    const tx = {
      hash: { toHex: () => SPEND_TX },
      nonce: 7n,
      era: { isMortalEra: true, asMortalEra: { death: (cur) => cur + 64 } },
      async signAsync() {
        if (signImpl) return signImpl();
        return tx;
      },
      send: sendImpl,
    };
    return tx;
  };
  const fakePair = { address: BOB_SR };

  // 1. Pre-broadcast signAsync failure -> ChainPoolRejectionError.
  await assert.rejects(
    submitExtrinsicAndWait(makeApi().api, makeSignedTx(async () => () => {}, async () => { throw new Error("nonce fetch failed"); }), fakePair, "spend_gamma"),
    (e) => e instanceof ChainPoolRejectionError && /before broadcast/.test(e.message),
  );

  // 2. Explicit Substrate pool RPC rejection (1010) -> ChainPoolRejectionError.
  const rpc1010 = Object.assign(new Error("1010: Invalid Transaction: Payment"), { name: "RpcError", code: 1010 });
  assert.equal(isExplicitPoolRejectionError(rpc1010), true);
  await assert.rejects(
    submitExtrinsicAndWait(makeApi().api, makeSignedTx(async () => { throw rpc1010; }), fakePair, "spend_gamma"),
    (e) => e instanceof ChainPoolRejectionError,
  );

  // 3. RPC 1013 (Already Imported) is NOT a pre-broadcast rejection -> ChainSubmissionUncertainError with signed hash.
  const rpc1013 = Object.assign(new Error("1013: Transaction Already Imported"), { name: "RpcError", code: 1013 });
  assert.equal(isExplicitPoolRejectionError(rpc1013), false);
  await assert.rejects(
    submitExtrinsicAndWait(makeApi().api, makeSignedTx(async () => { throw rpc1013; }), fakePair, "spend_gamma"),
    (e) => e instanceof ChainSubmissionUncertainError && e.info.txHash === SPEND_TX && e.info.nonce === 7n && e.info.deathBlockNumber === 164,
  );

  // 4. WebSocket disconnect after broadcast -> ChainSubmissionUncertainError immediately with exact signed hash.
  const env = makeApi();
  let broadcastCaptured = null;
  const disconnectPromise = submitExtrinsicAndWait(
    env.api,
    makeSignedTx(async (cb) => {
      cb({ status: { isBroadcast: true, type: "Broadcast" } });
      queueMicrotask(() => env.emit("disconnected"));
      return () => {};
    }),
    fakePair,
    "spend_gamma",
    { onBroadcast: (info) => { broadcastCaptured = info; }, timeoutMs: 5000 },
  );
  await assert.rejects(disconnectPromise, (e) => {
    assert.ok(e instanceof ChainSubmissionUncertainError);
    assert.equal(e.info.txHash, SPEND_TX);
    assert.equal(e.info.startBlockNumber, 100);
    assert.equal(e.info.deathBlockNumber, 164);
    assert.equal(e.info.broadcast, true);
    return true;
  });
  assert.equal(broadcastCaptured?.txHash, SPEND_TX);

  // 5. Timeout after broadcast -> ChainSubmissionUncertainError with tx hash.
  await assert.rejects(
    submitExtrinsicAndWait(
      makeApi().api,
      makeSignedTx(async (cb) => {
        cb({ status: { isBroadcast: true, type: "Broadcast" } });
        return () => {};
      }),
      fakePair,
      "spend_gamma",
      { timeoutMs: 15 },
    ),
    (e) => e instanceof ChainSubmissionUncertainError && e.info.txHash === SPEND_TX && /timed out/.test(e.message),
  );

  // 6. Status isDropped AFTER broadcast -> ChainSubmissionUncertainError (must reconcile, not assume unlanded).
  await assert.rejects(
    submitExtrinsicAndWait(
      makeApi().api,
      makeSignedTx(async (cb) => {
        cb({ status: { isBroadcast: true, type: "Broadcast" } });
        cb({ status: { isDropped: true, type: "Dropped" }, isError: true });
        return () => {};
      }),
      fakePair,
      "spend_gamma",
    ),
    (e) => e instanceof ChainSubmissionUncertainError && e.info.txHash === SPEND_TX,
  );

  // 7. InBlock with internalError (reading events failed) -> ChainSubmissionUncertainError, NOT false success.
  await assert.rejects(
    submitExtrinsicAndWait(
      makeApi().api,
      makeSignedTx(async (cb) => {
        cb({ status: { isInBlock: true, asInBlock: { toHex: () => SPEND_BLOCK } }, internalError: new Error("events RPC failed") });
        return () => {};
      }),
      fakePair,
      "spend_gamma",
    ),
    (e) => e instanceof ChainSubmissionUncertainError && e.info.txHash === SPEND_TX,
  );

  // 8. InBlock with dispatchError -> ChainDispatchError with txHash and blockHash.
  await assert.rejects(
    submitExtrinsicAndWait(
      makeApi().api,
      makeSignedTx(async (cb) => {
        cb({ status: { isInBlock: true, asInBlock: { toHex: () => SPEND_BLOCK } }, dispatchError: { isModule: true, asModule: {} } });
        return () => {};
      }),
      fakePair,
      "spend_gamma",
    ),
    (e) => e instanceof ChainDispatchError && e.errorName === "AmountTooLow" && e.txHash === SPEND_TX && e.blockHash === SPEND_BLOCK,
  );
});

test("findExtrinsicOutcomeOnApi detects landed, reverted, expired, superseded-nonce, and pruned-gap states", async () => {
  const makeLookupApi = ({ finNum, blocks, nonceAtFin = 1n }) => ({
    registry: {
      findMetaError: () => ({ section: "subtensorModule", name: "InsufficientGammaDeposit", docs: ["Not enough gamma."] }),
    },
    rpc: {
      chain: {
        async getFinalizedHead() { return { toHex: () => `0xfin_${finNum}` }; },
        async getHeader() { return { number: { toNumber: () => finNum } }; },
        async getBlockHash(b) {
          const entry = blocks[b];
          if (!entry) throw new Error("pruned");
          return { toHex: () => entry.hash };
        },
        async getBlock(hashObj) {
          const entry = Object.values(blocks).find((e) => e.hash === hashObj.toHex());
          return { block: { extrinsics: entry.extrinsics.map((h) => ({ hash: { toHex: () => h } })) } };
        },
      },
    },
    async at(hashObj) {
      const hex = hashObj.toHex();
      const entry = Object.values(blocks).find((e) => e.hash === hex);
      return {
        query: {
          system: {
            async events() { return entry?.events ?? []; },
            async account() { return { nonce: nonceAtFin }; },
          },
        },
      };
    },
  });

  // 1. Landed with ExtrinsicSuccess + GammaSpent event.
  const landedApi = makeLookupApi({
    finNum: 102,
    blocks: {
      100: { hash: "0x" + "a".repeat(64), extrinsics: [], events: [] },
      101: {
        hash: SPEND_BLOCK,
        extrinsics: ["0x" + "0".repeat(64), SPEND_TX],
        events: [
          { phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => 1 } }, event: { section: "subtensorModule", method: "GammaSpent", data: [118, BOB_SR, ALICE_SR, 2n * GAMMA_UNIT] } },
          { phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => 1 } }, event: { section: "system", method: "ExtrinsicSuccess", data: [] } },
        ],
      },
      102: { hash: "0x" + "b".repeat(64), extrinsics: [], events: [] },
    },
  });
  const landed = await findExtrinsicOutcomeOnApi(landedApi, { label: "spend_gamma", txHash: SPEND_TX, startBlockNumber: 100 });
  assert.equal(landed.status, "landed");
  assert.equal(landed.submission.blockNumber, 101);
  assert.equal(landed.submission.spent.gammaUnits, 2n * GAMMA_UNIT);

  // 2. Included with ExtrinsicFailed -> failed.
  const failedApi = makeLookupApi({
    finNum: 101,
    blocks: {
      100: { hash: "0x" + "a".repeat(64), extrinsics: [], events: [] },
      101: {
        hash: SPEND_BLOCK,
        extrinsics: [SPEND_TX],
        events: [
          { phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => 0 } }, event: { section: "system", method: "ExtrinsicFailed", data: [{ isModule: true, asModule: {} }] } },
        ],
      },
    },
  });
  const failed = await findExtrinsicOutcomeOnApi(failedApi, { label: "spend_gamma", txHash: SPEND_TX, startBlockNumber: 100 });
  assert.equal(failed.status, "failed");
  assert.equal(failed.dispatchError.errorName, "InsufficientGammaDeposit");

  // 3. Complete range scanned, mortality expired -> not_landed.
  const expiredApi = makeLookupApi({
    finNum: 102,
    blocks: {
      100: { hash: "0x" + "a".repeat(64), extrinsics: [], events: [] },
      101: { hash: "0x" + "b".repeat(64), extrinsics: [], events: [] },
      102: { hash: "0x" + "c".repeat(64), extrinsics: [], events: [] },
    },
  });
  const expired = await findExtrinsicOutcomeOnApi(expiredApi, { label: "spend_gamma", txHash: SPEND_TX, startBlockNumber: 100, deathBlockNumber: 102 });
  assert.equal(expired.status, "not_landed");
  assert.match(expired.reason, /mortality expired/);

  // 4. Complete range scanned, signer finalized nonce superseded -> not_landed.
  const supersededApi = makeLookupApi({
    finNum: 101,
    nonceAtFin: 8n,
    blocks: {
      100: { hash: "0x" + "a".repeat(64), extrinsics: [], events: [] },
      101: { hash: "0x" + "b".repeat(64), extrinsics: [], events: [] },
    },
  });
  const superseded = await findExtrinsicOutcomeOnApi(supersededApi, {
    label: "spend_gamma", txHash: SPEND_TX, signerAddress: BOB_SR, nonce: 7n, startBlockNumber: 100, deathBlockNumber: 164,
  });
  assert.equal(superseded.status, "not_landed");
  assert.match(superseded.reason, /nonce 7 was already consumed/);

  // 5. Missing/pruned block in range -> stays pending (completeRange: false), NEVER falsely claims not_landed.
  const gapApi = makeLookupApi({
    finNum: 102,
    nonceAtFin: 9n,
    blocks: {
      // block 100 missing (pruned)
      101: { hash: "0x" + "b".repeat(64), extrinsics: [], events: [] },
      102: { hash: "0x" + "c".repeat(64), extrinsics: [], events: [] },
    },
  });
  const gap = await findExtrinsicOutcomeOnApi(gapApi, {
    label: "spend_gamma", txHash: SPEND_TX, signerAddress: BOB_SR, nonce: 7n, startBlockNumber: 100, deathBlockNumber: 102,
  });
  assert.equal(gap.status, "pending");
  assert.equal(gap.completeRange, false);
});

test("cmdGammaFund prints summary and exits 1 when saving the hotkey login throws a plain error", async (t) => {
  await cryptoWaitReady();
  const root = tmpdir();
  withTempConfigDir(t, root);
  const wallets = makeWallet(root);

  // 1. Text mode: funding + credit succeed, hotkeyLogin throws a plain Error with ESC + full SS58.
  {
    const server = await mockDittoServer(t, {
      routes: false,
      balanceSequence: [
        { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" },
        { credited_usd: "2.00", used_usd: "0.00", remaining_usd: "2.00" },
      ],
    });
    const m = mockChain();
    const cap = captureIO({ isTTY: false });
    const prevExit = process.exitCode;
    try {
      process.exitCode = undefined;
      await cmdGammaFund("2", {
        wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
        allowUntrustedOrigin: true, yes: true,
      }, cap.io, {}, {
        connectChain: async () => m.chain,
        pollIntervalMs: 1,
        hotkeyLogin: async () => {
          throw new Error(`EACCES: cannot write auth.json for ${BOB_SR}\x1b[31m\nsecond line`);
        },
      });
      assert.equal(process.exitCode, 1);
      assert.match(cap.stdout, new RegExp(truncateHash(MINT_TX)));
      assert.match(cap.stdout, new RegExp(truncateHash(SPEND_TX)));
      assert.match(cap.stdout, /Balance: \$2\.00/);
      assert.match(cap.stderr, /funding succeeded, but saving the hotkey login failed/);
      assert.match(cap.stderr, /EACCES: cannot write auth\.json/);
      assert.equal(cap.stderr.includes("\x1b"), false, "control characters must be sanitized");
      assertNoFullSS58(cap.stdout);
      assertNoFullSS58(cap.stderr);
    } finally {
      process.exitCode = prevExit;
    }
  }

  // 2. JSON mode: full tx hashes and balance are emitted in JSON, login.saved is false with sanitized note, exitCode = 1.
  {
    const server = await mockDittoServer(t, {
      routes: false,
      balanceSequence: [
        { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" },
        { credited_usd: "2.00", used_usd: "0.00", remaining_usd: "2.00" },
      ],
    });
    const m = mockChain();
    const cap = captureIO({ isTTY: false });
    const prevExit = process.exitCode;
    try {
      process.exitCode = undefined;
      await cmdGammaFund("2", {
        wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
        allowUntrustedOrigin: true, yes: true, output: "json",
      }, cap.io, {}, {
        connectChain: async () => m.chain,
        pollIntervalMs: 1,
        hotkeyLogin: async () => {
          throw new Error("discovery failed\x1b[31m");
        },
      });
      assert.equal(process.exitCode, 1);
      assert.equal(cap.stderr, "");
      const parsed = JSON.parse(cap.stdout);
      assert.equal(parsed.mint.skipped, false);
      assert.equal(parsed.mint.txHash, MINT_TX);
      assert.equal(parsed.spend.txHash, SPEND_TX);
      assert.equal(parsed.balance.remaining_usd, "2.00");
      assert.equal(parsed.login.saved, false);
      assert.equal(parsed.login.notes.length, 1);
      assert.match(parsed.login.notes[0], /funding succeeded, but saving the hotkey login failed \(discovery failed/);
      assert.equal(parsed.login.notes[0].includes("\x1b"), false);
    } finally {
      process.exitCode = prevExit;
    }
  }
});

test("cmdGammaFund reports login.saved: false when the account route returns an HTTP error before saving", async (t) => {
  await cryptoWaitReady();

  // 1. Text mode: GET /v1/gamma/account returns HTTP 503 (GammaHTTPError with exitCode = 1) before saveHotkeyLogin.
  {
    const root = tmpdir();
    const cfgDir = withTempConfigDir(t, root);
    const wallets = makeWallet(root);
    const server = await mockDittoServer(t, {
      routes: true,
      accountError: { status: 503, code: "unavailable", message: `account store offline for ${BOB_SR}` },
      balanceSequence: [
        { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" },
        { credited_usd: "2.00", used_usd: "0.00", remaining_usd: "2.00" },
      ],
    });
    const m = mockChain();
    const cap = captureIO({ isTTY: false });
    const prevExit = process.exitCode;
    try {
      process.exitCode = undefined;
      await cmdGammaFund("2", {
        wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
        allowUntrustedOrigin: true, yes: true,
      }, cap.io, {}, { connectChain: async () => m.chain, pollIntervalMs: 1 });
      assert.equal(process.exitCode, 1);
      assert.match(cap.stdout, new RegExp(truncateHash(MINT_TX)));
      assert.match(cap.stdout, new RegExp(truncateHash(SPEND_TX)));
      assert.match(cap.stdout, /Balance: \$2\.00/);
      assert.match(cap.stderr, /funding succeeded, but saving the hotkey login failed/);
      assert.match(cap.stderr, /HTTP 503/);
      assert.equal(existsSync(path.join(cfgDir, "config.json")), false, "login must not be saved when account fetch fails");
      assertNoFullSS58(cap.stdout);
      assertNoFullSS58(cap.stderr);
    } finally {
      process.exitCode = prevExit;
    }
  }

  // 2. JSON mode: account route HTTP error before saving sets login.saved: false and records failure note.
  {
    const root = tmpdir();
    const cfgDir = withTempConfigDir(t, root);
    const wallets = makeWallet(root);
    const server = await mockDittoServer(t, {
      routes: true,
      accountError: { status: 503, code: "unavailable", message: "account store offline" },
      balanceSequence: [
        { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" },
        { credited_usd: "2.00", used_usd: "0.00", remaining_usd: "2.00" },
      ],
    });
    const m = mockChain();
    const cap = captureIO({ isTTY: false });
    const prevExit = process.exitCode;
    try {
      process.exitCode = undefined;
      await cmdGammaFund("2", {
        wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
        allowUntrustedOrigin: true, yes: true, output: "json",
      }, cap.io, {}, { connectChain: async () => m.chain, pollIntervalMs: 1 });
      assert.equal(process.exitCode, 1);
      assert.equal(cap.stderr, "");
      const parsed = JSON.parse(cap.stdout);
      assert.equal(parsed.mint.txHash, MINT_TX);
      assert.equal(parsed.spend.txHash, SPEND_TX);
      assert.equal(parsed.balance.remaining_usd, "2.00");
      assert.equal(parsed.login.saved, false);
      assert.equal(parsed.login.hotkeyAccountsEnabled, false);
      assert.equal(parsed.login.notes.length, 1);
      assert.match(parsed.login.notes[0], /funding succeeded, but saving the hotkey login failed/);
      assert.match(parsed.login.notes[0], /HTTP 503/);
      assert.equal(existsSync(path.join(cfgDir, "config.json")), false, "login must not be saved when account fetch fails");
    } finally {
      process.exitCode = prevExit;
    }
  }

  // 3. Post-save structured exit (terms not accepted -> exit 2) still reports login.saved: true in JSON.
  {
    const root = tmpdir();
    const cfgDir = withTempConfigDir(t, root);
    const wallets = makeWallet(root);
    const server = await mockDittoServer(t, {
      routes: true,
      termsAccepted: false,
      balanceSequence: [
        { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" },
        { credited_usd: "2.00", used_usd: "0.00", remaining_usd: "2.00" },
      ],
    });
    const m = mockChain();
    const cap = captureIO({ isTTY: false });
    const prevExit = process.exitCode;
    try {
      process.exitCode = undefined;
      await cmdGammaFund("2", {
        wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
        allowUntrustedOrigin: true, yes: true, output: "json",
      }, cap.io, {}, { connectChain: async () => m.chain, pollIntervalMs: 1 });
      assert.equal(process.exitCode, 2);
      assert.equal(cap.stderr, "");
      const parsed = JSON.parse(cap.stdout);
      assert.equal(parsed.login.saved, true);
      assert.equal(parsed.login.hotkeyAccountsEnabled, true);
      assert.equal(existsSync(path.join(cfgDir, "config.json")), true);
    } finally {
      process.exitCode = prevExit;
    }
  }
});

test("cmdGammaFund rejects malformed or nonpositive pending journal amounts instead of substituting the current request", async (t) => {
  await cryptoWaitReady();
  const clock = 1_700_000_000_000;
  const createdAt = new Date(clock).toISOString();

  const writePending = (cfgDir, entry) => {
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      path.join(cfgDir, "gamma-pending.json"),
      JSON.stringify({ version: 1, pending: [entry] }, null, 2),
    );
  };

  // Case A: spend_gamma with nonnumeric amountUnits must NOT fall back to current spendGammaUnits even when GammaSpent rose.
  {
    const root = tmpdir();
    const cfgDir = withTempConfigDir(t, root);
    const wallets = makeWallet(root);
    const server = await mockDittoServer(t);
    writePending(cfgDir, {
      version: 1,
      kind: "spend_gamma",
      network: FINNEY_ENDPOINT,
      netuid: 118,
      hotkey: BOB_SR,
      publisher: ALICE_SR,
      amountUnits: "not-a-number",
      txHash: SPEND_TX,
      gammaSpentBeforeUnits: "0",
      createdAt,
    });
    const m = mockChain({
      gammaSpent: 2n * GAMMA_UNIT,
      findExtrinsicOutcomeFn: async () => ({ status: "pending", finalizedBlockNumber: 9729486, scannedUpToBlockNumber: 9729486, completeRange: false }),
    });
    await assert.rejects(cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
      allowUntrustedOrigin: true, yes: true,
    }, captureIO().io, {}, { connectChain: async () => m.chain, now: () => clock }), /pending spend_gamma entry has an invalid amount; verify it on chain before retrying/);
    assert.equal(m.calls.findExtrinsicOutcome.length, 0);
    assert.equal(m.calls.getGammaSpent.length, 0);
    assert.equal(m.calls.submitMintGamma.length, 0);
    assert.equal(m.calls.submitSpendGamma.length, 0);
    const pendingAfter = await readPendingGammaTxs(() => clock);
    assert.equal(pendingAfter.length, 1);
    assert.equal(pendingAfter[0].reconciledStatus, undefined, "malformed entry must not be marked landed");
  }

  // Case B: spend_gamma with zero amountUnits is rejected.
  {
    const root = tmpdir();
    const cfgDir = withTempConfigDir(t, root);
    const wallets = makeWallet(root);
    const server = await mockDittoServer(t);
    writePending(cfgDir, {
      version: 1,
      kind: "spend_gamma",
      network: FINNEY_ENDPOINT,
      netuid: 118,
      hotkey: BOB_SR,
      publisher: ALICE_SR,
      amountUnits: "0",
      txHash: SPEND_TX,
      gammaSpentBeforeUnits: "0",
      createdAt,
    });
    const m = mockChain({ gammaSpent: 2n * GAMMA_UNIT });
    await assert.rejects(cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
      allowUntrustedOrigin: true, yes: true,
    }, captureIO().io, {}, { connectChain: async () => m.chain, now: () => clock }), /pending spend_gamma entry has an invalid amount; verify it on chain before retrying/);
    assert.equal(m.calls.findExtrinsicOutcome.length, 0);
    assert.equal(m.calls.getGammaSpent.length, 0);
    assert.equal(m.calls.submitSpendGamma.length, 0);
  }

  // Case C: mint_gamma with invalid amountUnits or invalid/nonpositive minGammaOutUnits is rejected.
  for (const badFields of [
    { amountUnits: "bad" },
    { amountUnits: "0" },
    { amountUnits: (2n * GAMMA_UNIT).toString(), minGammaOutUnits: "bad" },
    { amountUnits: (2n * GAMMA_UNIT).toString(), minGammaOutUnits: "0" },
  ]) {
    const root = tmpdir();
    const cfgDir = withTempConfigDir(t, root);
    const wallets = makeWallet(root);
    const server = await mockDittoServer(t);
    writePending(cfgDir, {
      version: 1,
      kind: "mint_gamma",
      network: FINNEY_ENDPOINT,
      netuid: 118,
      hotkey: BOB_SR,
      publisher: ALICE_SR,
      txHash: MINT_TX,
      depositBalanceBeforeUnits: "0",
      createdAt,
      ...badFields,
    });
    const m = mockChain({
      deposit: { netuid: 118, hotkey: BOB_SR, coldkey: CHARLIE_SR, balanceUnits: 5n * GAMMA_UNIT, dailySpendCapUnits: null, spendableUnits: 5n * GAMMA_UNIT },
    });
    await assert.rejects(cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
      allowUntrustedOrigin: true, yes: true,
    }, captureIO().io, {}, { connectChain: async () => m.chain, now: () => clock }), /pending mint_gamma entry has an invalid amount; verify it on chain before retrying/);
    assert.equal(m.calls.findExtrinsicOutcome.length, 0);
    assert.equal(m.calls.submitMintGamma.length, 0);
    assert.equal(m.calls.submitSpendGamma.length, 0);
  }

  // Case D: mint_gamma with valid amountUnits and absent minGammaOutUnits falls back to amountUnits (not the current request).
  {
    const root = tmpdir();
    const cfgDir = withTempConfigDir(t, root);
    const wallets = makeWallet(root);
    const server = await mockDittoServer(t, {
      routes: false,
      balanceSequence: [
        { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" },
        { credited_usd: "0.50", used_usd: "0.00", remaining_usd: "0.50" },
      ],
    });
    writePending(cfgDir, {
      version: 1,
      kind: "mint_gamma",
      network: FINNEY_ENDPOINT,
      netuid: 118,
      hotkey: BOB_SR,
      publisher: ALICE_SR,
      amountUnits: (2n * GAMMA_UNIT).toString(),
      txHash: MINT_TX,
      depositBalanceBeforeUnits: "0",
      createdAt,
    });

    // Deposit increased by only 1 gamma: less than pending amountUnits (2 gamma), even though > current request (0.5 gamma) -> stays unknown.
    const mSmallDelta = mockChain({
      deposit: { netuid: 118, hotkey: BOB_SR, coldkey: CHARLIE_SR, balanceUnits: 1n * GAMMA_UNIT, dailySpendCapUnits: null, spendableUnits: 1n * GAMMA_UNIT },
      findExtrinsicOutcomeFn: async () => ({ status: "pending", finalizedBlockNumber: 9729486, scannedUpToBlockNumber: 9729486, completeRange: false }),
    });
    await assert.rejects(cmdGammaFund("0.5", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
      allowUntrustedOrigin: true, yes: true,
    }, captureIO().io, {}, { connectChain: async () => mSmallDelta.chain, now: () => clock }), /unreconciled/);
    assert.equal(mSmallDelta.calls.submitMintGamma.length, 0);
    assert.equal(mSmallDelta.calls.submitSpendGamma.length, 0);

    // Once deposit reaches pending amountUnits (2 gamma), fallback to amountUnits reconciles mint as landed and proceeds to spend.
    const mFullDelta = mockChain({
      deposit: { netuid: 118, hotkey: BOB_SR, coldkey: CHARLIE_SR, balanceUnits: 2n * GAMMA_UNIT, dailySpendCapUnits: null, spendableUnits: 2n * GAMMA_UNIT },
      findExtrinsicOutcomeFn: async () => ({ status: "pending", finalizedBlockNumber: 9729487, scannedUpToBlockNumber: 9729487, completeRange: false }),
    });
    const cap = captureIO();
    await cmdGammaFund("0.5", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
      allowUntrustedOrigin: true, yes: true,
    }, cap.io, {}, { connectChain: async () => mFullDelta.chain, pollIntervalMs: 1, now: () => clock });
    assert.match(cap.stderr, /Reconciled previous mint_gamma.*landed/);
    assert.equal(mFullDelta.calls.submitMintGamma.length, 0);
    assert.equal(mFullDelta.calls.submitSpendGamma.length, 1);
    assert.equal((await readPendingGammaTxs(() => clock)).length, 0);
  }
});

test("cmdGammaFund treats ordinary errors before onBroadcast as pre-broadcast failures for both mint and spend", async (t) => {
  await cryptoWaitReady();

  // Case A: mint_gamma throws an ordinary error before onBroadcast -> no pending tx recorded, rerun is not blocked.
  {
    const root = tmpdir();
    withTempConfigDir(t, root);
    const wallets = makeWallet(root);
    const server = await mockDittoServer(t, {
      routes: false,
      balanceSequence: [
        { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" },
        { credited_usd: "2.00", used_usd: "0.00", remaining_usd: "2.00" },
      ],
    });
    const mFail = mockChain({
      mintError: new Error("could not construct mint_gamma extrinsic"),
    });
    await assert.rejects(cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
      allowUntrustedOrigin: true, yes: true,
    }, captureIO().io, {}, { connectChain: async () => mFail.chain }), (e) => {
      assert.match(e.message, /mint_gamma was not submitted/);
      assert.match(e.message, /Nothing was minted or spent/);
      assert.equal(/outcome is unknown/.test(e.message), false);
      return true;
    });
    assert.equal(mFail.calls.findExtrinsicOutcome.length, 0);
    assert.equal(mFail.calls.submitSpendGamma.length, 0);
    assert.equal((await readPendingGammaTxs()).length, 0);

    // Retry immediately without --force succeeds.
    const mRetry = mockChain();
    await cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
      allowUntrustedOrigin: true, yes: true,
    }, captureIO().io, {}, { connectChain: async () => mRetry.chain, pollIntervalMs: 1 });
    assert.equal(mRetry.calls.submitMintGamma.length, 1);
    assert.equal(mRetry.calls.submitSpendGamma.length, 1);
  }

  // Case B: spend_gamma throws an ordinary error before onBroadcast after mint_gamma succeeded -> no pending tx, rerun allowed.
  {
    const root = tmpdir();
    withTempConfigDir(t, root);
    const wallets = makeWallet(root);
    const server = await mockDittoServer(t, {
      routes: false,
      balanceSequence: [
        { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" },
        { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" },
        { credited_usd: "2.00", used_usd: "0.00", remaining_usd: "2.00" },
      ],
    });
    const mFail = mockChain({
      spendError: new Error("could not construct spend_gamma extrinsic"),
    });
    await assert.rejects(cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
      allowUntrustedOrigin: true, yes: true,
    }, captureIO().io, {}, { connectChain: async () => mFail.chain }), (e) => {
      assert.match(e.message, /spend_gamma was not submitted after mint_gamma succeeded/);
      assert.ok(e.message.includes(MINT_TX));
      assert.match(e.message, /Nothing was spent/);
      assert.match(e.message, /rerun `heyditto gamma fund 2`/);
      assert.equal(/outcome is unknown/.test(e.message), false);
      return true;
    });
    assert.equal(mFail.calls.findExtrinsicOutcome.length, 0);
    assert.equal((await readPendingGammaTxs()).length, 0);

    // Retry immediately without --force (now with deposit already present) succeeds cleanly.
    const mRetry = mockChain({
      deposit: { netuid: 118, hotkey: BOB_SR, coldkey: CHARLIE_SR, balanceUnits: 2n * GAMMA_UNIT, dailySpendCapUnits: null, spendableUnits: 2n * GAMMA_UNIT },
    });
    await cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
      allowUntrustedOrigin: true, yes: true,
    }, captureIO().io, {}, { connectChain: async () => mRetry.chain, pollIntervalMs: 1 });
    assert.equal(mRetry.calls.submitMintGamma.length, 0);
    assert.equal(mRetry.calls.submitSpendGamma.length, 1);
  }

  // Case C: spend_gamma throws an ordinary error before onBroadcast when mint was skipped -> no pending tx.
  {
    const root = tmpdir();
    withTempConfigDir(t, root);
    const wallets = makeWallet(root);
    const server = await mockDittoServer(t, {
      balanceSequence: [{ credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" }],
    });
    const mFail = mockChain({
      deposit: { netuid: 118, hotkey: BOB_SR, coldkey: CHARLIE_SR, balanceUnits: 5n * GAMMA_UNIT, dailySpendCapUnits: null, spendableUnits: 5n * GAMMA_UNIT },
      spendError: new Error("invalid spend_gamma call argument"),
    });
    await assert.rejects(cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
      allowUntrustedOrigin: true, yes: true,
    }, captureIO().io, {}, { connectChain: async () => mFail.chain }), (e) => {
      assert.match(e.message, /spend_gamma was not submitted/);
      assert.match(e.message, /Nothing was spent/);
      return true;
    });
    assert.equal(mFail.calls.findExtrinsicOutcome.length, 0);
    assert.equal((await readPendingGammaTxs()).length, 0);
  }

  // Case D: ordinary error thrown AFTER onBroadcast still triggers reconciliation (does not assume unsubmitted).
  {
    const root = tmpdir();
    withTempConfigDir(t, root);
    const wallets = makeWallet(root);
    const server = await mockDittoServer(t, {
      routes: false,
      balanceSequence: [
        { credited_usd: "0.00", used_usd: "0.00", remaining_usd: "0.00" },
        { credited_usd: "2.00", used_usd: "0.00", remaining_usd: "2.00" },
      ],
    });
    const mAfterBroadcast = mockChain({
      deposit: { netuid: 118, hotkey: BOB_SR, coldkey: CHARLIE_SR, balanceUnits: 5n * GAMMA_UNIT, dailySpendCapUnits: null, spendableUnits: 5n * GAMMA_UNIT },
      spendBroadcastInfo: { label: "spend_gamma", txHash: SPEND_TX, signerAddress: BOB_SR, nonce: 1n, startBlockNumber: 9729482, broadcast: false },
      spendError: new Error("unexpected socket error after broadcast"),
      findExtrinsicOutcomeFn: async () => ({
        status: "landed",
        finalizedBlockNumber: 9729483,
        submission: { txHash: SPEND_TX, blockHash: SPEND_BLOCK, blockNumber: 9729483, spent: { gammaUnits: 2n * GAMMA_UNIT } },
      }),
    });
    const cap = captureIO();
    await cmdGammaFund("2", {
      wallet: "demo", hotkey: "ditto", walletPath: wallets, services: server.services,
      allowUntrustedOrigin: true, yes: true,
    }, cap.io, {}, { connectChain: async () => mAfterBroadcast.chain, pollIntervalMs: 1, reconcileTimeoutMs: 50, reconcilePollIntervalMs: 5 });
    assert.equal(mAfterBroadcast.calls.findExtrinsicOutcome.length, 1);
    assert.match(cap.stdout, /Balance: \$2\.00/);
  }
});

test("getHotkeyOwnerOnApi returns null when state.getStorage returns null, isNone, or isEmpty", async () => {
  // 1. Absent storage key returns null from state.getStorage -> returns null without throwing or calling owner().
  let ownerCalls = 0;
  const ownerWithKey = Object.assign(
    async () => {
      ownerCalls += 1;
      return { isEmpty: false, toString: () => CHARLIE_SR };
    },
    { key: (hk) => `0xowner:${hk}` },
  );
  for (const rawStorage of [null, undefined, { isNone: true }, { isEmpty: true }]) {
    ownerCalls = 0;
    const owner = await getHotkeyOwnerOnApi({
      query: { subtensorModule: { owner: ownerWithKey } },
      rpc: { state: { async getStorage() { return rawStorage; } } },
    }, BOB_SR);
    assert.equal(owner, null);
    assert.equal(ownerCalls, 0);
  }

  // 2. Present storage key returns the decoded owner SS58.
  ownerCalls = 0;
  const present = await getHotkeyOwnerOnApi({
    query: { subtensorModule: { owner: ownerWithKey } },
    rpc: { state: { async getStorage() { return { isNone: false, isEmpty: false }; } } },
  }, BOB_SR);
  assert.equal(present, CHARLIE_SR);
  assert.equal(ownerCalls, 1);

  // 3. Fallback when owner.key is absent still handles empty and present owner results.
  const noKeyEmpty = await getHotkeyOwnerOnApi({
    query: { subtensorModule: { owner: async () => ({ isEmpty: true, toString: () => "" }) } },
    rpc: { state: { async getStorage() { throw new Error("should not call getStorage"); } } },
  }, BOB_SR);
  assert.equal(noKeyEmpty, null);

  const noKeyPresent = await getHotkeyOwnerOnApi({
    query: { subtensorModule: { owner: async () => ({ isEmpty: false, toString: () => CHARLIE_SR }) } },
    rpc: { state: { async getStorage() { throw new Error("should not call getStorage"); } } },
  }, BOB_SR);
  assert.equal(noKeyPresent, CHARLIE_SR);
});

test("heyditto gamma fund --help and offline argument validation work without key or network", () => {
  const runCli = (args) => spawnSync(process.execPath, [cliPath, ...args], {
    encoding: "utf8",
    env: { ...process.env, DITTO_API_KEY: "", DITTO_CONFIG_DIR: "/tmp/heyditto-gamma-fund-help" },
  });
  const res = runCli(["gamma", "fund", "--help"]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Usage: heyditto gamma fund \[options\] <amount-gamma>/);
  for (const flag of ["--wallet", "--hotkey", "--wallet-path", "--network", "--dry-run", "--yes", "--force", "--bind", "--accept-terms", "--output"]) {
    assert.ok(res.stdout.includes(flag), `missing ${flag} in gamma fund --help`);
  }
  const zero = runCli(["gamma", "fund", "0"]);
  assert.equal(zero.status, 1);
  assert.match(zero.stderr, /greater than 0/);
  const badNet = runCli(["gamma", "fund", "2", "--network", "https://example.com"]);
  assert.equal(badNet.status, 1);
  assert.match(badNet.stderr, /wss:\/\/ or ws:\/\//);
  const badCk = runCli(["gamma", "fund", "2", "--coldkey-wallet", "../escape"]);
  assert.equal(badCk.status, 1);
  assert.match(badCk.stderr, /not a path/);
});
