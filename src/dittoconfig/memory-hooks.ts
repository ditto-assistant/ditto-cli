import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { configDir } from "../config.js";
import { DEFAULT_HOOK_TIMEOUT_MS, type RepoMemoryContext, stripTsTypesQuiet } from "./memory.js";
import { resolveDittoFile } from "./paths.js";

const execFileAsync = promisify(execFile);

export type MemoryHookName =
  | "before_save"
  | "after_save"
  | "before_update"
  | "after_update"
  | "before_search"
  | "after_search";

export interface MemorySaveInput {
  content: string;
  source: string;
  sourceContext?: string;
  response?: string;
  vendorId?: string;
  routing?: "auto" | "manual";
  topic?: string;
  relatedMemories?: string[];
  space?: string;
  metadata?: Record<string, unknown>;
  importance?: number;
  kind?: string;
  repos?: string[];
  /** Self-reported agent name. The person is recorded by the server. */
  authorAgent?: string;
}

export type MemorySaveHookResult =
  | void
  | undefined
  | { skip: true; reason?: string }
  | Partial<MemorySaveInput>;

export interface MemoryAfterSaveEvent {
  input: MemorySaveInput;
  result: unknown;
  rawText?: string;
}

export interface MemoryUpdateInput {
  memoryId: string;
  content?: string;
  title?: string;
  metadata?: Record<string, unknown>;
  sourceContext?: string;
  edits?: unknown;
  baseRevision?: number;
  space?: string;
  importance?: number;
  kind?: string;
  repos?: string[];
  /** Self-reported agent name. The person is recorded by the server. */
  authorAgent?: string;
}

export type MemoryUpdateHookResult =
  | void
  | undefined
  | { skip: true; reason?: string }
  | Partial<MemoryUpdateInput>;

export interface MemoryAfterUpdateEvent {
  input: MemoryUpdateInput;
  result: unknown;
  rawText?: string;
}

export interface MemorySearchInput {
  queries: string[];
  space?: string;
  limit?: number;
  minSimilarity?: number;
  since?: string;
  until?: string;
  timezone?: string;
  filter?: unknown;
  includePublic?: boolean;
  filterUsername?: string;
}

export type MemorySearchHookResult = void | undefined | Partial<MemorySearchInput>;

export interface MemoryAfterSearchEvent {
  input: MemorySearchInput;
  result: unknown;
  rawText?: string;
}

export type MemoryAfterSearchHookResult =
  | void
  | undefined
  | { rawText?: string; result?: unknown };

export interface MemoryHookGitInfo {
  branch?: string;
  commit?: string;
}

export type HookToolCaller = (name: string, args?: Record<string, unknown>) => Promise<unknown>;

export interface MemoryHookContext {
  hook: MemoryHookName;
  repoDir: string;
  repoName: string;
  space?: string;
  cwd: string;
  git: MemoryHookGitInfo;
  callTool: HookToolCaller;
  log: (...args: unknown[]) => void;
}

async function readGitInfo(repoDir: string): Promise<MemoryHookGitInfo> {
  const run = async (args: string[]): Promise<string | undefined> => {
    try {
      const { stdout } = await execFileAsync("git", ["-C", repoDir, ...args], { timeout: 2000 });
      const trimmed = stdout.trim();
      return trimmed || undefined;
    } catch {
      return undefined;
    }
  };
  const [branch, commit] = await Promise.all([
    run(["rev-parse", "--abbrev-ref", "HEAD"]),
    run(["rev-parse", "--short", "HEAD"]),
  ]);
  return { ...(branch ? { branch } : {}), ...(commit ? { commit } : {}) };
}

/**
 * Loads a local hook module (`.ts`, `.mts`, `.js`, `.mjs`) directly from an
 * already-verified byte snapshot so execution cannot race with disk changes
 * after the SHA-256 trust check. TypeScript files are type-stripped in memory
 * with Node's built-in `stripTypeScriptTypes` and all extensions are imported
 * via a data URL so execution is zero-build and leaves no temp files.
 */
async function loadHookFnFromBytes(
  file: string,
  bytes: Buffer,
): Promise<(payload: unknown, ctx: MemoryHookContext) => unknown> {
  const ext = path.extname(file).toLowerCase();
  const src = bytes.toString("utf8");
  const js = ext === ".ts" || ext === ".mts" ? stripTsTypesQuiet(src) : src;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(js, "utf8").toString("base64")}`;
  const mod = (await import(dataUrl)) as Record<string, unknown>;
  if (typeof mod.default !== "function") {
    throw new Error(`memory hook ${path.basename(file)} must default-export a function`);
  }
  return mod.default as (payload: unknown, ctx: MemoryHookContext) => unknown;
}

interface TrustedHooksStore {
  version: 1;
  /** Map of canonical repoDir -> { relPath -> sha256 hex digest }. */
  hooks: Record<string, Record<string, string>>;
}

function trustedHooksPath(): string {
  return path.join(configDir(), "trusted-memory-hooks.json");
}

async function canonicalRepoDir(repoDir: string): Promise<string> {
  try {
    return await realpath(repoDir);
  } catch {
    return path.resolve(repoDir);
  }
}

export function hashHookBytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function hashHookFile(file: string): Promise<string> {
  return hashHookBytes(await readFile(file));
}

async function readTrustedHooksStore(): Promise<TrustedHooksStore> {
  try {
    const raw = await readFile(trustedHooksPath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<TrustedHooksStore>;
    if (parsed && parsed.version === 1 && parsed.hooks && typeof parsed.hooks === "object") {
      return { version: 1, hooks: parsed.hooks };
    }
  } catch {
    // Missing or unreadable trust file -> empty trust store (fail closed).
  }
  return { version: 1, hooks: {} };
}

async function writeTrustedHooksStore(store: TrustedHooksStore): Promise<void> {
  const filePath = trustedHooksPath();
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  await rename(tmpPath, filePath);
}

/**
 * Returns true only when `digest` for `repoDir` + `relPath` has been approved
 * locally (or `DITTO_TRUST_MEMORY_HOOKS=1` is set).
 */
export async function isMemoryHookDigestTrusted(
  repoDir: string,
  relPath: string,
  digest: string,
): Promise<boolean> {
  if (process.env.DITTO_TRUST_MEMORY_HOOKS === "1") return true;
  const [canonDir, store] = await Promise.all([
    canonicalRepoDir(repoDir),
    readTrustedHooksStore(),
  ]);
  const repoEntry = store.hooks[canonDir];
  return Boolean(repoEntry && repoEntry[relPath] === digest);
}

/**
 * Returns true only when the exact hook file digest for `repoDir` + `relPath`
 * has been approved locally (or `DITTO_TRUST_MEMORY_HOOKS=1` is set).
 */
export async function isMemoryHookTrusted(
  repoDir: string,
  relPath: string,
  filePath: string,
): Promise<boolean> {
  if (process.env.DITTO_TRUST_MEMORY_HOOKS === "1") return true;
  const digest = await hashHookFile(filePath);
  return isMemoryHookDigestTrusted(repoDir, relPath, digest);
}

/**
 * Records SHA-256 digests of every configured hook in `repoCtx` as locally
 * trusted in `$DITTO_CONFIG_DIR/trusted-memory-hooks.json`.
 */
export async function trustRepoMemoryHooks(
  repoCtx: RepoMemoryContext,
): Promise<Array<{ hook: MemoryHookName; relPath: string; sha256: string }>> {
  const hooks = repoCtx.memory.hooks;
  const entries: Array<[MemoryHookName, string | undefined]> = [
    ["before_save", hooks?.beforeSave],
    ["after_save", hooks?.afterSave],
    ["before_update", hooks?.beforeUpdate],
    ["after_update", hooks?.afterUpdate],
    ["before_search", hooks?.beforeSearch],
    ["after_search", hooks?.afterSearch],
  ];
  const approved: Array<{ hook: MemoryHookName; relPath: string; sha256: string }> = [];
  const byRelPath: Record<string, string> = {};
  for (const [hook, relPath] of entries) {
    if (!relPath) continue;
    const resolved = await resolveDittoFile(repoCtx.dittoDir, repoCtx.dittoDir, relPath);
    if ("problem" in resolved) {
      throw new Error(`memory hook ${hook} (${relPath}): cannot resolve (${resolved.problem.kind})`);
    }
    const sha256 = await hashHookFile(resolved.file);
    byRelPath[relPath] = sha256;
    approved.push({ hook, relPath, sha256 });
  }
  const canonDir = await canonicalRepoDir(repoCtx.repoDir);
  const store = await readTrustedHooksStore();
  if (Object.keys(byRelPath).length > 0) {
    store.hooks[canonDir] = byRelPath;
  } else {
    delete store.hooks[canonDir];
  }
  await writeTrustedHooksStore(store);
  return approved;
}

/** Revokes local trust for all memory hooks in `repoDir`. */
export async function untrustRepoMemoryHooks(repoDir: string): Promise<boolean> {
  const canonDir = await canonicalRepoDir(repoDir);
  const store = await readTrustedHooksStore();
  if (!(canonDir in store.hooks)) return false;
  delete store.hooks[canonDir];
  await writeTrustedHooksStore(store);
  return true;
}

/**
 * Executes a configured repository memory hook inside `.ditto/` with local
 * trust verification, a bounded timeout, and a guarded `MemoryHookContext`.
 */
export async function runMemoryHook<TPayload, TResult>(
  hook: MemoryHookName,
  relPath: string,
  repoCtx: RepoMemoryContext,
  payload: TPayload,
  opts: {
    space?: string;
    cwd?: string;
    callTool: HookToolCaller;
    /** Explicit trust bypass for unit tests that invoke runMemoryHook directly. */
    trusted?: boolean;
  },
): Promise<TResult> {
  const resolved = await resolveDittoFile(repoCtx.dittoDir, repoCtx.dittoDir, relPath);
  if ("problem" in resolved) {
    throw new Error(`memory hook ${hook} (${relPath}): cannot load (${resolved.problem.kind})`);
  }
  // Read the hook once, verify trust against that exact byte snapshot, and
  // execute code derived from the same snapshot to prevent TOCTOU races.
  const bytes = await readFile(resolved.file);
  const digest = hashHookBytes(bytes);
  const trusted = opts.trusted ?? (await isMemoryHookDigestTrusted(repoCtx.repoDir, relPath, digest));
  if (!trusted) {
    process.stderr.write(
      `warning: skipping untrusted memory hook ${hook} (${relPath}); run 'heyditto memory trust' to approve this repository's hooks\n`,
    );
    return undefined as TResult;
  }
  const fn = await loadHookFnFromBytes(resolved.file, bytes);
  const git = await readGitInfo(repoCtx.repoDir);
  let timedOut = false;
  const guardedCallTool: HookToolCaller = async (name, toolArgs) => {
    if (timedOut) {
      throw new Error(`memory hook ${hook} (${relPath}) timed out; tool call '${name}' blocked`);
    }
    return opts.callTool(name, toolArgs);
  };
  const ctx: MemoryHookContext = {
    hook,
    repoDir: repoCtx.repoDir,
    repoName: repoCtx.repoName,
    space: opts.space,
    cwd: opts.cwd ?? process.cwd(),
    git,
    callTool: guardedCallTool,
    log: (...args: unknown[]) => {
      const msg = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
      process.stderr.write(`[ditto hook:${hook}] ${msg}\n`);
    },
  };
  const timeoutMs = repoCtx.memory.hooks?.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => fn(payload, ctx)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`memory hook ${hook} (${relPath}) timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
    return result as TResult;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Applies a `before_save` hook result onto the current save input. */
export function applyBeforeSaveResult(
  input: MemorySaveInput,
  res: MemorySaveHookResult,
): { skipped: true; reason?: string } | { skipped: false; input: MemorySaveInput } {
  if (res === undefined || res === null) return { skipped: false, input };
  if (typeof res !== "object" || Array.isArray(res)) {
    throw new Error("before_save hook must return void, { skip: true }, or a partial MemorySaveInput object");
  }
  if ("skip" in res && res.skip === true) {
    return { skipped: true, reason: typeof res.reason === "string" ? res.reason : undefined };
  }
  const patch = res as Partial<MemorySaveInput>;
  const next: MemorySaveInput = { ...input };
  if (patch.content !== undefined) {
    if (typeof patch.content !== "string") throw new Error("before_save hook: content must be a string");
    next.content = patch.content;
  }
  if (patch.source !== undefined) {
    if (typeof patch.source !== "string" || !patch.source.trim()) throw new Error("before_save hook: source must be a non-empty string");
    next.source = patch.source;
  }
  if (patch.sourceContext !== undefined) next.sourceContext = patch.sourceContext;
  if (patch.response !== undefined) next.response = patch.response;
  if (patch.vendorId !== undefined) next.vendorId = patch.vendorId;
  if (patch.routing !== undefined) next.routing = patch.routing;
  if (patch.topic !== undefined) next.topic = patch.topic;
  if (patch.relatedMemories !== undefined) next.relatedMemories = patch.relatedMemories;
  if (patch.space !== undefined) next.space = patch.space;
  if (patch.importance !== undefined) next.importance = patch.importance;
  if (patch.kind !== undefined) next.kind = patch.kind;
  if (patch.repos !== undefined) next.repos = patch.repos;
  if (patch.authorAgent !== undefined) next.authorAgent = patch.authorAgent;
  if (patch.metadata !== undefined) {
    if (typeof patch.metadata !== "object" || patch.metadata === null || Array.isArray(patch.metadata)) {
      throw new Error("before_save hook: metadata must be a plain object");
    }
    next.metadata = { ...(input.metadata ?? {}), ...patch.metadata };
  }
  return { skipped: false, input: next };
}

/** Applies a `before_update` hook result onto the current update input. */
export function applyBeforeUpdateResult(
  input: MemoryUpdateInput,
  res: MemoryUpdateHookResult,
): { skipped: true; reason?: string } | { skipped: false; input: MemoryUpdateInput } {
  if (res === undefined || res === null) return { skipped: false, input };
  if (typeof res !== "object" || Array.isArray(res)) {
    throw new Error("before_update hook must return void, { skip: true }, or a partial MemoryUpdateInput object");
  }
  if ("skip" in res && res.skip === true) {
    return { skipped: true, reason: typeof res.reason === "string" ? res.reason : undefined };
  }
  const patch = res as Partial<MemoryUpdateInput>;
  const next: MemoryUpdateInput = { ...input };
  if (patch.content !== undefined) next.content = patch.content;
  if (patch.title !== undefined) next.title = patch.title;
  if (patch.metadata !== undefined) {
    if (typeof patch.metadata !== "object" || patch.metadata === null || Array.isArray(patch.metadata)) {
      throw new Error("before_update hook: metadata must be a plain object");
    }
    next.metadata = patch.metadata;
  }
  if (patch.sourceContext !== undefined) next.sourceContext = patch.sourceContext;
  if (patch.edits !== undefined) next.edits = patch.edits;
  if (patch.baseRevision !== undefined) next.baseRevision = patch.baseRevision;
  if (patch.space !== undefined) next.space = patch.space;
  if (patch.importance !== undefined) next.importance = patch.importance;
  if (patch.kind !== undefined) next.kind = patch.kind;
  if (patch.repos !== undefined) next.repos = patch.repos;
  if (patch.authorAgent !== undefined) next.authorAgent = patch.authorAgent;
  return { skipped: false, input: next };
}

/** Applies a `before_search` hook result onto the current search input. */
export function applyBeforeSearchResult(
  input: MemorySearchInput,
  res: MemorySearchHookResult,
): MemorySearchInput {
  if (res === undefined || res === null) return input;
  if (typeof res !== "object" || Array.isArray(res)) {
    throw new Error("before_search hook must return void or a partial MemorySearchInput object");
  }
  const next: MemorySearchInput = { ...input };
  if (res.queries !== undefined) {
    if (!Array.isArray(res.queries) || res.queries.some((q) => typeof q !== "string")) {
      throw new Error("before_search hook: queries must be a string[]");
    }
    next.queries = res.queries;
  }
  if (res.space !== undefined) next.space = res.space;
  if (res.limit !== undefined) next.limit = res.limit;
  if (res.minSimilarity !== undefined) next.minSimilarity = res.minSimilarity;
  if (res.since !== undefined) next.since = res.since;
  if (res.until !== undefined) next.until = res.until;
  if (res.timezone !== undefined) next.timezone = res.timezone;
  if (res.filter !== undefined) next.filter = res.filter;
  if (res.includePublic !== undefined) next.includePublic = res.includePublic;
  if (res.filterUsername !== undefined) next.filterUsername = res.filterUsername;
  return next;
}
