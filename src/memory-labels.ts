/** Labels on a memory: how much it matters, what it is and what it is about. */

export const MEMORY_KINDS = ["decision", "constraint", "standing_rule", "plan", "outcome", "note"] as const;

/** The labels as save_memory and update_memory take them. */
export interface MemoryLabels {
  importance?: number;
  kind?: string;
  repos?: string[];
}

/** Whole numbers only: parseInt would read "7.5" as 7 and "8x" as 8. */
function parseImportance(value: string, name: string, min: number): number {
  const n = Number(value);
  if (value.trim() === "" || !Number.isInteger(n) || n < min || n > 10) {
    throw new Error(`${name} must be a whole number from ${min} to 10`);
  }
  return n;
}

function parseKind(value: string): string {
  const kind = value.trim().toLowerCase().replaceAll("-", "_");
  if (!(MEMORY_KINDS as readonly string[]).includes(kind)) {
    throw new Error(`--kind must be one of ${MEMORY_KINDS.join(", ")}`);
  }
  return kind;
}

/** Arguments save_memory and update_memory share. An option left out is not sent. */
export function memoryLabelArgs(options: {
  importance?: string;
  kind?: string;
  repo?: string[];
  clearRepos?: boolean;
}): MemoryLabels {
  const args: MemoryLabels = {};
  if (options.importance !== undefined) args.importance = parseImportance(options.importance, "--importance", 0);
  if (options.kind !== undefined) args.kind = parseKind(options.kind);
  if (options.clearRepos && options.repo?.length) throw new Error("use only one of --repo or --clear-repos");
  if (options.clearRepos) args.repos = [];
  else if (options.repo?.length) args.repos = options.repo;
  return args;
}

/** Arguments list_memories filters labeled memories by. */
export function memoryLabelFilterArgs(options: {
  minImportance?: string;
  kind?: string;
  repo?: string[];
  onlyRepos?: boolean;
}): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  if (options.minImportance !== undefined) {
    args.minImportance = parseImportance(options.minImportance, "--min-importance", 1);
  }
  if (options.kind !== undefined) args.kind = parseKind(options.kind);
  if (options.repo?.length) args.repos = options.repo;
  if (options.onlyRepos) {
    if (!options.repo?.length) throw new Error("--only-repos needs --repo");
    args.onlyRepos = true;
  }
  return args;
}

/** The coding agent running this command, from the variables each one sets. */
export function detectAgent(env: NodeJS.ProcessEnv): string | undefined {
  const named = env.DITTO_AGENT_CALLER?.trim();
  if (named) return named;
  if (env.CLAUDECODE) return "Claude Code";
  if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX) return "Codex";
  if (env.CURSOR_AGENT) return "Cursor";
  return undefined;
}
