/**
 * Teleport data model. A capsule is one teleportable root (a repo or a folder
 * of repos) plus the coding-harness session that was working in it. Every
 * push appends an immutable generation; only content-addressed chunks
 * (≤ 24 MiB) ever reach object storage, and the manifest is itself a chunk.
 *
 * The manifest shape mirrors the backend's Go structs in
 * pkg/services/teleport/manifest.go field for field (json tags). A copy of
 * those structs lives in test/fixtures/manifest.go and a contract test fails
 * when the two drift, so change both together.
 */

import os from "node:os";

/** Chunk size: below the storage providers' 25 MB single-object cap. */
export const CHUNK_BYTES = 24 * 1024 * 1024;
/** `v` in the manifest; the backend validates it equals 1. */
export const MANIFEST_VERSION = 1;

export type RootKind = "repo" | "folder";
export type HarnessKind = "claude-code" | "codex" | "grok" | "pi" | "none";
/** Tar compression used for worktree and harness captures; detected from the bytes on restore. */
export type Compression = "zstd" | "gzip";

export interface ChunkRef {
  sha256: string;
  size: number;
}

export interface RepoPack {
  kind: "full" | "thin";
  chunks: ChunkRef[];
  /** Generation whose head the thin bundle assumes present; omitted for full bundles. */
  basisGeneration?: number;
}

export interface RepoRemote {
  name: string;
  url: string;
}

export interface RepoHead {
  sha: string;
  /** Current branch; omitted when detached. */
  branch?: string;
  /** Upstream ref such as origin/main; omitted when not configured. */
  upstream?: string;
}

export interface RepoWorktree {
  chunks: ChunkRef[];
  entries: number;
  bytes: number;
}

export interface RepoManifest {
  head: RepoHead;
  relPath: string;
  remotes: RepoRemote[];
  /** Local branch names carried by the bundle. */
  branches?: string[];
  tags?: string[];
  /** Branch name → "<remote>/<branch>" for branches tracking one of `remotes`; omitted when empty. */
  branchUpstreams?: Record<string, string>;
  /** "<remote>/<branch>" → the remote-tracking ref's 40-hex sha at push time, for every upstream above. */
  upstreamTips?: Record<string, string>;
  stashes?: string[];
  packs: RepoPack[];
  ignoredIncludes?: string[];
  /** Effective exclude rules the capture applied (built-in + per-project catalog + .ditto), ≤256. */
  excludes?: string[];
  /** Detector names (catalog ids) that matched the repo and its nested projects, ≤256. */
  projectTypes?: string[];
  /** Identity of the `.ditto/` configuration in effect, when one was loaded. */
  dittoConfig?: RepoDittoConfig;
  /** Modified + untracked files; empty chunks when the tree was clean. */
  worktree: RepoWorktree;
}

/** Mirrors backend RepoDittoConfig: schema version, sha256 of the effective document, source files. */
export interface RepoDittoConfig {
  digest: string;
  sources?: string[];
  version: number;
}

export interface HarnessState {
  kind: HarnessKind;
  sessionId?: string;
  /** Absolute working directory the harness session was recorded under. */
  cwd?: string;
  chunks: ChunkRef[];
}

export interface Manifest {
  v: number;
  capsuleId: string;
  generation: number;
  /** generation - 1; 0 for the first generation. */
  parentGeneration: number;
  createdAt: string;
  machine: Record<string, unknown>;
  root: { kind: RootKind; name: string };
  repos: RepoManifest[];
  excludes?: string[];
  harness: HarnessState;
  totals: { chunks: number; bytes: number; dedupedBytes?: number };
}

/**
 * Paths that never travel in a capsule: secrets and dependency/tool caches.
 * Build outputs (`target/`, `dist/`, `build/`) are NOT here on purpose: a
 * directory's name is no proof its contents are regenerable, so those come from
 * the per-project catalog (see catalog.ts) scoped to the project that owns them.
 * Git-ignored build output is skipped by capture regardless.
 */
export const DEFAULT_EXCLUDES: readonly string[] = [
  ".env",
  ".env.*",
  // macOS metadata: AppleDouble sidecars and Finder state would otherwise land
  // as untracked files on a Linux restore.
  "._*",
  ".DS_Store",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "id_rsa*",
  "id_ed25519*",
  ".npmrc",
  ".netrc",
  "node_modules/",
  ".venv/",
  "venv/",
  "__pycache__/",
  ".next/",
  ".turbo/",
  ".cache/",
  ".gobuildtmp/",
  ".worktrees/",
];

/** Claude Code keys its project dir on the absolute cwd with `/` and `:` replaced by `-`. */
/**
 * Claude Code's project directory name for a working directory: every character
 * outside [A-Za-z0-9] becomes "-" (underscores, dots, spaces and non-ASCII
 * included; runs of dashes are kept). Verified empirically against Claude Code
 * 2.1.x: `/private/tmp/tp slug_test.v1-é` → `-private-tmp-tp-slug-test-v1--`.
 * Callers pass the canonical (realpath) directory, which is what Claude hashes.
 */
export function cwdSlug(cwd: string): string {
  return Array.from(cwd, (ch) => (/[A-Za-z0-9]/.test(ch) ? ch : "-")).join("");
}

export function machineInfo(cliVersion: string): Manifest["machine"] {
  return { hostname: os.hostname(), os: process.platform, arch: process.arch, cliVersion };
}

/**
 * True when a repo-relative path matches one of the exclude globs. A trailing
 * "/" marks a directory pattern; when the pattern also contains "/" it is
 * anchored to that repo-relative path (e.g. "apps/web/node_modules/" excludes
 * only that directory), otherwise the directory name matches at any depth.
 */
export function isExcluded(relPath: string, excludes: readonly string[] = DEFAULT_EXCLUDES): boolean {
  const segments = relPath.split("/");
  const base = segments[segments.length - 1];
  for (const pattern of excludes) {
    if (pattern.endsWith("/")) {
      const dir = pattern.slice(0, -1);
      if (dir.includes("/")) {
        const parts = dir.split("/");
        if (segments.length > parts.length && parts.every((p, i) => p === segments[i])) return true;
        continue;
      }
      if (segments.slice(0, -1).includes(dir)) return true;
      continue;
    }
    if (globMatch(pattern, base)) return true;
  }
  return false;
}

/** Minimal glob: `*` matches within a name; `?` one char. Case-sensitive. */
export function globMatch(pattern: string, name: string): boolean {
  const re = new RegExp(
    `^${pattern
      .split("")
      .map((ch) => (ch === "*" ? ".*" : ch === "?" ? "." : ch.replace(/[.+^${}()|[\]\\]/g, "\\$&")))
      .join("")}$`,
  );
  return re.test(name);
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}
