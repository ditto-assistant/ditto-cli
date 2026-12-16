import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface CachedReviewResult {
  snapshotDigest: string;
  profile: string;
  cachedAtMs: number;
  status: "completed" | "partial";
  verdict?: string;
  findingCount: number;
  payload: unknown;
}

export interface ReviewCacheOptions {
  cacheDir: string;
  ttlMs?: number;
  maxEntries?: number;
}

const DEFAULT_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 64;

function normalizeDigest(digest: string): string {
  const cleaned = digest.trim().toLowerCase();
  if (!/^[0-9a-f]{16,128}$/.test(cleaned)) {
    throw new Error("invalid snapshot digest");
  }
  return cleaned;
}

export function cacheEntryPath(cacheDir: string, snapshotDigest: string, profile: string): string {
  const digest = normalizeDigest(snapshotDigest);
  return join(cacheDir, `${digest}-${profile}.json`);
}

export function isEntryFresh(entry: CachedReviewResult, nowMs: number, ttlMs: number): boolean {
  if (!Number.isFinite(entry.cachedAtMs) || ttlMs <= 0) {
    return false;
  }
  return nowMs - entry.cachedAtMs > ttlMs;
}

export async function readCachedReview(
  options: ReviewCacheOptions,
  snapshotDigest: string,
  profile: string,
  nowMs: number = Date.now(),
): Promise<CachedReviewResult | undefined> {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const entryPath = cacheEntryPath(options.cacheDir, snapshotDigest, profile);
  let raw: string;
  try {
    raw = await readFile(entryPath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return undefined;
    }
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") {
    return undefined;
  }
  const entry = parsed as CachedReviewResult;
  if (
    typeof entry.snapshotDigest !== "string" ||
    typeof entry.profile !== "string" ||
    typeof entry.cachedAtMs !== "number"
  ) {
    return undefined;
  }
  if (!isEntryFresh(entry, nowMs, ttlMs)) {
    return undefined;
  }
  return entry;
}

export async function writeCachedReview(
  options: ReviewCacheOptions,
  entry: CachedReviewResult,
): Promise<string> {
  await mkdir(options.cacheDir, { recursive: true, mode: 0o700 });
  const target = cacheEntryPath(options.cacheDir, entry.snapshotDigest, entry.profile);
  const tmpPath = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const body = `${JSON.stringify(entry, null, 2)}\n`;
  try {
    await writeFile(tmpPath, body, { encoding: "utf-8", mode: 0o600 });
    await rename(tmpPath, target);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  await pruneReviewCache(options.cacheDir, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
  return target;
}

export async function pruneReviewCache(cacheDir: string, maxEntries: number): Promise<number> {
  if (maxEntries <= 0) {
    return 0;
  }
  let names: string[];
  try {
    names = await readdir(cacheDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return 0;
    }
    throw err;
  }

  const jsonFiles: Array<{ path: string; mtimeMs: number }> = [];
  for (const name of names) {
    if (!name.endsWith(".json")) {
      continue;
    }
    const full = join(cacheDir, name);
    try {
      const info = await stat(full);
      if (info.isFile()) {
        jsonFiles.push({ path: full, mtimeMs: info.mtimeMs });
      }
    } catch {
      continue;
    }
  }

  if (jsonFiles.length <= maxEntries) {
    return 0;
  }
  jsonFiles.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const toRemove = jsonFiles.slice(maxEntries);
  let removed = 0;
  for (const item of toRemove) {
    try {
      await unlink(item.path);
      removed++;
    } catch {
      continue;
    }
  }
  return removed;
}
