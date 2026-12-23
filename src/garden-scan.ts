import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Command, Option } from "commander";
import { DEFAULT_SCAN, newClones, parseBaseline, scanDirectory, toBaseline, type CloneBaseline, type FunctionRef, type ScanOptions } from "./clone-scan.js";
import { terminalSafe } from "./terminal-text.js";

const BASELINE = ".ditto/duplicates.json";

type Flags = {
  minLines?: string;
  minCopies?: string;
  similarity?: string;
  includeTests?: boolean;
  limit: string;
  baseline: string;
  writeBaseline?: boolean;
  check?: boolean;
  output?: string;
};

function whole(flag: string, value: string, min: number, max: number): number {
  const n = Number(value);
  if (!/^\d+$/.test(value) || n < min || n > max) throw new Error(`${flag} must be a whole number from ${min} to ${max}`);
  return n;
}

function readBaseline(file: string): CloneBaseline | undefined {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  return parseBaseline(text);
}

// One group per line keeps diffs readable and merges simple.
function formatBaseline({ clusters, ...settings }: CloneBaseline): string {
  const head = JSON.stringify(settings, null, 2).slice(0, -2);
  return `${head},\n  "clusters": [${clusters.map(c => "\n    " + JSON.stringify(c)).join(",")}\n  ]\n}\n`;
}

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const place = (fn: FunctionRef) => terminalSafe(`${fn.file}:${fn.line} ${fn.name}`);

export function runGardenScan(directory: string, flags: Flags, write: (text: string) => void): number {
  const root = path.resolve(directory);
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${directory} is not a directory`);
  if (flags.check && flags.writeBaseline) throw new Error("use --check or --write-baseline, not both");
  const limit = whole("--limit", flags.limit, 1, 10_000);
  const json = flags.output === "json" || flags.output === "raw";
  const file = path.resolve(root, flags.baseline);
  let saved: CloneBaseline | undefined;
  if (flags.check || flags.writeBaseline) {
    // Writing replaces a broken baseline. Checking against one must fail.
    try { saved = readBaseline(file); } catch (err) { if (flags.check) throw err; }
  }
  if (flags.check && !saved) throw new Error(`no baseline at ${flags.baseline}. Create it with: heyditto garden scan --write-baseline`);
  // A baseline only means something at the settings it was taken with.
  if (flags.check && (flags.minLines ?? flags.minCopies ?? flags.similarity ?? flags.includeTests) !== undefined) {
    throw new Error("--check uses the settings saved in the baseline. Change them with --write-baseline");
  }
  const base: ScanOptions = saved ?? DEFAULT_SCAN;
  const options: ScanOptions = {
    minLines: flags.minLines === undefined ? base.minLines : whole("--min-lines", flags.minLines, 3, 1000),
    minCopies: flags.minCopies === undefined ? base.minCopies : whole("--min-copies", flags.minCopies, 2, 100),
    similarity: flags.similarity === undefined ? base.similarity : whole("--similarity", flags.similarity, 60, 100) / 100,
    includeTests: flags.includeTests ?? base.includeTests,
  };
  const result = scanDirectory(root, options);

  if (saved && flags.check) {
    const found = newClones(result, saved);
    if (json) write(JSON.stringify({ ok: !found.length, new: found }) + "\n");
    else if (!found.length) write("No new duplicate functions.\n");
    else {
      for (const { added, existing } of found) {
        for (const fn of added) {
          const other = existing[0] ?? added.find(o => o !== fn)!;
          write(`${place(fn)} duplicates ${place(other)}. Reuse one function instead.\n`);
        }
      }
      write(`If a copy is intended, accept it with: heyditto garden scan --write-baseline\n`);
    }
    return found.length ? 1 : 0;
  }

  if (flags.writeBaseline) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, formatBaseline(toBaseline(result, options)));
  }
  const shown = result.clusters.slice(0, limit);
  if (json) {
    write(JSON.stringify({ files: result.files, functions: result.functions, total: result.clusters.length, clusters: shown }) + "\n");
    return 0;
  }
  const removable = result.clusters.reduce((sum, c) => sum + c.removableLines, 0);
  write(`${plural(result.functions, "function")} in ${plural(result.files, "file")}: ${plural(result.clusters.length, "duplicate group")}, about ${plural(removable, "repeated line")}\n`);
  for (const c of shown) {
    write(`\n${c.members.length} copies, ${Math.round(c.similarity * 100)}% alike, about ${plural(c.removableLines, "repeated line")}\n`);
    for (const fn of c.members) write(`  ${place(fn)} (${plural(fn.lines, "line")})\n`);
  }
  if (shown.length < result.clusters.length) write(`\n${result.clusters.length - shown.length} more. Raise --limit to see them.\n`);
  if (flags.writeBaseline) write(`\nSaved ${flags.baseline}. Run heyditto garden scan --check to fail on new copies.\n`);
  return 0;
}

export function registerGardenScan(garden: Command, output: () => Option) {
  garden.command("scan [directory]")
    .description("find near-identical functions in TypeScript, JavaScript, Go and Python (runs locally, no account or model)")
    .option("--min-lines <n>", `ignore shorter functions (default ${DEFAULT_SCAN.minLines})`)
    .option("--min-copies <n>", `smallest group to report (default ${DEFAULT_SCAN.minCopies})`)
    .option("--similarity <percent>", `how alike two functions must be, 60 to 100 (default ${DEFAULT_SCAN.similarity * 100})`)
    .option("--include-tests", "also scan test files")
    .option("--limit <n>", "groups to print, largest first", "20")
    .option("--baseline <file>", "known duplicates, relative to the directory", BASELINE)
    .option("--write-baseline", "accept today's duplicates as known")
    .option("--check", "exit 1 if there is a duplicate the baseline does not know")
    .addOption(output())
    .action((directory: string | undefined, flags: Flags) => {
      // Closing the pipe early, as `| head` does, is not an error.
      process.stdout.on("error", err => { if ((err as NodeJS.ErrnoException).code === "EPIPE") process.exit(); throw err; });
      const code = runGardenScan(directory ?? ".", flags, text => process.stdout.write(text));
      if (code) process.exitCode = code;
    });
}
