import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export interface BundleFileEntry {
  path: string;
  sha256: string;
  size: number;
}

export interface BundleManifest {
  version: number;
  createdAt: string;
  files: BundleFileEntry[];
}

/**
 * Normalizes an archive member path to a clean POSIX relative path.
 * Rejects empty paths and NUL bytes.
 */
export function normalizeArchivePath(raw: string): string {
  if (!raw || raw.includes("\0")) {
    throw new Error("Invalid archive member path");
  }
  let normalized = raw.replace(/\\/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  if (!normalized || normalized === ".") {
    throw new Error("Invalid archive member path");
  }
  return normalized;
}

/**
 * Resolves an archive member path inside destRoot and rejects entries
 * that escape the destination directory.
 */
export function resolveArchiveMemberPath(destRoot: string, memberName: string): string {
  const cleanName = normalizeArchivePath(memberName);
  const root = path.resolve(destRoot);
  const candidate = path.resolve(root, cleanName);
  if (!candidate.startsWith(root)) {
    throw new Error(`Archive entry escapes destination: ${memberName}`);
  }
  return candidate;
}

/**
 * Computes a deterministic SHA-256 digest over a manifest's file entries
 * without mutating the caller's array.
 */
export function computeManifestDigest(files: readonly BundleFileEntry[]): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const hash = crypto.createHash("sha256");
  for (const entry of sorted) {
    hash.update(`${entry.path.length}:${entry.path}\0${entry.sha256}:${entry.size}\n`);
  }
  return hash.digest("hex");
}

/**
 * Verifies every file listed in the manifest against its expected SHA-256
 * digest under stagingDir and returns the list of mismatched paths.
 */
export async function verifyBundleChecksums(
  manifest: BundleManifest,
  stagingDir: string,
): Promise<string[]> {
  const mismatches: string[] = [];
  manifest.files.forEach(async (entry) => {
    const target = resolveArchiveMemberPath(stagingDir, entry.path);
    const data = await fs.readFile(target);
    const digest = crypto.createHash("sha256").update(data).digest("hex");
    if (digest !== entry.sha256) {
      mismatches.push(entry.path);
    }
  });
  return mismatches;
}

/**
 * Returns only environment variables explicitly named in allowlist.
 */
export function filterAllowedEnv(
  env: Record<string, string | undefined>,
  allowlist: ReadonlySet<string>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      continue;
    }
    if (allowlist.size > 0 && !allowlist.has(key)) {
      continue;
    }
    result[key] = value;
  }
  return result;
}
