/**
 * Pure helpers for organizing Space files into folders (DITTO-4047): folder
 * trees, move plans and folder suggestions from file names. No I/O here, so
 * the planning logic is tested without a server.
 */

export interface OrganizeFile {
  id: string;
  agent_id: string;
  path: string;
  title: string;
  revision: number;
}

/** One requested move in a plan file. */
export interface PlanMove {
  id: string;
  /** Destination folder ("" or "/" for the top level). */
  to: string;
  /** New file name; defaults to the current one. */
  name?: string;
  /** Only move if the file is still at this revision; defaults to the listed one. */
  baseRevision?: number;
}

export interface Plan {
  moves: PlanMove[];
}

/** A resolved, validated move. */
export interface PlannedMove {
  file: OrganizeFile;
  from: string;
  path: string;
  baseRevision: number;
}

export function basename(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? p : p.slice(i + 1);
}

export function dirname(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? "" : p.slice(0, i);
}

/** Normalizes a folder: trims, drops leading/trailing slashes, refuses traversal. */
export function normalizeFolder(folder: string): string {
  const parts = folder.trim().split("/").map(s => s.trim()).filter(Boolean);
  if (parts.some(s => s === "." || s === "..")) throw new Error(`folder ${JSON.stringify(folder)} may not contain . or ..`);
  return parts.join("/");
}

/** Validates a file name: non-blank, no slashes. */
export function normalizeName(name: string): string {
  const n = name.trim();
  if (!n || n.includes("/") || n === "." || n === "..") throw new Error(`file name ${JSON.stringify(name)} must be non-blank and contain no /`);
  return n;
}

export function destination(file: OrganizeFile, to: string, name?: string): string {
  const folder = normalizeFolder(to);
  const file_name = name === undefined ? basename(file.path) : normalizeName(name);
  return folder ? `${folder}/${file_name}` : file_name;
}

/** Parses and shape-checks a plan file's JSON. */
export function parsePlan(text: string): Plan {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("plan is not valid JSON");
  }
  const moves = Array.isArray(value) ? value : (value as { moves?: unknown })?.moves;
  if (!Array.isArray(moves) || moves.length === 0) throw new Error('plan needs a non-empty "moves" array');
  if (moves.length > 1000) throw new Error("plan has more than 1000 moves; split it");
  return {
    moves: moves.map((m, i) => {
      const at = `moves[${i}]`;
      if (!m || typeof m !== "object") throw new Error(`${at} must be an object`);
      const { id, to, name, baseRevision } = m as Record<string, unknown>;
      if (typeof id !== "string" || !id.trim()) throw new Error(`${at}.id must be a file id`);
      if (typeof to !== "string") throw new Error(`${at}.to must be a folder path ("" for the top level)`);
      if (name !== undefined && typeof name !== "string") throw new Error(`${at}.name must be a string`);
      if (baseRevision !== undefined && (!Number.isSafeInteger(baseRevision) || (baseRevision as number) < 1)) {
        throw new Error(`${at}.baseRevision must be a positive integer`);
      }
      return { id: id.trim(), to, ...(name !== undefined && { name }), ...(baseRevision !== undefined && { baseRevision: baseRevision as number }) };
    }),
  };
}

export interface ResolvedPlan {
  moves: PlannedMove[];
  /** Files already at their destination. */
  unchanged: PlannedMove[];
}

/**
 * Resolves a plan against the current listing. Refuses the whole plan when a
 * file is unknown or listed twice, two files would land on one path, or a
 * destination is taken by a file the plan does not move away.
 */
export function resolvePlan(plan: Plan, files: OrganizeFile[]): ResolvedPlan {
  const byID = new Map(files.map(f => [f.id, f]));
  const seen = new Set<string>();
  const out: ResolvedPlan = { moves: [], unchanged: [] };
  for (const m of plan.moves) {
    const file = byID.get(m.id);
    if (!file) throw new Error(`file ${m.id} is not in this Space's listing`);
    if (seen.has(m.id)) throw new Error(`file ${m.id} appears twice in the plan`);
    seen.add(m.id);
    const path = destination(file, m.to, m.name);
    const planned = { file, from: file.path, path, baseRevision: m.baseRevision ?? file.revision };
    (path === file.path ? out.unchanged : out.moves).push(planned);
  }
  // Paths that will be free once the plan runs vs. paths that stay occupied.
  const leaving = new Set(out.moves.map(m => `${m.file.agent_id}\u0000${m.from}`));
  const occupied = new Set(files.map(f => `${f.agent_id}\u0000${f.path}`).filter(k => !leaving.has(k)));
  const landing = new Map<string, string>();
  for (const m of out.moves) {
    const key = `${m.file.agent_id}\u0000${m.path}`;
    const other = landing.get(key);
    if (other) throw new Error(`files ${other} and ${m.file.id} would both move to ${m.path}`);
    landing.set(key, m.file.id);
    if (occupied.has(key)) throw new Error(`${m.path} is already taken by another file; pick another name for ${m.file.id}`);
  }
  out.moves = dependencyOrder(out.moves);
  return out;
}

/**
 * Orders moves so a move into a path another move vacates runs after that
 * move, transitively (a chain a→b→c runs c's move first). Each destination is
 * vacated by at most one move, so the dependencies form chains; a cycle (two
 * files swapping names) cannot be applied one move at a time and is refused.
 */
function dependencyOrder(moves: PlannedMove[]): PlannedMove[] {
  const key = (agent: string, p: string) => `${agent}\u0000${p}`;
  const vacating = new Map(moves.map(m => [key(m.file.agent_id, m.from), m]));
  const done = new Set<PlannedMove>();
  const visiting = new Set<PlannedMove>();
  const ordered: PlannedMove[] = [];
  const visit = (m: PlannedMove) => {
    if (done.has(m)) return;
    if (visiting.has(m)) {
      throw new Error(`moves into ${m.path} form a cycle; move one of those files through a temporary name first`);
    }
    visiting.add(m);
    const blocker = vacating.get(key(m.file.agent_id, m.path));
    if (blocker && blocker !== m) visit(blocker);
    visiting.delete(m);
    done.add(m);
    ordered.push(m);
  };
  for (const m of moves) visit(m);
  return ordered;
}

const NUMBERED = /^(.*?)[\s._\-#]*(?:track|part|lesson|chapter|episode|ep|session|section|clip|disc|cd|video|audio|module|unit|day|week)?[\s._\-#]*\(?\d+\)?$/i;

/**
 * The series a file name belongs to: the name without its extension and its
 * trailing item number. "Premium CD 7 Track 3.mp3" → "Premium CD 7".
 */
export function seriesOf(fileName: string): string {
  const stem = fileName.replace(/\.[A-Za-z0-9]{1,5}$/, "");
  const match = NUMBERED.exec(stem.trim());
  if (!match) return "";
  return match[1].replace(/[\s._\-#:(]+$/, "").trim();
}

export interface Suggestion {
  folder: string;
  files: OrganizeFile[];
}

/**
 * Suggests a folder for each series of at least minGroup files that share a
 * name prefix ahead of a trailing number. Files stay under their current
 * folder; files already inside a folder named for their series are skipped.
 */
export function suggestFolders(files: OrganizeFile[], minGroup = 2): Suggestion[] {
  const groups = new Map<string, Suggestion>();
  for (const file of files) {
    const series = seriesOf(basename(file.path));
    if (!series) continue;
    const parent = dirname(file.path);
    if (basename(parent).toLowerCase() === series.toLowerCase()) continue;
    const folder = normalizeFolder(parent ? `${parent}/${series.replaceAll("/", "-")}` : series.replaceAll("/", "-"));
    if (!folder) continue;
    const key = `${file.agent_id}\u0000${folder.toLowerCase()}`;
    const group = groups.get(key) ?? { folder, files: [] };
    group.files.push(file);
    groups.set(key, group);
  }
  return [...groups.values()]
    .filter(g => g.files.length >= minGroup)
    .sort((a, b) => a.folder.localeCompare(b.folder, undefined, { numeric: true }));
}

/** A plan file for the suggestions (feed it to `files organize --plan`). */
export function suggestionPlan(suggestions: Suggestion[]): Plan {
  return {
    moves: suggestions.flatMap(s => s.files.map(f => ({ id: f.id, to: s.folder, baseRevision: f.revision }))),
  };
}

interface TreeNode {
  dirs: Map<string, TreeNode>;
  files: OrganizeFile[];
}

/** Renders files as an indented folder tree, folders first, natural order. */
export function renderTree(files: OrganizeFile[], label: (f: OrganizeFile) => string): string {
  const root: TreeNode = { dirs: new Map(), files: [] };
  for (const f of files) {
    let node = root;
    for (const part of dirname(f.path).split("/").filter(Boolean)) {
      let next = node.dirs.get(part);
      if (!next) node.dirs.set(part, next = { dirs: new Map(), files: [] });
      node = next;
    }
    node.files.push(f);
  }
  const cmp = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
  const lines: string[] = [];
  const count = (n: TreeNode): number => n.files.length + [...n.dirs.values()].reduce((s, d) => s + count(d), 0);
  const walk = (node: TreeNode, indent: string) => {
    for (const [name, dir] of [...node.dirs].sort(([a], [b]) => cmp(a, b))) {
      lines.push(`${indent}${name}/ (${count(dir)})`);
      walk(dir, indent + "  ");
    }
    for (const f of [...node.files].sort((a, b) => cmp(basename(a.path), basename(b.path)))) {
      lines.push(`${indent}${label(f)}`);
    }
  };
  walk(root, "");
  return lines.join("\n");
}

/** Files directly or indirectly inside folder ("" is everything). */
export function inFolder<T extends OrganizeFile>(files: T[], folder: string): T[] {
  const f = normalizeFolder(folder);
  return f ? files.filter(x => x.path === f || x.path.startsWith(`${f}/`)) : files;
}
