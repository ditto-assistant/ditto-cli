/**
 * Remembers `heyditto host start` results by request id across separate CLI
 * runs, so a host that retries a frame (Ditto Desktop after a lost reply)
 * gets the first result back instead of a second session. One file per
 * request under the config dir, created exclusively so concurrent retries
 * cannot both launch; kept for the protocol's retry window.
 *
 * The record moves through three states, each written before the next step:
 *   claim     a process owns the request (its pid)
 *   launched  the session process was spawned (its session id and pid)
 *   result    the final answer
 * A retry returns a result, and treats `launched` as started: it never spawns
 * a second session. Only a claim whose owner is gone, with nothing launched,
 * is taken over, under an exclusive takeover lock with a re-check, so two
 * retries can never both take over the same claim.
 */
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import type { SessionStartResultFrame } from "./protocol.js";

export type StoredStart = Omit<SessionStartResultFrame, "type"> & { pid?: number };

interface StartRecord {
  claim?: { pid: number; at: number };
  launched?: { sessionId: string; pid?: number };
  result?: StoredStart;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A claim or lock file still empty after this long was left by a crash between create and write. */
const EMPTY_GRACE_MS = 10_000;

export interface StartOnceDeps {
  now?: number;
  /** Whether a process still exists (default: signal 0). */
  alive?: (pid: number) => boolean;
  pid?: number;
}

/** Called by `run` right after spawning, before it learns whether the spawn worked. */
export type MarkLaunched = (launched: { sessionId: string; pid?: number }) => void;

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readRecord(file: string): StartRecord | undefined {
  try {
    const text = readFileSync(file, "utf8");
    return text ? (JSON.parse(text) as StartRecord) : {};
  } catch {
    return undefined;
  }
}

function busy(requestId: string): StoredStart {
  return { requestId, ok: false, error: { code: "busy", message: "This request is already being started on this machine." } };
}

/** The answer a record already holds, if any. */
function answer(requestId: string, record: StartRecord | undefined): StoredStart | undefined {
  if (record?.result) return record.result;
  if (record?.launched) return { requestId, ok: true, sessionId: record.launched.sessionId, ...(record.launched.pid ? { pid: record.launched.pid } : {}) };
  return undefined;
}

function createExclusive(file: string, content: string): boolean {
  let fd: number;
  try {
    fd = openSync(file, "wx", 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
  return true;
}

function sameClaim(a: StartRecord | undefined, b: StartRecord | undefined): boolean {
  return Boolean(a?.claim && b?.claim && a.claim.pid === b.claim.pid && a.claim.at === b.claim.at);
}

export async function startOnce(
  requestId: string,
  dir: string,
  retentionMs: number,
  run: (markLaunched: MarkLaunched) => Promise<StoredStart>,
  deps: StartOnceDeps = {},
): Promise<StoredStart> {
  const now = deps.now ?? Date.now();
  const alive = deps.alive ?? processAlive;
  const ownPid = deps.pid ?? process.pid;
  // An id that is not a UUID is refused by the planner; nothing to remember.
  if (!UUID.test(requestId)) return run(() => undefined);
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
  const claim = JSON.stringify({ claim: { pid: ownPid, at: now } } satisfies StartRecord);

  if (!createExclusive(file, claim)) {
    const seen = readRecord(file);
    const done = answer(requestId, seen);
    if (done) return done;
    if (!abandoned(file, seen, now, alive)) return busy(requestId);
    // Take the dead claim over under an exclusive lock, re-checking that the
    // file still holds the very claim we judged abandoned.
    const lock = `${file}.takeover`;
    const lockRecord = readRecord(lock);
    if (lockRecord !== undefined && abandoned(lock, lockRecord, now, alive)) rmSync(lock, { force: true });
    if (!createExclusive(lock, claim)) return busy(requestId);
    try {
      const current = readRecord(file);
      const doneNow = answer(requestId, current);
      if (doneNow) return doneNow;
      const stillStale = seen?.claim ? sameClaim(seen, current) : current !== undefined && !current.claim && abandoned(file, current, now, alive);
      if (!stillStale) return busy(requestId);
      rmSync(file, { force: true });
      if (!createExclusive(file, claim)) return busy(requestId);
    } finally {
      rmSync(lock, { force: true });
    }
  }

  const save = (record: StartRecord) => {
    try {
      writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
    } catch {
      // The session ran; a failed record only costs retry deduplication.
    }
  };
  let result: StoredStart;
  try {
    result = await run((launched) => save({ claim: { pid: ownPid, at: now }, launched }));
  } catch (err) {
    result = { requestId, ok: false, error: { code: "launch_failed", message: err instanceof Error ? err.message : String(err) } };
  }
  save({ result });
  return result;
}

/** Whether a claim (or lock) record was left by a process that is gone. */
function abandoned(file: string, record: StartRecord | undefined, now: number, alive: (pid: number) => boolean): boolean {
  if (record?.claim) return !alive(record.claim.pid);
  try {
    return now - statSync(file).mtimeMs > EMPTY_GRACE_MS;
  } catch {
    return true;
  }
}
