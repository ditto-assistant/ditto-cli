/**
 * Self-terminating detached background worker for headless `heyditto login`.
 *
 * Receives the device-code polling payload over stdin (so the secret
 * `deviceCode` never appears in process argv, env, or disk), polls
 * `/api/v2/mcp/device-token` until approved, denied, or expired, saves the
 * minted API key into the captured config path, and exits.
 */
import { type DeviceLoginWorkerPayload, pollDeviceLogin } from "./device-login.js";
import { saveLogin } from "./store.js";

const STDIN_TIMEOUT_MS = 5000;
const MAX_EXPIRES_IN_SECONDS = 3600;

async function readPayload(): Promise<DeviceLoginWorkerPayload | undefined> {
  return new Promise((resolve) => {
    let raw = "";
    let settled = false;
    const finish = (value: DeviceLoginWorkerPayload | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(undefined), STDIN_TIMEOUT_MS);
    process.stdin.setEncoding("utf-8");
    process.stdin.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 65_536) finish(undefined);
    });
    process.stdin.on("end", () => {
      try {
        const parsed = JSON.parse(raw) as Partial<DeviceLoginWorkerPayload>;
        if (typeof parsed.deviceCode !== "string" || !parsed.deviceCode.trim()) {
          finish(undefined);
          return;
        }
        if (typeof parsed.authPath !== "string" || !parsed.authPath.trim()) {
          finish(undefined);
          return;
        }
        const expiresIn = Math.min(
          MAX_EXPIRES_IN_SECONDS,
          Math.max(30, Number(parsed.expiresIn) || 600),
        );
        const interval = Math.min(60, Math.max(1, Number(parsed.interval) || 5));
        finish({
          deviceCode: parsed.deviceCode.trim(),
          expiresIn,
          interval,
          authPath: parsed.authPath.trim(),
        });
      } catch {
        finish(undefined);
      }
    });
    process.stdin.on("error", () => finish(undefined));
    process.stdin.resume();
  });
}

async function run(): Promise<void> {
  const payload = await readPayload();
  if (!payload) {
    process.exit(1);
  }

  // Hard self-destruct backstop so the worker can never outlive the code window.
  const hardTimeout = setTimeout(() => {
    process.exit(0);
  }, (payload.expiresIn + 15) * 1000);
  hardTimeout.unref();

  try {
    const result = await pollDeviceLogin(
      {
        device_code: payload.deviceCode,
        expires_in: payload.expiresIn,
        interval: payload.interval,
      },
      { retryTransientErrors: true },
    );
    const defaultEndpoint = result.setDefault && result.endpoint ? result.endpoint.slug : undefined;
    await saveLogin(result.apiKey, {
      ...(defaultEndpoint ? { defaultEndpoint } : {}),
      filePath: payload.authPath,
    });
    process.exit(0);
  } catch {
    process.exit(0);
  }
}

void run();
