/**
 * `heyditto gamma fund <amount-gamma>`: one-step Bittensor funding and login
 * for Ditto Router (SN118).
 *
 * 1. Resolves the btcli wallet/hotkey and discovers Ditto's publisher hotkey.
 * 2. Reads the hotkey's on-chain gamma deposit; if spendable gamma is below
 *    the requested amount, quotes `SubtensorModule.mint_gamma` for the
 *    shortfall (with a small margin, rate tolerance, and fee estimate).
 * 3. Confirms in one line (unless `--yes`), submits coldkey-signed
 *    `mint_gamma` when needed, then hotkey-signed feeless `spend_gamma`.
 * 4. Polls Ditto's public balance endpoint with a single-line spinner until
 *    `credited_usd` rises by the spent amount.
 * 5. Saves the hotkey login (`--no-bind` by default, forwarding `--bind` and
 *    `--accept-terms`).
 * 6. Prints a short, camera-friendly summary (truncating all SS58s in text
 *    output; full values in `--output json`).
 */
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { KeyringPair } from "@polkadot/keyring/types";
import { configDir } from "../config.js";
import { terminalSafe } from "../terminal-text.js";
import { cmdHotkeyLogin, processIO, type HotkeyLoginOptions, type PromptIO } from "./account-commands.js";
import {
  ChainDispatchError,
  ChainPoolRejectionError,
  ChainSubmissionUncertainError,
  EXISTENTIAL_DEPOSIT_RAO,
  GAMMA_DECIMALS,
  MIN_GAMMA_UNITS,
  TAO_UNIT,
  connectGammaChain,
  formatUnits,
  formatUnitsFixed,
  parseDecimalUnits,
  resolveNetworkEndpoint,
  type ExtrinsicLookupResult,
  type ExtrinsicSubmission,
  type GammaChain,
  type MintSimQuote,
  type OnChainDeposit,
  type UncertainSubmissionInfo,
} from "./chain.js";
import { type Balance, type Discovery, UntrustedOriginError, discover, fetchBalance } from "./client.js";
import { WrongColdkeyPasswordError, coldkeyAddress, coldkeyWalletDir, withColdkeyPair } from "./coldkey.js";
import { type HotkeyOptions, type LoadedHotkey, isAddress, isSafeKeyName, loadHotkey, loadHotkeyPair, normalizeAddress } from "./hotkey.js";

/** Default maximum fall of minted gamma below the quote (5%, matching btcli). */
export const DEFAULT_RATE_TOLERANCE = 0.05;
/** Small default margin added to the shortfall so minor price drift does not leave spend short (1%). */
export const DEFAULT_MINT_MARGIN = 0.01;
/** Default timeout waiting for Ditto to credit the finalized spend (4 minutes). */
export const DEFAULT_WAIT_TIMEOUT_SECONDS = 240;
/** Default interval between Ditto public balance polls. */
export const DEFAULT_POLL_INTERVAL_MS = 3_000;
/** Default bounded wait when reconciling an uncertain post-broadcast transaction (~3 Bittensor blocks). */
export const DEFAULT_RECONCILE_TIMEOUT_MS = 36_000;
/** Default interval between on-chain reconciliation polls. */
export const DEFAULT_RECONCILE_POLL_INTERVAL_MS = 3_000;
/** How long an unreconciled pending transaction blocks a blind rerun without --force. */
const PENDING_TX_TTL_MS = 24 * 60 * 60 * 1000;

const PASSWORD_MAX_TRIES = 3;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export interface GammaFundOptions extends HotkeyOptions {
  services?: string;
  netuid?: string;
  receiver?: string;
  allowUntrustedOrigin?: boolean;
  output?: string;
  network?: string;
  coldkeyWallet?: string;
  rateTolerance?: string;
  waitTimeout?: string;
  yes?: boolean;
  force?: boolean;
  dryRun?: boolean;
  bind?: boolean;
  acceptTerms?: boolean;
}

export interface MintPlan {
  shortfallUnits: bigint;
  effectiveShortfallUnits: bigint;
  targetGammaUnits: bigint;
  quotedGammaUnits: bigint;
  minGammaOutUnits: bigint;
  rateTolerance: number;
  margin: number;
  taoRao: bigint;
  feeRao: bigint;
  totalTaoRao: bigint;
  alphaBurnedRao: bigint;
  taoValueRao: bigint;
  coldkeyAddress: string | null;
  coldkeyFreeTaoRao: bigint | null;
}

export interface FundPlan {
  network: string;
  netuid: number;
  hotkeyAddress: string;
  publisherAddress: string;
  deposit: OnChainDeposit | null;
  spendGammaUnits: bigint;
  mint: MintPlan | null;
  insufficientTao: boolean;
  warnings: string[];
}

export interface FundDependencies {
  connectChain?: (network?: string, env?: NodeJS.ProcessEnv) => Promise<GammaChain>;
  discover?: typeof discover;
  fetchBalance?: typeof fetchBalance;
  hotkeyLogin?: typeof cmdHotkeyLogin;
  pollIntervalMs?: number;
  spinnerIntervalMs?: number;
  reconcileTimeoutMs?: number;
  reconcilePollIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface PendingGammaTx {
  version: 1;
  kind: "mint_gamma" | "spend_gamma";
  network: string;
  netuid: number;
  hotkey: string;
  publisher: string;
  amountUnits: string;
  minGammaOutUnits?: string;
  taoRao?: string;
  txHash?: string;
  signerAddress?: string;
  nonce?: string;
  startBlockNumber?: number;
  deathBlockNumber?: number;
  gammaSpentBeforeUnits?: string;
  depositBalanceBeforeUnits?: string;
  reconciledStatus?: "landed";
  reconciledBlockNumber?: number;
  createdAt: string;
}

export type ReconcileOutcome =
  | {
      status: "landed";
      submission: ExtrinsicSubmission;
      via: "extrinsic" | "gamma_spent_delta" | "deposit_delta";
      chain: GammaChain;
    }
  | {
      status: "not_landed";
      reason: string;
      dispatchError?: ChainDispatchError;
      chain: GammaChain;
    }
  | {
      status: "unknown";
      reason: string;
      txHash?: string;
      chain: GammaChain;
    };

function pendingTxFilePath(): string {
  return path.join(configDir(), "gamma-pending.json");
}

function pendingTxKey(entry: Pick<PendingGammaTx, "network" | "netuid" | "hotkey" | "kind">): string {
  return `${entry.network}|${entry.netuid}|${normalizeAddress(entry.hotkey)}|${entry.kind}`;
}

function parseOptionalBigInt(raw: string | undefined): bigint | undefined {
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return undefined;
  return BigInt(raw);
}

/** Reads recent unreconciled gamma transactions from the CLI config directory (never stores secrets). */
export async function readPendingGammaTxs(now: () => number = Date.now): Promise<PendingGammaTx[]> {
  let raw: string;
  try {
    raw = await readFile(pendingTxFilePath(), "utf8");
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const items = Array.isArray((parsed as { pending?: unknown } | null)?.pending)
    ? ((parsed as { pending: unknown[] }).pending)
    : [];
  const cutoff = now() - PENDING_TX_TTL_MS;
  const result: PendingGammaTx[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const p = item as Partial<PendingGammaTx>;
    if (
      p.version !== 1 ||
      (p.kind !== "mint_gamma" && p.kind !== "spend_gamma") ||
      typeof p.network !== "string" ||
      typeof p.netuid !== "number" ||
      typeof p.hotkey !== "string" ||
      !isAddress(p.hotkey) ||
      typeof p.publisher !== "string" ||
      typeof p.amountUnits !== "string" ||
      typeof p.createdAt !== "string"
    ) {
      continue;
    }
    const createdMs = Date.parse(p.createdAt);
    if (!Number.isFinite(createdMs) || createdMs < cutoff) continue;
    result.push(p as PendingGammaTx);
  }
  return result;
}

async function writePendingGammaTxs(entries: PendingGammaTx[]): Promise<void> {
  const file = pendingTxFilePath();
  try {
    if (entries.length === 0) {
      await rm(file, { force: true });
      return;
    }
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, `${JSON.stringify({ version: 1, pending: entries }, null, 2)}\n`, { mode: 0o600 });
    await chmod(file, 0o600);
  } catch {
    // Best-effort persistence: never fail a submission over a read-only config directory.
  }
}

async function upsertPendingGammaTx(entry: PendingGammaTx, now: () => number = Date.now): Promise<void> {
  const existing = await readPendingGammaTxs(now);
  const key = pendingTxKey(entry);
  const next = existing.filter((item) => pendingTxKey(item) !== key);
  next.push(entry);
  await writePendingGammaTxs(next);
}

async function clearPendingGammaTx(
  match: { network: string; netuid: number; hotkey: string; kind?: "mint_gamma" | "spend_gamma" },
  now: () => number = Date.now,
): Promise<void> {
  const existing = await readPendingGammaTxs(now);
  if (existing.length === 0) return;
  const targetHotkey = normalizeAddress(match.hotkey);
  const next = existing.filter((item) => !(
    item.network === match.network &&
    item.netuid === match.netuid &&
    normalizeAddress(item.hotkey) === targetHotkey &&
    (match.kind === undefined || item.kind === match.kind)
  ));
  if (next.length !== existing.length) {
    await writePendingGammaTxs(next);
  }
}

async function safeGetGammaSpent(
  chain: GammaChain,
  netuid: number,
  serviceHotkey: string,
  hotkey: string,
  opts?: { finalized?: boolean },
): Promise<bigint | null> {
  if (typeof chain.getGammaSpent !== "function") return null;
  try {
    return await chain.getGammaSpent(netuid, serviceHotkey, hotkey, opts);
  } catch {
    return null;
  }
}

export interface ReconcileSubmissionParams {
  kind: "mint_gamma" | "spend_gamma";
  chain: GammaChain;
  reconnectChain: () => Promise<GammaChain>;
  netuid: number;
  hotkeyAddress: string;
  publisherAddress: string;
  expectedAmountUnits: bigint;
  expectedTaoRao?: bigint;
  uncertain?: UncertainSubmissionInfo;
  gammaSpentBefore?: bigint | null;
  depositBalanceBefore?: bigint | null;
  originalReason: string;
  timeoutMs: number;
  pollIntervalMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/**
 * Reconciles an uncertain post-broadcast `mint_gamma` or `spend_gamma` against
 * finalized blocks (extrinsic hash + events) and on-chain state deltas
 * (`GammaSpent(netuid, service, hotkey)` or deposit balance) within a bounded
 * wait. Reconnects if the original chain transport dropped.
 */
export async function reconcileSubmission(params: ReconcileSubmissionParams): Promise<ReconcileOutcome> {
  const {
    kind,
    reconnectChain,
    netuid,
    hotkeyAddress,
    publisherAddress,
    expectedAmountUnits,
    expectedTaoRao,
    uncertain,
    gammaSpentBefore,
    depositBalanceBefore,
    timeoutMs,
    pollIntervalMs,
    now,
    sleep,
  } = params;

  let activeChain = params.chain;
  const txHash = uncertain?.txHash;
  let nextScanBlock = uncertain?.startBlockNumber;
  let sawAnyScanGap = uncertain?.startBlockNumber === undefined;
  let lastReason = params.originalReason;
  const startedAt = now();

  const withLiveChain = async <T>(fn: (c: GammaChain) => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: string }> => {
    try {
      return { ok: true, value: await fn(activeChain) };
    } catch (firstErr) {
      const firstMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      try {
        activeChain = await reconnectChain();
      } catch (reconnErr) {
        const reconnMsg = reconnErr instanceof Error ? reconnErr.message : String(reconnErr);
        return { ok: false, error: `${firstMsg}; reconnect failed: ${reconnMsg}` };
      }
      try {
        return { ok: true, value: await fn(activeChain) };
      } catch (secondErr) {
        const secondMsg = secondErr instanceof Error ? secondErr.message : String(secondErr);
        return { ok: false, error: secondMsg };
      }
    }
  };

  const runLookup = async (): Promise<ExtrinsicLookupResult | undefined> => {
    if (!txHash || typeof activeChain.findExtrinsicOutcome !== "function") return undefined;
    const res = await withLiveChain((c) => c.findExtrinsicOutcome({
      label: kind,
      txHash,
      signerAddress: uncertain?.signerAddress,
      nonce: uncertain?.nonce,
      startBlockNumber: nextScanBlock,
      deathBlockNumber: uncertain?.deathBlockNumber,
    }));
    if (!res.ok) {
      lastReason = res.error;
      return undefined;
    }
    return res.value;
  };

  for (;;) {
    let lookup = await runLookup();
    if (lookup?.status === "landed") {
      return { status: "landed", submission: lookup.submission, via: "extrinsic", chain: activeChain };
    }
    if (lookup?.status === "failed") {
      return {
        status: "not_landed",
        reason: lookup.dispatchError.message,
        dispatchError: lookup.dispatchError,
        chain: activeChain,
      };
    }
    if (lookup?.status === "pending") {
      if (!lookup.completeRange) {
        sawAnyScanGap = true;
      } else if (nextScanBlock !== undefined && lookup.scannedUpToBlockNumber >= nextScanBlock) {
        nextScanBlock = lookup.scannedUpToBlockNumber + 1;
      }
    }

    // Secondary on-chain state check: finalized GammaSpent (for spend) or deposit balance (for mint).
    if (kind === "spend_gamma" && gammaSpentBefore !== null && gammaSpentBefore !== undefined && typeof activeChain.getGammaSpent === "function") {
      const spentRes = await withLiveChain((c) => c.getGammaSpent(netuid, publisherAddress, hotkeyAddress, { finalized: true }));
      if (!spentRes.ok) {
        lastReason = spentRes.error;
      } else if (spentRes.value >= gammaSpentBefore + expectedAmountUnits) {
        if (lookup?.status === "not_landed") {
          return {
            status: "unknown",
            reason: "extrinsic was not found in finalized blocks, but on-chain GammaSpent increased concurrently",
            txHash,
            chain: activeChain,
          };
        }
        // Re-check finalized blocks once in case the block finalized between the two RPC calls.
        if (lookup?.status === "pending") {
          const retry = await runLookup();
          if (retry?.status === "landed") {
            return { status: "landed", submission: retry.submission, via: "extrinsic", chain: activeChain };
          }
          if (retry?.status === "failed") {
            return {
              status: "not_landed",
              reason: retry.dispatchError.message,
              dispatchError: retry.dispatchError,
              chain: activeChain,
            };
          }
          if (retry?.status === "not_landed") {
            return {
              status: "unknown",
              reason: "extrinsic was not found in finalized blocks, but on-chain GammaSpent increased concurrently",
              txHash,
              chain: activeChain,
            };
          }
          lookup = retry ?? lookup;
        }
        return {
          status: "landed",
          submission: {
            txHash: txHash ?? "",
            blockHash: "",
            blockNumber: lookup?.finalizedBlockNumber ?? 0,
            spent: { gammaUnits: expectedAmountUnits },
          },
          via: "gamma_spent_delta",
          chain: activeChain,
        };
      }
    } else if (kind === "mint_gamma" && depositBalanceBefore !== null && depositBalanceBefore !== undefined) {
      const depRes = await withLiveChain((c) => c.getDeposit(netuid, hotkeyAddress, { finalized: true }));
      if (!depRes.ok) {
        lastReason = depRes.error;
      } else if (depRes.value && depRes.value.balanceUnits >= depositBalanceBefore + expectedAmountUnits) {
        if (lookup?.status === "not_landed") {
          return {
            status: "unknown",
            reason: "extrinsic was not found in finalized blocks, but the on-chain deposit balance increased concurrently",
            txHash,
            chain: activeChain,
          };
        }
        if (lookup?.status === "pending") {
          const retry = await runLookup();
          if (retry?.status === "landed") {
            return { status: "landed", submission: retry.submission, via: "extrinsic", chain: activeChain };
          }
          if (retry?.status === "failed") {
            return {
              status: "not_landed",
              reason: retry.dispatchError.message,
              dispatchError: retry.dispatchError,
              chain: activeChain,
            };
          }
          if (retry?.status === "not_landed") {
            return {
              status: "unknown",
              reason: "extrinsic was not found in finalized blocks, but the on-chain deposit balance increased concurrently",
              txHash,
              chain: activeChain,
            };
          }
          lookup = retry ?? lookup;
        }
        return {
          status: "landed",
          submission: {
            txHash: txHash ?? "",
            blockHash: "",
            blockNumber: lookup?.finalizedBlockNumber ?? 0,
            minted: {
              taoRao: expectedTaoRao ?? 0n,
              alphaRao: 0n,
              valueRao: 0n,
              gammaUnits: depRes.value.balanceUnits - depositBalanceBefore,
            },
          },
          via: "deposit_delta",
          chain: activeChain,
        };
      }
    }

    if (lookup?.status === "not_landed" && !sawAnyScanGap) {
      return { status: "not_landed", reason: lookup.reason, chain: activeChain };
    }

    const elapsed = now() - startedAt;
    if (elapsed >= timeoutMs) {
      return { status: "unknown", reason: lastReason, txHash, chain: activeChain };
    }
    await sleep(Math.min(pollIntervalMs, Math.max(1, timeoutMs - elapsed)));
  }
}

/** Truncates an SS58 address to `5Abcde…wxyz` (6 prefix chars + ellipsis + 4 suffix chars). */
export function truncateSS58(address: string): string {
  if (address.length <= 12) return address;
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

/** Truncates a 0x-prefixed extrinsic or block hash to `0x123456…abcd`. */
export function truncateHash(hash: string): string {
  if (hash.startsWith("0x") && hash.length > 14) return `${hash.slice(0, 8)}…${hash.slice(-4)}`;
  if (hash.length > 12) return `${hash.slice(0, 6)}…${hash.slice(-4)}`;
  return hash;
}

/** Replaces any full SS58 addresses in a text string with their truncated form. */
export function redactSS58InText(text: string): string {
  return text.replace(/(?<![A-Za-z0-9])[1-9A-HJ-NP-Za-km-z]{46,50}(?![A-Za-z0-9])/g, (token) => {
    return isAddress(token) ? truncateSS58(token) : token;
  });
}

/** Formats rao for concise human display (e.g. `0.0139`, `0.0008`, keeping precision for tiny amounts). */
export function formatTaoShort(rao: bigint): string {
  if (rao === 0n) return "0";
  if (rao > 0n && rao < 100_000n) return formatUnitsFixed(rao, 6, 4);
  return formatUnitsFixed(rao, 4, 4);
}

/** Formats approximate gamma for human display (e.g. `2.0`, `2.02`, `0.1`). */
export function formatGammaApprox(units: bigint): string {
  if (units === 0n) return "0";
  if (units > 0n && units < 10_000_000n) return formatUnits(units, GAMMA_DECIMALS);
  return formatUnitsFixed(units, 2, 1, GAMMA_DECIMALS);
}

/** Formats a USD balance string cleanly (e.g. `"2"` / `"2.000000000"` -> `"$2.00"`). */
export function formatUsd(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "$0.00";
  let units: bigint;
  try {
    units = parseDecimalUnits(trimmed, "usd", GAMMA_DECIMALS, true);
  } catch {
    return `$${terminalSafe(trimmed, 32)}`;
  }
  if (units > 0n && units < 10_000_000n) {
    return `$${formatUnitsFixed(units, 4, 2, GAMMA_DECIMALS)}`;
  }
  return `$${formatUnitsFixed(units, 2, 2, GAMMA_DECIMALS)}`;
}

/** Formats elapsed milliseconds as `12s` or `1m 14s`. */
export function formatElapsed(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m ${rem}s`;
}

export function parseRateTolerance(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_RATE_TOLERANCE;
  const n = Number(raw.trim());
  if (!raw.trim() || !Number.isFinite(n) || n <= 0 || n >= 1) {
    throw new Error("--rate-tolerance must be a fraction strictly between 0 and 1 (e.g. 0.05 for 5%)");
  }
  return n;
}

export function parseWaitTimeoutSeconds(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_WAIT_TIMEOUT_SECONDS;
  const n = Number(raw.trim());
  if (!raw.trim() || !Number.isFinite(n) || n <= 0 || n > 3600) {
    throw new Error("--wait-timeout must be a number of seconds between 1 and 3600");
  }
  return n;
}

function parseNetuid(raw: string | undefined): number {
  const n = Number(raw ?? "118");
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error("--netuid must be an integer subnet id");
  return n;
}

/**
 * Inverts `GammaRuntimeApi.sim_mint_gamma(netuid, taoRao)` to find a TAO
 * amount that mints at least `targetGammaUnits` (shortfall + small margin).
 */
export async function quoteMintForGamma(
  chain: GammaChain,
  netuid: number,
  shortfallUnits: bigint,
  rateTolerance = DEFAULT_RATE_TOLERANCE,
  margin = DEFAULT_MINT_MARGIN,
): Promise<{
  effectiveShortfallUnits: bigint;
  targetGammaUnits: bigint;
  taoRao: bigint;
  quote: MintSimQuote;
  minGammaOutUnits: bigint;
}> {
  const effectiveShortfallUnits = shortfallUnits < MIN_GAMMA_UNITS ? MIN_GAMMA_UNITS : shortfallUnits;
  const marginBps = BigInt(Math.round(margin * 10_000));
  const targetGammaUnits = (effectiveShortfallUnits * (10_000n + marginBps) + 9_999n) / 10_000n;

  const priceScaled = await chain.getTaoUsdPriceScaled();
  let taoRao: bigint;
  if (priceScaled && priceScaled > 0n) {
    // Include ~0.3% initial swap-fee headroom so the first quote lands close to target.
    taoRao = (targetGammaUnits * TAO_UNIT * 1003n + priceScaled * 1000n - 1n) / (priceScaled * 1000n);
  } else {
    taoRao = targetGammaUnits / 100n;
  }
  if (taoRao < 1_000_000n) taoRao = 1_000_000n;

  // Step 1: find an initial valid quote (doubling only on AmountTooLow).
  let quote: MintSimQuote | undefined;
  for (let i = 0; i < 14; i++) {
    try {
      quote = await chain.simMintGamma(netuid, taoRao);
      break;
    } catch (error) {
      if (error instanceof ChainDispatchError && error.errorName === "AmountTooLow") {
        taoRao *= 2n;
        continue;
      }
      throw error;
    }
  }
  if (!quote) throw new Error("could not obtain a mint quote: chain rejected every probed TAO amount as AmountTooLow");

  // Step 2: refine toward targetGammaUnits (weakly concave monotonically increasing curve).
  for (let iter = 0; iter < 6; iter++) {
    if (quote.gammaUnits <= 0n) {
      taoRao *= 2n;
      quote = await chain.simMintGamma(netuid, taoRao);
      continue;
    }
    if (quote.gammaUnits < targetGammaUnits) {
      let nextTao = (taoRao * targetGammaUnits + quote.gammaUnits - 1n) / quote.gammaUnits;
      // Add a tiny bump on repeated undershoots to step past AMM concavity.
      const extra = iter > 0 ? (nextTao - taoRao) / 10n + 1n : 1n;
      nextTao += extra;
      if (nextTao <= taoRao) nextTao = taoRao + 1n;
      taoRao = nextTao;
      quote = await chain.simMintGamma(netuid, taoRao);
      continue;
    }
    // If we overshot by more than 0.2%, tighten downward once.
    const overshoot = quote.gammaUnits - targetGammaUnits;
    if (overshoot * 500n > targetGammaUnits) {
      const candidate = (taoRao * targetGammaUnits + quote.gammaUnits - 1n) / quote.gammaUnits;
      if (candidate > 0n && candidate < taoRao) {
        try {
          const tighter = await chain.simMintGamma(netuid, candidate);
          if (tighter.gammaUnits >= targetGammaUnits) {
            taoRao = candidate;
            quote = tighter;
            continue;
          }
        } catch (error) {
          if (!(error instanceof ChainDispatchError && error.errorName === "AmountTooLow")) throw error;
        }
      }
    }
    break;
  }

  if (quote.gammaUnits < effectiveShortfallUnits) {
    throw new Error(
      `mint quote (${formatUnits(quote.gammaUnits)} gamma) is still below the required ${formatUnits(effectiveShortfallUnits)} gamma`,
    );
  }

  const toleranceScale = BigInt(Math.round((1 - rateTolerance) * 1_000_000));
  const toleranceFloor = (quote.gammaUnits * toleranceScale) / 1_000_000n;
  // Never accept a mint output below effectiveShortfallUnits, so spend_gamma cannot fail after burning TAO.
  let minGammaOutUnits = toleranceFloor < effectiveShortfallUnits ? effectiveShortfallUnits : toleranceFloor;
  if (minGammaOutUnits > quote.gammaUnits) minGammaOutUnits = quote.gammaUnits;

  return { effectiveShortfallUnits, targetGammaUnits, taoRao, quote, minGammaOutUnits };
}

export interface PlanInput {
  chain: GammaChain;
  netuid: number;
  hotkeyAddress: string;
  publisherAddress: string;
  spendGammaUnits: bigint;
  coldkeyAddress: string | null;
  rateTolerance: number;
  margin?: number;
  dryRun?: boolean;
}

/**
 * Reads on-chain deposit and service state and computes whether a mint is
 * required, quoting TAO, minimum gamma output, and transaction fee.
 */
export async function computeFundPlan(input: PlanInput): Promise<FundPlan> {
  const { chain, netuid, hotkeyAddress, publisherAddress, spendGammaUnits, coldkeyAddress: ckAddress, rateTolerance } = input;
  const margin = input.margin ?? DEFAULT_MINT_MARGIN;
  const warnings: string[] = [];

  const [deposit, serviceExists] = await Promise.all([
    chain.getDeposit(netuid, hotkeyAddress),
    chain.hasService(netuid, publisherAddress),
  ]);

  if (!serviceExists) {
    throw new Error(
      `publisher hotkey ${truncateSS58(publisherAddress)} has no service registered on netuid ${netuid} on ${chain.endpoint} (check --network and --services)`,
    );
  }

  const spendableUnits = deposit?.spendableUnits ?? 0n;
  const balanceUnits = deposit?.balanceUnits ?? 0n;

  // Case 1: deposit already holds enough spendable gamma -> skip the mint.
  if (spendableUnits >= spendGammaUnits) {
    if (spendGammaUnits < MIN_GAMMA_UNITS && spendGammaUnits !== balanceUnits) {
      throw new Error(
        `spending ${formatUnits(spendGammaUnits)} gamma requires at least 0.1 gamma, or the deposit's entire balance (${formatUnits(balanceUnits)} gamma)`,
      );
    }
    return {
      network: chain.endpoint,
      netuid,
      hotkeyAddress,
      publisherAddress,
      deposit,
      spendGammaUnits,
      mint: null,
      insufficientTao: false,
      warnings,
    };
  }

  // Case 2: a mint is needed. Validate on-chain preconditions before quoting or asking to sign.
  if (spendGammaUnits < MIN_GAMMA_UNITS) {
    throw new Error("amount must be at least 0.1 gamma when minting");
  }

  if (deposit) {
    if (deposit.dailySpendCapUnits !== null) {
      if (deposit.dailySpendCapUnits === 0n) {
        throw new Error("this gamma deposit has a daily spend cap of 0 (paused); raise or remove the cap with `btcli gamma set-cap` first");
      }
      if (spendGammaUnits > deposit.dailySpendCapUnits) {
        throw new Error(
          `this gamma deposit's daily spend cap is ${formatUnits(deposit.dailySpendCapUnits)} gamma, below the requested ${formatUnits(spendGammaUnits)} gamma (raise or remove it with \`btcli gamma set-cap\`)`,
        );
      }
      if (balanceUnits >= spendGammaUnits || (balanceUnits >= MIN_GAMMA_UNITS && spendableUnits < balanceUnits)) {
        throw new Error(
          `this gamma deposit holds ${formatUnits(balanceUnits)} gamma, but its daily spend cap currently allows spending only ${formatUnits(spendableUnits)} gamma (wait for the cap to refill or raise it with \`btcli gamma set-cap\`)`,
        );
      }
    }
    if (ckAddress && normalizeAddress(deposit.coldkey) !== normalizeAddress(ckAddress)) {
      throw new Error(
        `the gamma deposit at ${truncateSS58(hotkeyAddress)} belongs to another coldkey (${truncateSS58(deposit.coldkey)}), not ${truncateSS58(ckAddress)}`,
      );
    }
  } else if (ckAddress) {
    const owner = await chain.getHotkeyOwner(hotkeyAddress);
    if (owner && normalizeAddress(owner) !== normalizeAddress(ckAddress)) {
      throw new Error(
        `hotkey ${truncateSS58(hotkeyAddress)} is owned on chain by coldkey ${truncateSS58(owner)}, not ${truncateSS58(ckAddress)}; mint with its owning coldkey or an unowned hotkey`,
      );
    }
  }

  const shortfallUnits = spendGammaUnits - spendableUnits;
  const quoted = await quoteMintForGamma(chain, netuid, shortfallUnits, rateTolerance, margin);
  const feeSigner = ckAddress ?? hotkeyAddress;
  const [feeRao, coldkeyFreeTaoRao] = await Promise.all([
    chain.estimateMintFeeRao({
      coldkey: feeSigner,
      hotkey: hotkeyAddress,
      netuid,
      taoRao: quoted.taoRao,
      minGammaOut: quoted.minGammaOutUnits,
    }),
    ckAddress ? chain.getFreeTaoRao(ckAddress) : Promise.resolve(null),
  ]);

  const totalTaoRao = quoted.taoRao + feeRao;
  let insufficientTao = false;
  if (ckAddress === null) {
    warnings.push("no btcli coldkey file found for this wallet; pass --wallet or --coldkey-wallet to mint");
  } else if (coldkeyFreeTaoRao !== null && coldkeyFreeTaoRao < totalTaoRao + EXISTENTIAL_DEPOSIT_RAO) {
    insufficientTao = true;
    warnings.push(
      `coldkey ${truncateSS58(ckAddress)} has τ${formatTaoShort(coldkeyFreeTaoRao)}, below the ≈τ${formatTaoShort(totalTaoRao)} needed (including fee)`,
    );
  }

  return {
    network: chain.endpoint,
    netuid,
    hotkeyAddress,
    publisherAddress,
    deposit,
    spendGammaUnits,
    mint: {
      shortfallUnits,
      effectiveShortfallUnits: quoted.effectiveShortfallUnits,
      targetGammaUnits: quoted.targetGammaUnits,
      quotedGammaUnits: quoted.quote.gammaUnits,
      minGammaOutUnits: quoted.minGammaOutUnits,
      rateTolerance,
      margin,
      taoRao: quoted.taoRao,
      feeRao,
      totalTaoRao,
      alphaBurnedRao: quoted.quote.alphaBurnedRao,
      taoValueRao: quoted.quote.taoValueRao,
      coldkeyAddress: ckAddress,
      coldkeyFreeTaoRao,
    },
    insufficientTao,
    warnings,
  };
}

/** One-line confirmation question shown before signing. */
export function confirmationLine(plan: FundPlan): string {
  const spendText = formatUnits(plan.spendGammaUnits, GAMMA_DECIMALS);
  if (!plan.mint) {
    return `Spend ${spendText} gamma from on-chain deposit at Ditto (no mint needed)? [Y/n] `;
  }
  return `Mint ≈${formatGammaApprox(plan.mint.quotedGammaUnits)} gamma for τ${formatTaoShort(plan.mint.taoRao)} (fee τ${formatTaoShort(plan.mint.feeRao)}) and spend ${spendText} gamma at Ditto? [Y/n] `;
}

/** Formats the `--dry-run` plan for human output without printing any full SS58. */
export function formatDryRunText(plan: FundPlan, walletLabel?: string): string {
  const spendText = formatUnits(plan.spendGammaUnits, GAMMA_DECIMALS);
  const spendableText = formatUnits(plan.deposit?.spendableUnits ?? 0n, GAMMA_DECIMALS);
  const pct = `${Math.round(plan.mint ? plan.mint.rateTolerance * 100 : DEFAULT_RATE_TOLERANCE * 100)}%`;
  const lines = [
    "Dry run — nothing submitted.",
    `Hotkey:  ${truncateSS58(plan.hotkeyAddress)}${walletLabel ? ` (${walletLabel})` : ""}`,
    `Ditto:   ${truncateSS58(plan.publisherAddress)} (netuid ${plan.netuid})`,
    `Deposit: ${spendableText} gamma spendable`,
    plan.mint
      ? `Mint:    ≈${formatGammaApprox(plan.mint.quotedGammaUnits)} gamma for τ${formatTaoShort(plan.mint.taoRao)} (fee τ${formatTaoShort(plan.mint.feeRao)}, tolerance ${pct}, min ${formatUnits(plan.mint.minGammaOutUnits)} gamma)`
      : `Mint:    skipped (on-chain deposit already has ${spendableText} gamma)`,
    `Spend:   ${spendText} gamma at Ditto (no fee)`,
  ];
  for (const w of plan.warnings) lines.push(`Warning: ${redactSS58InText(w)}`);
  return `${lines.join("\n")}\n`;
}

/** Formats the JSON output for `--dry-run --output json` with full addresses and exact numbers. */
export function formatDryRunJson(plan: FundPlan) {
  return {
    dryRun: true,
    network: plan.network,
    netuid: plan.netuid,
    hotkey: plan.hotkeyAddress,
    coldkey: plan.mint?.coldkeyAddress ?? plan.deposit?.coldkey ?? null,
    publisher: plan.publisherAddress,
    deposit: {
      exists: plan.deposit !== null,
      balanceGamma: formatUnits(plan.deposit?.balanceUnits ?? 0n, GAMMA_DECIMALS),
      spendableGamma: formatUnits(plan.deposit?.spendableUnits ?? 0n, GAMMA_DECIMALS),
      dailySpendCapGamma: plan.deposit?.dailySpendCapUnits != null
        ? formatUnits(plan.deposit.dailySpendCapUnits, GAMMA_DECIMALS)
        : null,
    },
    shortfallGamma: formatUnits(plan.mint?.shortfallUnits ?? 0n, GAMMA_DECIMALS),
    mint: plan.mint
      ? {
          skipped: false,
          targetGamma: formatUnits(plan.mint.targetGammaUnits, GAMMA_DECIMALS),
          quotedGamma: formatUnits(plan.mint.quotedGammaUnits, GAMMA_DECIMALS),
          minGammaOut: formatUnits(plan.mint.minGammaOutUnits, GAMMA_DECIMALS),
          rateTolerance: plan.mint.rateTolerance,
          margin: plan.mint.margin,
          tao: formatUnits(plan.mint.taoRao),
          feeTao: formatUnits(plan.mint.feeRao),
          totalTao: formatUnits(plan.mint.totalTaoRao),
          coldkeyFreeTao: plan.mint.coldkeyFreeTaoRao !== null ? formatUnits(plan.mint.coldkeyFreeTaoRao) : null,
        }
      : { skipped: true },
    spend: {
      gamma: formatUnits(plan.spendGammaUnits, GAMMA_DECIMALS),
      feeTao: "0",
    },
    warnings: plan.warnings,
  };
}

export interface FundSummaryData {
  network: string;
  netuid: number;
  hotkeyAddress: string;
  coldkeyAddress: string | null;
  publisherAddress: string;
  walletLabel?: string;
  depositBeforeSpendableUnits: bigint;
  mint: {
    skipped: false;
    taoRao: bigint;
    feeRao: bigint;
    gammaUnits: bigint;
    txHash: string;
    blockHash: string;
    blockNumber: number;
  } | { skipped: true };
  spend: {
    gammaUnits: bigint;
    txHash: string;
    blockHash: string;
    blockNumber: number;
  };
  balance: Balance;
  login: {
    saved: boolean;
    bound: boolean;
    hotkeyAccountsEnabled: boolean;
    notes: string[];
  };
}

/**
 * Formats the short, camera-friendly summary for default text output.
 * Never prints a full SS58 address.
 */
export function formatFundSummaryText(data: FundSummaryData): string {
  const spendText = formatUnits(data.spend.gammaUnits, GAMMA_DECIMALS);
  const spendRef = data.spend.txHash
    ? `${truncateHash(data.spend.txHash)}${data.spend.blockNumber ? ` (#${data.spend.blockNumber})` : ""}`
    : (data.spend.blockNumber ? `block #${data.spend.blockNumber}` : "reconciled on chain");
  const mintRef = data.mint.skipped
    ? ""
    : data.mint.txHash
      ? ` · ${truncateHash(data.mint.txHash)}${data.mint.blockNumber ? ` (#${data.mint.blockNumber})` : ""}`
      : (data.mint.blockNumber ? ` · block #${data.mint.blockNumber}` : "");
  const mintLine = data.mint.skipped
    ? `Mint:    skipped (on-chain deposit had ${formatUnits(data.depositBeforeSpendableUnits, GAMMA_DECIMALS)} gamma)`
    : `Mint:    ${formatGammaApprox(data.mint.gammaUnits)} gamma for τ${formatTaoShort(data.mint.taoRao)} (fee τ${formatTaoShort(data.mint.feeRao)})${mintRef}`;

  const lines = [
    `Hotkey:  ${truncateSS58(data.hotkeyAddress)}${data.walletLabel ? ` (${data.walletLabel})` : ""}`,
    mintLine,
    `Spend:   ${spendText} gamma at Ditto · ${spendRef}`,
    `Balance: ${formatUsd(data.balance.remaining_usd)}`,
    `Next:    heyditto claude`,
  ];
  return `${lines.join("\n")}\n`;
}

/** Formats the JSON summary for `--output json` with full values. */
export function formatFundSummaryJson(data: FundSummaryData) {
  return {
    dryRun: false,
    network: data.network,
    netuid: data.netuid,
    hotkey: data.hotkeyAddress,
    coldkey: data.coldkeyAddress,
    publisher: data.publisherAddress,
    mint: data.mint.skipped
      ? { skipped: true }
      : {
          skipped: false,
          tao: formatUnits(data.mint.taoRao),
          feeTao: formatUnits(data.mint.feeRao),
          gamma: formatUnits(data.mint.gammaUnits, GAMMA_DECIMALS),
          txHash: data.mint.txHash,
          blockHash: data.mint.blockHash,
          blockNumber: data.mint.blockNumber,
        },
    spend: {
      gamma: formatUnits(data.spend.gammaUnits, GAMMA_DECIMALS),
      txHash: data.spend.txHash,
      blockHash: data.spend.blockHash,
      blockNumber: data.spend.blockNumber,
    },
    balance: data.balance,
    login: data.login,
    next: "heyditto claude",
  };
}

/**
 * Unlocks the wallet's coldkey (using `DITTO_COLDKEY_PASSWORD` if set, or an
 * interactive hidden terminal prompt with up to 3 attempts) and runs `fn`.
 * Never saves, prints, or logs the password.
 */
export async function unlockColdkeyAndRun<T>(params: {
  walletDir: string;
  walletName: string;
  expectedColdkey: string;
  io: PromptIO;
  env: NodeJS.ProcessEnv;
  fn: (pair: KeyringPair) => Promise<T>;
}): Promise<T> {
  const { walletDir, walletName, expectedColdkey, io, env, fn } = params;
  const fromEnv = env.DITTO_COLDKEY_PASSWORD;
  const fallbackHint = "mint gamma with `btcli gamma mint` first, then rerun `heyditto gamma fund`";

  let noPassword = false;
  const password = async (): Promise<string> => {
    if (fromEnv !== undefined) return fromEnv;
    if (io.isTTY && io.askSecret) {
      return io.askSecret(`Password for the coldkey of wallet ${terminalSafe(walletName, 100)} (not shown, never saved): `);
    }
    noPassword = true;
    throw new Error("no password");
  };

  for (let attempt = 1; ; attempt++) {
    try {
      return await withColdkeyPair(walletDir, expectedColdkey, password, (pair) => fn(pair), fallbackHint);
    } catch (error) {
      if (noPassword) {
        throw new Error(
          "The coldkey file is encrypted: run this at a terminal to type its password, or set DITTO_COLDKEY_PASSWORD for a script.",
        );
      }
      if (!(error instanceof WrongColdkeyPasswordError) || fromEnv !== undefined || attempt >= PASSWORD_MAX_TRIES) {
        throw error;
      }
      io.err(`${error.message}; try again.\n`);
    }
  }
}

export interface WaitForCreditParams {
  discovery: Discovery;
  hotkeyAddress: string;
  baselineCreditedUsd: string;
  expectedIncreaseUnits: bigint;
  mintTxHash?: string;
  spendTxHash: string;
  timeoutMs: number;
  pollIntervalMs?: number;
  spinnerIntervalMs?: number;
  io: PromptIO;
  silent?: boolean;
  fetchBalanceFn?: typeof fetchBalance;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Polls Ditto's public balance endpoint until `credited_usd` rises by at least
 * `expectedIncreaseUnits`, showing a single tidy spinner + elapsed time line.
 */
export async function waitForCredit(params: WaitForCreditParams): Promise<Balance> {
  const {
    discovery,
    hotkeyAddress,
    baselineCreditedUsd,
    expectedIncreaseUnits,
    mintTxHash,
    spendTxHash,
    timeoutMs,
    io,
    silent = false,
  } = params;
  const pollIntervalMs = params.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const spinnerIntervalMs = params.spinnerIntervalMs ?? 120;
  const fetchBalanceFn = params.fetchBalanceFn ?? fetchBalance;
  const now = params.now ?? Date.now;
  const sleep = params.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const baselineUnits = parseDecimalUnits(baselineCreditedUsd || "0", "credited_usd", GAMMA_DECIMALS, true);
  const targetUnits = baselineUnits + expectedIncreaseUnits;
  const startedAt = now();
  let frame = 0;
  let spinnerTimer: NodeJS.Timeout | undefined;
  let drewLine = false;

  const drawSpinner = () => {
    const ch = SPINNER_FRAMES[frame % SPINNER_FRAMES.length]!;
    frame++;
    drewLine = true;
    io.err(`\r\x1b[2K${ch} Waiting for Ditto credit… ${formatElapsed(now() - startedAt)}`);
  };

  if (!silent) {
    if (io.isTTY) {
      drawSpinner();
      spinnerTimer = setInterval(drawSpinner, spinnerIntervalMs);
    } else {
      io.err("Waiting for Ditto credit…\n");
    }
  }

  let lastBalance: Balance | undefined;
  try {
    for (;;) {
      try {
        const balance = await fetchBalanceFn(discovery, hotkeyAddress);
        lastBalance = balance;
        const creditedUnits = parseDecimalUnits(balance.credited_usd || "0", "credited_usd", GAMMA_DECIMALS, true);
        if (creditedUnits >= targetUnits) return balance;
      } catch (error) {
        if (error instanceof UntrustedOriginError) throw error;
        // Transient network / 5xx during indexing wait: retry until deadline.
      }
      const elapsed = now() - startedAt;
      if (elapsed >= timeoutMs) {
        const txParts = [
          ...(mintTxHash ? [`mint tx: ${mintTxHash}`] : []),
          ...(spendTxHash ? [`spend tx: ${spendTxHash}`] : []),
        ];
        const currentText = lastBalance ? formatUsd(lastBalance.credited_usd) : "unknown";
        const txSuffix = txParts.length > 0 ? `; ${txParts.join(", ")}` : "";
        throw new Error(
          `timed out after ${formatElapsed(elapsed)} waiting for Ditto to credit ${formatUnits(expectedIncreaseUnits)} gamma ` +
          `(credited_usd is still ${currentText}${txSuffix}). ` +
          `Your on-chain spend succeeded — credits usually arrive within ~10 finalized blocks. ` +
          `Check with \`heyditto gamma balance\` and then run \`heyditto login --hotkey <wallet>/<hotkey> --no-bind\`.`,
        );
      }
      const remaining = timeoutMs - elapsed;
      await sleep(Math.min(pollIntervalMs, Math.max(1, remaining)));
    }
  } finally {
    if (spinnerTimer) clearInterval(spinnerTimer);
    if (drewLine) io.err("\r\x1b[2K");
  }
}

/** Builds `HotkeyLoginOptions` from the hotkey source resolved for `gamma fund`, or null for `--hotkey-uri`. */
function loginOptionsFromFund(o: GammaFundOptions, key: LoadedHotkey, env: NodeJS.ProcessEnv, coldkeyWalletName?: string): HotkeyLoginOptions | null {
  if (o.hotkeyUri) return null;
  const services = o.services ?? (o.allowUntrustedOrigin ? env.DITTO_GAMMA_SERVICES_URL : undefined);
  const base: HotkeyLoginOptions = {
    ...(services ? { services } : {}),
    ...(services && o.allowUntrustedOrigin ? { allowUntrustedOrigin: true } : {}),
    ...(o.receiver ? { receiver: o.receiver } : {}),
    bind: o.bind === true ? true : false,
    ...(o.bind === true && coldkeyWalletName ? { coldkeyWallet: coldkeyWalletName } : {}),
    ...(o.acceptTerms ? { acceptTerms: true } : {}),
  };
  if (key.btcliName) {
    return {
      ...base,
      hotkey: `${key.btcliName.wallet}/${key.btcliName.hotkey}`,
      ...(o.walletPath ? { walletPath: o.walletPath } : {}),
    };
  }
  if (o.hotkeyFile) {
    return { ...base, hotkeyFile: o.hotkeyFile };
  }
  if (key.source === "DITTO_HOTKEY_MNEMONIC" || key.source === "DITTO_HOTKEY_SEED") {
    return { ...base, hotkeyEnv: true, crypto: key.scheme };
  }
  return null;
}

/**
 * Runs `cmdHotkeyLogin` with a wrapped `PromptIO` so:
 * - stdout is never polluted (keeps `--output json` pure JSON and text output camera-friendly);
 * - full SS58s are redacted in text mode;
 * - important notes (such as hotkey accounts being off, DITTO_API_KEY override,
 *   terms notice/acceptance, bind confirmation) are preserved cleanly;
 * - any login failure (structured exit error or plain error) is returned in the
 *   result rather than thrown, so the caller always prints the completed funding summary.
 */
async function saveLoginStep(
  loginOpts: HotkeyLoginOptions | null,
  io: PromptIO,
  env: NodeJS.ProcessEnv,
  asJson: boolean,
  hotkeyLoginFn: typeof cmdHotkeyLogin,
): Promise<{
  saved: boolean;
  bound: boolean;
  hotkeyAccountsEnabled: boolean;
  notes: string[];
  exitError?: { message: string; exitCode: number };
}> {
  if (!loginOpts) {
    const note = "note: --hotkey-uri is a dev URI and is not saved as a login; use --wallet/--hotkey to save a login.";
    if (!asJson) io.err(`${note}\n`);
    return { saved: false, bound: false, hotkeyAccountsEnabled: false, notes: [note] };
  }

  const notes: string[] = [];
  let hotkeyAccountsEnabled = true;
  let bound = false;
  let saved = false;

  const loginIO: PromptIO = {
    isTTY: io.isTTY,
    ask: (q) => io.ask(asJson ? q : redactSS58InText(q)),
    askSecret: io.askSecret ? (q) => io.askSecret!(asJson ? q : redactSS58InText(q)) : undefined,
    out: () => {
      // Suppress `describeAccount` from stdout; `gamma fund` prints its own summary / JSON.
    },
    err: (text) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      if (/does not offer hotkey accounts yet/i.test(trimmed)) hotkeyAccountsEnabled = false;
      if (/^Bound to coldkey /i.test(trimmed)) bound = true;
      // Skip redundant lines already covered by the camera-friendly summary.
      if (/^Logged in with hotkey /i.test(trimmed)) {
        saved = true;
        return;
      }
      if (/^Try: heyditto chat/i.test(trimmed)) return;
      notes.push(trimmed);
      if (!asJson) io.err(`${redactSS58InText(text)}`);
    },
  };

  try {
    await hotkeyLoginFn(loginOpts, loginIO, env);
    return { saved: true, bound, hotkeyAccountsEnabled, notes };
  } catch (error) {
    const exitCode = (error as { exitCode?: unknown } | null)?.exitCode;
    const rawMessage = error instanceof Error ? error.message : String(error);
    if (saved && typeof exitCode === "number" && Number.isInteger(exitCode) && exitCode > 0) {
      return {
        saved: true,
        bound,
        hotkeyAccountsEnabled,
        notes,
        exitError: { message: asJson ? rawMessage : redactSS58InText(rawMessage), exitCode },
      };
    }
    const sanitized = terminalSafe(rawMessage, 500).replace(/\s+/g, " ").trim() || "unexpected login error";
    const action = saved ? "completing the hotkey login" : "saving the hotkey login";
    const note = `funding succeeded, but ${action} failed (${asJson ? sanitized : redactSS58InText(sanitized)}).`;
    notes.push(note);
    return {
      saved,
      bound,
      hotkeyAccountsEnabled: saved ? hotkeyAccountsEnabled : false,
      notes,
      exitError: { message: note, exitCode: 1 },
    };
  }
}

interface SubmissionErrorContext {
  kind: "mint_gamma" | "spend_gamma";
  error: unknown;
  broadcastInfo?: UncertainSubmissionInfo;
  submitEntered?: boolean;
  network: string;
  netuid: number;
  hotkeyAddress: string;
  mintResult?: ExtrinsicSubmission;
  rawAmount: string;
  now: () => number;
}

/**
 * Classifies an error caught around `submitMintGamma` or `submitSpendGamma`.
 *
 * When the error proves nothing was broadcast or nothing landed on chain
 * (unlock error before submit, explicit pool rejection, on-chain dispatch
 * revert, or an ordinary error thrown before `onBroadcast` with no broadcast
 * record), clears any matching pending entry and throws a definite failure
 * error stating nothing was minted/spent.
 *
 * Otherwise returns the `UncertainSubmissionInfo` so the caller reconciles on chain.
 */
async function resolveSubmissionErrorOrUncertain(ctx: SubmissionErrorContext): Promise<UncertainSubmissionInfo> {
  const {
    kind,
    error,
    broadcastInfo,
    submitEntered = true,
    network,
    netuid,
    hotkeyAddress,
    mintResult,
    rawAmount,
    now,
  } = ctx;

  const isPreSubmitUnlock = !submitEntered || error instanceof WrongColdkeyPasswordError;
  const isKnownNonLanded = error instanceof ChainPoolRejectionError || error instanceof ChainDispatchError;
  const isUncertain = error instanceof ChainSubmissionUncertainError;
  const isPreBroadcastFailure = !isUncertain && broadcastInfo === undefined;

  if (!isPreSubmitUnlock && !isKnownNonLanded && !isPreBroadcastFailure) {
    return isUncertain ? error.info : broadcastInfo!;
  }

  await clearPendingGammaTx({ network, netuid, hotkey: hotkeyAddress, kind }, now);

  if (isPreSubmitUnlock) {
    throw error;
  }

  const msg = error instanceof Error ? error.message : String(error);
  if (kind === "mint_gamma") {
    if (isKnownNonLanded) {
      throw new Error(`mint_gamma did not land (${msg}). Nothing was minted or spent.`);
    }
    throw new Error(`mint_gamma was not submitted (${msg}). Nothing was minted or spent.`);
  }

  if (isKnownNonLanded) {
    if (mintResult) {
      throw new Error(
        `spend_gamma did not land after mint_gamma succeeded (${msg}). ` +
        `Mint tx: ${mintResult.txHash}. Your minted gamma is still in the on-chain deposit — rerun \`heyditto gamma fund ${rawAmount}\` to spend it without minting again.`,
      );
    }
    throw new Error(`spend_gamma did not land (${msg}). Nothing was spent.`);
  }

  if (mintResult) {
    throw new Error(
      `spend_gamma was not submitted after mint_gamma succeeded (${msg}). ` +
      `Mint tx: ${mintResult.txHash}. Nothing was spent — your minted gamma is still in the on-chain deposit; rerun \`heyditto gamma fund ${rawAmount}\` to spend it without minting again.`,
    );
  }
  throw new Error(`spend_gamma was not submitted (${msg}). Nothing was spent.`);
}

/** Runs `heyditto gamma fund <amount-gamma>`. */
export async function cmdGammaFund(
  rawAmount: string,
  o: GammaFundOptions,
  io: PromptIO = processIO(),
  env: NodeJS.ProcessEnv = process.env,
  deps: FundDependencies = {},
): Promise<void> {
  // Validate CLI arguments up front before loading chain libraries or making network calls.
  const spendGammaUnits = parseDecimalUnits(rawAmount, "amount-gamma", GAMMA_DECIMALS, false);
  const netuid = parseNetuid(o.netuid);
  const rateTolerance = parseRateTolerance(o.rateTolerance);
  const waitTimeoutSeconds = parseWaitTimeoutSeconds(o.waitTimeout);
  const network = resolveNetworkEndpoint(o.network, env);
  if (o.coldkeyWallet !== undefined && !isSafeKeyName(o.coldkeyWallet)) {
    throw new Error("--coldkey-wallet is a btcli wallet name, not a path");
  }
  const asJson = o.output === "json";
  const dryRun = Boolean(o.dryRun);

  const discoverFn = deps.discover ?? discover;
  const fetchBalanceFn = deps.fetchBalance ?? fetchBalance;
  const connectChainFn = deps.connectChain ?? connectGammaChain;
  const hotkeyLoginFn = deps.hotkeyLogin ?? cmdHotkeyLogin;
  const nowFn = deps.now ?? Date.now;
  const sleepFn = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const reconcileTimeoutMs = deps.reconcileTimeoutMs ?? DEFAULT_RECONCILE_TIMEOUT_MS;
  const reconcilePollIntervalMs = deps.reconcilePollIntervalMs ?? DEFAULT_RECONCILE_POLL_INTERVAL_MS;

  // Load hotkey: read-only in --dry-run (even bare SS58 works), full KeyringPair when submitting.
  let key: LoadedHotkey;
  let hotkeyPair: KeyringPair | undefined;
  if (dryRun) {
    key = await loadHotkey(o, false, env);
  } else {
    const loaded = await loadHotkeyPair(o, env);
    key = loaded;
    hotkeyPair = loaded.pair;
  }

  // Discover publisher hotkey and balance endpoint from the SN118 services document.
  const discovery = await discoverFn({
    servicesUrl: o.services,
    netuid,
    receiver: o.receiver,
    allowUntrustedOrigin: o.allowUntrustedOrigin,
  }, env);

  // Determine the coldkey wallet name & directory (needed if a mint is required).
  const coldkeyWalletName = o.coldkeyWallet ?? key.btcliName?.wallet ?? o.wallet ?? env.BT_WALLET_NAME ?? "default";
  const walletLabel = key.btcliName ? `${key.btcliName.wallet}/${key.btcliName.hotkey}` : undefined;
  const loginHint = walletLabel ?? "<wallet>/<hotkey>";
  let coldkeyDir: string | undefined;
  let ckAddress: string | null = null;
  let coldkeyDirError: string | undefined;
  try {
    coldkeyDir = coldkeyWalletDir(
      coldkeyWalletName,
      o.walletPath,
      env,
      o.coldkeyWallet ? "--coldkey-wallet" : "--wallet",
    );
    ckAddress = await coldkeyAddress(coldkeyDir);
  } catch (error) {
    coldkeyDirError = error instanceof Error ? error.message : String(error);
  }

  let chain = await connectChainFn(network, env);
  let disconnected = false;
  const closeChain = async () => {
    if (disconnected) return;
    disconnected = true;
    await chain.disconnect().catch(() => {});
  };
  const reconnectChain = async (): Promise<GammaChain> => {
    await closeChain();
    chain = await connectChainFn(network, env);
    disconnected = false;
    return chain;
  };

  let plan: FundPlan;
  let mintResult: ExtrinsicSubmission | undefined;
  let spendResult: ExtrinsicSubmission;
  let baselineBalance: Balance;

  try {
    // Check for any recent unreconciled mint/spend for this hotkey before planning or submitting.
    const allPending = await readPendingGammaTxs(nowFn);
    const matchingPending = allPending.filter((p) => (
      p.network === chain.endpoint &&
      p.netuid === discovery.netuid &&
      normalizeAddress(p.hotkey) === normalizeAddress(key.address)
    ));
    if (!dryRun && matchingPending.length > 0) {
      if (o.force) {
        await clearPendingGammaTx({ network: chain.endpoint, netuid: discovery.netuid, hotkey: key.address }, nowFn);
      } else {
        // Reconcile spend_gamma entries first so a landed spend stops before any mint or second spend.
        const ordered = [...matchingPending].sort((a, b) => (a.kind === "spend_gamma" ? -1 : b.kind === "spend_gamma" ? 1 : 0));
        for (const pending of ordered) {
          if (pending.kind === "spend_gamma" && pending.reconciledStatus === "landed") {
            const blockSuffix = pending.reconciledBlockNumber ? ` (#${pending.reconciledBlockNumber})` : "";
            const hashRef = pending.txHash ? `tx ${pending.txHash}` : "previous spend";
            throw new Error(
              `previous spend_gamma (${hashRef}) landed on chain${blockSuffix}. ` +
              `Refusing to spend again without --force — check \`heyditto gamma balance\` and run \`heyditto login --hotkey ${loginHint} --no-bind\`.`,
            );
          }

          const pendingAmount = parseOptionalBigInt(pending.amountUnits);
          const pendingMinGammaOut = parseOptionalBigInt(pending.minGammaOutUnits);
          if (
            pendingAmount === undefined ||
            pendingAmount <= 0n ||
            (pending.kind === "mint_gamma" &&
              pending.minGammaOutUnits !== undefined &&
              (pendingMinGammaOut === undefined || pendingMinGammaOut <= 0n))
          ) {
            throw new Error(`pending ${pending.kind} entry has an invalid amount; verify it on chain before retrying`);
          }
          const pendingExpected = pending.kind === "mint_gamma"
            ? (pendingMinGammaOut ?? pendingAmount)
            : pendingAmount;
          const reconciled = await reconcileSubmission({
            kind: pending.kind,
            chain,
            reconnectChain,
            netuid: pending.netuid,
            hotkeyAddress: key.address,
            publisherAddress: pending.publisher,
            expectedAmountUnits: pendingExpected,
            expectedTaoRao: parseOptionalBigInt(pending.taoRao),
            uncertain: pending.txHash
              ? {
                  label: pending.kind,
                  txHash: pending.txHash,
                  signerAddress: pending.signerAddress ?? key.address,
                  nonce: parseOptionalBigInt(pending.nonce),
                  startBlockNumber: pending.startBlockNumber,
                  deathBlockNumber: pending.deathBlockNumber,
                  broadcast: true,
                }
              : undefined,
            gammaSpentBefore: parseOptionalBigInt(pending.gammaSpentBeforeUnits) ?? null,
            depositBalanceBefore: parseOptionalBigInt(pending.depositBalanceBeforeUnits) ?? null,
            originalReason: "previous submission was not confirmed",
            timeoutMs: 0,
            pollIntervalMs: reconcilePollIntervalMs,
            now: nowFn,
            sleep: sleepFn,
          });
          chain = reconciled.chain;

          if (reconciled.status === "landed") {
            if (pending.kind === "spend_gamma") {
              await upsertPendingGammaTx({
                ...pending,
                reconciledStatus: "landed",
                reconciledBlockNumber: reconciled.submission.blockNumber || undefined,
              }, nowFn);
              const blockSuffix = reconciled.submission.blockNumber ? ` (#${reconciled.submission.blockNumber})` : "";
              const hashRef = pending.txHash ? `tx ${pending.txHash}` : "previous spend";
              throw new Error(
                `previous spend_gamma (${hashRef}) landed on chain${blockSuffix}. ` +
                `Refusing to spend again without --force — check \`heyditto gamma balance\` and run \`heyditto login --hotkey ${loginHint} --no-bind\`.`,
              );
            }
            await clearPendingGammaTx({
              network: pending.network,
              netuid: pending.netuid,
              hotkey: pending.hotkey,
              kind: pending.kind,
            }, nowFn);
            if (!asJson) {
              const ref = pending.txHash ? ` (${truncateHash(pending.txHash)})` : "";
              io.err(`Reconciled previous mint_gamma${ref}: landed; checking updated deposit.\n`);
            }
          } else if (reconciled.status === "not_landed") {
            await clearPendingGammaTx({
              network: pending.network,
              netuid: pending.netuid,
              hotkey: pending.hotkey,
              kind: pending.kind,
            }, nowFn);
            if (!asJson) {
              const ref = pending.txHash ? ` (${truncateHash(pending.txHash)})` : "";
              io.err(`Reconciled previous ${pending.kind}${ref}: did not land; proceeding.\n`);
            }
          } else {
            const checkTarget = pending.txHash ?? (pending.kind === "spend_gamma" ? "on-chain GammaSpent" : "your on-chain deposit");
            throw new Error(
              `refusing to submit while a recent ${pending.kind} for this hotkey is unreconciled ` +
              `(unknown: check ${checkTarget} before retrying). Pass --force only after confirming it did not land.`,
            );
          }
        }
      }
    }

    plan = await computeFundPlan({
      chain,
      netuid: discovery.netuid,
      hotkeyAddress: key.address,
      publisherAddress: discovery.receiver,
      spendGammaUnits,
      coldkeyAddress: ckAddress,
      rateTolerance,
      dryRun,
    });

    if (dryRun) {
      for (const pending of matchingPending) {
        if (pending.kind === "spend_gamma" && pending.reconciledStatus === "landed") {
          plan.warnings.push(`recent spend_gamma (${pending.txHash ?? "previous spend"}) already landed on chain; check \`heyditto gamma balance\` or pass --force to spend again`);
        } else {
          const checkTarget = pending.txHash ?? (pending.kind === "spend_gamma" ? "on-chain GammaSpent" : "on-chain deposit");
          plan.warnings.push(`recent unreconciled ${pending.kind} (unknown: check ${checkTarget} before retrying)`);
        }
      }
      await closeChain();
      if (asJson) io.out(`${JSON.stringify(formatDryRunJson(plan), null, 2)}\n`);
      else io.out(formatDryRunText(plan, walletLabel));
      return;
    }

    if (plan.mint) {
      if (!ckAddress || !coldkeyDir) {
        throw new Error(
          coldkeyDirError ??
          `a mint is needed, but no btcli coldkey was found for wallet ${coldkeyWalletName}; pass --wallet or --coldkey-wallet`,
        );
      }
      if (plan.insufficientTao && plan.mint.coldkeyFreeTaoRao !== null) {
        throw new Error(
          `insufficient TAO balance on coldkey ${truncateSS58(ckAddress)} ` +
          `(have τ${formatTaoShort(plan.mint.coldkeyFreeTaoRao)}, need ≈τ${formatTaoShort(plan.mint.totalTaoRao)} including fee τ${formatTaoShort(plan.mint.feeRao)})`,
        );
      }
    }

    // Confirmation line (skipped when --yes).
    if (!o.yes) {
      if (!io.isTTY) {
        throw new Error("confirmation required on a non-interactive terminal; pass --yes to proceed or --dry-run to preview");
      }
      const answer = (await io.ask(confirmationLine(plan))).trim().toLowerCase();
      if (answer !== "" && answer !== "y" && answer !== "yes") {
        io.err("Cancelled.\n");
        process.exitCode = 1;
        return;
      }
    }

    // Step 2: submit coldkey-signed mint_gamma when the deposit is short.
    if (plan.mint && coldkeyDir && ckAddress) {
      const mintPlan = plan.mint;
      const finalizedDepositBefore = await chain.getDeposit(discovery.netuid, key.address, { finalized: true }).catch(() => null);
      const bestBalanceBefore = plan.deposit?.balanceUnits ?? 0n;
      const finBalanceBefore = finalizedDepositBefore?.balanceUnits ?? 0n;
      const depositBalanceBefore = finBalanceBefore > bestBalanceBefore ? finBalanceBefore : bestBalanceBefore;
      let mintBroadcastInfo: UncertainSubmissionInfo | undefined;
      let mintSubmitEntered = false;
      const makeMintPending = (info?: UncertainSubmissionInfo): PendingGammaTx => ({
        version: 1,
        kind: "mint_gamma",
        network: chain.endpoint,
        netuid: discovery.netuid,
        hotkey: key.address,
        publisher: discovery.receiver,
        amountUnits: mintPlan.quotedGammaUnits.toString(),
        minGammaOutUnits: mintPlan.minGammaOutUnits.toString(),
        taoRao: mintPlan.taoRao.toString(),
        txHash: info?.txHash,
        signerAddress: info?.signerAddress ?? ckAddress,
        nonce: info?.nonce !== undefined ? info.nonce.toString() : undefined,
        startBlockNumber: info?.startBlockNumber,
        deathBlockNumber: info?.deathBlockNumber,
        depositBalanceBeforeUnits: depositBalanceBefore.toString(),
        createdAt: new Date(nowFn()).toISOString(),
      });

      try {
        mintResult = await unlockColdkeyAndRun({
          walletDir: coldkeyDir,
          walletName: coldkeyWalletName,
          expectedColdkey: ckAddress,
          io,
          env,
          fn: async (coldkeyPair) => {
            if (!asJson) io.err(`Minting ≈${formatGammaApprox(mintPlan.quotedGammaUnits)} gamma on chain…\n`);
            mintSubmitEntered = true;
            return chain.submitMintGamma({
              coldkeyPair,
              hotkey: key.address,
              netuid: discovery.netuid,
              taoRao: mintPlan.taoRao,
              minGammaOut: mintPlan.minGammaOutUnits,
              onBroadcast: async (info) => {
                mintBroadcastInfo = info;
                await upsertPendingGammaTx(makeMintPending(info), nowFn);
              },
            });
          },
        });
        await clearPendingGammaTx({ network: chain.endpoint, netuid: discovery.netuid, hotkey: key.address, kind: "mint_gamma" }, nowFn);
      } catch (error) {
        const uncertainInfo = await resolveSubmissionErrorOrUncertain({
          kind: "mint_gamma",
          error,
          broadcastInfo: mintBroadcastInfo,
          submitEntered: mintSubmitEntered,
          network: chain.endpoint,
          netuid: discovery.netuid,
          hotkeyAddress: key.address,
          rawAmount,
          now: nowFn,
        });
        const origMsg = error instanceof Error ? error.message : String(error);
        if (!asJson) {
          const ref = uncertainInfo.txHash ? ` ${truncateHash(uncertainInfo.txHash)}` : "";
          io.err(`Mint submission interrupted; reconciling mint_gamma${ref} on chain…\n`);
        }

        const reconciled = await reconcileSubmission({
          kind: "mint_gamma",
          chain,
          reconnectChain,
          netuid: discovery.netuid,
          hotkeyAddress: key.address,
          publisherAddress: discovery.receiver,
          expectedAmountUnits: mintPlan.minGammaOutUnits,
          expectedTaoRao: mintPlan.taoRao,
          uncertain: uncertainInfo,
          depositBalanceBefore,
          originalReason: origMsg,
          timeoutMs: reconcileTimeoutMs,
          pollIntervalMs: reconcilePollIntervalMs,
          now: nowFn,
          sleep: sleepFn,
        });
        chain = reconciled.chain;

        if (reconciled.status === "landed") {
          await clearPendingGammaTx({ network: chain.endpoint, netuid: discovery.netuid, hotkey: key.address, kind: "mint_gamma" }, nowFn);
          mintResult = reconciled.submission;
          if (!asJson) {
            const ref = mintResult.txHash ? ` ${truncateHash(mintResult.txHash)}` : "";
            const blockRef = mintResult.blockNumber ? ` (#${mintResult.blockNumber})` : "";
            io.err(`Reconciled mint_gamma${ref}: landed${blockRef}.\n`);
          }
        } else if (reconciled.status === "not_landed") {
          await clearPendingGammaTx({ network: chain.endpoint, netuid: discovery.netuid, hotkey: key.address, kind: "mint_gamma" }, nowFn);
          const hashRef = uncertainInfo?.txHash ? `tx ${uncertainInfo.txHash}; ` : "";
          throw new Error(`mint_gamma did not land (${hashRef}${reconciled.reason}). Nothing was minted or spent.`);
        } else {
          await upsertPendingGammaTx(makeMintPending(uncertainInfo), nowFn);
          const checkTarget = reconciled.txHash ?? "your on-chain deposit";
          throw new Error(
            `mint_gamma outcome is unknown: check ${checkTarget} before retrying (${reconciled.reason}). ` +
            `Do not blindly rerun — verify on chain whether the mint landed first, and pass --force only after confirming.`,
          );
        }
      }
    }

    // Snapshot Ditto credited_usd and on-chain GammaSpent right before spending so we detect the exact delta.
    try {
      baselineBalance = await fetchBalanceFn(discovery, key.address);
    } catch (error) {
      if (mintResult) {
        const msg = error instanceof Error ? error.message : String(error);
        throw new Error(
          `could not read Ditto balance before spend_gamma after mint_gamma succeeded (${msg}). ` +
          `Mint tx: ${mintResult.txHash}. Nothing was spent — your minted gamma is in the on-chain deposit; rerun \`heyditto gamma fund ${rawAmount}\` to spend it without minting again.`,
        );
      }
      throw error;
    }
    const gammaSpentBefore = await safeGetGammaSpent(chain, discovery.netuid, discovery.receiver, key.address);

    // Step 3: submit hotkey-signed feeless spend_gamma.
    if (!asJson) io.err(`Spending ${formatUnits(plan.spendGammaUnits, GAMMA_DECIMALS)} gamma at Ditto…\n`);
    let spendBroadcastInfo: UncertainSubmissionInfo | undefined;
    const makeSpendPending = (info?: UncertainSubmissionInfo): PendingGammaTx => ({
      version: 1,
      kind: "spend_gamma",
      network: chain.endpoint,
      netuid: discovery.netuid,
      hotkey: key.address,
      publisher: discovery.receiver,
      amountUnits: plan.spendGammaUnits.toString(),
      txHash: info?.txHash,
      signerAddress: info?.signerAddress ?? key.address,
      nonce: info?.nonce !== undefined ? info.nonce.toString() : undefined,
      startBlockNumber: info?.startBlockNumber,
      deathBlockNumber: info?.deathBlockNumber,
      gammaSpentBeforeUnits: gammaSpentBefore !== null ? gammaSpentBefore.toString() : undefined,
      createdAt: new Date(nowFn()).toISOString(),
    });

    try {
      spendResult = await chain.submitSpendGamma({
        hotkeyPair: hotkeyPair!,
        serviceHotkey: discovery.receiver,
        netuid: discovery.netuid,
        gammaUnits: plan.spendGammaUnits,
        onBroadcast: async (info) => {
          spendBroadcastInfo = info;
          await upsertPendingGammaTx(makeSpendPending(info), nowFn);
        },
      });
      await clearPendingGammaTx({ network: chain.endpoint, netuid: discovery.netuid, hotkey: key.address, kind: "spend_gamma" }, nowFn);
    } catch (error) {
      const uncertainInfo = await resolveSubmissionErrorOrUncertain({
        kind: "spend_gamma",
        error,
        broadcastInfo: spendBroadcastInfo,
        network: chain.endpoint,
        netuid: discovery.netuid,
        hotkeyAddress: key.address,
        mintResult,
        rawAmount,
        now: nowFn,
      });
      const origMsg = error instanceof Error ? error.message : String(error);
      if (!asJson) {
        const ref = uncertainInfo.txHash ? ` ${truncateHash(uncertainInfo.txHash)}` : "";
        io.err(`Spend submission interrupted; reconciling spend_gamma${ref} on chain…\n`);
      }

      const reconciled = await reconcileSubmission({
        kind: "spend_gamma",
        chain,
        reconnectChain,
        netuid: discovery.netuid,
        hotkeyAddress: key.address,
        publisherAddress: discovery.receiver,
        expectedAmountUnits: plan.spendGammaUnits,
        uncertain: uncertainInfo,
        gammaSpentBefore,
        originalReason: origMsg,
        timeoutMs: reconcileTimeoutMs,
        pollIntervalMs: reconcilePollIntervalMs,
        now: nowFn,
        sleep: sleepFn,
      });
      chain = reconciled.chain;

      if (reconciled.status === "landed") {
        await clearPendingGammaTx({ network: chain.endpoint, netuid: discovery.netuid, hotkey: key.address, kind: "spend_gamma" }, nowFn);
        spendResult = reconciled.submission;
        if (!asJson) {
          const ref = spendResult.txHash ? ` ${truncateHash(spendResult.txHash)}` : "";
          const blockRef = spendResult.blockNumber ? ` (#${spendResult.blockNumber})` : "";
          io.err(`Reconciled spend_gamma${ref}: landed${blockRef}.\n`);
        }
      } else if (reconciled.status === "not_landed") {
        await clearPendingGammaTx({ network: chain.endpoint, netuid: discovery.netuid, hotkey: key.address, kind: "spend_gamma" }, nowFn);
        const hashRef = uncertainInfo?.txHash ? `tx ${uncertainInfo.txHash}; ` : "";
        if (mintResult) {
          throw new Error(
            `spend_gamma did not land after mint_gamma succeeded (${hashRef}${reconciled.reason}). ` +
            `Mint tx: ${mintResult.txHash}. Your minted gamma is still in the on-chain deposit — rerun \`heyditto gamma fund ${rawAmount}\` to spend it without minting again.`,
          );
        }
        throw new Error(`spend_gamma did not land (${hashRef}${reconciled.reason}). Nothing was spent.`);
      } else {
        await upsertPendingGammaTx(makeSpendPending(uncertainInfo), nowFn);
        const checkTarget = reconciled.txHash ?? "on-chain GammaSpent";
        const mintNote = mintResult ? ` Mint tx: ${mintResult.txHash}.` : "";
        throw new Error(
          `spend_gamma outcome is unknown: check ${checkTarget} before retrying (${reconciled.reason}).${mintNote} ` +
          `Do not blindly rerun — if the spend lands, check \`heyditto gamma balance\` and run \`heyditto login --hotkey ${loginHint} --no-bind\`; ` +
          `pass --force only after confirming ${checkTarget} did not land.`,
        );
      }
    }
  } finally {
    await closeChain();
  }

  // Step 4: wait for Ditto to credit the spend.
  const actualSpentUnits = spendResult.spent?.gammaUnits ?? plan.spendGammaUnits;
  const finalBalance = await waitForCredit({
    discovery,
    hotkeyAddress: key.address,
    baselineCreditedUsd: baselineBalance.credited_usd,
    expectedIncreaseUnits: actualSpentUnits,
    mintTxHash: mintResult?.txHash,
    spendTxHash: spendResult.txHash,
    timeoutMs: Math.round(waitTimeoutSeconds * 1000),
    pollIntervalMs: deps.pollIntervalMs,
    spinnerIntervalMs: deps.spinnerIntervalMs,
    io,
    silent: asJson,
    fetchBalanceFn,
    now: deps.now,
    sleep: deps.sleep,
  });

  // Step 5: save hotkey login (default --no-bind, forwarding --accept-terms and --bind).
  const loginOpts = loginOptionsFromFund(o, key, env, coldkeyDir && ckAddress ? coldkeyWalletName : undefined);
  const login = await saveLoginStep(loginOpts, io, env, asJson, hotkeyLoginFn);

  // Step 6: print camera-friendly summary (or full JSON).
  const summary: FundSummaryData = {
    network: plan.network,
    netuid: plan.netuid,
    hotkeyAddress: key.address,
    coldkeyAddress: ckAddress ?? plan.deposit?.coldkey ?? null,
    publisherAddress: discovery.receiver,
    walletLabel,
    depositBeforeSpendableUnits: plan.deposit?.spendableUnits ?? 0n,
    mint: mintResult && plan.mint
      ? {
          skipped: false,
          taoRao: mintResult.minted && mintResult.minted.taoRao > 0n ? mintResult.minted.taoRao : plan.mint.taoRao,
          feeRao: mintResult.actualFeeRao ?? plan.mint.feeRao,
          gammaUnits: mintResult.minted?.gammaUnits ?? plan.mint.quotedGammaUnits,
          txHash: mintResult.txHash,
          blockHash: mintResult.blockHash,
          blockNumber: mintResult.blockNumber,
        }
      : { skipped: true },
    spend: {
      gammaUnits: actualSpentUnits,
      txHash: spendResult.txHash,
      blockHash: spendResult.blockHash,
      blockNumber: spendResult.blockNumber,
    },
    balance: finalBalance,
    login: {
      saved: login.saved,
      bound: login.bound,
      hotkeyAccountsEnabled: login.hotkeyAccountsEnabled,
      notes: login.notes,
    },
  };

  if (asJson) io.out(`${JSON.stringify(formatFundSummaryJson(summary), null, 2)}\n`);
  else io.out(formatFundSummaryText(summary));

  if (login.exitError) {
    if (!asJson) io.err(`${login.exitError.message}\n`);
    process.exitCode = login.exitError.exitCode;
  }
}
