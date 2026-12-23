/**
 * Which credential a unified command (`search`, `fetch`, `chat`, `terms`,
 * `login-link`, ...) runs with: a Ditto API key or a hotkey saved by
 * `heyditto login --hotkey`.
 *
 * Precedence: DITTO_API_KEY (an explicit override, as everywhere else in the
 * CLI), then the saved login. A saved login is one or the other, never both.
 *
 * Crypto modules load lazily, so API-key commands never pay for them.
 */
import { readStoredAuth, type StoredHotkey } from "../store.js";
import type { HotkeyOptions, LoadedHotkey } from "./hotkey.js";
import type { SignedClient } from "./client.js";

export type Credential =
  | { kind: "apikey"; key: string; source: "env" | "config" }
  | { kind: "hotkey"; stored: StoredHotkey }
  | { kind: "none" };

export async function resolveCredential(env: NodeJS.ProcessEnv = process.env): Promise<Credential> {
  const envKey = env.DITTO_API_KEY?.trim();
  if (envKey) return { kind: "apikey", key: envKey, source: "env" };
  const stored = await readStoredAuth();
  if (stored?.hotkey?.address) return { kind: "hotkey", stored: stored.hotkey };
  const key = stored?.apiKey?.trim();
  if (key) return { kind: "apikey", key, source: "config" };
  return { kind: "none" };
}

/** The hotkey loader options a saved hotkey login resolves through. */
export function storedHotkeyOptions(h: StoredHotkey, env: NodeJS.ProcessEnv = process.env): HotkeyOptions {
  switch (h.source) {
    case "wallet":
      return { wallet: h.wallet, hotkey: h.hotkey, walletPath: h.walletPath };
    case "file":
      return { hotkeyFile: h.hotkeyFile };
    case "env": {
      const name = h.envVar === "DITTO_HOTKEY_SEED" ? "DITTO_HOTKEY_SEED" : "DITTO_HOTKEY_MNEMONIC";
      if (!env[name]?.trim()) {
        throw new Error(`you logged in with the hotkey in ${name}, which is not set now. Set it again, or run \`heyditto login --hotkey <wallet>/<hotkey>\``);
      }
      return { crypto: h.scheme };
    }
    default:
      throw new Error("the saved hotkey login is from a newer CLI; run `heyditto login --hotkey` again");
  }
}

/** Loads the saved hotkey and checks it is still the one the login saw. */
export async function loadStoredHotkey(h: StoredHotkey, needSigner = true, env: NodeJS.ProcessEnv = process.env): Promise<LoadedHotkey> {
  const { loadHotkey, normalizeAddress } = await import("./hotkey.js");
  // loadHotkey prefers DITTO_HOTKEY_MNEMONIC over DITTO_HOTKEY_SEED; an env
  // login reads only the variable it recorded.
  const loaderEnv = h.source !== "env" ? env
    : h.envVar === "DITTO_HOTKEY_SEED" ? { ...env, DITTO_HOTKEY_MNEMONIC: undefined } : { ...env, DITTO_HOTKEY_SEED: undefined };
  const key = await loadHotkey(storedHotkeyOptions(h, env), needSigner, loaderEnv);
  if (normalizeAddress(key.address) !== normalizeAddress(h.address)) {
    throw new Error(`the saved hotkey reference (${key.source}) now resolves to ${key.address}, not ${h.address} that you logged in with. Run \`heyditto login --hotkey\` again to switch hotkeys`);
  }
  return key;
}

/** A signing client for the saved hotkey login (discovers the Router first). */
export async function storedHotkeyClient(h: StoredHotkey, env: NodeJS.ProcessEnv = process.env): Promise<SignedClient> {
  const key = await loadStoredHotkey(h, true, env);
  const { discover } = await import("./client.js");
  const discovery = await discover({ servicesUrl: h.servicesUrl, receiver: h.receiver, allowUntrustedOrigin: Boolean(h.servicesUrl && h.allowUntrustedOrigin) }, env);
  return { discovery, signer: key.signer!, hotkeyName: key.btcliName?.hotkey ?? h.hotkey ?? h.address };
}

/** The message a command that needs a Ditto API key prints for a hotkey login. */
export function apiKeyOnlyMessage(what: string): string {
  return `${what} needs a Ditto API key login; you are logged in with a Bittensor hotkey. ` +
    "Hotkey logins can use `heyditto search`, `fetch`, `chat`, `claude`, `codex`, `terms`, `login-link`, `claim-link` and `login --approve`. " +
    "Run `heyditto login` to sign in with a Ditto account instead.";
}
