/**
 * `heyditto workflows types`: TypeScript declarations for the globals a
 * workflow script step runs with (DITTO-3404), generated from the JSON Schemas
 * the `list_workflow_tools` MCP tool returns. The output is a global script
 * (no import/export) so a `.ditto/workflows/**\/*.ts` step module sees `tools`,
 * `mcp` and `console` without importing anything. `context` is deliberately
 * not declared: it is the default-exported step function's parameter.
 *
 * Output is deterministic (tools sorted by name, no timestamp) so
 * regenerating against an unchanged server is diff-free.
 */

/** One entry of list_workflow_tools' `tools` (contract). */
export interface WorkflowToolInfo {
  name: string;
  label?: string;
  group?: string;
  description?: string;
  returns?: string;
  parameters?: unknown;
  requiresApproval?: boolean;
  tier?: string;
}

/** list_workflow_tools' result (contract). */
export interface WorkflowToolsResult {
  tools?: WorkflowToolInfo[];
  unknown?: string[];
}

type Schema = Record<string, unknown>;

const IDENT_RE = /^[A-Za-z_$][\w$]*$/;
const INDENT = "  ";

function isObj(v: unknown): v is Schema {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function propKey(name: string): string {
  return IDENT_RE.test(name) ? name : JSON.stringify(name);
}

function literal(v: unknown): string {
  if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") return JSON.stringify(v);
  return "unknown";
}

function union(parts: string[]): string {
  const seen = [...new Set(parts)];
  if (seen.includes("unknown")) return "unknown";
  if (seen.length === 0) return "never";
  return seen.join(" | ");
}

function arrayOf(t: string): string {
  return /^[\w$."]+$/.test(t) ? `${t}[]` : `Array<${t}>`;
}

/** A JSDoc block (or nothing) at `pad`, with `*\/` neutralised. */
function jsdoc(lines: string[], pad: string): string {
  const body = lines.flatMap((l) => l.replace(/\*\//g, "*\\/").split("\n")).map((l) => l.trimEnd());
  while (body.length && !body[body.length - 1]) body.pop();
  if (body.length === 0) return "";
  if (body.length === 1) return `${pad}/** ${body[0]} */\n`;
  return `${pad}/**\n${body.map((l) => (l ? `${pad} * ${l}` : `${pad} *`)).join("\n")}\n${pad} */\n`;
}

/** JSON Schema to a TypeScript type expression; `depth` is the indentation of the enclosing line. */
export function schemaToTs(schema: unknown, depth = 0): string {
  if (schema === false) return "never";
  if (!isObj(schema)) return "unknown";
  if (schema.$ref !== undefined) return "unknown";
  let t = schemaCore(schema, depth);
  if (schema.nullable === true && t !== "unknown" && !t.split(" | ").includes("null")) t = `${t} | null`;
  return t;
}

function schemaCore(s: Schema, depth: number): string {
  if ("const" in s) return literal(s.const);
  if (Array.isArray(s.enum)) return union(s.enum.map(literal));
  for (const k of ["anyOf", "oneOf"] as const) {
    const alts = s[k];
    if (Array.isArray(alts)) return union(alts.map((a) => wrapUnionMember(schemaToTs(a, depth))));
  }
  if (Array.isArray(s.allOf)) {
    const parts = s.allOf.map((a) => schemaToTs(a, depth)).filter((p) => p !== "unknown");
    return parts.length ? [...new Set(parts)].map(wrapUnionMember).join(" & ") : "unknown";
  }
  if (Array.isArray(s.type)) {
    return union(s.type.map((ty) => wrapUnionMember(schemaToTs({ ...s, type: ty }, depth))));
  }
  switch (s.type) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array":
      return arrayOf(isObj(s.items) || s.items === false ? schemaToTs(s.items, depth) : "unknown");
    case "object":
      return objectType(s, depth);
    case undefined:
      return isObj(s.properties) ? objectType(s, depth) : "unknown";
    default:
      return "unknown";
  }
}

function wrapUnionMember(t: string): string {
  return t.includes(" | ") || t.includes(" & ") ? `(${t})` : t;
}

function objectType(s: Schema, depth: number): string {
  const props = isObj(s.properties) ? s.properties : {};
  const required = new Set(Array.isArray(s.required) ? s.required.filter((r): r is string => typeof r === "string") : []);
  const names = Object.keys(props);
  const extra = s.additionalProperties;
  const hasExtra = extra === true || isObj(extra);
  if (names.length === 0) {
    if (isObj(extra)) return `Record<string, ${schemaToTs(extra, depth)}>`;
    if (extra === false) return "Record<string, never>";
    return "Record<string, unknown>";
  }
  const pad = INDENT.repeat(depth + 1);
  let out = "{\n";
  for (const name of names) {
    const p = props[name];
    const doc: string[] = [];
    if (isObj(p) && typeof p.description === "string" && p.description.trim()) doc.push(p.description.trim());
    if (isObj(p) && p.default !== undefined) doc.push(`@default ${JSON.stringify(p.default)}`);
    out += jsdoc(doc, pad);
    out += `${pad}${propKey(name)}${required.has(name) ? "" : "?"}: ${schemaToTs(p, depth + 1)};\n`;
  }
  // An index signature must accept every declared property's type.
  if (hasExtra) out += `${pad}[key: string]: unknown;\n`;
  return `${out}${INDENT.repeat(depth)}}`;
}

/** True when a call can omit its arguments object (no required properties). */
function argsOptional(schema: unknown): boolean {
  if (!isObj(schema)) return true;
  if (Array.isArray(schema.required) && schema.required.length > 0) return false;
  // `{}` must satisfy a composed schema: some alternative, and every conjunct.
  for (const k of ["anyOf", "oneOf"] as const) {
    const alts = schema[k];
    if (Array.isArray(alts) && alts.length > 0 && alts.every((a: unknown) => !argsOptional(a))) return false;
  }
  if (Array.isArray(schema.allOf) && schema.allOf.some((a: unknown) => !argsOptional(a))) return false;
  return true;
}

/** Generates the `.d.ts` text for `tools`. */
export function generateWorkflowTypes(tools: WorkflowToolInfo[], opts: { space?: string } = {}): string {
  const sorted = [...tools].filter((t) => t && typeof t.name === "string" && t.name).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const lines: string[] = [
    "// Generated by `heyditto workflows types`. Do not edit; regenerate it instead.",
    `// Tool declarations for Ditto workflow script steps${opts.space ? ` in space ${opts.space}` : ""}.`,
    "// A step module default-exports its step function; `context` is that function's parameter.",
    "",
    "interface DittoToolArgs {",
  ];
  for (const t of sorted) {
    const doc = t.label && t.label !== t.name ? [t.label] : [];
    const head = jsdoc(doc, INDENT);
    if (head) lines.push(head.trimEnd());
    lines.push(`${INDENT}${JSON.stringify(t.name)}: ${schemaToTs(t.parameters ?? { type: "object" }, 1)};`);
  }
  lines.push("}", "", "interface DittoWorkflowTools {");
  for (const t of sorted) {
    // `call` is the generic dispatcher; a tool by that name is reached through it.
    if (t.name === "call") continue;
    const doc: string[] = [];
    if (t.description?.trim()) doc.push(t.description.trim());
    if (t.group || t.tier) doc.push("", [t.group ? `Group: ${t.group}.` : "", t.tier ? `Tier: ${t.tier}.` : ""].filter(Boolean).join(" "));
    if (t.requiresApproval) doc.push("", "Requires approval: list it in the step's auto_approve_tools for unattended runs.");
    if (t.returns?.trim()) doc.push(`@returns ${t.returns.trim()}`);
    const head = jsdoc(doc, INDENT);
    if (head) lines.push(head.trimEnd());
    const key = JSON.stringify(t.name);
    lines.push(`${INDENT}${propKey(t.name)}(args${argsOptional(t.parameters) ? "?" : ""}: DittoToolArgs[${key}]): any;`);
  }
  lines.push(
    `${INDENT}/** Calls any tool by name, e.g. tools.call("${(sorted[0]?.name ?? "tool_name").replace(/\*\//g, "*\\/")}", { ... }). */`,
    `${INDENT}call<K extends keyof DittoToolArgs>(name: K, args: DittoToolArgs[K]): any;`,
    "}",
    "",
    "/** The tools this step may call (its allowed_tools). Calls are synchronous. */",
    "declare const tools: DittoWorkflowTools;",
    ...(sorted.some(t => t.name === "execute_budgeted_agent_job") ? [
      "/** Only for workflow scripts with [billing] and execute_budgeted_agent_job. No secret values. */",
      'declare const workflowBilling: Readonly<DittoToolArgs["execute_budgeted_agent_job"]["billing"]>;',
    ] : []),
    "/** Alias of `tools`. */",
    "declare const mcp: DittoWorkflowTools;",
    "/** Writes to the step's run log. */",
    "declare const console: { log(...args: unknown[]): void };",
    "",
  );
  return lines.join("\n");
}
