import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  type CLIPermission,
  type DeviceCode,
  type DeviceIntent,
  type SelectedEndpoint,
  pollDeviceToken,
  requestDeviceCode,
} from "./api.js";
import { authFilePath, configDir } from "./config.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const MAX_HEADLESS_EXPIRES_IN_SECONDS = 3600;
export const MAX_HEADLESS_INTERVAL_SECONDS = 60;

export function normalizeHeadlessExpiresIn(expiresIn: number | undefined): number {
  return Math.min(MAX_HEADLESS_EXPIRES_IN_SECONDS, Math.max(30, Number(expiresIn) || 600));
}

export function normalizeHeadlessInterval(interval: number | undefined): number {
  return Math.min(MAX_HEADLESS_INTERVAL_SECONDS, Math.max(1, Number(interval) || 5));
}

export interface DeviceLoginHooks {
  /** Why the browser is being opened; the web page specializes its copy on it. */
  intent: DeviceIntent;
  /** Permissions to ask for on the consent screen (e.g. files:trash). */
  permissions?: CLIPermission[];
  /**
   * Endpoint the command already names (`--endpoint`). The page then shows
   * only that endpoint instead of a picker whose choice would be ignored.
   */
  endpoint?: string;
  /** Called with the code and the URL the user must visit. */
  onCode: (userCode: string, url: string) => void;
  /** Called once per poll while waiting. */
  onWaiting?: () => void;
}

export interface DeviceLoginResult {
  apiKey: string;
  /** Endpoint the user picked in the browser, when the intent asked for one. */
  endpoint?: SelectedEndpoint;
  /** The browser asked the CLI to remember `endpoint` as its default. */
  setDefault?: boolean;
}

export interface PollDeviceOptions {
  /** Called once per pending poll. */
  onWaiting?: () => void;
  /** Keep polling past transient network/5xx errors until deadline. */
  retryTransientErrors?: boolean;
}

export interface HeadlessDeviceLoginOptions {
  intent: DeviceIntent;
  permissions?: CLIPermission[];
  endpoint?: string;
}

export interface HeadlessDeviceLoginResult {
  status: "pending";
  url: string;
  userCode: string;
  expiresIn: number;
  pid?: number;
  configPath: string;
}

export interface DeviceLoginWorkerPayload {
  deviceCode: string;
  expiresIn: number;
  interval: number;
  authPath: string;
}

/**
 * Builds the URL to open: the backend's complete URI, else the bare page plus
 * the code, with the requested endpoint appended when there is one.
 */
export function verificationLink(
  code: { verification_url: string; verification_uri_complete?: string; user_code: string },
  endpoint?: string,
): string {
  const link = code.verification_uri_complete || withParam(code.verification_url, "code", code.user_code);
  const wanted = endpoint?.trim();
  return wanted ? withParam(link, "endpoint", wanted) : link;
}

function withParam(url: string, name: string, value: string): string {
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}${name}=${encodeURIComponent(value)}`;
}

/**
 * Polls `/api/v2/mcp/device-token` for a previously requested device code
 * until approval, denial, or expiry. Shared between foreground `deviceLogin`
 * and the detached headless login worker.
 */
export async function pollDeviceLogin(
  code: Pick<DeviceCode, "device_code" | "expires_in" | "interval">,
  options: PollDeviceOptions = {},
): Promise<DeviceLoginResult> {
  const deadline = Date.now() + Math.max(30, code.expires_in || 600) * 1000;
  let interval = Math.max(1, code.interval || 5) * 1000;
  let wait = Math.min(1000, interval);
  while (Date.now() < deadline) {
    await sleep(wait);
    wait = interval;
    let result;
    try {
      result = await pollDeviceToken(code.device_code);
    } catch (err) {
      const status =
        err instanceof Error && "status" in err && typeof err.status === "number"
          ? err.status
          : undefined;
      const transient = status === undefined || status >= 500 || status === 429;
      if (options.retryTransientErrors && transient) {
        options.onWaiting?.();
        continue;
      }
      throw err;
    }
    switch (result.status) {
      case "ok":
        return { apiKey: result.accessToken, endpoint: result.endpoint, setDefault: result.setDefault };
      case "pending":
        options.onWaiting?.();
        break;
      case "slow_down":
        interval += 5000;
        wait = interval;
        break;
      case "denied":
        throw new Error("login was denied in the browser");
      case "expired":
        throw new Error("the login code expired before it was approved; run `heyditto login` again");
    }
  }
  throw new Error("timed out waiting for browser approval; run `heyditto login` again");
}

/**
 * Runs the browser device-login flow and resolves to the minted API key plus
 * whatever the browser chose for the CLI. Polls once quickly, then at the
 * server's interval (backing off on slow_down) until approval, denial, or expiry.
 */
export async function deviceLogin(hooks: DeviceLoginHooks): Promise<DeviceLoginResult> {
  const code = await requestDeviceCode({ intent: hooks.intent, permissions: hooks.permissions });
  hooks.onCode(code.user_code, verificationLink(code, hooks.endpoint));
  return pollDeviceLogin(code, { onWaiting: hooks.onWaiting });
}

export interface WorkerStdinTarget {
  once(event: "error", listener: (err: Error) => void): unknown;
  off(event: "error", listener: (err: Error) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  end(data: string, encoding: BufferEncoding, cb: () => void): unknown;
}

export interface WorkerChildTarget {
  once(event: "error", listener: (err: Error) => void): unknown;
  off(event: "error", listener: (err: Error) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  stdin: WorkerStdinTarget | null;
}

/**
 * Hands the JSON payload to the spawned worker over stdin while keeping safe
 * late-error listeners attached so a spawn error followed by stdin EPIPE (or
 * vice versa) never turns into an uncaught error event in the parent CLI.
 */
export function writePayloadToWorker(
  child: WorkerChildTarget,
  payload: DeviceLoginWorkerPayload,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (!child.stdin) {
      reject(new Error("failed to start background login watcher: worker stdin unavailable"));
      return;
    }
    let settled = false;
    const ignoreLateError = () => {};
    const cleanup = () => {
      child.off("error", onError);
      child.stdin?.off("error", onError);
      child.on("error", ignoreLateError);
      child.stdin?.on("error", ignoreLateError);
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`failed to start background login watcher: ${err.message}`));
    };
    child.once("error", onError);
    child.stdin.once("error", onError);
    child.stdin.end(`${JSON.stringify(payload)}\n`, "utf-8", () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    });
  });
}

/**
 * Starts a headless browser device-login flow: requests the device code in the
 * foreground, hands the polling secret via stdin to a detached self-terminating
 * background worker that saves the minted key on approval (or exits on
 * denial/expiry), and immediately returns the tappable URL and user code.
 */
export async function startHeadlessDeviceLogin(
  options: HeadlessDeviceLoginOptions,
): Promise<HeadlessDeviceLoginResult> {
  const code = await requestDeviceCode({ intent: options.intent, permissions: options.permissions });
  const url = verificationLink(code, options.endpoint);
  const expiresIn = normalizeHeadlessExpiresIn(code.expires_in);
  const interval = normalizeHeadlessInterval(code.interval);
  const configPath = authFilePath();
  const workerPath = fileURLToPath(new URL("./device-login-worker.js", import.meta.url));
  const payload: DeviceLoginWorkerPayload = {
    deviceCode: code.device_code,
    expiresIn,
    interval,
    authPath: configPath,
  };

  const child = spawn(process.execPath, [workerPath], {
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
    env: {
      ...process.env,
      DITTO_CLI_AUTO_UPDATE: "0",
      DITTO_CONFIG_DIR: configDir(),
    },
  });

  await writePayloadToWorker(child, payload);

  child.unref();

  return {
    status: "pending",
    url,
    userCode: code.user_code,
    expiresIn,
    pid: child.pid,
    configPath,
  };
}
