import { spawn, spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface GitFileListing {
  files: string[];
  untrackedFiles: string[];
  nestedRepos: string[];
  totalBytes: number;
}

/**
 * Lists files to sync from a git work tree.
 *
 * Defaults to the git index (`git ls-files --cached`), matching Depot's patch
 * upload and avoiding stray untracked worktrees or ignored secrets (.env*,
 * node_modules). Nested git repositories are never included.
 */
export function listGitSyncFiles(dir: string, includeUntracked = false): GitFileListing {
  const absDir = path.resolve(dir);
  const top = spawnSync("git", ["-C", absDir, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
  if (top.status !== 0) {
    throw new Error(`refused: ${absDir} is not inside a git work tree`);
  }

  const maxBuffer = 256 * 1024 * 1024;
  const cached = spawnSync("git", ["-C", absDir, "ls-files", "-z", "--cached"], { maxBuffer });
  if (cached.status !== 0) {
    throw new Error(
      `git ls-files --cached failed: ${cached.stderr?.toString("utf8").trim() || cached.error?.message || "unknown error"}`,
    );
  }
  const others = spawnSync("git", ["-C", absDir, "ls-files", "-z", "--others", "--exclude-standard"], { maxBuffer });
  if (others.status !== 0) {
    throw new Error(
      `git ls-files --others failed: ${others.stderr?.toString("utf8").trim() || others.error?.message || "unknown error"}`,
    );
  }

  const cachedFiles = splitNullStrings(cached.stdout);
  const untrackedFiles: string[] = [];
  const nestedRepos: string[] = [];

  for (const rel of splitNullStrings(others.stdout)) {
    const full = path.join(absDir, rel);
    try {
      const st = lstatSync(full);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        nestedRepos.push(rel);
      } else {
        untrackedFiles.push(rel);
      }
    } catch {
      // File disappeared between ls-files and stat; skip cleanly.
    }
  }

  const combined = includeUntracked ? [...cachedFiles, ...untrackedFiles] : cachedFiles;
  const files: string[] = [];
  let totalBytes = 0;
  for (const rel of combined) {
    const full = path.join(absDir, rel);
    try {
      const st = lstatSync(full);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        // Git submodule / nested repository entry in index: skip cleanly.
        nestedRepos.push(rel);
        continue;
      }
      files.push(rel);
      totalBytes += st.size;
    } catch {
      // Deleted from working tree (staged deletion): skip.
    }
  }

  return { files, untrackedFiles, nestedRepos, totalBytes };
}

function splitNullStrings(buf: Buffer | null | undefined): string[] {
  if (!buf || buf.length === 0) return [];
  return buf
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry.length > 0);
}

let cachedTarFlags: string[] | undefined;

/**
 * Returns local `tar` flags that suppress macOS extended attributes
 * (`LIBARCHIVE.xattr.com.apple.provenance` / `com.apple.quarantine`) and
 * AppleDouble metadata members so Linux GNU tar extracts cleanly with zero
 * stderr spam.
 */
export function detectCleanTarFlags(): string[] {
  if (cachedTarFlags !== undefined) return cachedTarFlags;
  const help = spawnSync("tar", ["--help"], { encoding: "utf8" });
  const helpText = `${help.stdout ?? ""}\n${help.stderr ?? ""}`;
  const flags: string[] = [];
  for (const candidate of ["--no-xattrs", "--no-mac-metadata"]) {
    // GNU tar advertises --no-xattrs in --help (and rejects empty-archive probes),
    // while macOS bsdtar omits these flags from --help but accepts the probe.
    if (helpText.includes(candidate)) {
      flags.push(candidate);
      continue;
    }
    const probe = spawnSync("tar", [candidate, "-cf", os.devNull, "-T", os.devNull], {
      stdio: "ignore",
    });
    if (probe.status === 0) {
      flags.push(candidate);
    }
  }
  cachedTarFlags = flags;
  return flags;
}

/**
 * Packs the exact list of relative paths from `dir` into a clean gzipped tar
 * archive Buffer, suppressing macOS xattrs and AppleDouble files.
 */
export async function buildCleanTarGz(dir: string, files: readonly string[]): Promise<Buffer> {
  if (files.length === 0) {
    throw new Error("nothing to send; stage files with `git add` or pass --untracked");
  }
  const absDir = path.resolve(dir);
  const cleanFlags = detectCleanTarFlags();
  const args = [...cleanFlags, "-czf", "-", "--null", "--no-recursion", "-T", "-"];

  return await new Promise<Buffer>((resolve, reject) => {
    const child = spawn("tar", args, {
      cwd: absDir,
      env: { ...process.env, COPYFILE_DISABLE: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.on("error", (err) => reject(new Error(`failed to spawn tar: ${err.message}`)));
    child.on("close", (code) => {
      if (code !== 0) {
        const errText = Buffer.concat(errChunks).toString("utf8").trim();
        reject(new Error(`tar failed (exit ${code ?? -1})${errText ? `: ${errText}` : ""}`));
        return;
      }
      resolve(Buffer.concat(outChunks));
    });

    const input = Buffer.from(`${files.join("\0")}\0`, "utf8");
    child.stdin.on("error", () => {
      // Handled via close exit code.
    });
    child.stdin.end(input);
  });
}
