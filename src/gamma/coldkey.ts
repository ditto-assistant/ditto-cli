/**
 * The coldkey's half of a hotkey bind (DITTO-3520, bind v2).
 *
 * Binding a hotkey into a coldkey's Ditto account needs the coldkey's
 * signature over a single-use challenge the server issues
 * (`POST /v1/gamma/account/bind-challenges`). This module checks that
 * challenge text, builds the `btcli wallet sign` command that produces the
 * signature elsewhere, parses a pasted signature, and, when asked, signs
 * locally with a btcli coldkey file.
 *
 * btcli encrypts coldkey files as `$NACL` + 24-byte nonce + NaCl secretbox
 * ciphertext, keyed by argon2i (libsodium's argon2i13 "sensitive" limits:
 * 8 passes, 512 MiB, one lane) over the password with a fixed salt. Node's
 * built-in `crypto.argon2` (Node 24.7+) derives that key and
 * @polkadot/util-crypto opens the box, so no new dependency is needed. The
 * older Ansible-vault and Fernet formats are refused with guidance.
 *
 * The password and the decrypted secret live only in memory for one
 * signature. Neither is printed, logged, written or put in an error message.
 */
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { KeyringPair } from "@polkadot/keyring/types";
import { hexToU8a, isHex, u8aToHex } from "@polkadot/util";
import { cryptoWaitReady, naclDecrypt, signatureVerify } from "@polkadot/util-crypto";
import type { BtauthScheme } from "./btauth.js";
import { isAddress, isSafeKeyName, keypairFromKeyfile, normalizeAddress } from "./hotkey.js";
import { shellQuote } from "../terminal-text.js";

/** What `POST /v1/gamma/account/bind-challenges` answers. */
export interface BindChallenge { challengeId: string; message: string; expiresAt?: string }

/** The longest challenge message accepted; the server's is one short line. */
export const CHALLENGE_MESSAGE_MAX = 1024;

/**
 * Refuses a challenge the coldkey must not sign. The text is signed as raw
 * bytes by the user's coldkey, so it has to be the one printable line the
 * contract describes, naming both keys: never a binary payload, never text
 * about some other hotkey or coldkey.
 */
export function checkChallenge(c: BindChallenge | undefined, hotkey: string, coldkey: string): BindChallenge {
  if (!c || typeof c.challengeId !== "string" || !c.challengeId.trim() || typeof c.message !== "string") {
    throw new Error("the server's bind challenge is missing its challengeId or message");
  }
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(c.challengeId)) throw new Error("the server's bind challenge id has an unexpected form");
  const m = c.message;
  if (!m || m.length > CHALLENGE_MESSAGE_MAX || !/^[\x20-\x7e]+$/.test(m)) {
    throw new Error("the server's bind challenge is not one short printable line; refusing to sign it with a coldkey");
  }
  const named = (address: string) => m.includes(address) || m.includes(normalizeAddress(address));
  if (!named(hotkey) || !named(coldkey)) {
    throw new Error("the server's bind challenge does not name this hotkey and coldkey; refusing to sign it");
  }
  return c;
}

export { shellQuote };

/** The btcli command that signs `message` with a wallet's coldkey (raw bytes, as the server expects). */
export function btcliSignCommand(message: string, wallet?: string): string {
  return `btcli wallet sign --wallet-name ${wallet && isSafeKeyName(wallet) ? shellQuote(wallet) : "<your-wallet>"} --no-use-hotkey --message ${shellQuote(message)}`;
}

/**
 * A 64-byte signature as `btcli wallet sign` prints it (bare hex) or with a
 * `0x` prefix, normalized to lower-case `0x` hex.
 */
export function parseColdkeySignature(raw: string): string {
  const v = raw.trim();
  const hex = /^0x/i.test(v) ? `0x${v.slice(2)}` : `0x${v}`;
  if (!isHex(hex) || hexToU8a(hex).length !== 64) {
    throw new Error("a coldkey signature is 64 bytes of hex (128 hex digits, as `btcli wallet sign` prints it, with or without 0x)");
  }
  return hex.toLowerCase();
}

/**
 * The scheme a signature verifies under for this coldkey and message, or
 * undefined when it verifies under neither (the raw message or the
 * polkadot.js `<Bytes>` wrapping, both of which the server accepts).
 */
export async function verifyColdkeySignature(message: string, signature: string, coldkey: string): Promise<BtauthScheme | undefined> {
  await cryptoWaitReady();
  for (const form of [message, `<Bytes>${message}</Bytes>`]) {
    let r;
    try { r = signatureVerify(new TextEncoder().encode(form), signature, coldkey); } catch { continue; }
    if (r.isValid && (r.crypto === "sr25519" || r.crypto === "ed25519")) return r.crypto;
  }
  return undefined;
}

/** A btcli wallet's directory, from its name and the wallets directory. */
export function coldkeyWalletDir(wallet: string, walletPath: string | undefined, env: NodeJS.ProcessEnv = process.env, flagName = "--coldkey-wallet"): string {
  if (!isSafeKeyName(wallet)) throw new Error(`${flagName} is a btcli wallet name, not a path`);
  const root = (walletPath || env.BT_WALLET_PATH || path.join(os.homedir(), ".bittensor", "wallets")).replace(/^~(?=$|[\\/])/, os.homedir());
  return path.join(path.resolve(root), wallet);
}

/** The wallet's public coldkey address, from its unencrypted `coldkeypub.txt`; no password needed. */
export async function coldkeyAddress(walletDir: string): Promise<string> {
  const file = path.join(walletDir, "coldkeypub.txt");
  let text: string;
  try { text = await readFile(file, "utf8"); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(code === "ENOENT" ? `no btcli coldkey at ${walletDir} (no coldkeypub.txt); check --coldkey-wallet and --wallet-path` : `could not read ${file} (${code ?? "error"})`);
  }
  let address: unknown;
  try { address = (JSON.parse(text) as { ss58Address?: unknown }).ss58Address; } catch { /* below */ }
  if (typeof address !== "string" || !isAddress(address)) throw new Error(`${file} holds no SS58 address`);
  return normalizeAddress(address);
}

const NACL_PREFIX = "$NACL";
/** bittensor-wallet's fixed argon2i salt for coldkey files. */
const NACL_SALT = Buffer.from("137183dff15a09bc9c90b5518739e9b1", "hex");
/** libsodium crypto_pwhash_argon2i OPSLIMIT_SENSITIVE / MEMLIMIT_SENSITIVE (KiB). */
const ARGON2I_PASSES = 8;
const ARGON2I_MEMORY_KIB = 524_288;

type Argon2 = (algorithm: string, parameters: Record<string, unknown>, callback: (err: Error | null, key: Buffer) => void) => void;

/** True when this Node can derive btcli's coldkey file key (crypto.argon2, Node 24.7+). */
export function canDecryptColdkey(): boolean {
  return typeof (crypto as unknown as { argon2?: unknown }).argon2 === "function";
}

/** Thrown for a wrong password, so a terminal can ask again. */
export class WrongColdkeyPasswordError extends Error {}

/** The NaCl-encrypted coldkey file's JSON, or a refusal naming the next step. Never quotes the file. */
async function openColdkeyFile(data: Buffer, label: string, password: () => Promise<string>, fallbackHint = "sign the message with `btcli wallet sign` and pass --coldkey-signature instead"): Promise<Buffer> {
  const head = data.subarray(0, 16).toString("latin1");
  if (head.startsWith("$ANSIBLE_VAULT") || head.startsWith("gAAAAA")) {
    throw new Error(`${label} uses an old btcli encryption format that heyditto cannot read. ${fallbackHint[0]!.toUpperCase()}${fallbackHint.slice(1)}`);
  }
  if (!head.startsWith(NACL_PREFIX)) {
    // An unencrypted coldkey (btcli --no-use-password) is plain JSON.
    if (head.trimStart().startsWith("{")) return data;
    throw new Error(`${label} is not a btcli coldkey file`);
  }
  if (!canDecryptColdkey()) {
    throw new Error(`decrypting ${label} needs Node.js 24.7 or newer (for argon2); ${fallbackHint}`);
  }
  const body = data.subarray(NACL_PREFIX.length);
  if (body.length <= 24 + 16) throw new Error(`${label} is too short to be an encrypted btcli coldkey`);
  const nonce = new Uint8Array(body.subarray(0, 24));
  const sealed = new Uint8Array(body.subarray(24));
  const pw = Buffer.from(await password(), "utf8");
  let key: Buffer | undefined;
  try {
    key = await new Promise<Buffer>((resolve, reject) => {
      (crypto as unknown as { argon2: Argon2 }).argon2("argon2i", {
        message: pw, nonce: NACL_SALT, parallelism: 1, tagLength: 32, memory: ARGON2I_MEMORY_KIB, passes: ARGON2I_PASSES,
      }, (err, k) => (err ? reject(new Error(`could not derive the key for ${label} (argon2: ${err.message})`)) : resolve(k)));
    });
    const opened = naclDecrypt(sealed, nonce, new Uint8Array(key));
    if (!opened) throw new WrongColdkeyPasswordError(`wrong password for ${label} (or the file is damaged)`);
    return Buffer.from(opened);
  } finally {
    pw.fill(0);
    key?.fill(0);
  }
}

/**
 * Loads the wallet's coldkey file as a Polkadot KeyringPair for one operation,
 * verifying it matches `expected`, and zeroes the decrypted plaintext buffer
 * before invoking `fn`. Supports both `$NACL`-encrypted and unencrypted JSON
 * btcli coldkey files.
 */
export async function withColdkeyPair<T>(
  walletDir: string,
  expected: string,
  password: () => Promise<string>,
  fn: (pair: KeyringPair, scheme: BtauthScheme, address: string) => Promise<T>,
  fallbackHint?: string,
): Promise<T> {
  const file = path.join(walletDir, "coldkey");
  let data: Buffer;
  try { data = await readFile(file); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(code === "ENOENT" ? `no btcli coldkey file at ${file}` : `could not read ${file} (${code ?? "error"})`);
  }
  const plain = await openColdkeyFile(data, file, password, fallbackHint);
  let pair: KeyringPair;
  let scheme: BtauthScheme;
  let address: string;
  try {
    let loaded;
    try { loaded = await keypairFromKeyfile(plain, file); } catch (error) {
      // keypairFromKeyfile's wording is about hotkeys; keep only that it failed.
      throw new Error(`${file} could not be used to sign (${error instanceof Error ? error.message.replace(file, "the decrypted key").replace(/hotkey/g, "key") : "unreadable"})`);
    }
    if (normalizeAddress(loaded.signer.address) !== normalizeAddress(expected)) {
      throw new Error(`${file} holds a different coldkey than expected; refusing to sign`);
    }
    pair = loaded.pair;
    scheme = loaded.signer.scheme;
    address = loaded.signer.address;
  } finally {
    plain.fill(0);
  }
  try {
    return await fn(pair, scheme, address);
  } finally {
    try { pair.lock(); } catch { /* ignore */ }
  }
}

export interface ColdkeySignature { signature: string; cryptoType: BtauthScheme; address: string }

/**
 * Signs `message` with the wallet's coldkey file, as raw bytes the way
 * `btcli wallet sign` does. The decrypted key must be `expected`, and the
 * signature is verified before it is returned.
 */
export async function signWithColdkeyFile(walletDir: string, expected: string, message: string, password: () => Promise<string>): Promise<ColdkeySignature> {
  const file = path.join(walletDir, "coldkey");
  return withColdkeyPair(walletDir, expected, password, async (pair, scheme, address) => {
    const signature = u8aToHex(pair.sign(new TextEncoder().encode(message)));
    if (await verifyColdkeySignature(message, signature, address) !== scheme) {
      throw new Error(`${file}: the coldkey's signature failed its self-check`);
    }
    return { signature, cryptoType: scheme, address };
  });
}
