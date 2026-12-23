/**
 * Loading the Bittensor hotkey that signs btauth/1 requests.
 *
 * The shared source is btcli's wallet hotkey file,
 * `~/.bittensor/wallets/<wallet>/hotkeys/<hotkey>` (wallet and hotkey both
 * `default` unless named), so the CLI and Ditto Desktop use the same hotkey and
 * therefore the same Ditto account. btcli writes that file unencrypted by
 * default as JSON with `secretPhrase`, `secretSeed`, `privateKey`,
 * `publicKey`/`accountId`, `ss58Address` and `cryptoType` (1 sr25519,
 * 0 ed25519; absent means sr25519). An encrypted file is refused with
 * guidance rather than prompted for.
 *
 * Alternatives: DITTO_HOTKEY_MNEMONIC, DITTO_HOTKEY_SEED (0x + 32-byte hex) or
 * `--hotkey-uri` (a dev URI such as `//Alice`).
 *
 * Secret material is held only in memory for signing. It is never printed,
 * logged, written or included in an error message.
 */
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Keyring } from "@polkadot/keyring";
import type { KeyringPair } from "@polkadot/keyring/types";
import { hexToU8a, isHex, u8aToHex } from "@polkadot/util";
import { cryptoWaitReady, decodeAddress, encodeAddress } from "@polkadot/util-crypto";
import { type BtauthScheme, type HotkeySigner, verifySignature } from "./btauth.js";

/** Bittensor's SS58 prefix (generic substrate, 42). */
export const SS58_PREFIX = 42;

export interface HotkeyOptions {
  /** btcli wallet name (default BT_WALLET_NAME or "default"). */
  wallet?: string;
  /** btcli hotkey name, or an SS58 address for read-only commands. */
  hotkey?: string;
  /** btcli wallets directory (default BT_WALLET_PATH or ~/.bittensor/wallets). */
  walletPath?: string;
  /** An explicit hotkey file path. */
  hotkeyFile?: string;
  /** A dev secret URI such as //Alice. */
  hotkeyUri?: string;
  /** Scheme for URI/seed/mnemonic sources (files carry their own). */
  crypto?: string;
}

export interface LoadedHotkey {
  address: string;
  scheme: BtauthScheme;
  /** Where the key came from, safe to print (a path or an env var name, never a value). */
  source: string;
  /** The btcli hotkey name, when it came from a wallet, for btcli command hints. */
  btcliName?: { wallet: string; hotkey: string };
  /** Undefined when only the address is known (an SS58 given directly). */
  signer?: HotkeySigner;
}

class UnsupportedKeyTypeError extends Error {}

/** True when value is a valid SS58 address (checksum included). */
export function isAddress(value: string | undefined): value is string {
  if (!value) return false;
  try { decodeAddress(value); return !isHex(value); } catch { return false; }
}

export function normalizeAddress(value: string): string {
  return encodeAddress(decodeAddress(value), SS58_PREFIX);
}

function schemeOf(raw: string | undefined): BtauthScheme {
  const v = (raw ?? "sr25519").trim().toLowerCase();
  if (v === "sr25519" || v === "ed25519") return v;
  throw new Error("--crypto must be sr25519 or ed25519 (hashed hotkeys cannot sign btauth/1 requests here)");
}

function signerOf(pair: KeyringPair, scheme: BtauthScheme): HotkeySigner {
  const address = encodeAddress(pair.publicKey, SS58_PREFIX);
  return { address, scheme, sign: (message) => pair.sign(message) };
}

function keyring(scheme: BtauthScheme): Keyring {
  return new Keyring({ type: scheme, ss58Format: SS58_PREFIX });
}

function walletDefaults(o: HotkeyOptions, env: NodeJS.ProcessEnv) {
  const walletPath = o.walletPath || env.BT_WALLET_PATH || path.join(os.homedir(), ".bittensor", "wallets");
  const wallet = o.wallet || env.BT_WALLET_NAME || "default";
  const hotkey = o.hotkey || env.BT_WALLET_HOTKEY || "default";
  return { walletPath: walletPath.replace(/^~(?=$|\/)/, os.homedir()), wallet, hotkey };
}

/**
 * A btcli wallet or hotkey name: never a path on any OS. Separators of every
 * platform (`/`, `\`), drive colons, NUL and a leading dot are refused, so a
 * name cannot leave the wallet's hotkeys directory.
 */
export function isSafeKeyName(name: string): boolean {
  return name.length > 0 && name.length <= 255 && !/[/\\:\0]/.test(name) && !name.startsWith(".") && !name.includes(path.sep);
}

/** The btcli hotkey file the options name. */
export function hotkeyFilePath(o: HotkeyOptions, env: NodeJS.ProcessEnv = process.env): string {
  if (o.hotkeyFile) return o.hotkeyFile.replace(/^~(?=$|\/)/, os.homedir());
  const d = walletDefaults(o, env);
  if (!isSafeKeyName(d.wallet) || !isSafeKeyName(d.hotkey)) {
    throw new Error("--wallet and --hotkey are btcli names, not paths; use --hotkey-file for a path");
  }
  return path.join(d.walletPath, d.wallet, "hotkeys", d.hotkey);
}

interface KeyfileJSON {
  secretPhrase?: unknown;
  secretSeed?: unknown;
  privateKey?: unknown;
  publicKey?: unknown;
  accountId?: unknown;
  ss58Address?: unknown;
  cryptoType?: unknown;
}

function hex32or64(value: unknown, bytes: number[]): Uint8Array | undefined {
  if (typeof value !== "string" || !isHex(value)) return undefined;
  const u = hexToU8a(value);
  return bytes.includes(u.length) ? u : undefined;
}

/**
 * schnorrkel's canonical secret scalar (what sp_core writes as privateKey) to
 * the ed25519-expanded form @polkadot/wasm-crypto signs with: the scalar
 * times the cofactor 8, little-endian. The nonce half is unchanged.
 */
function sr25519CanonicalToExpanded(secret: Uint8Array): Uint8Array {
  const out = new Uint8Array(secret);
  let carry = 0;
  for (let i = 0; i < 32; i++) {
    const v = (secret[i]! << 3) | carry;
    out[i] = v & 0xff;
    carry = v >> 8;
  }
  return out;
}

function probe(signer: HotkeySigner): boolean {
  const msg = new TextEncoder().encode("heyditto btauth/1 key self-check");
  return verifySignature(signer.scheme, msg, signer.sign(msg), signer.address);
}

/** Parses an unencrypted btcli keyfile into a Polkadot KeyringPair. Errors never quote the file. */
export async function keypairFromKeyfile(data: Buffer, label: string): Promise<{ pair: KeyringPair; signer: HotkeySigner; recorded?: string }> {
  const text = data.toString("utf8").trimStart();
  if (text.startsWith("$NACL") || text.startsWith("$ANSIBLE_VAULT") || text.startsWith("gAAAAA")) {
    throw new Error(`${label} is encrypted. heyditto reads btcli's default unencrypted hotkey files only; set DITTO_HOTKEY_MNEMONIC for this run instead`);
  }
  let json: KeyfileJSON;
  try { json = JSON.parse(text) as KeyfileJSON; } catch { throw new Error(`${label} is not a btcli hotkey file (expected JSON)`); }
  if (!json || typeof json !== "object") throw new Error(`${label} is not a btcli hotkey file (expected JSON)`);
  let scheme: BtauthScheme;
  if (json.cryptoType === undefined || json.cryptoType === null || json.cryptoType === 1) scheme = "sr25519";
  else if (json.cryptoType === 0) scheme = "ed25519";
  else throw new Error(`${label} uses an unsupported key type; btauth/1 here signs with sr25519 or ed25519 hotkeys`);
  await cryptoWaitReady();
  const ring = keyring(scheme);
  const recorded = typeof json.ss58Address === "string" && isAddress(json.ss58Address) ? json.ss58Address : undefined;
  const recordedPub = hex32or64(json.publicKey ?? json.accountId, [32]) ?? (recorded ? decodeAddress(recorded) : undefined);
  let pair: KeyringPair | undefined;
  let signer: HotkeySigner | undefined;
  try {
    if (typeof json.secretPhrase === "string" && json.secretPhrase.trim()) {
      pair = ring.addFromUri(json.secretPhrase.trim());
      signer = signerOf(pair, scheme);
    } else if (hex32or64(json.secretSeed, [32])) {
      pair = ring.addFromSeed(hex32or64(json.secretSeed, [32])!);
      signer = signerOf(pair, scheme);
    } else if (scheme === "ed25519" && hex32or64(json.privateKey, [32])) {
      pair = ring.addFromSeed(hex32or64(json.privateKey, [32])!);
      signer = signerOf(pair, scheme);
    } else if (scheme === "sr25519" && hex32or64(json.privateKey, [64]) && recordedPub) {
      const raw = hex32or64(json.privateKey, [64])!;
      for (const secretKey of [raw, sr25519CanonicalToExpanded(raw)]) {
        const candidatePair = ring.addFromPair({ publicKey: recordedPub, secretKey });
        const candidate = signerOf(candidatePair, scheme);
        if (probe(candidate)) { pair = candidatePair; signer = candidate; break; }
      }
    }
  } catch {
    throw new Error(`${label} holds a secret that could not be read as a ${scheme} hotkey`);
  }
  if (!pair || !signer) throw new Error(`${label} has no usable secret (secretPhrase, secretSeed or privateKey); a public-only file cannot sign`);
  if (recordedPub && u8aToHex(decodeAddress(signer.address)) !== u8aToHex(recordedPub)) {
    throw new Error(`${label}: the secret does not match the address recorded in the file; refusing to sign with it`);
  }
  if (!probe(signer)) throw new Error(`${label}: the key failed its signing self-check`);
  return { pair, signer, recorded };
}

/** Parses an unencrypted btcli hotkey file. Errors never quote the file. */
export async function signerFromKeyfile(data: Buffer, label: string): Promise<{ signer: HotkeySigner; recorded?: string }> {
  const { signer, recorded } = await keypairFromKeyfile(data, label);
  return { signer, recorded };
}

export interface LoadedHotkeyPair extends LoadedHotkey {
  signer: HotkeySigner;
  pair: KeyringPair;
}

/** Resolves the hotkey and its Polkadot KeyringPair for native extrinsic signing. */
export async function loadHotkeyPair(o: HotkeyOptions, env: NodeJS.ProcessEnv = process.env): Promise<LoadedHotkeyPair> {
  if (isAddress(o.hotkey) && (o.hotkeyFile || o.hotkeyUri)) {
    throw new Error("--hotkey is an SS58 address and cannot be combined with --hotkey-file or --hotkey-uri; pass one key source");
  }
  if (isAddress(o.hotkey)) {
    throw new Error("--hotkey is an SS58 address, which cannot sign; name a btcli hotkey (--wallet/--hotkey), --hotkey-file, DITTO_HOTKEY_MNEMONIC or DITTO_HOTKEY_SEED");
  }
  const explicitWallet = Boolean(o.wallet || o.hotkey || o.walletPath || o.hotkeyFile);
  const scheme = schemeOf(o.crypto);
  const fromSecret = async (make: (ring: Keyring) => KeyringPair, source: string): Promise<LoadedHotkeyPair> => {
    await cryptoWaitReady();
    let pair: KeyringPair;
    let signer: HotkeySigner;
    try {
      pair = make(keyring(scheme));
      signer = signerOf(pair, scheme);
    } catch { throw new Error(`${source} is not a valid ${scheme} secret`); }
    return { address: signer.address, scheme, source, signer, pair };
  };
  if (o.hotkeyUri) return fromSecret((ring) => ring.addFromUri(o.hotkeyUri!), "--hotkey-uri");
  if (!explicitWallet) {
    const mnemonic = env.DITTO_HOTKEY_MNEMONIC?.trim();
    if (mnemonic) return fromSecret((ring) => ring.addFromUri(mnemonic), "DITTO_HOTKEY_MNEMONIC");
    const seed = env.DITTO_HOTKEY_SEED?.trim();
    if (seed) {
      const bytes = hex32or64(seed.startsWith("0x") ? seed : `0x${seed}`, [32]);
      if (!bytes) throw new Error("DITTO_HOTKEY_SEED must be a 32-byte hex seed (0x + 64 hex digits)");
      return fromSecret((ring) => ring.addFromSeed(bytes), "DITTO_HOTKEY_SEED");
    }
  }
  const file = hotkeyFilePath(o, env);
  const d = walletDefaults(o, env);
  const btcliName = o.hotkeyFile ? undefined : { wallet: d.wallet, hotkey: d.hotkey };
  let data: Buffer;
  try { data = await readFile(file); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new Error(`no btcli hotkey at ${file}. Create one with \`btcli wallet new-hotkey --wallet-name ${d.wallet} --hotkey ${d.hotkey}\`, pass --wallet/--hotkey, or set DITTO_HOTKEY_MNEMONIC`);
    }
    throw new Error(`could not read ${file} (${code ?? "error"})`);
  }
  const { pair, signer } = await keypairFromKeyfile(data, file);
  return { address: signer.address, scheme: signer.scheme, source: file, btcliName, signer, pair };
}

/**
 * Resolves the hotkey. With `needSigner` false an SS58 `--hotkey`, or the
 * address recorded in a hotkey file, is enough and no secret is parsed.
 */
export async function loadHotkey(o: HotkeyOptions, needSigner: boolean, env: NodeJS.ProcessEnv = process.env): Promise<LoadedHotkey> {
  if (needSigner) {
    const { pair: _pair, ...rest } = await loadHotkeyPair(o, env);
    return rest;
  }
  if (isAddress(o.hotkey) && (o.hotkeyFile || o.hotkeyUri)) {
    throw new Error("--hotkey is an SS58 address and cannot be combined with --hotkey-file or --hotkey-uri; pass one key source");
  }
  if (isAddress(o.hotkey)) {
    return { address: normalizeAddress(o.hotkey), scheme: schemeOf(o.crypto), source: "--hotkey address" };
  }
  const explicitWallet = Boolean(o.wallet || o.hotkey || o.walletPath || o.hotkeyFile);
  if (o.hotkeyUri || (!explicitWallet && (env.DITTO_HOTKEY_MNEMONIC?.trim() || env.DITTO_HOTKEY_SEED?.trim()))) {
    const { pair: _pair, ...rest } = await loadHotkeyPair(o, env);
    return rest;
  }
  const file = hotkeyFilePath(o, env);
  const d = walletDefaults(o, env);
  const btcliName = o.hotkeyFile ? undefined : { wallet: d.wallet, hotkey: d.hotkey };
  let data: Buffer;
  try { data = await readFile(file); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new Error(`no btcli hotkey at ${file}. Create one with \`btcli wallet new-hotkey --wallet-name ${d.wallet} --hotkey ${d.hotkey}\`, pass --wallet/--hotkey, or set DITTO_HOTKEY_MNEMONIC`);
    }
    throw new Error(`could not read ${file} (${code ?? "error"})`);
  }
  try {
    const json = JSON.parse(data.toString("utf8")) as KeyfileJSON;
    if (typeof json.ss58Address === "string" && isAddress(json.ss58Address)) {
      if (!(json.cryptoType === undefined || json.cryptoType === null || json.cryptoType === 0 || json.cryptoType === 1)) {
        throw new UnsupportedKeyTypeError(`${file} uses an unsupported key type; btauth/1 here signs with sr25519 or ed25519 hotkeys`);
      }
      const scheme2: BtauthScheme = json.cryptoType === 0 ? "ed25519" : "sr25519";
      return { address: normalizeAddress(json.ss58Address), scheme: scheme2, source: file, btcliName };
    }
  } catch (error) {
    if (error instanceof UnsupportedKeyTypeError) throw error;
    /* otherwise fall through to the full parse for a precise error */
  }
  const { signer } = await signerFromKeyfile(data, file);
  return { address: signer.address, scheme: signer.scheme, source: file, btcliName, signer };
}
