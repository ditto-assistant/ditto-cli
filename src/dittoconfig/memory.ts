import path from "node:path";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { resolveDittoFile } from "./paths.js";

/** Configured local memory hooks under `[memory.hooks]` in `.ditto/config.toml`. */
export interface MemoryHooksConfig {
  beforeSave?: string;
  afterSave?: string;
  beforeUpdate?: string;
  afterUpdate?: string;
  beforeSearch?: string;
  afterSearch?: string;
  timeoutMs?: number;
}

/** Repository-level `[memory]` defaults and hooks from `.ditto/config.toml` / `.ditto/local.toml`. */
export interface MemoryConfig {
  defaultSpace?: string;
  defaultSource?: string;
  defaultSourceContext?: string;
  defaultLimit?: number;
  metadata?: Record<string, unknown>;
  hooks?: MemoryHooksConfig;
}

/** Resolved repository memory context discovered from an enclosing `.ditto/config.toml`. */
export interface RepoMemoryContext {
  repoDir: string;
  dittoDir: string;
  repoName: string;
  memory: MemoryConfig;
}

export const MEMORY_HOOK_EXTENSIONS = new Set([".ts", ".mts", ".js", ".mjs"]);
export const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
export const MIN_HOOK_TIMEOUT_MS = 100;
export const MAX_HOOK_TIMEOUT_MS = 60_000;

const MEMORY_KEYS = new Set([
  "default_space",
  "default_source",
  "default_source_context",
  "default_limit",
  "metadata",
  "hooks",
]);

const MEMORY_HOOK_KEYS = new Set([
  "before_save",
  "after_save",
  "before_update",
  "after_update",
  "before_search",
  "after_search",
  "timeout_ms",
]);

type Table = Record<string, unknown>;

function isTable(v: unknown): v is Table {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

/**
 * Strips TypeScript type annotations using Node's built-in `stripTypeScriptTypes`
 * while suppressing the one-time ExperimentalWarning on Node 22–26.
 */
export function stripTsTypesQuiet(source: string): string {
  const emit = process.emitWarning;
  process.emitWarning = function (this: NodeJS.Process, warning: string | Error, ...rest: unknown[]) {
    const message = typeof warning === "string" ? warning : warning.message;
    if (/stripTypeScriptTypes/.test(message)) return;
    return (emit as (...a: unknown[]) => void).call(this, warning, ...rest);
  } as typeof process.emitWarning;
  try {
    return stripTypeScriptTypes(source, { mode: "strip" });
  } finally {
    process.emitWarning = emit;
  }
}

/**
 * Parses and validates a `[memory]` TOML table. Throws via `fail(field, msg)`
 * on any unknown key, type mismatch, or secret literal in `metadata`.
 */
export function parseMemoryTable(
  raw: unknown,
  fail: (field: string, msg: string) => never,
  checkSecrets: (prefix: string, m: Record<string, unknown>) => void,
): MemoryConfig {
  if (!isTable(raw)) fail("memory", "must be a table");
  for (const k of Object.keys(raw)) {
    if (!MEMORY_KEYS.has(k)) fail(`memory.${k}`, "unknown key");
  }
  const out: MemoryConfig = {};
  if ("default_space" in raw) {
    const v = raw.default_space;
    if (typeof v !== "string" || !v.trim()) fail("memory.default_space", "must be a non-empty string");
    if (/\s/.test(v) || v.length > 128) fail("memory.default_space", "must be a space alias without whitespace (max 128 chars)");
    out.defaultSpace = v.trim();
  }
  if ("default_source" in raw) {
    const v = raw.default_source;
    if (typeof v !== "string" || !v.trim() || v.trim().length > 64) {
      fail("memory.default_source", "must be a non-empty string (max 64 chars)");
    }
    out.defaultSource = v.trim();
  }
  if ("default_source_context" in raw) {
    const v = raw.default_source_context;
    if (typeof v !== "string" || !v.trim() || v.trim().length > 256) {
      fail("memory.default_source_context", "must be a non-empty string (max 256 chars)");
    }
    out.defaultSourceContext = v.trim();
  }
  if ("default_limit" in raw) {
    const v = raw.default_limit;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 50) {
      fail("memory.default_limit", "must be an integer from 1 to 50");
    }
    out.defaultLimit = v;
  }
  if ("metadata" in raw) {
    const v = raw.metadata;
    if (!isTable(v)) fail("memory.metadata", "must be a table");
    checkSecrets("memory.metadata", v);
    out.metadata = structuredClone(v);
  }
  if ("hooks" in raw) {
    const h = raw.hooks;
    if (!isTable(h)) fail("memory.hooks", "must be a table");
    for (const k of Object.keys(h)) {
      if (!MEMORY_HOOK_KEYS.has(k)) fail(`memory.hooks.${k}`, "unknown key");
    }
    const hooks: MemoryHooksConfig = {};
    const pathFields: Array<[keyof MemoryHooksConfig, string]> = [
      ["beforeSave", "before_save"],
      ["afterSave", "after_save"],
      ["beforeUpdate", "before_update"],
      ["afterUpdate", "after_update"],
      ["beforeSearch", "before_search"],
      ["afterSearch", "after_search"],
    ];
    for (const [prop, tomlKey] of pathFields) {
      if (!(tomlKey in h)) continue;
      const v = h[tomlKey];
      if (typeof v !== "string" || !v.trim()) fail(`memory.hooks.${tomlKey}`, "must be a non-empty path relative to .ditto/");
      const ext = path.extname(v.trim()).toLowerCase();
      if (!MEMORY_HOOK_EXTENSIONS.has(ext)) {
        fail(`memory.hooks.${tomlKey}`, `must end in one of ${[...MEMORY_HOOK_EXTENSIONS].join(", ")}`);
      }
      (hooks as Record<string, unknown>)[prop] = v.trim();
    }
    if ("timeout_ms" in h) {
      const v = h.timeout_ms;
      if (typeof v !== "number" || !Number.isInteger(v) || v < MIN_HOOK_TIMEOUT_MS || v > MAX_HOOK_TIMEOUT_MS) {
        fail("memory.hooks.timeout_ms", `must be an integer from ${MIN_HOOK_TIMEOUT_MS} to ${MAX_HOOK_TIMEOUT_MS}`);
      }
      hooks.timeoutMs = v;
    }
    out.hooks = hooks;
  }
  return out;
}

/** Merges two `MemoryConfig` layers (`src` overrides `dst`; `metadata` and `hooks` merge by key). */
export function mergeMemoryConfig(dst: MemoryConfig | undefined, src: MemoryConfig): MemoryConfig {
  if (!dst) return structuredClone(src);
  return {
    ...dst,
    ...src,
    ...(dst.metadata || src.metadata ? { metadata: { ...(dst.metadata ?? {}), ...(src.metadata ?? {}) } } : {}),
    ...(dst.hooks || src.hooks ? { hooks: { ...(dst.hooks ?? {}), ...(src.hooks ?? {}) } } : {}),
  };
}

/**
 * Validates that every configured hook path under `[memory.hooks]` resolves
 * inside `.ditto/` (no symlink escape) and, for `.ts`/`.mts` files, strips
 * cleanly with Node's TypeScript type stripper.
 */
export async function validateMemoryHooks(
  dittoDir: string,
  memory: MemoryConfig | undefined,
  fail: (field: string, msg: string) => never,
): Promise<void> {
  const hooks = memory?.hooks;
  if (!hooks) return;
  const entries: Array<[string, string | undefined]> = [
    ["before_save", hooks.beforeSave],
    ["after_save", hooks.afterSave],
    ["before_update", hooks.beforeUpdate],
    ["after_update", hooks.afterUpdate],
    ["before_search", hooks.beforeSearch],
    ["after_search", hooks.afterSearch],
  ];
  for (const [tomlKey, rel] of entries) {
    if (!rel) continue;
    const field = `memory.hooks.${tomlKey}`;
    const resolved = await resolveDittoFile(dittoDir, dittoDir, rel);
    if ("problem" in resolved) {
      const p = resolved.problem;
      if (p.kind === "ditto-escapes-repo") fail(field, ".ditto escapes the repository");
      if (p.kind === "escapes-ditto") fail(field, `path ${JSON.stringify(rel)} escapes .ditto/`);
      if (p.kind === "not-a-file") fail(field, `path ${JSON.stringify(rel)} is not a regular file`);
      fail(field, `cannot read ${JSON.stringify(rel)}: ${p.message}`);
    }
    const ext = path.extname(resolved.file).toLowerCase();
    if (ext === ".ts" || ext === ".mts") {
      const src = await readFile(resolved.file, "utf8");
      try {
        stripTsTypesQuiet(src);
      } catch (e) {
        const msg = (e as Error).message.split("\n")[0];
        fail(field, `invalid TypeScript in ${rel}: ${msg}`);
      }
    }
  }
}

/**
 * Finds the nearest enclosing repository's `[memory]` config starting from
 * `startDir`. Returns `undefined` when outside a configured repository or when
 * the repository defines no `[memory]` section.
 */
export async function repoMemoryConfig(startDir: string): Promise<RepoMemoryContext | undefined> {
  const { loadDittoConfig, DittoConfigNotFound } = await import("./load.js");
  let dir = path.resolve(startDir);
  for (;;) {
    try {
      const eff = await loadDittoConfig(dir);
      if (!eff.memory) return undefined;
      return {
        repoDir: dir,
        dittoDir: path.join(dir, ".ditto"),
        repoName: eff.config.repository.name ?? path.basename(dir),
        memory: eff.memory,
      };
    } catch (e) {
      if (!(e instanceof DittoConfigNotFound)) throw e;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}
