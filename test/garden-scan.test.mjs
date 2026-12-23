import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_SCAN, extractFunctions, findClones, newClones, scanDirectory, toBaseline } from "../dist/clone-scan.js";
import { runGardenScan } from "../dist/garden-scan.js";

const names = (file, src, min = 1) => extractFunctions(file, src, min).map(fn => fn.name);

// The same job with other variable names, literals, comments and spacing.
const original = `export async function retryUpload(file: File, attempts: number): Promise<Result<{ id: string }>> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      const response = await fetch("/upload", { method: "POST", body: file });
      if (!response.ok) throw new Error("upload failed: " + response.status);
      return await response.json();
    } catch (error) {
      lastError = error;
      await sleep(100 * 2 ** i);
    }
  }
  throw lastError;
}
`;
const renamed = `const sendAvatar = async (blob: Blob, tries: number) => {
  // Try a few times.
  let failure: unknown;
  for (let n = 0; n < tries; n++) {
    try {
      const response = await fetch('/avatar', { method: 'PUT', body: blob });
      if (!response.ok) throw new Error('no avatar ' + response.status);

      return await response.json();
    } catch (error) {
      failure = error;
      await sleep(250 * 2 ** n);
    }
  }
  throw failure;
};
`;
const different = `export function summarize(rows: Row[]) {
  const totals = new Map<string, number>();
  for (const row of rows) {
    if (!row.team) continue;
    totals.set(row.team, (totals.get(row.team) ?? 0) + row.cents);
  }
  const sorted = [...totals].sort((a, b) => b[1] - a[1]);
  const top = sorted.slice(0, 5);
  const rest = sorted.slice(5).reduce((sum, [, cents]) => sum + cents, 0);
  return rest ? [...top, ["other", rest]] : top;
}
`;

function repo(t, files) {
  const root = mkdtempSync(path.join(os.tmpdir(), "garden-scan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return root;
}
const flags = { limit: "20", baseline: ".ditto/duplicates.json" };
function scan(root, extra = {}) {
  let out = "";
  const code = runGardenScan(root, { ...flags, ...extra }, text => { out += text; });
  return { code, out };
}

test("finds a renamed copy and leaves different code alone", t => {
  const root = repo(t, { "a/upload.ts": original, "b/avatar.tsx": renamed, "c/rows.ts": different });
  const result = scanDirectory(root, DEFAULT_SCAN);
  assert.equal(result.functions, 3);
  assert.equal(result.clusters.length, 1);
  assert.deepEqual(result.clusters[0].members.map(m => [m.file, m.name, m.line]), [
    ["a/upload.ts", "retryUpload", 1],
    ["b/avatar.tsx", "sendAvatar", 1],
  ]);
  assert.deepEqual(scanDirectory(root, DEFAULT_SCAN), result, "the same tree gives the same answer");
});

test("same shape without shared names is not a copy", t => {
  const list = (name, words) => `function ${name}() {\n  return {\n${words.map(w => `    ${w}: read${w}(),`).join("\n")}\n  };\n}\n`;
  const root = repo(t, {
    "a.js": list("one", [..."abcdefghijkl"]),
    "b.js": list("two", [..."mnopqrstuvwx"]),
  });
  assert.equal(scanDirectory(root, DEFAULT_SCAN).clusters.length, 0);
});

test("reads Go methods, Python indentation and the JavaScript function forms", () => {
  assert.deepEqual(names("a.go", `package a
func (s *Store) Get(ctx context.Context, f func(int) error) (map[string]interface{}, error) {
	go func() { s.run("}") }()
	return nil, nil
}
func Map[T any](in []T, opts struct{ A int }) interface{} { return \`{\` }
type F func(int) error
func external(x int) int
func (T) Bare() {}
func (*Box[T]) Generic() {}
func (b *Box[T]) Named() {}
func after() { _ = '{' }
`), ["Store.Get", "Map", "T.Bare", "Box.Generic", "Box.Named", "after"]);
  assert.deepEqual(names("a.py", `class A:
    async def one(self, x: dict = {"a": 1}) -> int:
        """Doc: string."""
        if x:
            return (1,
    2)

        return 2
    def two(self): return 1
def three():
    pass
x = 1
`), ["one", "two", "three"]);
  assert.deepEqual(names("a.tsx", `
function plain() { return /[/}]"/.test(x) ? \`\${a ? "}" : \`{\`}\` : 1; }
class A { constructor() { } get<T>(x: T): { a: T } { return { a: x }; } }
const typed: Handler<X> = async (e): Promise<void> => { if (e) { go(); } };
const view = () => { return <p title="x">Don't {name} stop</p>; };
useEffect(() => { while (x) { y(); } });
const after = function () { try { a(); } catch (e) { b(); } };
`), ["plain", "constructor", "get", "typed", "view", "useEffect", "after"]);
});

test("skips tests, generated files, vendored code and ignored files", t => {
  const root = repo(t, {
    "a.ts": original,
    "b.test.ts": original,
    "gen.ts": "// Code generated by x. DO NOT EDIT.\n" + original,
    "node_modules/x/index.js": original,
    "ignored/c.ts": original,
    ".gitignore": "ignored/\n",
  });
  execFileSync("git", ["init", "-q", root]);
  assert.equal(scanDirectory(root, DEFAULT_SCAN).files, 1);
  assert.equal(scanDirectory(root, { ...DEFAULT_SCAN, includeTests: true }).clusters.length, 1);
});

test("the index misses nothing that comparing every pair finds", () => {
  // Seeded, so a failure repeats.
  let seed = 7;
  const random = n => (seed = (seed * 48271) % 2147483647) % n;
  const statements = ["a = b;", "f(a, 1);", "if (a) { b(); }", "for (const x of a) c(x);", "return a ? b : 'c';", "a.b.c = [1, 2];", "try { a(); } catch { b(); }", "while (a < 3) a++;"];
  const bodies = Array.from({ length: 12 }, () => Array.from({ length: 12 + random(8) }, () => statements[random(statements.length)]));
  const functions = [];
  for (let i = 0; i < 120; i++) {
    const body = [...bodies[random(bodies.length)]];
    for (let edits = random(5); edits > 0; edits--) body[random(body.length)] = statements[random(statements.length)];
    functions.push(...extractFunctions(`f${i}.js`, `function f${i}() {\n${body.join("\n")}\n}`, 3));
  }
  const options = { ...DEFAULT_SCAN, similarity: 0.8 };
  const alike = (a, b) => {
    const left = [...b.grams];
    let shared = 0;
    for (const gram of a.grams) { const at = left.indexOf(gram); if (at >= 0) { left.splice(at, 1); shared++; } }
    const names = (2 * [...a.names].filter(n => b.names.has(n)).length) / (a.names.size + b.names.size);
    return (2 * shared) / (a.grams.length + b.grams.length) >= options.similarity && names >= 0.4;
  };
  const reported = findClones(functions, options).flatMap(c => c.members.map(m => m.file));
  const expected = functions.filter(a => functions.some(b => a !== b && alike(a, b))).map(fn => fn.file);
  assert.ok(expected.length > 20 && expected.length < functions.length);
  assert.deepEqual(reported.sort(), expected.sort(), "every copy is reported once");
});

test("a closure is not reported beside the function that holds it", t => {
  const wrapped = name => `export function ${name}() {\n  return new Promise((resolve, reject) => {\n${original.split("\n").slice(1, -2).join("\n")}\n  });\n}\n`;
  const root = repo(t, { "a.ts": wrapped("one"), "b.ts": wrapped("two") });
  const { clusters } = scanDirectory(root, DEFAULT_SCAN);
  assert.deepEqual(clusters.map(c => c.members.map(m => m.name)), [["one", "two"]]);
});

test("known copies grouped another way are not new", () => {
  const fn = name => ({ file: name + ".ts", name, line: 1, lines: 12, fingerprint: name });
  const result = groups => ({ files: 0, functions: 0, clusters: groups.map(g => ({ similarity: 1, removableLines: 0, members: g.map(fn) })) });
  const baseline = toBaseline(result([["a", "b"], ["c", "d"]]), DEFAULT_SCAN);
  assert.deepEqual(newClones(result([["a", "c"], ["b", "d"]]), baseline), []);
  // A new copy listed first, with a known copy's exact body, is still the new one.
  const copy = { ...fn("0"), fingerprint: "a" };
  const next = result([["a", "b"]]);
  next.clusters[0].members.unshift(copy);
  assert.deepEqual(newClones(next, baseline).map(c => c.added), [[copy]]);
});

test("--check fails on a new copy and names the function to reuse", t => {
  const root = repo(t, { "a/upload.ts": original, "b/avatar.tsx": renamed });
  assert.throws(() => scan(root, { check: true }), /no baseline.*--write-baseline/);
  assert.equal(scan(root, { writeBaseline: true }).code, 0);
  assert.deepEqual(scan(root, { check: true }), { code: 0, out: "No new duplicate functions.\n" });

  // Moving a known copy, or editing one enough that it stops matching, is fine.
  renameSync(path.join(root, "b/avatar.tsx"), path.join(root, "a/avatar.tsx"));
  assert.equal(scan(root, { check: true }).code, 0);

  writeFileSync(path.join(root, "third.ts"), original.replace("retryUpload", "uploadAgain"));
  const failed = scan(root, { check: true });
  assert.equal(failed.code, 1);
  assert.match(failed.out, /^third\.ts:1 uploadAgain duplicates a\/avatar\.tsx:1 sendAvatar\. Reuse/);
  const json = JSON.parse(scan(root, { check: true, output: "json" }).out);
  assert.equal(json.ok, false);
  assert.deepEqual(json.new[0].added.map(fn => fn.name), ["uploadAgain"]);

  assert.equal(scan(root, { writeBaseline: true }).code, 0);
  assert.equal(scan(root, { check: true }).code, 0);
});

test("a baseline keeps its settings and bad input is refused", t => {
  const root = repo(t, { "a.ts": original, "b.ts": renamed });
  scan(root, { writeBaseline: true, minLines: "30" });
  const file = path.join(root, ".ditto/duplicates.json");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).minLines, 30);
  assert.equal(scan(root, { check: true }).code, 0, "13-line copies are below the saved limit");
  assert.equal(JSON.parse(scan(root, { writeBaseline: true, output: "json" }).out).total, 0, "rewriting keeps the limit");
  assert.throws(() => scan(root, { check: true, minLines: "5" }), /settings saved/);
  assert.throws(() => scan(root, { check: true, writeBaseline: true }), /not both/);
  assert.throws(() => scan(root, { similarity: "0.85" }), /--similarity/);
  assert.throws(() => scan(path.join(root, "missing")), /not a directory/);
  writeFileSync(file, "{}");
  assert.throws(() => scan(root, { check: true }), /unknown format/);
  assert.equal(scan(root, { writeBaseline: true }).code, 0, "a broken baseline can be replaced");
  assert.equal(scan(root, { check: true }).code, 0);
});

test("the command runs without an account and sets the exit code", t => {
  const root = repo(t, { "a.ts": original });
  const cli = (...args) => spawnSync(process.execPath, [path.resolve("dist/entry.js"), "garden", "scan", root, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: root, DITTO_CONFIG_DIR: path.join(root, "none"), DITTO_CLI_AUTO_UPDATE: "0" },
  });
  assert.equal(cli("--write-baseline").status, 0);
  writeFileSync(path.join(root, "b.ts"), renamed);
  const failed = cli("--check");
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stdout, /duplicates/);
});
