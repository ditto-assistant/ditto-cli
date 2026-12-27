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
import { installNodeWarningFilter } from "../node-warnings.js";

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
const DEFAULT_MAX_BLOCKS_TO_SCAN = 96;
const ZERO_BLOCK_HASH = "0x0000000000000000000000000000000000000000000000000000000000000000";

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

export interface UncertainSubmissionInfo {
  label: "mint_gamma" | "spend_gamma";
  txHash: string;
  signerAddress: string;
  nonce?: bigint;
  startBlockNumber?: number;
  deathBlockNumber?: number;
  broadcast: boolean;
}

export interface FindExtrinsicParams {
  label: "mint_gamma" | "spend_gamma";
  txHash: string;
  signerAddress?: string;
  nonce?: bigint;
  startBlockNumber?: number;
  deathBlockNumber?: number;
  maxBlocksToScan?: number;
}

export type ExtrinsicLookupResult =
  | { status: "landed"; submission: ExtrinsicSubmission; finalizedBlockNumber: number }
  | { status: "failed"; dispatchError: ChainDispatchError; finalizedBlockNumber: number }
  | { status: "not_landed"; reason: string; finalizedBlockNumber: number }
  | { status: "pending"; finalizedBlockNumber: number; scannedUpToBlockNumber: number; completeRange: boolean };

export interface GammaChain {
  readonly endpoint: string;
  getDeposit(netuid: number, hotkey: string, opts?: { finalized?: boolean }): Promise<OnChainDeposit | null>;
  getGammaSpent(netuid: number, serviceHotkey: string, hotkey: string, opts?: { finalized?: boolean }): Promise<bigint>;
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
    onBroadcast?: (info: UncertainSubmissionInfo) => void | Promise<void>;
  }): Promise<ExtrinsicSubmission>;
  submitSpendGamma(params: {
    hotkeyPair: KeyringPair;
    serviceHotkey: string;
    netuid: number;
    gammaUnits: bigint;
    onStatus?: (status: string) => void;
    onBroadcast?: (info: UncertainSubmissionInfo) => void | Promise<void>;
  }): Promise<ExtrinsicSubmission>;
  findExtrinsicOutcome(params: FindExtrinsicParams): Promise<ExtrinsicLookupResult>;
  disconnect(): Promise<void>;
}

/** A decoded Substrate dispatch error from a runtime call or extrinsic failure. */
export class ChainDispatchError extends Error {
  constructor(
    readonly errorName: string,
    message: string,
    readonly txHash?: string,
    readonly blockHash?: string,
  ) {
    super(message);
    this.name = "ChainDispatchError";
  }
}

/**
 * The extrinsic was rejected before broadcast or explicitly refused by the
 * transaction pool before admission, proving no on-chain state change occurred.
 */
export class ChainPoolRejectionError extends Error {
  constructor(message: string, readonly reason?: string) {
    super(message);
    this.name = "ChainPoolRejectionError";
  }
}

/**
 * Raised when an extrinsic may have been broadcast (e.g., timeout, RPC
 * disconnect, or post-broadcast pool/event error) without observing its
 * on-chain outcome. Callers must reconcile before retrying.
 */
export class ChainSubmissionUncertainError extends Error {
  constructor(
    readonly info: UncertainSubmissionInfo,
    message: string,
  ) {
    super(message);
    this.name = "ChainSubmissionUncertainError";
  }
}

/**
 * Substrate `sc-transaction-pool` JSON-RPC error codes that prove the node
 * rejected the extrinsic before admitting or gossiping it.
 * Code 1013 ("Transaction Already Imported") is intentionally excluded because
 * the extrinsic is already in the pool and must be reconciled.
 */
const EXPLICIT_POOL_REJECTION_CODES = new Set([1010, 1011, 1012, 1014, 1015, 1016]);

export function isExplicitPoolRejectionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: unknown; code?: unknown; message?: unknown };
  const code = typeof err.code === "number" ? err.code : undefined;
  if (code !== undefined && EXPLICIT_POOL_REJECTION_CODES.has(code)) {
    // Distinguish Substrate JSON-RPC pool errors (RpcError) from WebSocket close codes.
    if (err.name === "RpcError") return true;
    if (typeof err.message === "string" && /^\d{4}:\s/.test(err.message)) return true;
  }
  if (typeof err.message === "string") {
    if (/^(1010|1011|1012|1014|1015|1016):\s*(Invalid Transaction|Unknown Transaction|Transaction is temporarily banned|Priority is too low|Custom error|Verification)/i.test(err.message)) {
      return true;
    }
  }
  return false;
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

function decodeDispatchError(registry: ApiPromise["registry"], err: unknown): { name: string; detail: string } {
  const d = err as RawDispatchError | undefined;
  if (d?.isModule && d.asModule) {
    try {
      const meta = registry.findMetaError(d.asModule);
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
  phase?: {
    isApplyExtrinsic?: boolean;
    asApplyExtrinsic?: { toNumber(): number };
  };
  event: {
    section: string;
    method: string;
    data: ArrayLike<unknown>;
  };
}

interface SubmittableResult {
  status: SubmittableStatus;
  dispatchError?: RawDispatchError;
  internalError?: Error;
  events?: SubmittableEventRecord[];
  txHash?: { toHex(): string };
  isError?: boolean;
}

export interface SignableExtrinsic {
  hash: { toHex(): string };
  nonce?: unknown;
  era?: {
    isMortalEra?: boolean;
    asMortalEra?: { death(current: number): number };
  };
  signAsync(pair: KeyringPair, options: { nonce: number }): Promise<SignableExtrinsic>;
  send(cb: (res: SubmittableResult) => void): Promise<() => void>;
}

export interface SubmitApiLike {
  registry: ApiPromise["registry"];
  rpc: {
    chain: {
      getFinalizedHead(): Promise<{ toHex(): string }>;
      getHeader(hash?: unknown): Promise<{ number: { toNumber(): number } }>;
    };
  };
  on?: (event: "disconnected", listener: (...args: unknown[]) => void) => unknown;
  off?: (event: "disconnected", listener: (...args: unknown[]) => void) => unknown;
}

function parseSubmissionEvents(
  events: Iterable<SubmittableEventRecord>,
  label: "mint_gamma" | "spend_gamma",
): {
  actualFeeRao?: bigint;
  minted?: ExtrinsicSubmission["minted"];
  spent?: ExtrinsicSubmission["spent"];
} {
  let actualFeeRao: bigint | undefined;
  let minted: ExtrinsicSubmission["minted"];
  let spent: ExtrinsicSubmission["spent"];
  for (const rec of events) {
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
  return { actualFeeRao, minted, spent };
}

/**
 * Signs an extrinsic locally via `signAsync` so its exact on-chain hash, nonce,
 * and mortality are known before broadcast, then sends and watches it.
 *
 * Pre-broadcast signing failures and explicit pool rejections throw
 * `ChainPoolRejectionError`; on-chain reverts throw `ChainDispatchError`; any
 * timeout, disconnect, or post-broadcast error throws
 * `ChainSubmissionUncertainError` carrying the signed tx hash for reconciliation.
 */
export async function submitExtrinsicAndWait(
  api: SubmitApiLike,
  tx: SignableExtrinsic,
  pair: KeyringPair,
  label: "mint_gamma" | "spend_gamma",
  opts: {
    onStatus?: (status: string) => void;
    onBroadcast?: (info: UncertainSubmissionInfo) => void | Promise<void>;
    timeoutMs?: number;
  } = {},
): Promise<ExtrinsicSubmission> {
  const { onStatus, onBroadcast } = opts;
  const timeoutMs = opts.timeoutMs ?? SUBMIT_TIMEOUT_MS;

  // Record the finalized block before signing: the signed extrinsic cannot appear
  // in any block finalized strictly before this point.
  let startBlockNumber: number | undefined;
  try {
    const finHash = await api.rpc.chain.getFinalizedHead();
    const finHeader = await api.rpc.chain.getHeader(finHash);
    startBlockNumber = Math.max(1, finHeader.number.toNumber());
  } catch {
    // Non-fatal: reconciliation can still check GammaSpent / deposit deltas.
  }

  let signed: SignableExtrinsic;
  try {
    signed = await tx.signAsync(pair, { nonce: -1 });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new ChainPoolRejectionError(`${label} failed before broadcast (${msg})`, "pre_broadcast_sign_failed");
  }

  const txHash = signed.hash.toHex();
  let nonce: bigint | undefined;
  try {
    if (signed.nonce !== undefined) nonce = toBigInt(signed.nonce, `${label}.nonce`);
  } catch { /* ignore */ }

  // Sample best block AFTER signAsync so MortalEra.death(current) uses a block
  // number >= the era's signing header and never underflows by a full period.
  let deathBlockNumber: number | undefined;
  try {
    if (signed.era?.isMortalEra && signed.era.asMortalEra) {
      const postSignHeader = await api.rpc.chain.getHeader();
      const currentNum = postSignHeader.number.toNumber();
      const death = signed.era.asMortalEra.death(currentNum);
      if (Number.isFinite(death) && death > currentNum) {
        deathBlockNumber = death;
      }
    }
  } catch { /* ignore */ }

  const makeInfo = (broadcast: boolean): UncertainSubmissionInfo => ({
    label,
    txHash,
    signerAddress: pair.address,
    nonce,
    startBlockNumber,
    deathBlockNumber,
    broadcast,
  });

  // Notify caller before sending so the exact signed tx hash is persisted even
  // if the transport drops mid-request or the process terminates.
  if (onBroadcast) {
    try { await onBroadcast(makeInfo(false)); } catch { /* never break submission on hook */ }
  }

  return new Promise<ExtrinsicSubmission>((resolve, reject) => {
    let settled = false;
    let inclusionConfirmed = false;
    let unsub: (() => void) | undefined;
    let sawReady = false;
    let sawBroadcast = false;

    const onDisconnected = () => {
      if (inclusionConfirmed) return;
      finishError(new ChainSubmissionUncertainError(
        makeInfo(true),
        `${label} lost chain connection while waiting for confirmation (tx ${txHash})`,
      ));
    };

    const timer = setTimeout(() => {
      if (inclusionConfirmed) return;
      finishError(new ChainSubmissionUncertainError(
        makeInfo(true),
        `${label} timed out after ${Math.round(timeoutMs / 1000)}s waiting for block inclusion (tx ${txHash})`,
      ));
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      if (typeof api.off === "function") {
        try { api.off("disconnected", onDisconnected); } catch { /* ignore */ }
      }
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

    if (typeof api.on === "function") {
      api.on("disconnected", onDisconnected);
    }

    signed.send((result: SubmittableResult) => {
      if (settled) return;
      const status = result.status;
      if (status.isReady) {
        sawReady = true;
        onStatus?.("submitted");
      } else if (status.isBroadcast) {
        sawBroadcast = true;
        onStatus?.("broadcast");
      }

      if (status.isInBlock || status.isFinalized) {
        const blockHash = status.isInBlock ? status.asInBlock!.toHex() : status.asFinalized!.toHex();
        const actualTxHash = result.txHash?.toHex() ?? txHash;
        if (result.internalError) {
          finishError(new ChainSubmissionUncertainError(
            makeInfo(true),
            `${label} was included in block ${blockHash} but reading block events failed (${result.internalError.message}; tx ${actualTxHash})`,
          ));
          return;
        }
        if (result.dispatchError) {
          const decoded = decodeDispatchError(api.registry, result.dispatchError);
          finishError(new ChainDispatchError(
            decoded.name,
            `${label} failed on chain (${decoded.detail}; tx ${actualTxHash}, block ${blockHash})`,
            actualTxHash,
            blockHash,
          ));
          return;
        }
        inclusionConfirmed = true;
        const parsed = parseSubmissionEvents(result.events ?? [], label);
        api.rpc.chain.getHeader(blockHash).then(
          (header) => finishOk({ txHash: actualTxHash, blockHash, blockNumber: header.number.toNumber(), ...parsed }),
          () => finishOk({ txHash: actualTxHash, blockHash, blockNumber: 0, ...parsed }),
        );
        return;
      }

      if (status.isDropped || status.isInvalid || status.isUsurped || status.isFinalityTimeout || result.isError) {
        const statusLabel = status.type ?? "error";
        if (!sawReady && !sawBroadcast && status.isInvalid && !status.isDropped && !status.isFinalityTimeout && !status.isUsurped) {
          finishError(new ChainPoolRejectionError(`${label} was rejected by the transaction pool (${statusLabel})`, statusLabel));
          return;
        }
        finishError(new ChainSubmissionUncertainError(
          makeInfo(true),
          `${label} status became ${statusLabel} after submission (tx ${txHash})`,
        ));
      }
    }).then((fn) => {
      if (settled) {
        try { fn(); } catch { /* ignore */ }
      } else {
        unsub = fn;
      }
    }).catch((error) => {
      const msg = error instanceof Error ? error.message : String(error);
      if (!sawReady && !sawBroadcast && isExplicitPoolRejectionError(error)) {
        finishError(new ChainPoolRejectionError(`${label} was rejected by the transaction pool (${msg})`, "rpc_pool_rejected"));
        return;
      }
      finishError(new ChainSubmissionUncertainError(
        makeInfo(true),
        `${label} submission interrupted before confirmation (${msg}; tx ${txHash})`,
      ));
    });
  });
}

export interface LookupApiLike {
  registry: ApiPromise["registry"];
  rpc: {
    chain: {
      getFinalizedHead(): Promise<{ toHex(): string }>;
      getHeader(hash?: unknown): Promise<{ number: { toNumber(): number } }>;
      getBlockHash(blockNumber: number): Promise<{ toHex(): string }>;
      getBlock(hash: unknown): Promise<{ block: { extrinsics: Array<{ hash: { toHex(): string } }> } }>;
    };
  };
  at(hash: unknown): Promise<{
    registry?: ApiPromise["registry"];
    query: {
      system: {
        events(): Promise<Iterable<SubmittableEventRecord>>;
        account(address: string): Promise<{ nonce?: unknown }>;
      };
    };
  }>;
}

/**
 * Scans finalized blocks from `startBlockNumber` (or recent finalized blocks)
 * for `txHash` and decodes its `system.ExtrinsicSuccess`/`ExtrinsicFailed` and
 * `subtensorModule.GammaMinted`/`GammaSpent` events. Only returns `not_landed`
 * when the entire finalized range from `startBlockNumber` was scanned without
 * gaps and either the extrinsic's mortality expired or its signer nonce was
 * already consumed by another finalized extrinsic.
 */
export async function findExtrinsicOutcomeOnApi(
  api: LookupApiLike,
  params: FindExtrinsicParams,
): Promise<ExtrinsicLookupResult> {
  const targetHash = params.txHash.toLowerCase();
  const maxBlocks = params.maxBlocksToScan ?? DEFAULT_MAX_BLOCKS_TO_SCAN;
  const finHash = await api.rpc.chain.getFinalizedHead();
  const finHeader = await api.rpc.chain.getHeader(finHash);
  const finNum = finHeader.number.toNumber();
  if (!/^0x[0-9a-f]{64}$/.test(targetHash)) {
    return { status: "pending", finalizedBlockNumber: finNum, scannedUpToBlockNumber: 0, completeRange: false };
  }

  const scanTo = params.deathBlockNumber !== undefined ? Math.min(finNum, params.deathBlockNumber) : finNum;
  const requestedFrom = params.startBlockNumber !== undefined
    ? Math.max(1, params.startBlockNumber)
    : Math.max(1, scanTo - Math.min(maxBlocks, 20) + 1);
  const totalBlocks = scanTo >= requestedFrom ? scanTo - requestedFrom + 1 : 0;
  const completeRange = params.startBlockNumber !== undefined && totalBlocks <= maxBlocks;
  const scanFrom = totalBlocks > maxBlocks ? Math.max(1, scanTo - maxBlocks + 1) : requestedFrom;

  let sawGap = false;
  for (let b = scanFrom; b <= scanTo; b++) {
    let bHashHex: string;
    let bHashObj: unknown;
    try {
      const h = await api.rpc.chain.getBlockHash(b);
      bHashHex = h.toHex();
      bHashObj = h;
      if (!bHashHex || bHashHex === ZERO_BLOCK_HASH) {
        sawGap = true;
        continue;
      }
    } catch {
      sawGap = true;
      continue;
    }

    let extrinsics: Array<{ hash: { toHex(): string } }>;
    try {
      const signedBlock = await api.rpc.chain.getBlock(bHashObj);
      extrinsics = signedBlock.block.extrinsics;
    } catch {
      sawGap = true;
      continue;
    }

    let matchIdx = -1;
    for (let i = 0; i < extrinsics.length; i++) {
      if (extrinsics[i]!.hash.toHex().toLowerCase() === targetHash) {
        matchIdx = i;
        break;
      }
    }
    if (matchIdx === -1) continue;

    let apiAt: Awaited<ReturnType<LookupApiLike["at"]>>;
    let allEvents: Iterable<SubmittableEventRecord>;
    try {
      apiAt = await api.at(bHashObj);
      allEvents = await apiAt.query.system.events();
    } catch {
      sawGap = true;
      continue;
    }
    const txEvents: SubmittableEventRecord[] = [];
    for (const rec of allEvents) {
      if (rec.phase?.isApplyExtrinsic && rec.phase.asApplyExtrinsic?.toNumber() === matchIdx) {
        txEvents.push(rec);
      }
    }
    let sawSuccess = false;
    for (const rec of txEvents) {
      if (rec.event.section === "system" && rec.event.method === "ExtrinsicFailed" && rec.event.data.length >= 1) {
        const atRegistry = apiAt.registry ?? api.registry;
        const decoded = decodeDispatchError(atRegistry, rec.event.data[0]);
        return {
          status: "failed",
          dispatchError: new ChainDispatchError(
            decoded.name,
            `${params.label} failed on chain (${decoded.detail}; tx ${params.txHash}, block ${bHashHex})`,
            params.txHash,
            bHashHex,
          ),
          finalizedBlockNumber: finNum,
        };
      }
      if (rec.event.section === "system" && rec.event.method === "ExtrinsicSuccess") {
        sawSuccess = true;
      }
    }
    if (!sawSuccess) {
      sawGap = true;
      continue;
    }
    const parsed = parseSubmissionEvents(txEvents, params.label);
    return {
      status: "landed",
      submission: {
        txHash: params.txHash,
        blockHash: bHashHex,
        blockNumber: b,
        ...parsed,
      },
      finalizedBlockNumber: finNum,
    };
  }

  const fullProof = completeRange && !sawGap && finNum >= requestedFrom - 1;
  if (fullProof) {
    if (params.deathBlockNumber !== undefined && finNum >= params.deathBlockNumber) {
      return {
        status: "not_landed",
        reason: `extrinsic mortality expired at finalized block #${finNum} (death #${params.deathBlockNumber}) without inclusion`,
        finalizedBlockNumber: finNum,
      };
    }
    if (params.signerAddress && params.nonce !== undefined) {
      try {
        const apiAtFin = await api.at(finHash);
        const acct = await apiAtFin.query.system.account(params.signerAddress);
        if (acct?.nonce !== undefined) {
          const finNonce = toBigInt(acct.nonce, "system.account.nonce");
          if (finNonce > params.nonce) {
            return {
              status: "not_landed",
              reason: `signer nonce ${params.nonce} was already consumed on chain (finalized nonce ${finNonce}) without including ${params.txHash}`,
              finalizedBlockNumber: finNum,
            };
          }
        }
      } catch {
        // Cannot prove non-inclusion if finalized nonce lookup fails.
      }
    }
  }

  return {
    status: "pending",
    finalizedBlockNumber: finNum,
    scannedUpToBlockNumber: sawGap ? Math.max(0, scanFrom - 1) : scanTo,
    completeRange: fullProof,
  };
}

export interface OwnerLookupApiLike {
  query: {
    subtensorModule: {
      owner: ((hotkey: string) => Promise<unknown>) & { key?: (hotkey: string) => string };
    };
  };
  rpc: {
    state: {
      getStorage(key: string): Promise<unknown>;
    };
  };
}

/** Reads `SubtensorModule.Owner(hotkey)`, returning null when the storage key is absent or empty. */
export async function getHotkeyOwnerOnApi(api: OwnerLookupApiLike, hotkey: string): Promise<string | null> {
  const ownerQuery = api.query.subtensorModule.owner;
  if (typeof ownerQuery.key === "function") {
    const raw = await api.rpc.state.getStorage(ownerQuery.key(hotkey)) as { isNone?: boolean; isEmpty?: boolean } | null | undefined;
    if (!raw || raw.isNone || raw.isEmpty) return null;
  }
  const owner = await ownerQuery(hotkey) as { isEmpty?: boolean; toString(): string } | null | undefined;
  if (!owner || owner.isEmpty) return null;
  return owner.toString();
}

/** Connects to Bittensor Subtensor via `@polkadot/api` and verifies gamma metadata. */
export async function connectGammaChain(network?: string, env: NodeJS.ProcessEnv = process.env): Promise<GammaChain> {
  const endpoint = resolveNetworkEndpoint(network, env);
  installNodeWarningFilter();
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

    async getDeposit(netuid: number, hotkey: string, opts?: { finalized?: boolean }): Promise<OnChainDeposit | null> {
      let opt: { isNone?: boolean; unwrap?: () => unknown };
      if (opts?.finalized) {
        const finHash = await api.rpc.chain.getFinalizedHead();
        const apiAt = await api.at(finHash);
        const atGamma = (apiAt.call as Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>>).gammaRuntimeApi!;
        opt = await atGamma.getGammaDeposit!(netuid, hotkey) as { isNone?: boolean; unwrap?: () => unknown };
      } else {
        opt = await gammaCall.getGammaDeposit!(netuid, hotkey) as { isNone?: boolean; unwrap?: () => unknown };
      }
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

    async getGammaSpent(netuid: number, serviceHotkey: string, hotkey: string, opts?: { finalized?: boolean }): Promise<bigint> {
      if (opts?.finalized) {
        const finHash = await api.rpc.chain.getFinalizedHead();
        const apiAt = await api.at(finHash);
        const atSubtensor = (apiAt.query as Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>>).subtensorModule!;
        const val = await atSubtensor.gammaSpent!(netuid, serviceHotkey, hotkey);
        return toBigInt(val ?? 0n, "subtensorModule.gammaSpent");
      }
      const val = await subtensorQuery.gammaSpent!(netuid, serviceHotkey, hotkey);
      return toBigInt(val ?? 0n, "subtensorModule.gammaSpent");
    },

    async hasService(netuid: number, serviceHotkey: string): Promise<boolean> {
      const svc = await subtensorQuery.services!(netuid, serviceHotkey) as { isNone?: boolean; isEmpty?: boolean } | null;
      return Boolean(svc && !svc.isNone && !svc.isEmpty);
    },

    async getHotkeyOwner(hotkey: string): Promise<string | null> {
      return getHotkeyOwnerOnApi(api as unknown as OwnerLookupApiLike, hotkey);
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
        const decoded = decodeDispatchError(api.registry, res.asErr);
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

    async submitMintGamma({ coldkeyPair, hotkey, netuid, taoRao, minGammaOut, onStatus, onBroadcast }): Promise<ExtrinsicSubmission> {
      const tx = subtensorTx.mintGamma!(hotkey, netuid, taoRao, minGammaOut, null) as SignableExtrinsic;
      return submitExtrinsicAndWait(api, tx, coldkeyPair, "mint_gamma", { onStatus, onBroadcast });
    },

    async submitSpendGamma({ hotkeyPair, serviceHotkey, netuid, gammaUnits, onStatus, onBroadcast }): Promise<ExtrinsicSubmission> {
      const tx = subtensorTx.spendGamma!(serviceHotkey, netuid, gammaUnits) as SignableExtrinsic;
      return submitExtrinsicAndWait(api, tx, hotkeyPair, "spend_gamma", { onStatus, onBroadcast });
    },

    async findExtrinsicOutcome(params: FindExtrinsicParams): Promise<ExtrinsicLookupResult> {
      return findExtrinsicOutcomeOnApi(api as unknown as LookupApiLike, params);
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
