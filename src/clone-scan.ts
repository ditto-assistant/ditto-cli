import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

// Finds near-identical functions without a model, a network call or a parser
// dependency. Two functions match when their token sequences do after names and
// literals are erased, so a copy with renamed variables is still a copy.

export interface ScanOptions {
  minLines: number;
  minCopies: number;
  /** 0–1. */
  similarity: number;
  includeTests: boolean;
}

export interface FunctionRef {
  file: string;
  name: string;
  line: number;
  lines: number;
  /** Hash of the normalized body. Survives moves and renames. */
  fingerprint: string;
}

export interface CloneCluster {
  /** Lowest similarity between a copy and the function it was matched to. */
  similarity: number;
  /** Lines that would go if one copy were kept. */
  removableLines: number;
  members: FunctionRef[];
}

export interface ScanResult {
  files: number;
  functions: number;
  clusters: CloneCluster[];
}

export interface CloneBaseline {
  version: 1;
  minLines: number;
  minCopies: number;
  similarity: number;
  includeTests: boolean;
  clusters: Array<Array<{ function: string; fingerprint: string }>>;
}

export const DEFAULT_SCAN: ScanOptions = { minLines: 10, minCopies: 2, similarity: 0.85, includeTests: false };

type Lang = "js" | "go" | "py";
type Token = { t: string; k: "id" | "kw" | "lit" | "p"; line: number; end: number };
type Fn = FunctionRef & { lang: Lang; grams: string[]; names: Set<string>; endLine: number };
// The same function with grams and names as sorted ids, rarest gram first.
type Ranked = { fn: Fn; grams: Int32Array; names: Int32Array };

const EXTENSIONS: Record<string, Lang> = {
  ".ts": "js", ".tsx": "js", ".js": "js", ".jsx": "js", ".mjs": "js", ".cjs": "js", ".mts": "js", ".cts": "js",
  ".go": "go", ".py": "py",
};
const words = (s: string) => new Set(s.split(" "));
const KEYWORDS: Record<Lang, Set<string>> = {
  js: words("async await break case catch class const continue default delete do else extends finally for from function if import in instanceof let new of return static super switch this throw try typeof var void while yield null undefined true false"),
  go: words("break case chan const continue default defer else fallthrough for func go goto if import interface map range return select struct switch type var nil true false"),
  py: words("and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield None True False self"),
};
const SKIP_DIRS = words("node_modules vendor dist build out coverage target .git .next .venv venv __pycache__ third_party");
const TEST_FILE = /(^|\/)(tests?|__tests__|testdata|fixtures|e2e)\/|_test\.(go|py)$|(^|\/)(test_[^/]*|conftest)\.py$|\.(test|spec|stories)\.[cm]?[jt]sx?$/;
const GENERATED = /^\s*(\/\/|#|\/\*+|\*).*(@generated|code generated .*do not edit|auto-?generated)/im;
const MAX_FILE_BYTES = 1_000_000;
const GRAM = 5;

// A "/" starts a regular expression only where a value cannot have just ended.
function regexAllowed(prev: Token | undefined): boolean {
  if (!prev) return true;
  if (prev.k === "p") return !")]}<".includes(prev.t);
  return prev.k === "kw" && !["this", "super", "null", "undefined", "true", "false"].includes(prev.t);
}

/** The end of a one-line string, or undefined if it never closes on its line. */
function quoted(src: string, start: number): number | undefined {
  let i = start + 1;
  while (i < src.length && src[i] !== src[start] && src[i] !== "\n") i += src[i] === "\\" ? 2 : 1;
  return src[i] === src[start] ? i + 1 : undefined;
}

function skipTemplate(src: string, start: number): number {
  let i = start + 1;
  while (i < src.length) {
    if (src[i] === "\\") i += 2;
    else if (src[i] === "`") return i + 1;
    else if (src.startsWith("${", i)) {
      let depth = 1;
      i += 2;
      while (i < src.length && depth) {
        if (src[i] === "`") { i = skipTemplate(src, i); continue; }
        if (src[i] === '"' || src[i] === "'") { i = quoted(src, i) ?? i + 1; continue; }
        if (src[i] === "{") depth++;
        else if (src[i] === "}") depth--;
        i++;
      }
    } else i++;
  }
  return i;
}

function tokenize(src: string, lang: Lang): Token[] {
  const out: Token[] = [];
  const word = /[\p{L}_$][\p{L}\p{N}_$]*/uy;
  const number = /\d[\w.]*/y;
  const regex = /\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/y;
  const op = /=>|:=|\.\.\.|[=!]==?|<=|>=|&&|\|\||\?\?|\?\.|\+\+|--|<-|[-+*/%|&]=|./suy;
  const at = (re: RegExp, i: number) => { re.lastIndex = i; return re.exec(src)?.[0]; };
  let line = 1;
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    let end = i + 1;
    let kind: Token["k"] | undefined;
    if (c === "\n" || c === " " || c === "\t" || c === "\r") {
      // whitespace
    } else if (lang === "py" ? c === "#" : src.startsWith("//", i)) {
      end = src.indexOf("\n", i);
      if (end < 0) end = src.length;
    } else if (lang !== "py" && src.startsWith("/*", i)) {
      end = src.indexOf("*/", i + 2);
      end = end < 0 ? src.length : end + 2;
    } else if (lang === "py" && (src.startsWith('"""', i) || src.startsWith("'''", i))) {
      end = src.indexOf(src.slice(i, i + 3), i + 3);
      end = end < 0 ? src.length : end + 3;
      kind = "lit";
    } else if (c === "`" && lang !== "py") {
      end = lang === "js" ? skipTemplate(src, i) : src.indexOf("`", i + 1) + 1 || src.length;
      kind = "lit";
    } else if (c === '"' || c === "'") {
      // An apostrophe in JSX text never closes on its line. Step over it alone.
      const close = quoted(src, i);
      if (close) { end = close; kind = "lit"; }
    } else {
      let text = at(word, i);
      if (text) kind = KEYWORDS[lang].has(text) ? "kw" : "id";
      else if ((text = at(number, i))) kind = "lit";
      else if (lang === "js" && c === "/" && regexAllowed(out.at(-1)) && (text = at(regex, i))) kind = "lit";
      else { text = at(op, i) ?? c; kind = "p"; }
      end = i + text.length;
    }
    const text = src.slice(i, end);
    const from = line;
    for (let n = text.indexOf("\n"); n >= 0; n = text.indexOf("\n", n + 1)) line++;
    if (kind) out.push({ t: text, k: kind, line: from, end: line });
    i = end;
  }
  return out;
}

const OPEN = new Set(["(", "[", "{"]);
const CLOSE = new Set([")", "]", "}"]);

function matching(tokens: Token[]): Map<number, number> {
  const pairs = new Map<number, number>();
  const stack: number[] = [];
  tokens.forEach((tok, i) => {
    if (tok.k !== "p") return;
    if (OPEN.has(tok.t)) stack.push(i);
    else if (CLOSE.has(tok.t) && stack.length) pairs.set(stack.pop()!, i);
  });
  return pairs;
}

type Span = { name: string; start: number; from: number; to: number };

function goFunctions(tokens: Token[], pairs: Map<number, number>): Span[] {
  const out: Span[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.t !== "func" || tokens[i]!.k !== "kw") continue;
    // Only declarations. A closure is part of the function that holds it.
    if (i && tokens[i - 1]!.line === tokens[i]!.line) continue;
    let j = i + 1;
    let receiver = "";
    if (tokens[j]?.t === "(") {
      const close = pairs.get(j) ?? j;
      // `(s *Store[T])`, `(*Store)` or `(Store)`: the variable is optional.
      const parts = tokens.slice(j + 1, close);
      const named = parts[0]?.k === "id" && (parts[1]?.k === "id" || parts[1]?.t === "*");
      receiver = parts.slice(named ? 1 : 0).find(t => t.k === "id")?.t ?? "";
      j = close + 1;
    }
    if (tokens[j]?.k !== "id") continue;
    const name = (receiver ? receiver + "." : "") + tokens[j]!.t;
    for (j++; j < tokens.length && tokens[j]!.t !== "{"; j++) {
      if (tokens[j]!.t === "func" && tokens[j]!.line !== tokens[j - 1]!.line) break;
      if (tokens[j]!.t === "(" || tokens[j]!.t === "[") j = pairs.get(j) ?? j;
      else if ((tokens[j]!.t === "interface" || tokens[j]!.t === "struct") && tokens[j + 1]?.t === "{") j = pairs.get(j + 1) ?? j + 1;
    }
    const to = tokens[j]?.t === "{" ? pairs.get(j) : undefined;
    if (to === undefined) continue;
    out.push({ name, start: i, from: j, to });
    i = to;
  }
  return out;
}

const NOT_A_CALLABLE = words("if for while switch catch with return typeof await new of in");

// The opening brace after a parameter list, stepping over a return type.
function jsBody(tokens: Token[], pairs: Map<number, number>, close: number): number | undefined {
  let j = close + 1;
  if (tokens[j]?.t === ":") {
    for (j++; j < tokens.length; j++) {
      const { t } = tokens[j]!;
      if (t === "=>" || t === ";" || t === "=" || t === "," || CLOSE.has(t)) break;
      if (t === "{" && !":|&<,(".includes(tokens[j - 1]!.t)) break;
      if (OPEN.has(t)) j = pairs.get(j) ?? j;
      else if (t === "<") {
        let depth = 1;
        for (j++; j < tokens.length && depth; j++) {
          if (tokens[j]!.t === "<") depth++;
          else if (tokens[j]!.t === ">") depth--;
          else if (OPEN.has(tokens[j]!.t)) j = pairs.get(j) ?? j;
        }
        j--;
      }
    }
  }
  if (tokens[j]?.t === "=>") j++;
  return tokens[j]?.t === "{" ? j : undefined;
}

function jsFunctions(tokens: Token[], pairs: Map<number, number>): Span[] {
  const out: Span[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.t !== "(") continue;
    const close = pairs.get(i);
    if (close === undefined) continue;
    const from = jsBody(tokens, pairs, close);
    const to = from === undefined ? undefined : pairs.get(from);
    if (from === undefined || to === undefined) continue;
    let b = i - 1;
    if (tokens[b]?.t === ">") while (b > 0 && tokens[b]!.t !== "<") b--;
    if (tokens[b]?.t === "<") b--;
    const before = tokens[b];
    const arrow = tokens[from - 1]!.t === "=>";
    if (!arrow && (!before || (before.k !== "id" && !["function", "*", "]", "default", "from", "delete", "catch"].includes(before.t)) || NOT_A_CALLABLE.has(before.t))) continue;
    if (!arrow && before!.t === "catch" && tokens[b - 1]?.t === "}") continue;
    let name = "";
    if (before?.k === "id" && !arrow) name = before.t;
    else {
      while (b >= 0 && ["async", "function", "*", "("].includes(tokens[b]!.t)) b--;
      // `const name: Type = (…) => {`, `name: (…) => {`, `name(…, () => {`.
      if (tokens[b]?.t === "=" || tokens[b]?.t === ":") {
        let k = --b;
        while (k > 0 && b - k < 40 && ![";", "{", "}"].includes(tokens[k]!.t) && !["const", "let", "var"].includes(tokens[k]!.t)) k--;
        if (["const", "let", "var"].includes(tokens[k]?.t ?? "")) b = k + 1;
      }
      name = tokens[b]?.k === "id" ? tokens[b]!.t : "";
    }
    out.push({ name: name || "(anonymous)", start: Math.min(i, from), from, to });
  }
  return out;
}

function pyFunctions(tokens: Token[], lines: string[]): Span[] {
  const out: Span[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.t !== "def" || tokens[i]!.k !== "kw" || tokens[i + 1]?.k !== "id") continue;
    const indent = lines[tokens[i]!.line - 1]!.search(/\S/);
    let from = i + 2;
    for (let depth = 0; from < tokens.length; from++) {
      const { t } = tokens[from]!;
      if (OPEN.has(t)) depth++;
      else if (CLOSE.has(t)) depth--;
      else if (t === ":" && depth === 0) break;
    }
    let to = from;
    while (to + 1 < tokens.length) {
      const next = tokens[to + 1]!;
      const newLine = next.line !== tokens[to]!.end;
      if (newLine && next.line > tokens[from]!.line && !CLOSE.has(next.t) && lines[next.line - 1]!.search(/\S/) <= indent) break;
      to++;
    }
    out.push({ name: tokens[i + 1]!.t, start: i, from, to });
  }
  return out;
}

export function extractFunctions(file: string, src: string, minLines: number): Fn[] {
  const lang = EXTENSIONS[path.extname(file)];
  if (!lang) return [];
  const tokens = tokenize(src, lang);
  const pairs = matching(tokens);
  const spans = lang === "go" ? goFunctions(tokens, pairs) : lang === "js" ? jsFunctions(tokens, pairs) : pyFunctions(tokens, src.split("\n"));
  const out: Fn[] = [];
  for (const span of spans) {
    let body = tokens.slice(span.from, span.to + 1);
    // A docstring is a comment.
    if (lang === "py" && body[1]?.k === "lit" && body[1].t.length > 5 && body[2]?.line !== body[1].line) body = [body[0]!, ...body.slice(2)];
    const lines = new Set(body.map(t => t.line)).size;
    if (lines < minLines) continue;
    const shape = body.map(t => t.k === "id" ? "I" : t.k === "lit" ? "L" : t.t);
    const grams: string[] = [];
    for (let i = 0; i + GRAM <= shape.length; i++) grams.push(shape.slice(i, i + GRAM).join(" "));
    out.push({
      file, name: span.name, lang, lines, grams,
      line: tokens[span.start]!.line,
      endLine: tokens[span.to]!.end,
      names: new Set(body.filter(t => t.k === "id").map(t => t.t)),
      fingerprint: createHash("sha256").update(shape.join(" ")).digest("hex").slice(0, 16),
    });
  }
  return out;
}

function rank(functions: Fn[]): Ranked[] {
  const count = (lists: Iterable<string>[]) => {
    const frequency = new Map<string, number>();
    for (const list of lists) for (const item of list) frequency.set(item, (frequency.get(item) ?? 0) + 1);
    return new Map([...frequency].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1)).map(([item], id) => [item, id]));
  };
  const gramIds = count(functions.map(fn => fn.grams));
  const nameIds = count(functions.map(fn => fn.names));
  return functions.map(fn => ({
    fn,
    grams: Int32Array.from(fn.grams, gram => gramIds.get(gram)!).sort(),
    names: Int32Array.from(fn.names, name => nameIds.get(name)!).sort(),
  }));
}

/** Dice coefficient of two sorted lists, or 0 once it cannot reach the floor. */
function dice(a: Int32Array, b: Int32Array, floor: number): number {
  const total = a.length + b.length;
  if (!total) return 1;
  let i = 0;
  let j = 0;
  let shared = 0;
  while (i < a.length && j < b.length) {
    if (2 * (shared + Math.min(a.length - i, b.length - j)) < floor * total) return 0;
    if (a[i] === b[j]) { shared++; i++; j++; }
    else if (a[i]! < b[j]!) i++;
    else j++;
  }
  return (2 * shared) / total;
}

// Boilerplate has the same shape everywhere. A copy also keeps calling the same
// things, so ask for some shared vocabulary.
const MIN_SHARED_NAMES = 0.4;

const overlaps = (a: Fn, b: Fn) => a.file === b.file && a.line <= b.endLine && b.line <= a.endLine;
const contains = (outer: Fn, inner: Fn) => outer !== inner && outer.file === inner.file && outer.line <= inner.line && inner.endLine <= outer.endLine;
const byPlace = (a: FunctionRef, b: FunctionRef) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line);

// Two functions this similar must share one of their rarest few grams, so only
// those are indexed. No pair above the threshold is missed.
function* candidates(functions: Ranked[], similarity: number): Generator<[Ranked, Ranked]> {
  // Dice >= s between sizes m <= n means an overlap of at least s(m+n)/2. The
  // overlap is at most m, so m >= n*s/(2-s) and the overlap is at least that too.
  const needed = similarity / (2 - similarity);
  const ordered = [...functions].sort((a, b) => a.grams.length - b.grams.length || byPlace(a.fn, b.fn));
  const index = new Map<number, number[]>();
  for (let i = 0; i < ordered.length; i++) {
    const { grams } = ordered[i]!;
    const prefix = new Set(grams.subarray(0, grams.length - Math.ceil(needed * grams.length - 1e-9) + 1));
    const seen = new Set<number>();
    for (const gram of prefix) {
      const bucket = index.get(gram);
      if (!bucket) { index.set(gram, [i]); continue; }
      for (let k = bucket.length - 1; k >= 0 && ordered[bucket[k]!]!.grams.length >= needed * grams.length - 1e-9; k--) seen.add(bucket[k]!);
      bucket.push(i);
    }
    for (const j of seen) yield [ordered[j]!, ordered[i]!];
  }
}

export function findClones(functions: Fn[], options: ScanOptions): CloneCluster[] {
  const neighbors = new Map<Fn, Map<Fn, number>>();
  const link = (a: Fn, b: Fn, score: number) => {
    if (!neighbors.has(a)) neighbors.set(a, new Map());
    neighbors.get(a)!.set(b, score);
  };
  for (const lang of ["js", "go", "py"] as const) {
    for (const [a, b] of candidates(rank(functions.filter(fn => fn.lang === lang && fn.grams.length)), options.similarity)) {
      const score = dice(a.grams, b.grams, options.similarity);
      if (score < options.similarity || overlaps(a.fn, b.fn) || dice(a.names, b.names, MIN_SHARED_NAMES) < MIN_SHARED_NAMES) continue;
      link(a.fn, b.fn, score);
      link(b.fn, a.fn, score);
    }
  }
  // Group around the function with the most copies. Chaining matches instead
  // would join functions that are not alike.
  const free = new Set(neighbors.keys());
  const groups: Array<Map<Fn, number>> = [];
  const groupOf = new Map<Fn, Map<Fn, number>>();
  const order = [...free].sort((a, b) => neighbors.get(b)!.size - neighbors.get(a)!.size || byPlace(a, b));
  for (const center of order) {
    if (!free.has(center)) continue;
    const copies = [...neighbors.get(center)!].filter(([fn]) => free.has(fn));
    if (!copies.length || copies.length + 1 < options.minCopies) continue;
    const group = new Map([[center, 1] as const, ...copies]);
    groups.push(group);
    for (const fn of group.keys()) { free.delete(fn); groupOf.set(fn, group); }
  }
  // A function whose matches all went to another center joins its closest one.
  const late = [...free].map(fn => {
    const matches = [...neighbors.get(fn)!].filter(([other]) => groupOf.has(other));
    return { fn, best: matches.sort((a, b) => b[1] - a[1] || byPlace(a[0], b[0]))[0] };
  });
  for (const { fn, best } of late) if (best) groupOf.get(best[0])!.set(fn, best[1]);

  // A function and a closure inside it can both match the same copy.
  for (const group of groups) {
    const all = [...group.keys()];
    for (const fn of all) if (all.some(outer => contains(outer, fn))) group.delete(fn);
  }

  const clusters: CloneCluster[] = groups.map(group => {
    const members = [...group.keys()].sort(byPlace);
    return {
      similarity: Math.round(Math.min(...group.values()) * 100) / 100,
      removableLines: members.reduce((sum, fn) => sum + fn.lines, 0) - Math.max(...members.map(fn => fn.lines)),
      members: members.map(({ file, name, line, lines, fingerprint }) => ({ file, name, line, lines, fingerprint })),
    };
  });
  // Copies of an outer function repeat its inner ones. Report the outer group.
  return clusters
    .filter((c, i) => c.members.length >= options.minCopies && !groups.some((outer, o) => o !== i && [...groups[i]!.keys()].every(inner => [...outer.keys()].some(fn => contains(fn, inner)))))
    .sort((a, b) => b.removableLines - a.removableLines || byPlace(a.members[0]!, b.members[0]!));
}

function listFiles(root: string): string[] {
  try {
    return execFileSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] })
      .split("\0").filter(Boolean);
  } catch {
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const file = path.posix.join(dir, entry.name);
        if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) walk(file);
        else if (entry.isFile()) out.push(file);
      }
    };
    walk("");
    return out;
  }
}

export function scanDirectory(root: string, options: ScanOptions): ScanResult {
  const functions: Fn[] = [];
  let files = 0;
  for (const file of [...new Set(listFiles(root))].sort()) {
    if (!EXTENSIONS[path.extname(file)] || /\.(d\.[cm]?ts|min\.js)$/.test(file)) continue;
    if (file.split("/").some(part => SKIP_DIRS.has(part)) || (!options.includeTests && TEST_FILE.test(file))) continue;
    let src: string;
    try {
      const stat = lstatSync(path.join(root, file));
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
      src = readFileSync(path.join(root, file), "utf8");
    } catch { continue; } // deleted but still in the index
    if (GENERATED.test(src.slice(0, 2000))) continue;
    files++;
    for (const fn of extractFunctions(file, src, options.minLines)) functions.push(fn);
  }
  return { files, functions: functions.length, clusters: findClones(functions, options) };
}

const key = (fn: FunctionRef) => fn.file + "#" + fn.name;

export function toBaseline(result: ScanResult, options: ScanOptions): CloneBaseline {
  const { minLines, minCopies, similarity, includeTests } = options;
  return {
    version: 1, minLines, minCopies, similarity, includeTests,
    clusters: result.clusters.map(c => c.members.map(fn => ({ function: key(fn), fingerprint: fn.fingerprint }))),
  };
}

export function parseBaseline(text: string): CloneBaseline {
  let value: CloneBaseline;
  try { value = JSON.parse(text) as CloneBaseline; } catch { throw new Error("the duplicate baseline is not valid JSON"); }
  if (value?.version !== 1 || !Array.isArray(value.clusters) || !value.clusters.every(c => Array.isArray(c) && c.every(m => typeof m?.function === "string" && typeof m.fingerprint === "string")) ||
      !Number.isInteger(value.minLines) || !Number.isInteger(value.minCopies) || typeof value.similarity !== "number" || typeof value.includeTests !== "boolean") {
    throw new Error("the duplicate baseline has an unknown format; write it again with --write-baseline");
  }
  return value;
}

/**
 * Copies the baseline does not list. Moving or renaming a known copy is not a
 * new one, and neither is known copies being grouped differently.
 */
export function newClones(result: ScanResult, baseline: CloneBaseline): Array<{ added: FunctionRef[]; existing: FunctionRef[] }> {
  const count = (keys: string[]) => {
    const left = new Map<string, number>();
    for (const k of keys) left.set(k, (left.get(k) ?? 0) + 1);
    return left;
  };
  const take = (left: Map<string, number>, k: string) => {
    const n = left.get(k) ?? 0;
    if (n) left.set(k, n - 1);
    return n > 0;
  };
  // Match every name first, so a new copy cannot use up a known one's entry.
  const known = baseline.clusters.flat();
  const current = result.clusters.flatMap(c => c.members);
  const byName = count(known.map(m => m.function));
  const unnamed = current.filter(fn => !take(byName, key(fn)));
  const spare = count(known.filter(m => take(byName, m.function)).map(m => m.fingerprint));
  const added = new Set(unnamed.filter(fn => !take(spare, fn.fingerprint)));
  return result.clusters
    .map(({ members }) => ({ added: members.filter(fn => added.has(fn)), existing: members.filter(fn => !added.has(fn)) }))
    .filter(c => c.added.length);
}
