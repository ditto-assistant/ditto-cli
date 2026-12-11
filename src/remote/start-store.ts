/**
 * Remembers `heyditto host start` results by request id across separate CLI
 * runs, so a host that retries a frame (Ditto Desktop after a lost reply)
 * gets the first result back instead of a second session. One file per
 * request under the config dir, created exclusively so concurrent retries
 * cannot both launch; kept for the protocol's retry window.
 *
 * A claim records the claiming process. If that process is gone and no
 * result was written (it crashed mid-start), the claim is abandoned and a
 * retry takes it over instead of answering `busy` until the window ends.
 */
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import type { SessionStartResultFrame } from "./protocol.js";

export type StoredStart = Omit<SessionStartResultFrame, "type"> & { pid?: number };

interface Record {
  claim?: { pid: number; at: number };
  result?: StoredStart;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A claim file still empty after this long was left by a crash between create and write. */
const EMPTY_CLAIM_GRACE_MS = 10_000;

export interface StartOnceDeps {
  now?: number;
  /** Whether a process still exists (default: signal 0). */
  alive?: (pid: number) => boolean;
  pid?: number;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function read(file: string): Record | undefined {
  try {
    const text = readFileSync(file, "utf8");
    return text ? (JSON.parse(text) as Record) : {};
  } catch {
    return undefined;
  }
}

export function startOnce(requestId: string, dir: string, retentionMs: number, run: () => StoredStart, deps: StartOnceDeps = {}): StoredStart {
  const now = deps.now ?? Date.now();
  const alive = deps.alive ?? processAlive;
  const ownPid = deps.pid ?? process.pid;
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
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number;
    try {
      fd = openSync(file, "wx", 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const record = read(file);
      if (record?.result) return record.result;
      const abandoned = record?.claim
        ? !alive(record.claim.pid)
        : (() => {
            try {
              return now - statSync(file).mtimeMs > EMPTY_CLAIM_GRACE_MS;
            } catch {
              return true;
            }
          })();
      if (abandoned && attempt === 0) {
        rmSync(file, { force: true });
        continue;
      }
      return { requestId, ok: false, error: { code: "busy", message: "This request is already being started on this machine." } };
    }
    try {
      writeSync(fd, JSON.stringify({ claim: { pid: ownPid, at: now } } satisfies Record));
    } finally {
      closeSync(fd);
    }
    let result: StoredStart;
    try {
      result = run();
    } catch (err) {
      result = { requestId, ok: false, error: { code: "launch_failed", message: err instanceof Error ? err.message : String(err) } };
    }
    try {
      writeFileSync(file, JSON.stringify({ result } satisfies Record), { mode: 0o600 });
    } catch {
      // The session ran; a failed record only costs retry deduplication.
    }
    return result;
  }
  return { requestId, ok: false, error: { code: "busy", message: "This request is already being started on this machine." } };
}
