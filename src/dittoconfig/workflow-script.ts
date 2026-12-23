/**
 * TypeScript script steps (DITTO-3404). A workflow script step runs as the
 * body of a synchronous function in Ditto's goja sandbox: `tools` (alias
 * `mcp`) and `context` (the step input) are globals and a top-level `return`
 * sets the step output. goja has no modules and no TypeScript, so a `.ts`
 * `script_file` is authored as a module whose default export is the step
 * function, and compiled here into that body:
 *
 *   export default function main(context: Ctx): Out { ... }
 *
 * becomes
 *
 *   function main(context    )      { ... }
 *   const __step = main;
 *   return __step(typeof context === 'undefined' ? undefined : context);
 *
 * The executor binds `context` only when a step has input; the first step of a
 * run has none, so the call reads it through `typeof` and passes `undefined`
 * there instead of throwing a ReferenceError.
 *
 * Types are erased with Node's built-in `stripTypeScriptTypes`, which replaces
 * them with whitespace, so line and column numbers in a runtime error still
 * point into the `.ts` file. Strip-only mode refuses TypeScript that needs
 * code generation (enum, namespace, parameter properties); those are reported
 * as validation problems.
 */
import { stripTypeScriptTypes } from "node:module";

/** The globals a step body runs with, in the order the parse check binds them. */
const STEP_GLOBALS = ["tools", "mcp", "context", "console"] as const;

/**
 * Calls `stripTypeScriptTypes` without letting its one-time ExperimentalWarning
 * (still experimental on every Node in `engines`, 22 through 26) reach the
 * user's terminal. Only that warning is swallowed; anything else passes through.
 */
function stripTypes(source: string): string {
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

/** Line-anchored `export default …` (the step function is a top-level declaration). */
const EXPORT_DEFAULT_RE = /^([ \t]*)export[ \t]+default[ \t]+/gm;
/** A remaining top-level `import` statement (not `import(` or `import.meta`). */
const IMPORT_RE = /^[ \t]*import(?=[\s{*"'])/m;
/** Any other remaining `export` (type-only exports were already erased). */
const EXPORT_RE = /^[ \t]*export\b/m;

/**
 * Compiles a `.ts` step module into the script body the server stores, or
 * returns a one-line problem for the validation error.
 */
export function compileTsStepScript(source: string): { script: string } | { problem: string } {
  let js: string;
  try {
    js = stripTypes(source);
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    const msg = err.message.split("\n")[0];
    if (err.code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") return { problem: `${msg}; script steps support type annotations only (no enum, namespace or parameter properties)` };
    return { problem: `invalid TypeScript: ${msg}` };
  }

  const defaults = [...js.matchAll(EXPORT_DEFAULT_RE)];
  if (defaults.length === 0) return { problem: "a .ts script must `export default` the step function: export default function main(context: Ctx) { ... }" };
  if (defaults.length > 1) return { problem: "a .ts script may have only one `export default`" };

  const m = defaults[0];
  const at = m.index;
  const head = js.slice(0, at);
  const rest = js.slice(at + m[0].length);

  let body: string;
  let trailer: string;
  const fn = /^function\b\s*(\*?)\s*([A-Za-z_$][\w$]*)?/.exec(rest);
  // `(?:\(\s*)*` also sees through parentheses: export default (async () => …).
  if (/^(?:\(\s*)*async\b/.test(rest)) return { problem: "the step function must be synchronous: workflow scripts cannot await" };
  if (/^(?:\(\s*)*class\b/.test(rest)) return { problem: "the step function must be a plain synchronous function, not a class" };
  // A literal is not callable (no paren skipping: `({ a }) => …` is an arrow).
  if (/^(?:[-+]?\d|["'`{[]|(?:null|true|false|undefined)\b)/.test(rest)) return { problem: "the default export must be the step function, not a value" };
  if (fn?.[1]) return { problem: "the step function cannot be a generator" };
  if (fn && fn[2]) {
    // A named declaration stays a hoisted declaration.
    body = `${head}${m[1]}${rest}`;
    trailer = fn[2] === "__step" ? "return __step(typeof context === 'undefined' ? undefined : context);" : `const __step = ${fn[2]};\nreturn __step(typeof context === 'undefined' ? undefined : context);`;
  } else if (fn) {
    // `export default function (…)`: name it so it stays a declaration.
    body = `${head}${m[1]}function __step${rest.slice(fn[0].length)}`;
    trailer = "return __step(typeof context === 'undefined' ? undefined : context);";
  } else {
    // `export default (context) => …` or any other expression.
    body = `${head}${m[1]}const __step = ${rest}`;
    trailer = ";\nreturn __step(typeof context === 'undefined' ? undefined : context);";
  }
  const script = `${body.replace(/\s*$/, "")}\n${trailer}\n`;

  // The result must parse as a function body. A real import or extra export
  // fails here; the line checks only pick the message, so import- or
  // export-like text inside a template literal is not refused.
  try {
    new Function(...STEP_GLOBALS, script);
  } catch (e) {
    if (IMPORT_RE.test(js)) return { problem: "a .ts script cannot import modules (workflow scripts have no module system); `import type` is fine" };
    if (EXPORT_RE.test(head) || EXPORT_RE.test(rest)) {
      return { problem: "a .ts script may export only its default step function (and types); move helpers into the file without `export`" };
    }
    return { problem: `the compiled script does not parse as a step body: ${(e as Error).message}` };
  }
  return { script };
}
