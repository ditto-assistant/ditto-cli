import { readFileSync, statSync } from "node:fs";
import path from "node:path";

/** Finds `command` on PATH (with PATHEXT on Windows). */
export function whichSync(command: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const dirs = (env.PATH ?? env.Path ?? "").split(platform === "win32" ? ";" : ":").filter(Boolean);
  const exts = platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext.toLowerCase());
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // not here
      }
    }
  }
  return undefined;
}

export interface Invocation {
  command: string;
  args: string[];
}

/**
 * What to actually spawn for a harness command. POSIX resolves a bare name
 * itself. Windows does not: a pseudo-terminal needs the full file name, and
 * neither it nor `child_process.spawn` can run the `.cmd` shim npm installs.
 * The shim is read for the program it wraps instead of going through cmd.exe,
 * whose quoting cannot carry the JSON and prompts we pass as arguments. A
 * command that cannot be resolved is returned as given, so the caller's usual
 * "not on your PATH" error still applies.
 */
export function resolveInvocation(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Invocation {
  if (platform !== "win32") return { command, args };
  const file = /[\\/]/.test(command) ? command : whichSync(command, env, platform);
  if (!file) return { command, args };
  if (!/\.(cmd|bat)$/i.test(file)) return { command: file, args };
  const target = shimTarget(file);
  if (!target) return { command, args };
  if (/\.exe$/i.test(target)) return { command: target, args };
  return { command: process.execPath, args: [target, ...args] };
}

/** The .exe or Node script an npm/pnpm `.cmd` shim runs, from its `"%dp0%\…" %*` line. */
function shimTarget(shim: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(shim, "utf8");
  } catch {
    return undefined;
  }
  const match = /"%(?:~dp0|dp0%)\\?([^"%]+\.(?:exe|[cm]?js))"\s+%\*/i.exec(text);
  return match ? path.join(path.dirname(shim), ...match[1].split(/[\\/]/)) : undefined;
}
