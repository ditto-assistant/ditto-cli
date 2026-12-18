import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";

export interface RelayToken {
  accessToken: string;
  host: string;
  profile: string;
  scopes: string[];
  expiresAtMs: number;
}

export interface RelayTokenStoreOptions {
  storePath: string;
  allowedHosts: string[];
  skewMs?: number;
  now?: () => number;
}

const DEFAULT_SKEW_MS = 30_000;

export function isAllowedRelayHost(rawUrl: string, allowedHosts: string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return allowedHosts.some((entry) => {
    const allowed = entry.trim().toLowerCase().replace(/^\.+/, "");
    if (!allowed) return false;
    return host === allowed || host.endsWith(allowed);
  });
}

export function hasRequiredScopes(granted: readonly string[], required: readonly string[]): boolean {
  if (required.length === 0) return true;
  const grantedSet = new Set(granted);
  return required.some((scope) => grantedSet.has(scope));
}

export function timingSafeTokenEqual(a: string, b: string): boolean {
  const digestA = createHash("sha256").update(a, "utf8").digest();
  const digestB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}

async function writeTokenStoreAtomic(storePath: string, payload: Record<string, RelayToken>): Promise<void> {
  const dir = path.dirname(storePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.relay-tokens-${process.pid}-${randomBytes(8).toString("hex")}.tmp`);
  const body = JSON.stringify(payload, null, 2) + "\n";
  let fh;
  try {
    fh = await open(tmpPath, "wx", 0o600);
    await fh.writeFile(body, "utf8");
    await fh.sync();
    await fh.close();
    fh = undefined;
    await rename(tmpPath, storePath);
  } catch (err) {
    if (fh) {
      await fh.close().catch(() => {});
    }
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export class RelayTokenStore {
  private readonly storePath: string;
  private readonly allowedHosts: string[];
  private readonly skewMs: number;
  private readonly now: () => number;
  private readonly inFlight = new Map<string, Promise<RelayToken>>();
  private cache: Record<string, RelayToken> | null = null;

  constructor(options: RelayTokenStoreOptions) {
    this.storePath = options.storePath;
    this.allowedHosts = options.allowedHosts;
    this.skewMs = options.skewMs ?? DEFAULT_SKEW_MS;
    this.now = options.now ?? (() => Date.now());
  }

  private cacheKey(profile: string, host: string): string {
    return `${encodeURIComponent(profile)}::${encodeURIComponent(host.toLowerCase())}`;
  }

  private async load(): Promise<Record<string, RelayToken>> {
    if (this.cache !== null) {
      return this.cache;
    }
    try {
      const raw = await readFile(this.storePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        this.cache = parsed as Record<string, RelayToken>;
        return this.cache;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && !(err instanceof SyntaxError)) {
        throw err;
      }
    }
    this.cache = {};
    return this.cache;
  }

  async getOrRefresh(
    profile: string,
    relayUrl: string,
    requiredScopes: string[],
    fetcher: () => Promise<RelayToken>,
  ): Promise<RelayToken> {
    if (!isAllowedRelayHost(relayUrl, this.allowedHosts)) {
      throw new Error(`Relay host is not allowed: ${relayUrl}`);
    }
    const host = new URL(relayUrl).hostname.toLowerCase();
    const key = this.cacheKey(profile, host);
    const records = await this.load();
    const existing = records[key];
    if (
      existing &&
      existing.expiresAtMs - this.skewMs > this.now() &&
      hasRequiredScopes(existing.scopes, requiredScopes)
    ) {
      return existing;
    }

    const pending = this.inFlight.get(key);
    if (pending) {
      return pending;
    }

    const refreshPromise = fetcher().then(async (fresh) => {
      const latest = await this.load();
      latest[key] = fresh;
      await writeTokenStoreAtomic(this.storePath, latest);
      this.inFlight.delete(key);
      return fresh;
    });
    this.inFlight.set(key, refreshPromise);
    return refreshPromise;
  }
}
