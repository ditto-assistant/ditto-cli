import { realpath, stat } from "node:fs/promises";
import path from "node:path";

/** Why a file referenced from `.ditto/` was refused. */
export type DittoFileProblem =
  | { kind: "ditto-escapes-repo" }
  | { kind: "unreadable"; message: string }
  | { kind: "escapes-ditto" }
  | { kind: "not-a-file" };

/**
 * Resolves `rel` (relative to `baseDir`) to a regular file whose REAL path is
 * inside the repository's `.ditto/` directory. The check runs on the resolved
 * path: a symlink checked in under `.ditto/` that points at ~/.ssh or a
 * credentials file would otherwise pass a lexical check and send that file's
 * contents to the server.
 *
 * `dittoDir` is the repository's `.ditto` directory; the boundary is anchored
 * to the repository (its parent), not to wherever `.ditto/` resolves, so a
 * `.ditto` that is itself a symlink to another directory cannot become the
 * boundary.
 */
export async function resolveDittoFile(dittoDir: string, baseDir: string, rel: string): Promise<{ file: string } | { problem: DittoFileProblem }> {
  // Every filesystem step is inside the try: a directory or file that vanishes
  // mid-check is an "unreadable" problem, never a rejected promise.
  try {
    const repoRoot = await realpath(path.resolve(dittoDir, ".."));
    const realDitto = await realpath(path.resolve(dittoDir));
    if (!realDitto.startsWith(repoRoot + path.sep)) return { problem: { kind: "ditto-escapes-repo" } };
    const file = await realpath(path.resolve(baseDir, rel));
    if (!file.startsWith(realDitto + path.sep)) return { problem: { kind: "escapes-ditto" } };
    if (!(await stat(file)).isFile()) return { problem: { kind: "not-a-file" } };
    return { file };
  } catch (e) {
    return { problem: { kind: "unreadable", message: (e as Error).message } };
  }
}
