import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { access, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { binaryAvailable } from "./git.js";
import { type Compression, type HarnessKind, cwdSlug } from "./types.js";
import { extractWorktree } from "./worktree.js";

/** Where a harness stores the session's transcript, relative to $HOME. */
export interface HarnessLocation {
  kind: HarnessKind;
  sessionId: string;
  /** Files to capture, absolute paths. */
  files: string[];
  /** Absolute directory the session is keyed under (Claude project dir). */
  keyDir?: string;
}

function claudeHome(): string {
  return process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude");
}

function codexHome(): string {
  return process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
}

function grokHome(): string {
  return process.env.GROK_HOME?.trim() || path.join(os.homedir(), ".grok");
}

function piHome(): string {
  return process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
}

/**
 * The directory as Claude Code sees it: canonical (symlinks resolved, e.g.
 * macOS /tmp → /private/tmp) when it exists, else just absolute.
 */
export function canonicalCwd(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    return path.resolve(cwd);
  }
}

/** Locates Claude Code transcript files for a session recorded under `cwd`. */
export async function locateClaude(sessionId: string, cwd: string): Promise<HarnessLocation | null> {
  const projectDir = path.join(claudeHome(), "projects", cwdSlug(canonicalCwd(cwd)));
  const jsonl = path.join(projectDir, `${sessionId}.jsonl`);
  if (!(await exists(jsonl))) return null;
  const files = [jsonl];
  const subdir = path.join(projectDir, sessionId);
  if (await exists(subdir)) {
    for (const f of await walkFiles(subdir)) files.push(f);
  }
  return { kind: "claude-code", sessionId, files, keyDir: projectDir };
}

/** Locates a grok session directory (events/updates/chat history) by session id. */
export async function locateGrok(sessionId: string): Promise<HarnessLocation | null> {
  const sessions = path.join(grokHome(), "sessions");
  if (!(await exists(sessions))) return null;
  const matches: string[] = [];
  for (const f of await walkFiles(sessions)) {
    if (f.includes(`/${sessionId}/`) || f.includes(`/${sessionId}.`)) matches.push(f);
  }
  if (matches.length === 0) return null;
  return { kind: "grok", sessionId, files: matches };
}

/** Locates a Codex rollout transcript by thread id. */
export async function locateCodex(threadId: string): Promise<HarnessLocation | null> {
  const sessions = path.join(codexHome(), "sessions");
  if (!(await exists(sessions))) return null;
  const matches = (await walkFiles(sessions)).filter(
    (f) => f.endsWith(".jsonl") && path.basename(f).includes(threadId),
  );
  if (matches.length === 0) return null;
  return { kind: "codex", sessionId: threadId, files: matches };
}

function canonicalHome(): string {
  return canonicalCwd(os.homedir());
}

/** Locates a Pi (Ditto Code) session transcript under the workspace or $PI_CODING_AGENT_DIR. */
export async function locatePi(sessionId: string, cwd: string): Promise<HarnessLocation | null> {
  const candidates = [
    path.join(canonicalCwd(cwd), ".ditto-task", "pi-sessions"),
    path.join(canonicalCwd(piHome()), "sessions"),
  ];
  const matches: string[] = [];
  for (const dir of candidates) {
    if (!(await exists(dir))) continue;
    for (const f of await walkFiles(dir)) {
      if (path.basename(f).includes(sessionId) || f.split(path.sep).includes(sessionId) || f.split(/[\\/]/).includes(sessionId)) {
        matches.push(canonicalCwd(f));
      }
    }
  }
  if (matches.length === 0) return null;
  const home = canonicalHome();
  const outsideHome = matches.some((f) => {
    const relative = path.relative(home, f);
    return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  });
  if (outsideHome) {
    throw new Error(`Pi session ${sessionId} has transcript files outside $HOME and cannot be captured`);
  }
  return { kind: "pi", sessionId, files: matches };
}

export async function locateHarness(
  kind: HarnessKind,
  sessionId: string | undefined,
  cwd: string,
): Promise<HarnessLocation | null> {
  if (!sessionId) return null;
  if (kind === "claude-code") return locateClaude(sessionId, cwd);
  if (kind === "codex") return locateCodex(sessionId);
  if (kind === "grok") return locateGrok(sessionId);
  if (kind === "pi") return locatePi(sessionId, cwd);
  return null;
}

export function pickCompression(): Compression {
  return binaryAvailable("zstd") ? "zstd" : "gzip";
}

/** Tars a harness's transcript files (as $HOME-relative paths) into `outFile`. */
export async function captureHarness(
  loc: HarnessLocation,
  outFile: string,
  compression: Compression = pickCompression(),
): Promise<{ file: string; compression: Compression } | null> {
  const home = canonicalHome();
  const rel = loc.files
    .map((f) => path.relative(home, canonicalCwd(f)))
    .filter((r) => r !== "" && r !== ".." && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r));
  if (rel.length === 0) return null;
  await mkdir(path.dirname(outFile), { recursive: true });
  const flag = compression === "zstd" ? "--zstd" : "--gzip";
  const res = spawnSync("tar", ["-c", flag, "-f", outFile, "-C", home, "--null", "-T", "-"], {
    input: `${rel.join("\0")}\0`,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) throw new Error(`tar failed for harness state: ${res.stderr?.toString().trim()}`);
  return { file: outFile, compression };
}

/**
 * Restores a Claude transcript under a (possibly different) target cwd: extract
 * to a temp home, then rewrite the project-dir slug and any embedded absolute
 * cwd inside the jsonl so `claude --resume <id>` finds the session at the new
 * path without clobbering the source transcript on the same machine.
 */
export async function restoreClaudeTranscript(
  tarFile: string,
  compression: Compression,
  sessionId: string,
  originalCwd: string,
  targetCwd: string,
): Promise<void> {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "teleport-claude-"));
  try {
    extractWorktree(tarFile, tmpHome, compression);
    const fromCwd = canonicalCwd(originalCwd);
    const toCwd = canonicalCwd(targetCwd);
    const extractedJsonl = await findExtractedFile(tmpHome, `${sessionId}.jsonl`);
    if (!extractedJsonl) return;
    const extractedDir = path.dirname(extractedJsonl);
    const toDir = path.join(claudeHome(), "projects", cwdSlug(toCwd));
    await mkdir(toDir, { recursive: true });
    let content = await readFile(extractedJsonl, "utf8");
    if (fromCwd !== toCwd || originalCwd !== toCwd) {
      content = rewritePathsOnce(content, [fromCwd, originalCwd], toCwd);
    }
    await writeFile(path.join(toDir, `${sessionId}.jsonl`), content);
    const extractedSub = path.join(extractedDir, sessionId);
    if (await exists(extractedSub)) {
      for (const f of await walkFiles(extractedSub)) {
        const relFromSub = path.relative(extractedSub, f);
        const dest = path.join(toDir, sessionId, relFromSub);
        await mkdir(path.dirname(dest), { recursive: true });
        await writeFile(dest, await readFile(f));
      }
    }
  } finally {
    await rm(tmpHome, { recursive: true, force: true });
  }
}

/** Replaces any of `needles` with `replacement` in a single pass so a target that contains a source prefix is never double-rewritten. */
function rewritePathsOnce(text: string, needles: string[], replacement: string): string {
  const unique = [...new Set(needles.filter((n) => n.length > 0 && n !== replacement))].sort((a, b) => b.length - a.length);
  if (unique.length === 0) return text;
  const escaped = unique.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return text.replace(new RegExp(escaped.join("|"), "g"), () => replacement);
}

async function findExtractedFile(root: string, filename: string): Promise<string | null> {
  const files = await walkFiles(root);
  return files.find((f) => path.basename(f) === filename) ?? null;
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function walkFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walkFiles(full)));
    else if (e.isFile()) out.push(full);
  }
  return out;
}

export async function fileSize(p: string): Promise<number> {
  return (await stat(p)).size;
}
