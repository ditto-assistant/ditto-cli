import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { authFilePath } from "./config.js";
import { type EndpointProfile, profileView, setProfileEndpointPatch } from "./profile-state.js";

/**
 * A Bittensor hotkey saved by `heyditto login --hotkey`. Only a reference to
 * where the key lives is kept (a btcli wallet/hotkey name, a hotkey file path,
 * or the name of the environment variable that holds it), plus the address it
 * resolved to at login. Secret material is never written here.
 */
export interface StoredHotkey {
  source: "wallet" | "file" | "env";
  /** SS58 the reference resolved to at login; a later load must match it. */
  address: string;
  scheme: "sr25519" | "ed25519";
  wallet?: string;
  hotkey?: string;
  walletPath?: string;
  hotkeyFile?: string;
  /** For source "env": DITTO_HOTKEY_MNEMONIC or DITTO_HOTKEY_SEED. */
  envVar?: string;
  /** Services document URL given at login (default: discovery's default). */
  servicesUrl?: string;
  /** --allow-untrusted-origin given at login, for this servicesUrl only. */
  allowUntrustedOrigin?: boolean;
  /** Publisher hotkey given at login with --receiver. */
  receiver?: string;
  createdAt?: string;
}

export interface StoredAuth {
  apiKey?: string;
  /** Hotkey credential; exclusive with apiKey (each login replaces the other). */
  hotkey?: StoredHotkey;
  agentMode?: boolean;
  agentAccountID?: string;
  agentUserID?: string;
  agentCaller?: string;
  claimURL?: string;
  createdAt?: string;
  /**
   * Endpoint slug or id used by `heyditto claude` / `heyditto codex` when
   * --endpoint is omitted. With named profiles this mirrors the active
   * profile's endpoint, so older CLI versions keep launching the same thing.
   */
  defaultEndpoint?: string;
  /** Named endpoint profiles (`heyditto profile`); never holds credentials. */
  profiles?: Record<string, EndpointProfile>;
  /** Name of the profile used when neither --profile nor DITTO_PROFILE is set. */
  activeProfile?: string;
  /**
   * Organization slug used when `--org` is omitted, set by `heyditto orgs use`.
   *
   * Deliberately the slug rather than the id: it is what a person recognises in
   * `heyditto orgs`, and it is what they will type. The id is resolved from it
   * on every command, so a renamed organization fails loudly instead of quietly
   * acting on the wrong one.
   */
  defaultCompany?: string;
  /** Explicit MCP session (`heyditto session new`) sent as X-Ditto-Session-Id on every request. */
  activeSession?: { id: string; name?: string; createdAt?: string };
  /** Remote Control identity the backend assigned this machine (from the host bridge `welcome`). */
  hostId?: string;
  /**
   * What `heyditto codex-app` last wrote into ~/.codex (config.toml wiring,
   * the auth.json key) so `--unset` can restore the previous state and the
   * previous run's key can be revoked. The plaintext key is kept: --unset
   * uses it to recognize codex-app's own auth.json before deleting it.
   */
  codexApp?: {
    endpointId: string;
    endpointSlug: string;
    keyId: string;
    keyHint: string;
    key?: string;
    baseUrl: string;
    forcedLogin?: "api";
    model?: string;
    previousBaseUrl?: string | null;
    previousForcedLogin?: string | null;
    previousModel?: string | null;
    wiredAt: string;
  };
}

export async function readStoredAuth(filePath = authFilePath()): Promise<StoredAuth | undefined> {
  try {
    const raw = await readFile(filePath, "utf-8");
    const parsed = JSON.parse(raw) as StoredAuth;
    return parsed;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

export async function readStoredKey(): Promise<string | undefined> {
  const parsed = await readStoredAuth();
  const key = parsed?.apiKey?.trim();
  return key && key.length > 0 ? key : undefined;
}

async function writeConfigFileAtomically(filePath: string, payload: StoredAuth): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  await chmod(tmpPath, 0o600);
  try {
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function writeStoredAuth(auth: StoredAuth, filePath = authFilePath()): Promise<void> {
  const cleaned = auth.apiKey?.trim();
  if (!cleaned) throw new Error("refusing to store empty api key");
  await writeConfigFileAtomically(filePath, { ...auth, apiKey: cleaned });
}

/** Merge fields into the stored auth file without dropping the saved key or agent fields. */
export async function updateStoredAuth(partial: Partial<StoredAuth>, filePath = authFilePath()): Promise<StoredAuth> {
  const current = (await readStoredAuth(filePath)) ?? {};
  const merged: StoredAuth = { ...current, ...partial };
  for (const [k, v] of Object.entries(partial)) {
    if (v === undefined) delete (merged as Record<string, unknown>)[k];
  }
  await writeConfigFileAtomically(filePath, merged);
  return merged;
}

export async function writeStoredKey(key: string): Promise<void> {
  const cleaned = key.trim();
  if (!cleaned) throw new Error("refusing to store empty api key");
  await writeStoredAuth({ apiKey: cleaned });
}

/**
 * Saves a human login. Merges into the existing file so the default endpoint
 * and the explicit MCP session survive a re-login, while any agent-account
 * fields from a previous `heyditto init` are cleared (the key now belongs to a
 * person, not a claimable agent).
 */
export async function saveLogin(key: string, extra: { defaultEndpoint?: string; filePath?: string } = {}): Promise<StoredAuth> {
  const cleaned = key.trim();
  if (!cleaned) throw new Error("refusing to store empty api key");
  const filePath = extra.filePath ?? authFilePath();
  const partial: Partial<StoredAuth> = {
    apiKey: cleaned,
    hotkey: undefined,
    agentMode: undefined,
    agentAccountID: undefined,
    agentUserID: undefined,
    agentCaller: undefined,
    claimURL: undefined,
    createdAt: new Date().toISOString(),
  };
  if (extra.defaultEndpoint) {
    // Saved into the active profile (and its `defaultEndpoint` mirror), so a
    // re-login cannot silently desynchronize the two.
    const current = await readStoredAuth(filePath);
    Object.assign(partial, setProfileEndpointPatch(current, profileView(current).active, extra.defaultEndpoint));
  }
  return updateStoredAuth(partial, filePath);
}

/**
 * Saves a hotkey login (`heyditto login --hotkey`). The hotkey becomes the
 * credential: a saved API key and agent-account fields are dropped, as a
 * key login drops a saved hotkey. Profiles and the default endpoint are kept.
 */
export async function saveHotkeyLogin(hotkey: StoredHotkey): Promise<StoredAuth> {
  return updateStoredAuth({
    hotkey: { ...hotkey, createdAt: new Date().toISOString() },
    apiKey: undefined,
    agentMode: undefined,
    agentAccountID: undefined,
    agentUserID: undefined,
    agentCaller: undefined,
    claimURL: undefined,
  });
}

/**
 * The backend only stores a hash of an agent's claim token, so activation links
 * it returns for agent-created endpoints carry no `t=`. The CLI holds the
 * plaintext claim URL from `heyditto init`; copy its token onto the backend URL
 * so the agent hands its user one working link.
 */
export function mergeActivationURL(activationURL: string, storedClaimURL: string | undefined): string {
  if (!storedClaimURL) return activationURL;
  let target: URL;
  let claim: URL;
  try {
    target = new URL(activationURL);
    claim = new URL(storedClaimURL);
  } catch {
    return activationURL;
  }
  const token = claim.searchParams.get("t");
  if (!token || target.searchParams.has("t")) return activationURL;
  target.searchParams.set("t", token);
  return target.toString();
}

export async function clearStoredKey(): Promise<boolean> {
  try {
    await rm(authFilePath());
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}
