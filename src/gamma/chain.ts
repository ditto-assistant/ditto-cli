/**
 * Native Bittensor Subtensor chain client for `heyditto gamma fund`.
 *
 * Uses `@polkadot/api` lazily (loaded only when `connectGammaChain` runs, so
 * the rest of the CLI never pays for it) to query GammaRuntimeApi and submit
 * `SubtensorModule.mint_gamma` (coldkey-signed) and `SubtensorModule.spend_gamma`
 * (hotkey-signed, feeless on runtime 493+).
 *
 * Every call name and argument list is checked against the connected chain's
 * runtime metadata before any quote or submission runs.
 */
import type { KeyringPair } from "@polkadot/keyring/types";
import type { ApiPromise } from "@polkadot/api";

export const DEFAULT_NETWORK = "finney";
export const FINNEY_ENDPOINT = "wss://entrypoint-finney.opentensor.ai:443";
export const TESTNET_ENDPOINT = "wss://test.finney.opentensor.ai:443";
export const LOCAL_ENDPOINT = "ws://127.0.0.1:9944";

export const GAMMA_DECIMALS = 9;
export const GAMMA_UNIT = 1_000_000_000n;
export const TAO_DECIMALS = 9;
export const TAO_UNIT = 1_000_000_000n;
/** On-chain minimum gamma for mints and non-emptying spends (0.1 gamma). */
export const MIN_GAMMA_UNITS = 100_000_000n;
/** Subtensor Balances.ExistentialDeposit (500 rao). */
export const EXISTENTIAL_DEPOSIT_RAO = 500n;
/** Max per-block upward step of Subtensor's accepted TAO/USD price (66 ppm). */
const TAO_USD_PRICE_MAX_STEP = 66_000n;

const CONNECT_TIMEOUT_MS = 20_000;
const SUBMIT_TIMEOUT_MS = 120_000;

export interface OnChainDeposit {
  netuid: number;
  hotkey: string;
  coldkey: string;
  balanceUnits: bigint;
  dailySpendCapUnits: bigint | null;
  spendableUnits: bigint;
}

export interface MintSimQuote {
  alphaBurnedRao: bigint;
  taoValueRao: bigint;
  gammaUnits: bigint;
}

export interface ExtrinsicSubmission {
  txHash: string;
  blockHash: string;
  blockNumber: number;
  actualFeeRao?: bigint;
  minted?: {
    taoRao: bigint;
    alphaRao: bigint;
    valueRao: bigint;
    gammaUnits: bigint;
  };
  spent?: {
    gammaUnits: bigint;
  };
}

export interface GammaChain {
  readonly endpoint: string;
  getDeposit(netuid: number, hotkey: string): Promise<OnChainDeposit | null>;
  hasService(netuid: number, serviceHotkey: string): Promise<boolean>;
  getHotkeyOwner(hotkey: string): Promise<string | null>;
  getTaoUsdPriceScaled(): Promise<bigint | null>;
  getFreeTaoRao(coldkey: string): Promise<bigint>;
  simMintGamma(netuid: number, taoRao: bigint): Promise<MintSimQuote>;
  estimateMintFeeRao(params: {
    coldkey: string;
    hotkey: string;
    netuid: number;
    taoRao: bigint;
    minGammaOut: bigint;
  }): Promise<bigint>;
  submitMintGamma(params: {
    coldkeyPair: KeyringPair;
    hotkey: string;
    netuid: number;
    taoRao: bigint;
    minGammaOut: bigint;
    onStatus?: (status: string) => void;
  }): Promise<ExtrinsicSubmission>;
  submitSpendGamma(params: {
    hotkeyPair: KeyringPair;
    serviceHotkey: string;
    netuid: number;
    gammaUnits: bigint;
    onStatus?: (status: string) => void;
  }): Promise<ExtrinsicSubmission>;
  disconnect(): Promise<void>;
}

/** A decoded Substrate dispatch error from a runtime call or extrinsic failure. */
export class ChainDispatchError extends Error {
  constructor(readonly errorName: string, message: string) {
    super(message);
  }
}

/**
 * Resolves `--network` (or BT_SUBTENSOR_CHAIN_ENDPOINT, default finney) to a
 * WebSocket RPC endpoint. Rejects non-ws URLs and URLs carrying credentials.
 */
export function resolveNetworkEndpoint(raw?: string, env: NodeJS.ProcessEnv = process.env): string {
  const value = (raw ?? env.BT_SUBTENSOR_CHAIN_ENDPOINT ?? DEFAULT_NETWORK).trim();
  const lower = value.toLowerCase();
  if (!lower || lower === "finney") return FINNEY_ENDPOINT;
  if (lower === "test" || lower === "testnet") return TESTNET_ENDPOINT;
  if (lower === "local" || lower === "localnet") return LOCAL_ENDPOINT;
  if (value === FINNEY_ENDPOINT || value === TESTNET_ENDPOINT || value === LOCAL_ENDPOINT) return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`--network must be finney, test, local, or a wss:// or ws:// URL (got ${JSON.stringify(value)})`);
  }
  if (url.protocol !== "wss:" && url.protocol !== "ws:") {
    throw new Error(`--network URL must use wss:// or ws:// (got ${url.protocol})`);
  }
  if (url.username || url.password) {
    throw new Error("--network URL must not carry credentials");
  }
  return url.href;
}

/**
 * Parses a positive or non-negative exact decimal string into fixed-point
 * BigInt units (10^decimals). Never goes through IEEE-754 floats.
 */
export function parseDecimalUnits(raw: string, label: string, decimals = GAMMA_DECIMALS, allowZero = false): bigint {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`${label} is empty`);
  const m = /^(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!m) throw new Error(`${label} must be a non-negative decimal number (got ${JSON.stringify(trimmed)})`);
  const whole = m[1]!;
  const frac = m[2] ?? "";
  if (frac.length > decimals) {
    throw new Error(`${label} can have at most ${decimals} decimal places`);
  }
  const scaled = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0"));
  if (!allowZero && scaled <= 0n) {
    throw new Error(`${label} must be greater than 0`);
  }
  return scaled;
}

/** Formats fixed-point BigInt units as an exact decimal string without trailing zeros. */
export function formatUnits(units: bigint, decimals = GAMMA_DECIMALS): string {
  const neg = units < 0n;
  const abs = neg ? -units : units;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const rem = abs % scale;
  if (rem === 0n) return `${neg ? "-" : ""}${whole}`;
  const frac = rem.toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

/** Formats fixed-point units rounded to `places` decimal places (half-up), trimming unnecessary zeros when `minPlaces` < `places`. */
export function formatUnitsFixed(units: bigint, places: number, minPlaces = places, decimals = GAMMA_DECIMALS): string {
  const neg = units < 0n;
  const abs = neg ? -units : units;
  const drop = decimals - places;
  let rounded: bigint;
  if (drop > 0) {
    const div = 10n ** BigInt(drop);
    rounded = (abs + div / 2n) / div;
  } else {
    rounded = abs * 10n ** BigInt(-drop);
  }
  const scale = 10n ** BigInt(places);
  const whole = rounded / scale;
  const rem = rounded % scale;
  if (places === 0) return `${neg ? "-" : ""}${whole}`;
  let frac = rem.toString().padStart(places, "0");
  while (frac.length > minPlaces && frac.endsWith("0")) frac = frac.slice(0, -1);
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

function toBigInt(value: unknown, label: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (value && typeof value === "object") {
    const withBigInt = value as { toBigInt?: () => bigint; toString?: () => string };
    if (typeof withBigInt.toBigInt === "function") return withBigInt.toBigInt();
    if (typeof withBigInt.toString === "function") {
      const s = withBigInt.toString().replace(/,/g, "").trim();
      if (/^-?\d+$/.test(s)) return BigInt(s);
    }
  }
  if (typeof value === "string") {
    const s = value.replace(/,/g, "").trim();
    if (/^-?\d+$/.test(s)) return BigInt(s);
  }
  throw new Error(`unexpected numeric value for ${label}`);
}

interface RawDispatchError {
  isModule?: boolean;
  asModule?: Parameters<ApiPromise["registry"]["findMetaError"]>[0];
  isToken?: boolean;
  asToken?: { toString(): string };
  isArithmetic?: boolean;
  asArithmetic?: { toString(): string };
  toString(): string;
}

function decodeDispatchError(api: ApiPromise, err: unknown): { name: string; detail: string } {
  const d = err as RawDispatchError | undefined;
  if (d?.isModule && d.asModule) {
    try {
      const meta = api.registry.findMetaError(d.asModule);
      const docs = meta.docs.filter(Boolean).join(" ").trim();
      return {
        name: meta.name,
        detail: `${meta.section}.${meta.name}${docs ? `: ${docs}` : ""}`,
      };
    } catch { /* fall through */ }
  }
  if (d?.isToken && d.asToken) return { name: `Token.${d.asToken.toString()}`, detail: `Token.${d.asToken.toString()}` };
  if (d?.isArithmetic && d.asArithmetic) return { name: `Arithmetic.${d.asArithmetic.toString()}`, detail: `Arithmetic.${d.asArithmetic.toString()}` };
  const text = d?.toString ? d.toString() : String(err);
  return { name: text, detail: text };
}

type MetaCall = ((...args: unknown[]) => unknown) & {
  meta?: { args?: Array<{ name?: { toString(): string } }> };
};

function verifyGammaMetadata(api: ApiPromise): void {
  const spec = api.runtimeVersion?.specVersion?.toNumber?.() ?? 0;
  const subtensor = (api.tx as Record<string, Record<string, MetaCall | undefined> | undefined>).subtensorModule;
  const mintGamma = subtensor?.mintGamma;
  const spendGamma = subtensor?.spendGamma;
  if (typeof mintGamma !== "function" || typeof spendGamma !== "function") {
    throw new Error(
      `the connected chain (runtime specVersion ${spec}) does not expose SubtensorModule.mint_gamma and spend_gamma (requires Bittensor runtime 493+)`,
    );
  }
  const normArg = (s: string | undefined) => (s ?? "").replace(/_/g, "").toLowerCase();
  const mintArgs = (mintGamma.meta?.args ?? []).map((a) => a.name?.toString());
  const spendArgs = (spendGamma.meta?.args ?? []).map((a) => a.name?.toString());
  const mintExpected = ["hotkey", "netuid", "amount", "minamountout", "dailyspendcap"];
  const spendExpected = ["service", "netuid", "amount"];
  const mintOk = mintArgs.length === mintExpected.length && mintArgs.every((a, i) => normArg(a) === mintExpected[i]);
  const spendOk = spendArgs.length === spendExpected.length && spendArgs.every((a, i) => normArg(a) === spendExpected[i]);
  if (!mintOk || !spendOk) {
    throw new Error(
      `unexpected SubtensorModule gamma call signatures on runtime ${spec} (mint_gamma args: [${mintArgs.join(", ")}], spend_gamma args: [${spendArgs.join(", ")}])`,
    );
  }
  const gammaApi = (api.call as Record<string, Record<string, unknown> | undefined>).gammaRuntimeApi;
  if (typeof gammaApi?.getGammaDeposit !== "function" || typeof gammaApi?.simMintGamma !== "function") {
    throw new Error(
      `the connected chain (runtime specVersion ${spec}) does not expose GammaRuntimeApi (requires Bittensor runtime 493+)`,
    );
  }
}

interface SubmittableStatus {
  isReady?: boolean;
  isBroadcast?: boolean;
  isInBlock?: boolean;
  asInBlock?: { toHex(): string };
  isFinalized?: boolean;
  asFinalized?: { toHex(): string };
  isDropped?: boolean;
  isInvalid?: boolean;
  isUsurped?: boolean;
  isFinalityTimeout?: boolean;
  type?: string;
}

interface SubmittableEventRecord {
  event: {
    section: string;
    method: string;
    data: ArrayLike<unknown>;
  };
}

interface SubmittableResult {
  status: SubmittableStatus;
  dispatchError?: RawDispatchError;
  events?: SubmittableEventRecord[];
  txHash?: { toHex(): string };
  isError?: boolean;
}

async function submitAndWait(
  api: ApiPromise,
  tx: { hash: { toHex(): string }; signAndSend(pair: KeyringPair, options: { nonce: number }, cb: (res: SubmittableResult) => void): Promise<() => void> },
  pair: KeyringPair,
  label: "mint_gamma" | "spend_gamma",
  onStatus?: (status: string) => void,
): Promise<ExtrinsicSubmission> {
  return new Promise<ExtrinsicSubmission>((resolve, reject) => {
    let settled = false;
    let unsub: (() => void) | undefined;
    const timer = setTimeout(() => {
      finishError(new Error(`${label} timed out after ${SUBMIT_TIMEOUT_MS / 1000}s waiting for block inclusion`));
    }, SUBMIT_TIMEOUT_MS);

    const cleanup = () => {
      clearTimeout(timer);
      if (unsub) {
        try { unsub(); } catch { /* ignore */ }
        unsub = undefined;
      }
    };
    const finishOk = (value: ExtrinsicSubmission) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    tx.signAndSend(pair, { nonce: -1 }, (result: SubmittableResult) => {
      if (settled) return;
      const status = result.status;
      if (status.isReady) onStatus?.("submitted");
      else if (status.isBroadcast) onStatus?.("broadcast");

      if (status.isDropped || status.isInvalid || status.isUsurped || status.isFinalityTimeout || result.isError) {
        finishError(new Error(`${label} was rejected by the transaction pool (${status.type ?? "error"})`));
        return;
      }

      if (status.isInBlock || status.isFinalized) {
        const blockHash = status.isInBlock ? status.asInBlock!.toHex() : status.asFinalized!.toHex();
        const txHash = result.txHash?.toHex() ?? tx.hash.toHex();
        if (result.dispatchError) {
          const decoded = decodeDispatchError(api, result.dispatchError);
          finishError(new ChainDispatchError(decoded.name, `${label} failed on chain (${decoded.detail}; tx ${txHash}, block ${blockHash})`));
          return;
        }
        let actualFeeRao: bigint | undefined;
        let minted: ExtrinsicSubmission["minted"];
        let spent: ExtrinsicSubmission["spent"];
        for (const rec of result.events ?? []) {
          const ev = rec.event;
          if (ev.section === "transactionPayment" && ev.method === "TransactionFeePaid" && ev.data.length >= 2) {
            actualFeeRao = toBigInt(ev.data[1], "TransactionFeePaid.actual_fee");
            continue;
          }
          if (ev.section !== "subtensorModule") continue;
          if (label === "mint_gamma" && ev.method === "GammaMinted" && ev.data.length >= 8) {
            // GammaMinted(netuid, coldkey, hotkey, daily_spend_cap, tao, alpha, value, gamma)
            minted = {
              taoRao: toBigInt(ev.data[4], "GammaMinted.tao"),
              alphaRao: toBigInt(ev.data[5], "GammaMinted.alpha"),
              valueRao: toBigInt(ev.data[6], "GammaMinted.value"),
              gammaUnits: toBigInt(ev.data[7], "GammaMinted.gamma"),
            };
          } else if (label === "spend_gamma" && ev.method === "GammaSpent" && ev.data.length >= 4) {
            // GammaSpent(netuid, hotkey, service, amount)
            spent = {
              gammaUnits: toBigInt(ev.data[3], "GammaSpent.amount"),
            };
          }
        }
        api.rpc.chain.getHeader(blockHash).then(
          (header) => finishOk({ txHash, blockHash, blockNumber: header.number.toNumber(), actualFeeRao, minted, spent }),
          () => finishOk({ txHash, blockHash, blockNumber: 0, actualFeeRao, minted, spent }),
        );
      }
    }).then((fn) => {
      if (settled) {
        try { fn(); } catch { /* ignore */ }
      } else {
        unsub = fn;
      }
    }).catch((error) => {
      finishError(error instanceof Error ? error : new Error(String(error)));
    });
  });
}

/** Connects to Bittensor Subtensor via `@polkadot/api` and verifies gamma metadata. */
export async function connectGammaChain(network?: string, env: NodeJS.ProcessEnv = process.env): Promise<GammaChain> {
  const endpoint = resolveNetworkEndpoint(network, env);
  const { ApiPromise, WsProvider } = await import("@polkadot/api");
  const provider = new WsProvider(endpoint, false);

  let timer: NodeJS.Timeout | undefined;
  let api: ApiPromise;
  try {
    api = await Promise.race([
      (async () => {
        await provider.connect();
        return ApiPromise.create({ provider, noInitWarn: true, throwOnConnect: true });
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out connecting to ${endpoint} after ${CONNECT_TIMEOUT_MS / 1000}s`)), CONNECT_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    try { await provider.disconnect(); } catch { /* ignore */ }
    throw new Error(`could not connect to Bittensor endpoint ${endpoint}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (timer) clearTimeout(timer);
  }

  try {
    verifyGammaMetadata(api);
  } catch (error) {
    await quietDisconnect(api);
    throw error;
  }

  const subtensorQuery = (api.query as Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>>).subtensorModule!;
  const subtensorTx = (api.tx as Record<string, Record<string, (...args: unknown[]) => unknown>>).subtensorModule!;
  const gammaCall = (api.call as Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>>).gammaRuntimeApi!;

  return {
    endpoint,

    async getDeposit(netuid: number, hotkey: string): Promise<OnChainDeposit | null> {
      const opt = await gammaCall.getGammaDeposit!(netuid, hotkey) as { isNone?: boolean; unwrap?: () => unknown };
      if (!opt || opt.isNone) return null;
      const info = (opt.unwrap ? opt.unwrap() : opt) as Record<string, unknown>;
      const dep = (info.deposit ?? {}) as Record<string, unknown>;
      const rawCap = (dep.dailySpendCap ?? dep.daily_spend_cap) as { isNone?: boolean; isSome?: boolean; unwrap?: () => Record<string, unknown> } | null | undefined;
      let dailySpendCapUnits: bigint | null = null;
      if (rawCap && !rawCap.isNone) {
        const inner = rawCap.unwrap ? rawCap.unwrap() : (rawCap as unknown as Record<string, unknown>);
        if (inner && inner.cap !== undefined) dailySpendCapUnits = toBigInt(inner.cap, "daily_spend_cap.cap");
      }
      return {
        netuid: Number(toBigInt(info.netuid, "deposit.netuid")),
        hotkey: String(info.hotkey),
        coldkey: String(dep.coldkey),
        balanceUnits: toBigInt(dep.balance, "deposit.balance"),
        dailySpendCapUnits,
        spendableUnits: toBigInt(info.spendable, "deposit.spendable"),
      };
    },

    async hasService(netuid: number, serviceHotkey: string): Promise<boolean> {
      const svc = await subtensorQuery.services!(netuid, serviceHotkey) as { isNone?: boolean; isEmpty?: boolean } | null;
      return Boolean(svc && !svc.isNone && !svc.isEmpty);
    },

    async getHotkeyOwner(hotkey: string): Promise<string | null> {
      const ownerQuery = subtensorQuery.owner as ((h: string) => Promise<unknown>) & { key?: (h: string) => string };
      if (typeof ownerQuery.key === "function") {
        const raw = await api.rpc.state.getStorage(ownerQuery.key(hotkey)) as { isNone?: boolean; isEmpty?: boolean };
        if (raw.isNone || raw.isEmpty) return null;
      }
      const owner = await ownerQuery(hotkey) as { isEmpty?: boolean; toString(): string };
      if (!owner || owner.isEmpty) return null;
      return owner.toString();
    },

    async getTaoUsdPriceScaled(): Promise<bigint | null> {
      try {
        const [rawPrice, header] = await Promise.all([
          subtensorQuery.taoUsdPrice!() as Promise<{ isNone?: boolean; isEmpty?: boolean; unwrap?: () => Record<string, unknown> } | Record<string, unknown>>,
          api.rpc.chain.getHeader(),
        ]);
        if (!rawPrice || (rawPrice as { isNone?: boolean }).isNone || (rawPrice as { isEmpty?: boolean }).isEmpty) return null;
        const state = (typeof (rawPrice as { unwrap?: unknown }).unwrap === "function"
          ? (rawPrice as { unwrap(): Record<string, unknown> }).unwrap()
          : rawPrice) as Record<string, unknown>;
        const accepted = toBigInt(state.accepted, "taoUsdPrice.accepted");
        const feed = toBigInt(state.feed, "taoUsdPrice.feed");
        const fedAt = toBigInt(state.fedAt ?? state.fed_at, "taoUsdPrice.fedAt");
        const currentBlock = BigInt(header.number.toNumber());
        const blocks = currentBlock > fedAt ? currentBlock - fedAt : 0n;
        if (accepted <= 0n) return null;
        // Exact runtime step: ceil(accepted * 66_000 / 10^9) per block up to feed.
        const step = (accepted * TAO_USD_PRICE_MAX_STEP + 999_999_999n) / 1_000_000_000n;
        const effective = accepted + step * blocks;
        return effective < feed ? effective : feed;
      } catch {
        return null;
      }
    },

    async getFreeTaoRao(coldkey: string): Promise<bigint> {
      const acct = await api.query.system.account(coldkey) as unknown as { data?: { free?: unknown } };
      return toBigInt(acct?.data?.free ?? 0n, "system.account.data.free");
    },

    async simMintGamma(netuid: number, taoRao: bigint): Promise<MintSimQuote> {
      const res = await gammaCall.simMintGamma!(netuid, taoRao) as {
        isErr?: boolean;
        asErr?: unknown;
        isOk?: boolean;
        asOk?: ArrayLike<unknown>;
      };
      if (res.isErr) {
        const decoded = decodeDispatchError(api, res.asErr);
        throw new ChainDispatchError(decoded.name, `chain rejected mint quote (${decoded.detail})`);
      }
      const tuple = res.asOk!;
      return {
        alphaBurnedRao: toBigInt(tuple[0], "simMintGamma.alpha"),
        taoValueRao: toBigInt(tuple[1], "simMintGamma.taoValue"),
        gammaUnits: toBigInt(tuple[2], "simMintGamma.gamma"),
      };
    },

    async estimateMintFeeRao({ coldkey, hotkey, netuid, taoRao, minGammaOut }): Promise<bigint> {
      const tx = subtensorTx.mintGamma!(hotkey, netuid, taoRao, minGammaOut, null) as {
        paymentInfo(sender: string): Promise<{ partialFee: unknown }>;
      };
      const info = await tx.paymentInfo(coldkey);
      return toBigInt(info.partialFee, "mint_gamma.partialFee");
    },

    async submitMintGamma({ coldkeyPair, hotkey, netuid, taoRao, minGammaOut, onStatus }): Promise<ExtrinsicSubmission> {
      const tx = subtensorTx.mintGamma!(hotkey, netuid, taoRao, minGammaOut, null) as {
        hash: { toHex(): string };
        signAndSend(pair: KeyringPair, options: { nonce: number }, cb: (res: SubmittableResult) => void): Promise<() => void>;
      };
      return submitAndWait(api, tx, coldkeyPair, "mint_gamma", onStatus);
    },

    async submitSpendGamma({ hotkeyPair, serviceHotkey, netuid, gammaUnits, onStatus }): Promise<ExtrinsicSubmission> {
      const tx = subtensorTx.spendGamma!(serviceHotkey, netuid, gammaUnits) as {
        hash: { toHex(): string };
        signAndSend(pair: KeyringPair, options: { nonce: number }, cb: (res: SubmittableResult) => void): Promise<() => void>;
      };
      return submitAndWait(api, tx, hotkeyPair, "spend_gamma", onStatus);
    },

    async disconnect(): Promise<void> {
      await quietDisconnect(api);
    },
  };
}

/**
 * Disconnects an ApiPromise while filtering only `@polkadot/rpc-core`'s
 * benign `1000:: Normal Closure` unsubscribe noise from stderr.
 */
async function quietDisconnect(api: ApiPromise): Promise<void> {
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    const joined = args.map((a) => String(a)).join(" ");
    if (joined.includes("1000:: Normal Closure") && joined.includes("RPC-CORE")) return;
    origError.apply(console, args);
  };
  try {
    await api.disconnect();
    // Allow any queued close-callback microtask to flush while the filter is active.
    await new Promise((r) => setTimeout(r, 15));
  } finally {
    console.error = origError;
  }
}
