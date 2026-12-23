/**
 * Hotkey login, terms and sign-in links (DITTO-3520):
 *
 *   heyditto login --hotkey <wallet>/<hotkey>   save a Bittensor hotkey as the login
 *   heyditto login --approve <CODE>             sign a browser in with this login
 *   heyditto login-link [--expires 24h]         a one-time browser sign-in link
 *   heyditto claim-link                         move a hotkey account into a Ditto account
 *   heyditto terms [accept]                     read or accept Ditto's terms
 *   heyditto logout --all-sessions              revoke browser sessions, then log out
 *
 * Terms and revoking sessions work for a hotkey login (Router, btauth/1) and
 * an API-key login (API host); signing a browser in (login-link, --approve)
 * needs a hotkey login, and claim-link moves a hotkey account; see account.ts. The server routes sit behind a feature flag and
 * answer 404 while it is off, which these commands report instead of failing
 * opaquely; `login --hotkey` then saves the login and skips bind and terms.
 */
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { Command, Option } from "commander";
import { authFilePath } from "../config.js";
import { saveHotkeyLogin, type StoredHotkey } from "../store.js";
import {
  type AccountAPI, ApiKeyAccountAPI, HotkeyAccountAPI, type HotkeyAccount, type TermsDocument,
  isRouteMissing, normalizeLoginCode, parseExpires, terminalSafe,
} from "./account.js";
import { type Credential, resolveCredential, storedHotkeyClient } from "./credential.js";
import type { HotkeyOptions } from "./hotkey.js";

/** Terminal I/O, injectable so the prompts are testable without a TTY. */
export interface PromptIO {
  isTTY: boolean;
  ask(question: string): Promise<string>;
  /** Reads a line without echoing it (a password); only called when isTTY. */
  askSecret?(question: string): Promise<string>;
  out(text: string): void;
  err(text: string): void;
}

export function processIO(): PromptIO {
  return {
    isTTY: Boolean(process.stdin.isTTY),
    async ask(question: string) {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try { return await rl.question(question); } finally { rl.close(); }
    },
    askSecret: readHidden,
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
  };
}

/** Hidden-line input state: the text so far and where an escape sequence stands. */
export interface HiddenInput { value: string; esc?: "start" | "csi" | "ss3"; end?: "enter" | "cancel" }

/**
 * Applies raw terminal input to a hidden line: Enter ends it, Ctrl-C/Ctrl-D
 * cancel, Backspace removes one whole character (never half a surrogate
 * pair). Escape sequences (arrow keys and the like, possibly split across
 * reads) and every other control character, C1 included, are dropped.
 */
export function hiddenInput(state: HiddenInput, chunk: string): HiddenInput {
  let { value, esc } = state;
  for (const ch of chunk) {
    const code = ch.codePointAt(0)!;
    // A new ESC always starts a new sequence, even inside an unfinished one.
    if (esc && ch === "\u001b") { esc = "start"; continue; }
    if (esc === "start") { esc = ch === "[" ? "csi" : ch === "O" ? "ss3" : undefined; continue; }
    if (esc === "csi") { if (code >= 0x40 && code <= 0x7e) esc = undefined; continue; }
    if (esc === "ss3") { esc = undefined; continue; }
    if (ch === "\r" || ch === "\n") return { value, end: "enter" };
    if (ch === "\u0003" || ch === "\u0004") return { value, end: "cancel" };
    if (ch === "\u001b") esc = "start";
    else if (ch === "\u007f" || ch === "\b") value = Array.from(value).slice(0, -1).join("");
    else if (code >= 0x20 && !(code >= 0x7f && code <= 0x9f)) value += ch;
  }
  return { value, esc };
}

/** One line from the terminal with echo off; Ctrl-C or Ctrl-D cancels. */
function readHidden(question: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") return Promise.reject(new Error("no terminal to read a password from"));
  process.stderr.write(question);
  return new Promise((resolve, reject) => {
    let state: HiddenInput = { value: "" };
    const wasRaw = stdin.isRaw;
    const done = (error?: Error) => {
      stdin.off("data", onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
      process.stderr.write("\n");
      if (error) reject(error); else resolve(state.value);
    };
    const onData = (chunk: Buffer | string) => {
      state = hiddenInput(state, String(chunk));
      if (state.end === "enter") done();
      else if (state.end === "cancel") done(new Error("cancelled"));
    };
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.on("data", onData);
    stdin.resume();
  });
}

/** Exit status when the account still has to accept the terms. */
export const EXIT_TERMS_NOT_ACCEPTED = 2;
/** Exit status when a bind waits for the coldkey's signature. */
export const EXIT_BIND_NEEDS_SIGNATURE = 3;

class ExitError extends Error {
  constructor(message: string, readonly exitCode: number) { super(message); }
}

function notEnabled(what: string): Error {
  return new Error(`${what} is not available on this Ditto server yet (hotkey accounts are not switched on). Try again after the next server release.`);
}

export async function accountAPIFor(credential: Credential): Promise<AccountAPI> {
  if (credential.kind === "hotkey") return new HotkeyAccountAPI(await storedHotkeyClient(credential.stored));
  if (credential.kind === "apikey") return new ApiKeyAccountAPI();
  throw new Error("not logged in. Run `heyditto login` (browser), `heyditto login <key>`, or `heyditto login --hotkey <wallet>/<hotkey>`.");
}

// ---------------------------------------------------------------------------
// Terms

const TERMS_TEXT_MAX = 4000;

/** Server-supplied text collapsed onto one safe line (empty when absent or blank). */
function singleLine(value: unknown, max: number): string {
  return terminalSafe(value, max).replace(/\s+/g, " ").trim();
}

/** The versions and links of the current terms, without the body text. */
export function termsLinks(doc: TermsDocument): string {
  const tosVersion = singleLine(doc.tosVersion, 100);
  const tosUrl = singleLine(doc.tosUrl, 500);
  const aiVersion = singleLine(doc.aiConsentVersion, 100);
  const aiUrl = singleLine(doc.aiConsentUrl, 500);
  const lines = [
    `Ditto Terms of Service${tosVersion ? `, version ${tosVersion}` : ""}${tosUrl ? `: ${tosUrl}` : ""}`,
    `AI processing notice${aiVersion ? `, version ${aiVersion}` : ""}${aiUrl ? `: ${aiUrl}` : ""}`,
  ];
  return `${lines.join("\n")}\n`;
}

/** The notice shown before an acceptance: versions, links and the server's short text. */
export function termsNotice(doc: TermsDocument): string {
  const lines = termsLinks(doc).trimEnd().split("\n");
  // Never let a cut-off text pass for the whole thing before an acceptance.
  const body = (raw: string | undefined, url: string | undefined) => {
    const safe = terminalSafe(raw, TERMS_TEXT_MAX).trim();
    if (!safe) return;
    lines.push("", safe);
    if ((raw?.length ?? 0) > TERMS_TEXT_MAX) lines.push(singleLine(url, 500) ? "[text shortened here; read the full text at the link above]" : "[text shortened here; the server gave no link to the full text]");
  };
  body(doc.tosText, doc.tosUrl);
  body(doc.aiConsentText, doc.aiConsentUrl);
  return `${lines.join("\n")}\n`;
}

/** One-line confirmation printed after recording a terms acceptance. */
export function termsAcceptedLine(doc: TermsDocument, acceptedAt?: string): string {
  const tosVersion = singleLine(doc.tosVersion, 100);
  const tosUrl = singleLine(doc.tosUrl, 500);
  const aiVersion = singleLine(doc.aiConsentVersion, 100);
  const aiUrl = singleLine(doc.aiConsentUrl, 500);
  const at = singleLine(acceptedAt, 60);
  const tos = `Ditto Terms${tosVersion ? ` ${tosVersion}` : ""}${tosUrl ? ` (${tosUrl})` : ""}`;
  const ai = `AI processing notice${aiVersion ? ` ${aiVersion}` : ""}${aiUrl ? ` (${aiUrl})` : ""}`;
  return `Accepted ${tos} and ${ai}${at ? ` at ${at}` : ""}.\n`;
}

/** What to run when the terms are still open; the exact next command. */
export function termsInstructions(): string {
  return "This account has not accepted Ditto's terms. Inference still works, but memory stays off until it does.\n" +
    "Read them with `heyditto terms`, then accept with `heyditto terms accept` (type I agree),\n" +
    "or non-interactively with `heyditto terms accept --accept-terms`.\n";
}

/**
 * Records a terms acceptance: typed `I agree` on a terminal (method
 * cli-prompt, after showing the full terms text), or --accept-terms (method
 * cli-flag, printing only one concise line with versions and links). Without
 * a terminal and without the flag, prints the links and instructions and
 * accepts nothing. Returns whether the account accepted.
 */
export async function acceptTermsFlow(api: AccountAPI, o: { acceptTerms?: boolean }, io: PromptIO): Promise<boolean> {
  const doc = await api.currentTerms();
  if (!doc?.tosId || !doc.aiConsentVersion) throw new Error("the server's current terms are missing their tosId or aiConsentVersion");
  let method: "cli-prompt" | "cli-flag";
  if (o.acceptTerms) {
    method = "cli-flag";
  } else if (io.isTTY) {
    io.err(termsNotice(doc));
    const answer = (await io.ask('\nType "I agree" to accept both for this account (anything else cancels): ')).trim();
    if (answer.toLowerCase() !== "i agree") {
      io.err(`Not accepted.\n${termsInstructions()}`);
      return false;
    }
    method = "cli-prompt";
  } else {
    io.err(`${termsLinks(doc)}\nNo terminal to ask on, and --accept-terms was not given, so nothing was accepted.\n${termsInstructions()}`);
    return false;
  }
  const res = await api.acceptTerms({ tosId: doc.tosId, aiConsentVersion: doc.aiConsentVersion, method });
  if (!res?.accepted) throw new Error("the server did not record the acceptance");
  io.err(termsAcceptedLine(doc, res.acceptedAt));
  return true;
}

// ---------------------------------------------------------------------------
// login --hotkey

export interface HotkeyLoginOptions {
  hotkey?: string;
  hotkeyFile?: string;
  hotkeyEnv?: boolean;
  walletPath?: string;
  crypto?: string;
  services?: string;
  receiver?: string;
  bind?: boolean;
  coldkey?: string;
  /** btcli wallet whose coldkey file signs the bind challenge locally (password from a prompt or DITTO_COLDKEY_PASSWORD). */
  coldkeyWallet?: string;
  /** A coldkey signature made elsewhere over the challenge named by bindChallenge. */
  coldkeySignature?: string;
  /** The scheme of coldkeySignature (default sr25519, what btcli coldkeys use). */
  coldkeyCrypto?: string;
  bindChallenge?: string;
  acceptTerms?: boolean;
  allowUntrustedOrigin?: boolean;
}

/** `<wallet>/<hotkey>` (or a bare hotkey name in the default wallet) to the saved reference. */
export function hotkeyReference(o: HotkeyLoginOptions, env: NodeJS.ProcessEnv = process.env): { stored: Omit<StoredHotkey, "address" | "scheme">; options: HotkeyOptions } {
  const sources = [o.hotkey !== undefined, o.hotkeyFile !== undefined, Boolean(o.hotkeyEnv)].filter(Boolean).length;
  if (sources !== 1) throw new Error("pass exactly one of --hotkey <wallet>/<hotkey>, --hotkey-file <path> or --hotkey-env");
  if (o.allowUntrustedOrigin && !o.services) throw new Error("--allow-untrusted-origin goes with --services <url>, the host you run");
  const extra = {
    ...(o.services ? { servicesUrl: o.services } : {}),
    ...(o.services && o.allowUntrustedOrigin ? { allowUntrustedOrigin: true } : {}),
    ...(o.receiver ? { receiver: o.receiver } : {}),
  };
  if (o.hotkeyFile !== undefined) {
    const file = path.resolve(o.hotkeyFile.replace(/^~(?=$|[\\/])/, os.homedir()));
    return { stored: { source: "file", hotkeyFile: file, ...extra }, options: { hotkeyFile: file } };
  }
  if (o.hotkeyEnv) {
    const envVar = env.DITTO_HOTKEY_MNEMONIC?.trim() ? "DITTO_HOTKEY_MNEMONIC" : env.DITTO_HOTKEY_SEED?.trim() ? "DITTO_HOTKEY_SEED" : undefined;
    if (!envVar) throw new Error("--hotkey-env reads DITTO_HOTKEY_MNEMONIC or DITTO_HOTKEY_SEED, and neither is set");
    return { stored: { source: "env", envVar, ...extra }, options: { crypto: o.crypto } };
  }
  const raw = o.hotkey!.trim();
  const slash = raw.indexOf("/");
  const wallet = slash >= 0 ? raw.slice(0, slash) : (env.BT_WALLET_NAME || "default");
  const hotkey = slash >= 0 ? raw.slice(slash + 1) : raw;
  if (!wallet || !hotkey) throw new Error("--hotkey is <wallet>/<hotkey>, the btcli wallet and hotkey names");
  const walletPath = path.resolve((o.walletPath || env.BT_WALLET_PATH || path.join(os.homedir(), ".bittensor", "wallets")).replace(/^~(?=$|[\\/])/, os.homedir()));
  return { stored: { source: "wallet", wallet, hotkey, walletPath, ...extra }, options: { wallet, hotkey, walletPath } };
}

function describeAccount(a: HotkeyAccount, self: string, normalize: (address: string) => string): string {
  const lines = [`Account:  ${terminalSafe(a.uid, 100)}`];
  lines.push(a.bound && a.coldkey ? `Coldkey:  ${terminalSafe(a.coldkey, 64)} (this hotkey is bound to it)` : `Coldkey:  none bound; this hotkey is its own account`);
  if (a.balanceUsd !== undefined && a.balanceUsd !== null) lines.push(`Balance:  $${terminalSafe(a.balanceUsd, 32)}`);
  const same = (x: string) => { try { return normalize(x) === normalize(self); } catch { return x === self; } };
  const others = (a.hotkeys ?? []).filter((h) => !same(h.ss58)).length;
  if (others > 0) lines.push(`Hotkeys:  ${others + 1} bound (this one and ${others} more)`);
  return `${lines.join("\n")}\n`;
}

/** POSIX single-quoting for a printed command (polkadot-free twin of coldkey.ts's shellQuote). */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The login command again, with the same hotkey source, for a printed next step. */
function loginCommand(o: HotkeyLoginOptions): string {
  const parts = ["heyditto login"];
  if (o.hotkey !== undefined) parts.push("--hotkey", shellQuote(o.hotkey));
  else if (o.hotkeyFile !== undefined) parts.push("--hotkey-file", shellQuote(o.hotkeyFile));
  else {
    parts.push("--hotkey-env");
    if (o.crypto !== undefined) parts.push("--crypto", shellQuote(o.crypto));
  }
  if (o.walletPath) parts.push("--wallet-path", shellQuote(o.walletPath));
  // The same hotkey and the same server, or the challenge and signature do not match.
  if (o.services !== undefined) {
    parts.push("--services", shellQuote(o.services));
    if (o.allowUntrustedOrigin) parts.push("--allow-untrusted-origin");
  }
  if (o.receiver !== undefined) parts.push("--receiver", shellQuote(o.receiver));
  return parts.join(" ");
}

const MAX_TRIES = 3;

/** What a bound hotkey may do, shown right above every bind challenge before a coldkey signs it. */
export const BIND_CONSENT_NOTICE = "This hotkey will be able to spend this account's balance (card credits included), use its memories, and sign it in to the app.";

/**
 * The coldkey's consent to a bind: a signature over a fresh server challenge.
 * In order: a signature made elsewhere (`--bind-challenge` +
 * `--coldkey-signature`, from an earlier run's instructions); the btcli
 * coldkey file of `--coldkey-wallet`, decrypted with a password typed at the
 * terminal or DITTO_COLDKEY_PASSWORD; a signature pasted at the terminal.
 * Without any of them and without a terminal, prints the challenge, the
 * btcli command and the follow-up command, and exits non-zero unbound.
 * Returns undefined when the person declined at the terminal.
 */
async function bindWithColdkey(
  api: HotkeyAccountAPI, o: HotkeyLoginOptions, io: PromptIO, env: NodeJS.ProcessEnv,
  hotkey: string, target: string | undefined, walletDir: string | undefined,
): Promise<HotkeyAccount | undefined> {
  const { checkChallenge, btcliSignCommand, parseColdkeySignature, verifyColdkeySignature, signWithColdkeyFile, WrongColdkeyPasswordError } = await import("./coldkey.js");
  const send = async (challengeId: string, coldkeySignature: string, cryptoType: "sr25519" | "ed25519") => {
    try { return await api.bind({ challengeId, coldkeySignature, cryptoType }); } catch (error) {
      if (isRouteMissing(error)) throw notEnabled("Binding a hotkey to a coldkey");
      throw error;
    }
  };

  // (a) a signature produced elsewhere, for a challenge an earlier run printed.
  if (o.bindChallenge !== undefined) {
    // Without the challenge text here the scheme cannot be checked locally; the server verifies it.
    return send(o.bindChallenge.trim(), parseColdkeySignature(o.coldkeySignature ?? ""), o.coldkeyCrypto === "ed25519" ? "ed25519" : "sr25519");
  }

  if (!target) throw new Error("--bind: name the coldkey with --coldkey <ss58> or --coldkey-wallet <name>");
  let challenge;
  try { challenge = checkChallenge(await api.bindChallenge(target), hotkey, target); } catch (error) {
    if (isRouteMissing(error)) throw notEnabled("Binding a hotkey with a coldkey signature");
    throw error;
  }
  const message = challenge.message;
  io.err([
    `To bind hotkey ${hotkey} to coldkey ${target}, that coldkey signs this one-time challenge${challenge.expiresAt ? ` (valid until ${when(challenge.expiresAt)})` : ""}.`,
    BIND_CONSENT_NOTICE,
    "",
    `  ${message}`,
    "",
  ].join("\n"));
  const wallet = o.coldkeyWallet;
  const signCommand = btcliSignCommand(message, wallet);

  // (b) the btcli coldkey file, signed here. The password is asked for only
  // when the file is encrypted.
  if (walletDir) {
    const fromEnv = env.DITTO_COLDKEY_PASSWORD;
    let noPassword = false;
    const password = async () => {
      if (fromEnv !== undefined) return fromEnv;
      if (io.isTTY && io.askSecret) return io.askSecret(`Password for the coldkey of wallet ${terminalSafe(wallet, 100)} (not shown, never saved): `);
      noPassword = true;
      throw new Error("no password");
    };
    for (let attempt = 1; ; attempt++) {
      let signed;
      try {
        signed = await signWithColdkeyFile(walletDir, target, message, password);
      } catch (error) {
        if (noPassword) {
          throw new ExitError([
            "The coldkey file is encrypted: run this at a terminal to type its password, or set DITTO_COLDKEY_PASSWORD for a script.",
            `Or sign elsewhere with:\n  ${signCommand}`,
            `then run:\n  ${loginCommand(o)} --bind --bind-challenge ${challenge.challengeId} --coldkey-signature <SIGNATURE>`,
            "Nothing was bound.",
          ].join("\n"), EXIT_BIND_NEEDS_SIGNATURE);
        }
        if (!(error instanceof WrongColdkeyPasswordError) || fromEnv !== undefined || attempt >= MAX_TRIES) throw error;
        io.err(`${error.message}; try again.\n`);
        continue;
      }
      return send(challenge.challengeId, signed.signature, signed.cryptoType);
    }
  }

  // (c) no way to sign here: print what to run and stop unbound.
  if (!io.isTTY) {
    throw new ExitError([
      `Sign it with the coldkey, for example:\n  ${signCommand}`,
      `then run:\n  ${loginCommand(o)} --bind --bind-challenge ${challenge.challengeId} --coldkey-signature <SIGNATURE>`,
      "(add --coldkey-crypto ed25519 if that coldkey is an ed25519 key)",
      `(or ${loginCommand(o)} --bind --coldkey-wallet <wallet> to sign with the btcli coldkey file here, at a terminal). Nothing was bound.`,
    ].join("\n"), EXIT_BIND_NEEDS_SIGNATURE);
  }
  io.err(`Sign it with the coldkey, for example in another terminal:\n  ${signCommand}\n`);
  for (let attempt = 1; ; attempt++) {
    const raw = (await io.ask("Paste the signature (Enter alone cancels): ")).trim();
    if (!raw) return undefined;
    let signature: string;
    try { signature = parseColdkeySignature(raw); } catch (error) {
      if (attempt >= MAX_TRIES) throw error;
      io.err(`${error instanceof Error ? error.message : String(error)}\n`);
      continue;
    }
    const scheme = await verifyColdkeySignature(message, signature, target);
    if (scheme) return send(challenge.challengeId, signature, scheme);
    const why = `that signature is not coldkey ${target} signing this challenge`;
    if (attempt >= MAX_TRIES) throw new Error(`${why}; nothing was bound`);
    io.err(`${why}; check the wallet and that the message was copied exactly.\n`);
  }
}

export async function cmdHotkeyLogin(o: HotkeyLoginOptions, io: PromptIO = processIO(), env: NodeJS.ProcessEnv = process.env): Promise<void> {
  for (const [flag, set] of [["--coldkey", o.coldkey], ["--coldkey-wallet", o.coldkeyWallet], ["--coldkey-signature", o.coldkeySignature], ["--bind-challenge", o.bindChallenge]] as const) {
    if (set !== undefined && o.bind !== true) throw new Error(`${flag} ${flag === "--coldkey" ? "names the coldkey to bind to and goes" : "goes"} with --bind`);
  }
  if ((o.coldkeySignature === undefined) !== (o.bindChallenge === undefined)) {
    throw new Error("--coldkey-signature and --bind-challenge go together: the signature is over the challenge an earlier `heyditto login --bind` printed");
  }
  if (o.coldkeySignature !== undefined && o.coldkeyWallet !== undefined) throw new Error("pass --coldkey-signature or --coldkey-wallet, not both");
  if (o.coldkeyCrypto !== undefined && o.coldkeySignature === undefined) throw new Error("--coldkey-crypto names the scheme of --coldkey-signature and goes with it");
  const ref = hotkeyReference(o, env);
  const { loadHotkey, isAddress, normalizeAddress } = await import("./hotkey.js");
  if (o.coldkey && !isAddress(o.coldkey)) throw new Error("--coldkey must be an SS58 address");
  let walletDir: string | undefined;
  let walletColdkey: string | undefined;
  if (o.coldkeyWallet !== undefined) {
    const { coldkeyWalletDir, coldkeyAddress } = await import("./coldkey.js");
    walletDir = coldkeyWalletDir(o.coldkeyWallet, o.walletPath, env);
    walletColdkey = await coldkeyAddress(walletDir);
    if (o.coldkey && normalizeAddress(o.coldkey) !== walletColdkey) {
      throw new Error(`--coldkey ${o.coldkey} is not the coldkey of wallet ${o.coldkeyWallet} (${walletColdkey})`);
    }
  }
  const key = await loadHotkey(ref.options, true, env);
  const stored: StoredHotkey = { ...ref.stored, address: key.address, scheme: key.scheme };
  const { discover } = await import("./client.js");
  const discovery = await discover({ servicesUrl: stored.servicesUrl, receiver: stored.receiver, allowUntrustedOrigin: stored.allowUntrustedOrigin }, env);
  const api = new HotkeyAccountAPI({ discovery, signer: key.signer!, hotkeyName: key.btcliName?.hotkey ?? key.address });

  let account: HotkeyAccount | undefined;
  try {
    account = await api.account();
  } catch (error) {
    if (!isRouteMissing(error)) throw error;
  }
  await saveHotkeyLogin(stored);
  io.err(`Logged in with hotkey ${key.address} (${key.scheme}, from ${key.source}). Saved the reference, not the key, to ${authFilePath()}.\n`);
  if (env.DITTO_API_KEY?.trim()) io.err("note: DITTO_API_KEY is set in your environment and overrides this login until you unset it.\n");
  if (!account) {
    io.err("note: this Ditto server does not offer hotkey accounts yet, so binding to a coldkey and accepting the terms were skipped. Chat works now; run `heyditto login --hotkey` again after the server update.\n");
    return;
  }

  // Bind to the coldkey's account: the hotkey consents by signing the
  // requests, the coldkey by signing the server's challenge.
  const named = o.coldkey ? normalizeAddress(o.coldkey) : walletColdkey;
  if (account.bound && o.bind === true) {
    const normalize = (address: string) => { try { return normalizeAddress(address); } catch { return address; } };
    const current = account.coldkey ? normalize(account.coldkey) : undefined;
    if (!named || named !== current) {
      io.err(`warning: this hotkey is already bound to coldkey ${terminalSafe(account.coldkey ?? "?", 64)}, so --bind changed nothing. To move it, revoke it from that account first (\`heyditto\` from another of its hotkeys, or the app).\n`);
    }
  }
  if (!account.bound) {
    // Only a coldkey that owns the hotkey on chain is ever suggested. A coldkey
    // that merely opened a gamma deposit on it could be anyone (subtensor lets
    // any coldkey fund an unregistered hotkey), so binding to it must be named
    // explicitly with --coldkey. Either way the coldkey must sign.
    const owner = account.coldkeyProof === "owner" && account.coldkey && isAddress(account.coldkey) ? normalizeAddress(account.coldkey) : undefined;
    const funder = account.coldkeyProof === "deposit" && account.coldkey ? account.coldkey : undefined;
    const target = named ?? owner;
    let bind = false;
    if (o.bind === true) {
      if (!target && o.bindChallenge === undefined) throw new Error(funder
        ? `--bind: no coldkey owns this hotkey on chain. Coldkey ${terminalSafe(funder, 64)} funded its gamma deposit, but anyone can fund a hotkey; if that coldkey is yours, pass --coldkey ${terminalSafe(funder, 64)}`
        : "--bind: Ditto found no coldkey that owns this hotkey on chain. Pass --coldkey <ss58> to name yours");
      bind = true;
    } else if (o.bind === undefined && target) {
      if (io.isTTY) {
        const answer = (await io.ask(`This hotkey is registered to coldkey ${terminalSafe(target, 64)} on chain. Bind it to that coldkey's Ditto account (its balance and memories move there; the coldkey signs to agree)? [y/N] `)).trim().toLowerCase();
        bind = answer === "y" || answer === "yes";
      } else {
        io.err(`note: this hotkey is registered to coldkey ${terminalSafe(target, 64)} on chain. Pass --bind to bind it to that coldkey's account (the coldkey signs a challenge), or --no-bind to keep it separate.\n`);
      }
    } else if (o.bind === undefined && funder) {
      io.err(`note: coldkey ${terminalSafe(funder, 64)} funded this hotkey's gamma deposit but does not own it on chain, and anyone can fund a hotkey. If that coldkey is yours, bind with \`heyditto login --hotkey … --bind --coldkey ${terminalSafe(funder, 64)}\`.\n`);
    }
    if (bind) {
      const bound = await bindWithColdkey(api, o, io, env, key.address, target, walletDir);
      if (bound) {
        account = bound;
        io.err(`Bound to coldkey ${terminalSafe(bound.coldkey ?? target, 64)}.\n`);
      } else {
        io.err("Not bound; this hotkey stays its own account.\n");
        if (o.bind === true) throw new ExitError("Logged in, but the hotkey was not bound: no coldkey signature was given.", EXIT_BIND_NEEDS_SIGNATURE);
      }
    }
  }
  io.out(describeAccount(account, key.address, normalizeAddress));

  if (!account.terms?.accepted) {
    const accepted = await acceptTermsFlow(api, { acceptTerms: o.acceptTerms }, io);
    if (!accepted) throw new ExitError("Logged in, but the terms are not accepted yet; memory stays off until they are.", EXIT_TERMS_NOT_ACCEPTED);
  }
  io.err("Try: heyditto chat \"hello\", heyditto search \"…\", heyditto login-link.\n");
}

// ---------------------------------------------------------------------------
// login --approve, login-link, claim-link, logout --all-sessions

/** A requester-chosen field on one line, so it cannot draw fake lines above the prompt. */
function oneLine(value: unknown, max: number): string {
  return singleLine(value, max) || "unknown";
}

function when(iso: string | null | undefined): string {
  if (!iso) return "unknown";
  const t = Date.parse(iso);
  return Number.isNaN(t) ? terminalSafe(iso, 60) : new Date(t).toLocaleString();
}

/**
 * The saved login, ignoring DITTO_API_KEY. Browser sessions, claim links and
 * revoke-all belong to a hotkey login, which an API key in the environment
 * cannot stand in for, so these commands use what `login` saved.
 */
function savedCredential(): Promise<Credential> {
  return resolveCredential({ ...process.env, DITTO_API_KEY: "" });
}

/**
 * Browser sessions are minted only from a hotkey login: a ditto_mcp_ API key
 * sitting in a config file must not become a full app login if it leaks.
 */
async function sessionAPI(what: string): Promise<AccountAPI> {
  const credential = await savedCredential();
  if (credential.kind !== "hotkey") {
    throw new Error(`${what} needs a hotkey login (\`heyditto login --hotkey <wallet>/<hotkey>\`); an API key cannot sign a browser in`);
  }
  return accountAPIFor(credential);
}

export async function cmdApproveLoginCode(rawCode: string, o: { yes?: boolean; expires?: string; output?: string }, io: PromptIO = processIO()): Promise<void> {
  const code = normalizeLoginCode(rawCode);
  const expiresIn = o.expires === undefined ? undefined : parseExpires(o.expires);
  const api = await sessionAPI("Approving a browser login");
  let info;
  try {
    info = await api.getLoginCode(code);
  } catch (error) {
    if (isRouteMissing(error)) throw new Error(`login code ${code} was not found: it expired, was already used, was mistyped, or this server does not offer browser login codes yet`);
    throw error;
  }
  io.err([
    "A browser asked to sign in to this Ditto account:",
    `  Code:      ${terminalSafe(info.code ?? code, 20)}`,
    `  Started:   ${when(info.createdAt)}`,
    `  Browser:   ${oneLine(info.userAgent, 300)}`,
    `  Location:  ${oneLine(info.approxLocation, 200)}`,
    `  Expires:   ${when(info.expiresAt)}`,
    "Approve only a code you started yourself and can see in your own browser right now.",
    "",
  ].join("\n"));
  // Approving is the step a device-code phish asks for, so it always happens
  // at a terminal a person is looking at, even with --yes.
  if (!io.isTTY) throw new Error("approving a browser login needs a terminal; run `heyditto login --approve` yourself, not from a script");
  if (!o.yes) {
    const answer = (await io.ask("Sign that browser in? [y/N] ")).trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") { io.err("Not approved.\n"); process.exitCode = 1; return; }
  }
  const res = await api.approveLoginCode(code, expiresIn);
  if (!res?.approved) throw new Error("the server did not record the approval; the browser is not signed in");
  if (o.output === "json") { io.out(`${JSON.stringify(res, null, 2)}\n`); return; }
  io.out(`Approved. That browser is signed in${res.sessionExpiresAt ? ` until ${when(res.sessionExpiresAt)}` : ""}. Revoke it with \`heyditto logout --all-sessions\`.\n`);
}

export async function cmdLoginLink(o: { expires?: string; output?: string }, io: PromptIO = processIO()): Promise<void> {
  const expiresIn = o.expires === undefined ? undefined : parseExpires(o.expires);
  const api = await sessionAPI("A browser login link");
  let link;
  try { link = await api.createLoginLink(expiresIn); } catch (error) {
    if (isRouteMissing(error)) throw notEnabled("A browser login link");
    throw error;
  }
  if (o.output === "json") { io.out(`${JSON.stringify(link, null, 2)}\n`); return; }
  io.err(`Anyone who opens this link signs in to your Ditto account. It works once${link.linkExpiresAt ? `, until ${when(link.linkExpiresAt)}` : ""}; the session lasts${link.sessionExpiresAt ? ` until ${when(link.sessionExpiresAt)}` : " its set time"}.\n`);
  io.out(`${terminalSafe(link.url, 2000)}\n`);
}

export async function cmdClaimLink(o: { output?: string }, io: PromptIO = processIO()): Promise<void> {
  const credential = await savedCredential();
  if (credential.kind !== "hotkey") {
    throw new Error("a claim link moves a hotkey account into a Ditto account; log in with `heyditto login --hotkey <wallet>/<hotkey>` first");
  }
  const api = new HotkeyAccountAPI(await storedHotkeyClient(credential.stored));
  let link;
  try { link = await api.createClaimLink(); } catch (error) {
    if (isRouteMissing(error)) throw notEnabled("A claim link");
    throw error;
  }
  if (o.output === "json") { io.out(`${JSON.stringify(link, null, 2)}\n`); return; }
  io.err(`Open this link signed in to the Ditto account that should receive this hotkey account's balance, memories, endpoints and keys${link.expiresAt ? ` (valid until ${when(link.expiresAt)})` : ""}. Anyone with it can claim the account, so do not share it.\n`);
  io.out(`${terminalSafe(link.url, 2000)}\n`);
}

/** Revokes every browser session this login created; returns the count. */
export async function revokeAllSessions(io: PromptIO = processIO()): Promise<number> {
  // The saved login is what `logout` removes, so its sessions are the ones to
  // revoke: an unrelated DITTO_API_KEY in the environment must not stand in.
  const credential = await savedCredential();
  if (credential.kind === "none") { io.err("Not logged in, so there are no browser sessions to revoke from here.\n"); return 0; }
  // Only a hotkey login can sign a browser in (login-link, --approve), so an
  // API-key login has no sessions of its own to revoke; the server refuses
  // API keys here too. Revoke app sessions from the app.
  if (credential.kind !== "hotkey") { io.err("An API-key login cannot sign browsers in, so it has no browser sessions to revoke. Sign out other browsers from the app.\n"); return 0; }
  const api = await accountAPIFor(credential);
  let res;
  try { res = await api.revokeAllSessions(); } catch (error) {
    if (isRouteMissing(error)) throw notEnabled("Revoking browser sessions");
    throw error;
  }
  if (typeof res?.revoked !== "number" || !Number.isSafeInteger(res.revoked) || res.revoked < 0) {
    throw new Error("the server did not confirm how many browser sessions it revoked");
  }
  const n = res.revoked;
  io.err(`Revoked ${n} browser session${n === 1 ? "" : "s"}.\n`);
  return n;
}

// ---------------------------------------------------------------------------
// terms

async function cmdTerms(o: { output?: string }, io: PromptIO = processIO()): Promise<void> {
  const credential = await resolveCredential();
  const api = credential.kind === "none" ? new ApiKeyAccountAPI() : await accountAPIFor(credential);
  let doc: TermsDocument;
  try { doc = await api.currentTerms(); } catch (error) {
    if (isRouteMissing(error)) throw notEnabled("Reading the terms from the CLI");
    throw error;
  }
  const status = credential.kind === "none" ? undefined : await api.termsStatus().catch((error) => {
    if (isRouteMissing(error)) return undefined;
    throw error;
  });
  if (o.output === "json") { io.out(`${JSON.stringify({ terms: doc, status: status ?? null }, null, 2)}\n`); return; }
  io.out(termsNotice(doc));
  if (credential.kind === "none") io.out("\nNot logged in, so there is no acceptance to show.\n");
  else if (!status) io.out("\nThis server cannot report this account's acceptance yet.\n");
  else if (status.accepted) io.out(`\nThis account accepted them (Terms ${terminalSafe(status.tosVersion ?? "?", 100)}, AI notice ${terminalSafe(status.aiConsentVersion ?? "?", 100)}).\n`);
  else io.out(`\n${termsInstructions()}`);
}

async function cmdTermsAccept(o: { acceptTerms?: boolean }, io: PromptIO = processIO()): Promise<void> {
  const api = await accountAPIFor(await resolveCredential());
  let status;
  try { status = await api.termsStatus(); } catch (error) {
    // The status route can be missing while the accept route exists; the
    // accept flow below reports a server without either.
    if (!isRouteMissing(error)) throw error;
  }
  if (status?.accepted) { io.err("This account has already accepted the current terms.\n"); return; }
  let accepted;
  try { accepted = await acceptTermsFlow(api, o, io); } catch (error) {
    if (isRouteMissing(error)) throw notEnabled("Accepting the terms from the CLI");
    throw error;
  }
  if (!accepted) throw new ExitError("The terms were not accepted.", EXIT_TERMS_NOT_ACCEPTED);
}

type AddExamples = (cmd: Command, examples: string) => Command;
const outputOption = () => new Option("--output <format>", "output format").choices(["text", "json"]).default("text");

export function registerAccountCommands(program: Command, addExamples: AddExamples): void {
  addExamples(
    program
      .command("login-link")
      .description("print a one-time link that signs a browser in to this account (hotkey login only)")
      .option("--expires <duration>", "how long the browser session lasts, e.g. 30m, 24h, 7d (default 24h, max 7d)")
      .addOption(outputOption())
      .action((o) => cmdLoginLink(o)),
    `  heyditto login-link
  heyditto login-link --expires 7d

The link opens app.heyditto.ai signed in as you, once. Revoke every session it
made with 'heyditto logout --all-sessions'.`,
  );
  program
    .command("claim-link")
    .description("print a link that moves this hotkey account (balance, memories, endpoints, keys) into the Ditto account that opens it")
    .addOption(outputOption())
    .action((o) => cmdClaimLink(o));

  const terms = program
    .command("terms")
    .description("show Ditto's Terms of Service and AI processing notice, and whether this account accepted them")
    .addOption(outputOption())
    .action((o) => cmdTerms(o));
  addExamples(
    terms
      .command("accept")
      .description("accept the current terms for this account (type I agree, or --accept-terms)")
      .option("--accept-terms", "accept without the prompt (recorded as a command-line flag acceptance)")
      .action((o) => cmdTermsAccept(o)),
    `  heyditto terms accept
  heyditto terms accept --accept-terms     # scripts and agents; recorded as such

Exit status: 0 accepted, 2 not accepted.`,
  );
}
