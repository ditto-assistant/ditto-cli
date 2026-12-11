/**
 * Remembers `heyditto host start` results by request id across separate CLI
 * runs, so a host that retries a frame (Ditto Desktop after a lost reply)
 * gets the first result back instead of a second session. One file per
 * request under the config dir, created exclusively so concurrent retries
 * cannot both launch; kept for the protocol's retry window.
 */
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeSync } from "node:fs";
import path from "node:path";
import type { SessionStartResultFrame } from "./protocol.js";

export type StoredStart = Omit<SessionStartResultFrame, "type"> & { pid?: number };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function startOnce(requestId: string, dir: string, retentionMs: number, run: () => StoredStart, now = Date.now()): StoredStart {
  // An id that is not a UUID is refused by the planner; nothing to remember.
  if (!UUID.test(requestId)) return run();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    try {
      if (now - statSync(file).mtimeMs > retentionMs) rmSync(file, { force: true });
    } catch {
      // Another run removed it first.
    }
  }
  const file = path.join(dir, `${requestId.toLowerCase()}.json`);
  let fd: number;
  try {
    fd = openSync(file, "wx", 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    try {
      const stored = JSON.parse(readFileSync(file, "utf8")) as { result?: StoredStart };
      if (stored.result) return stored.result;
    } catch {
      // Still being written by the run that owns it.
    }
    return { requestId, ok: false, error: { code: "busy", message: "This request is already being started on this machine." } };
  }
  let result: StoredStart;
  try {
    result = run();
  } catch (err) {
    result = { requestId, ok: false, error: { code: "launch_failed", message: err instanceof Error ? err.message : String(err) } };
  }
  try {
    writeSync(fd, JSON.stringify({ result }));
  } finally {
    closeSync(fd);
  }
  return result;
}
