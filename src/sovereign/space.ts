/**
 * One agent's view of one sovereign space (DITTO-4967).
 *
 * The connector keeps its keys and its place in the key chain on disk, and the
 * memories in this process only. What the relay says is checked against the
 * account and space that the owner confirmed with the check code.
 */
import { existsSync, readdirSync } from "node:fs";
import { chmod, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { apiBaseURL, clientHeaders, configDir } from "../config.js";
import { withAuthFileLock, writeConfigFileAtomically } from "../store.js";
import {
  type AgentGrant,
  agentKeys,
  type AgentIdentity,
  type Chain,
  checkCode,
  connectCode,
  decodeEnvelope,
  fromB64,
  newAgentIdentity,
  newChain,
  type Op,
  OP_CHANGES,
  OP_SNAPSHOT,
  openEnvelope,
  openGrant,
  requestHeaders,
  type RosterEntry,
  sameCheckCode,
  sealEnvelope,
  SovereignWireError,
  verifyGrant,
  verifyRoster,
  type Writer,
} from "./wire.js";

const BASE = "/api/v6/sovereign/agent/";
const MEMORY_PREFIX = "memory:";
/** Which space this is. Only the owner's devices may write it. */
const SPACE_INFO_PREFIX = "space-info:";
/**
 * The latest time that counts for something an agent wrote, so that the owner
 * can always write a later one. The app has the same limit (`MAX_AGENT_TIME`):
 * both must order the same writes in the same way.
 */
const MAX_AGENT_TIME = Date.UTC(2100, 0);
const TIMEOUT_MS = 30_000;

export class SovereignSpaceError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "SovereignSpaceError";
  }
}

interface Pinned {
  userId: string;
  rootIdentityPub: string;
  /** Hex. */
  namespaceId: string;
}
/** On disk, readable by this user only. */
interface ConnectionFile extends AgentIdentity {
  version: 1;
  apiBase: string;
  createdAt: string;
  pinned?: Pinned;
  chain?: Chain;
  /** Sealed and maybe not sent yet. Sent again as it is, never sealed twice for one epoch. */
  pending?: { raw: string; epoch: number; ops: Op[]; now: number };
}

interface PullPage extends Record<string, unknown> {
  userId: string;
  rootIdentityPub: string;
  namespaceId: string;
  roster: RosterEntry[];
  agents: AgentGrant[];
  envelopes: { envelope: string; relayCursor: number }[];
  nextCursor: number;
}

interface Row {
  id: string;
  value: Record<string, unknown> | null;
  deleted: boolean;
  updatedAt: number;
  by: string;
}

export interface SpaceMemory {
  id: string;
  text: string;
  updatedAt: string;
}

const connectionsDir = () => path.join(configDir(), "sovereign");

function fileFor(name: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name))
    throw new SovereignSpaceError("A connection name has up to 40 lowercase letters, digits and dashes.", "bad_name");
  return path.join(connectionsDir(), `${name}.json`);
}

export const listConnections = (): string[] =>
  existsSync(connectionsDir())
    ? readdirSync(connectionsDir()).filter((file) => /^[a-z0-9-]+\.json$/.test(file)).map((file) => file.slice(0, -5)).sort()
    : [];

const notConnected = (name: string) =>
  new SovereignSpaceError(`No connection named "${name}". Run: heyditto sovereign connect --name ${name}`, "not_connected");

export class SovereignSpace {
  #cursor = 0;
  #rows = new Map<string, Row>();
  #receivers = new Map<string, Chain>();
  #epochKeys = new Map<number, Buffer>();
  #refreshing: Promise<void> | undefined;

  private constructor(
    readonly name: string,
    private readonly file: string,
    private data: ConnectionFile,
  ) {}

  static async open(name: string): Promise<SovereignSpace> {
    const file = fileFor(name);
    return new SovereignSpace(name, file, await SovereignSpace.#read(file, name));
  }

  /** Make the keys of a new connection, or return the one that is there. */
  static async create(name: string): Promise<SovereignSpace> {
    const file = fileFor(name);
    const data = await withAuthFileLock(file, async () => {
      if (existsSync(file)) return SovereignSpace.#read(file, name);
      // The lock above has made the directory if it was missing.
      await chmod(connectionsDir(), 0o700);
      const made: ConnectionFile = { version: 1, apiBase: apiBaseURL(), createdAt: new Date().toISOString(), ...newAgentIdentity() };
      await writeConfigFileAtomically(file, made);
      return made;
    });
    return new SovereignSpace(name, file, data);
  }

  static async #read(file: string, name: string): Promise<ConnectionFile> {
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw notConnected(name);
      throw error;
    }
    const data = JSON.parse(raw) as ConnectionFile;
    if (data.version !== 1) throw new SovereignSpaceError("This connection was made by a newer CLI. Update with: heyditto update", "newer_cli");
    return data;
  }

  get confirmed(): boolean {
    return this.data.pinned !== undefined;
  }
  get agentId(): string {
    return this.data.agentId;
  }
  get connectCode(): string {
    return connectCode(this.data);
  }

  /** Forget the keys here. The owner removes the agent's access in the app. */
  async disconnect(): Promise<void> {
    await withAuthFileLock(this.file, () => rm(this.file, { force: true }));
  }

  /**
   * Trust the account and space behind this check code, and no other. Without
   * this step the relay could hand the agent a space of somebody else's.
   */
  async confirm(typed: string): Promise<void> {
    const page = await this.#pull(0, 1);
    const root = {
      userId: page.userId,
      rootIdentityPub: page.rootIdentityPub,
      namespaceId: fromB64(page.namespaceId, 32).toString("hex"),
    };
    if (!sameCheckCode(typed, checkCode(root, this.data)))
      throw new SovereignSpaceError("That check code doesn't match this agent. Copy it again from the Ditto app.", "wrong_check_code");
    await this.#update((data) => {
      data.pinned = root;
    });
  }

  async list(limit = 50): Promise<SpaceMemory[]> {
    await this.refresh();
    return this.#memories().slice(0, limit);
  }

  async search(query: string, limit = 10): Promise<SpaceMemory[]> {
    await this.refresh();
    const words = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])];
    if (words.length === 0) return [];
    const phrase = query.trim().toLowerCase();
    return this.#memories()
      .map((memory) => {
        const text = memory.text.toLowerCase();
        const found = words.filter((word) => text.includes(word)).length;
        return { memory, score: found / words.length + (text.includes(phrase) ? 1 : 0) };
      })
      .filter((hit) => hit.score > 0)
      .sort((a, b) => b.score - a.score || (a.memory.updatedAt < b.memory.updatedAt ? 1 : -1))
      .slice(0, limit)
      .map((hit) => hit.memory);
  }

  async save(text: string): Promise<SpaceMemory> {
    const id = MEMORY_PREFIX + randomUUID();
    await this.#write({ id, value: { text } });
    return this.#one(id);
  }

  async update(id: string, text: string): Promise<SpaceMemory> {
    await this.refresh();
    this.#one(id);
    await this.#write({ id, value: { ...this.#rows.get(id)!.value, text } });
    return this.#one(id);
  }

  async remove(id: string): Promise<void> {
    await this.refresh();
    this.#one(id);
    await this.#write({ id, value: null, deleted: true });
  }

  #one(id: string): SpaceMemory {
    const found = this.#memories().find((memory) => memory.id === id);
    if (!found) throw new SovereignSpaceError("There is no memory with that id in this space.", "unknown_memory");
    return found;
  }

  #memories(): SpaceMemory[] {
    return [...this.#rows.values()]
      .filter((row) => !row.deleted && row.id.startsWith(MEMORY_PREFIX) && typeof row.value?.text === "string")
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((row) => ({ id: row.id, text: row.value!.text as string, updatedAt: new Date(row.updatedAt).toISOString() }));
  }

  // --- Reading ---------------------------------------------------------------

  /** Fetch and check what is new. Calls at the same time share one. */
  refresh(): Promise<void> {
    this.#refreshing ??= this.#refresh()
      .catch((error) => {
        if (!(error instanceof SovereignWireError)) throw error;
        throw new SovereignSpaceError(`Ditto's answer could not be verified (${error.code}). Nothing more was read.`, "unverified");
      })
      .finally(() => {
        this.#refreshing = undefined;
      });
    return this.#refreshing;
  }

  async #refresh(): Promise<void> {
    const pinned = this.data.pinned;
    if (!pinned)
      throw new SovereignSpaceError(`This connection isn't confirmed yet. Run: heyditto sovereign confirm --name ${this.name}`, "not_confirmed");
    for (;;) {
      const page = await this.#pull(this.#cursor);
      if (
        page.userId !== pinned.userId ||
        page.rootIdentityPub !== pinned.rootIdentityPub ||
        fromB64(page.namespaceId, 32).toString("hex") !== pinned.namespaceId
      )
        throw new SovereignSpaceError("Ditto answered for another account or space. Nothing was read.", "wrong_space");
      const writers = this.#adoptApprovals(page, pinned);
      for (const row of page.envelopes) this.#open(fromB64(row.envelope), writers, pinned);
      if (page.envelopes.length === 0) return;
      if (!(page.nextCursor > this.#cursor)) throw new SovereignSpaceError("Ditto sent the same page twice.", "stalled");
      this.#cursor = page.nextCursor;
    }
  }

  /** The verified writers of this space, after taking any new key meant for this agent. */
  #adoptApprovals(page: PullPage, pinned: Pinned): Map<string, Writer> {
    const devices = verifyRoster(page.roster, pinned.rootIdentityPub, pinned.userId);
    const own = agentKeys(this.data);
    const grants = page.agents.filter(
      (grant) =>
        !devices.has(grant.agentId) &&
        fromB64(grant.namespaceId).toString("hex") === pinned.namespaceId &&
        verifyGrant(grant, devices, pinned.userId),
    );
    for (const grant of grants) {
      if (grant.agentId !== own.agentId || grant.kemPub !== own.kemPub || !grant.hpkeEnc) continue;
      if (!this.#epochKeys.has(grant.epoch)) this.#epochKeys.set(grant.epoch, openGrant(grant, this.data, pinned.userId));
    }
    const epoch = this.#epoch();
    const writers = new Map(devices);
    for (const grant of grants) {
      const known = writers.get(grant.agentId);
      if (known && known.signPub !== grant.signPub) continue;
      const active = grant.epoch === epoch && devices.get(grant.grantorDeviceId)!.active;
      writers.set(grant.agentId, { signPub: grant.signPub, active: active || known?.active === true, isAgent: true });
    }
    return writers;
  }

  #epoch(): number {
    if (this.#epochKeys.size === 0)
      throw new SovereignSpaceError("This agent has no key for the space. Approve it again in the Ditto app.", "no_key");
    return Math.max(...this.#epochKeys.keys());
  }

  #open(raw: Buffer, writers: Map<string, Writer>, pinned: Pinned): void {
    let envelope;
    try {
      envelope = decodeEnvelope(raw);
    } catch {
      return;
    }
    const writer = writers.get(envelope.deviceId);
    // A writer without access is skipped: whoever removed it published
    // everything it wrote before then again, in the next epoch.
    if (!writer?.active || envelope.userId !== pinned.userId || envelope.namespaceId !== pinned.namespaceId) return;
    if (envelope.opKind !== OP_CHANGES && (writer.isAgent || envelope.opKind !== OP_SNAPSHOT)) return;
    const key = `${envelope.epoch}:${envelope.deviceId}`;
    let chain = this.#receivers.get(key);
    if (!chain) {
      const epochKey = this.#epochKeys.get(envelope.epoch);
      if (!epochKey) return; // From before a key change; the new epoch has a copy.
      chain = newChain(epochKey, envelope);
    }
    if (envelope.seq < chain.nextSeq) return; // Read before, in a page that failed later on.
    let opened;
    try {
      opened = openEnvelope(raw, envelope, writer, chain);
    } catch (error) {
      if (!(error instanceof SovereignWireError)) throw error;
      // A broken agent must not stop the others. A gap in what a device wrote
      // means something was held back, and a silent hole would mislead.
      if (writer.isAgent) return;
      throw new SovereignSpaceError(`Something in this space could not be verified (${error.code}).`, "unverified");
    }
    this.#receivers.set(key, opened.chain);
    for (const op of opened.ops) {
      if (writer.isAgent && op.id.startsWith(SPACE_INFO_PREFIX)) continue;
      const by = writer.isAgent ? envelope.deviceId : (op.by ?? envelope.deviceId);
      const at = op.at ?? opened.writtenAt;
      // A device also passes on what agents wrote, some of them removed since.
      const author = writers.get(by);
      this.#merge({
        id: op.id,
        value: op.deleted ? null : op.value,
        deleted: op.deleted === true,
        updatedAt: author && !author.isAgent ? at : Math.min(at, MAX_AGENT_TIME),
        by,
      });
    }
  }

  /** The later write wins, as in the app; a removal wins a tie. */
  #merge(next: Row): void {
    const old = this.#rows.get(next.id);
    if (
      !old ||
      next.updatedAt > old.updatedAt ||
      (next.updatedAt === old.updatedAt && (next.deleted || (!old.deleted && next.by > old.by)))
    )
      this.#rows.set(next.id, next);
  }

  // --- Writing ---------------------------------------------------------------

  async #write(op: Op): Promise<void> {
    await this.refresh();
    const now = Math.max(Date.now(), (this.#rows.get(op.id)?.updatedAt ?? 0) + 1);
    if (now > MAX_AGENT_TIME)
      throw new SovereignSpaceError(
        "This memory is dated too far ahead for an agent to change. Check this computer's clock, or change the memory in the Ditto app.",
        "too_far_ahead",
      );
    for (let sealed = false; !sealed; ) {
      // Another process of this agent may have something on its way. That goes
      // first, or its place in the chain would be missing.
      await this.#flush();
      await this.#update((data) => {
        if (data.pending) return;
        this.#seal(data, [op], now);
        sealed = true;
      });
    }
    await this.#flush();
    // One that began earlier may not have this write.
    await this.#refreshing?.catch(() => undefined);
    await this.refresh();
  }

  #seal(data: ConnectionFile, ops: Op[], now: number): void {
    const pinned = data.pinned!;
    const epoch = this.#epoch();
    const header = { userId: pinned.userId, namespaceId: pinned.namespaceId };
    if (data.chain && data.chain.epoch > epoch)
      throw new SovereignSpaceError("Ditto sent an older key than before. Nothing was written.", "old_key");
    // A chain starts once per epoch. Starting it again would use a key twice.
    const chain = data.chain?.epoch === epoch ? data.chain : newChain(this.#epochKeys.get(epoch)!, { ...header, epoch, deviceId: data.agentId });
    const sealed = sealEnvelope({ agent: data, header: { ...header, table: "memory_pairs", opKind: OP_CHANGES }, chain, ops, now });
    data.chain = sealed.chain;
    data.pending = { raw: sealed.raw.toString("base64"), epoch, ops, now };
  }

  /** Send what is waiting. The relay ignores a second copy of the same bytes. */
  async #flush(): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      this.data = await SovereignSpace.#read(this.file, this.name);
      const pending = this.data.pending;
      if (!pending) return;
      try {
        await this.#request("POST", "sync/push", { envelopes: [pending.raw] });
      } catch (error) {
        if (!(error instanceof SovereignSpaceError) || error.code !== "sovereign_stale_epoch") throw error;
        // The space got a new key meanwhile. Seal the same change with it.
        await this.refresh();
        await this.#update((data) => {
          if (data.pending?.raw === pending.raw && this.#epoch() > pending.epoch) this.#seal(data, pending.ops, pending.now);
        });
        continue;
      }
      await this.#update((data) => {
        if (data.pending?.raw === pending.raw) delete data.pending;
      });
      return;
    }
    throw new SovereignSpaceError("The space changed its key too often. Try again.", "busy");
  }

  /** Change the file under a lock, so that two processes never use one key. */
  async #update(change: (data: ConnectionFile) => void): Promise<void> {
    this.data = await withAuthFileLock(this.file, async () => {
      const data = await SovereignSpace.#read(this.file, this.name);
      if (data.agentId !== this.data.agentId) throw notConnected(this.name);
      change(data);
      await writeConfigFileAtomically(this.file, data);
      return data;
    });
  }

  // --- Relay -----------------------------------------------------------------

  #pull(after: number, limit = 200): Promise<PullPage> {
    return this.#request("GET", `sync/pull?after_cursor=${after}&limit=${limit}`) as Promise<PullPage>;
  }

  async #request(method: "GET" | "POST", route: string, body?: unknown): Promise<unknown> {
    const url = new URL(BASE + route, this.data.apiBase);
    const text = body === undefined ? "" : JSON.stringify(body);
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          ...clientHeaders(),
          ...requestHeaders(this.data, { method, target: url.pathname + url.search, body: text, timestamp: Date.now() }),
          ...(text ? { "Content-Type": "application/json" } : {}),
        },
        ...(text ? { body: text } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new SovereignSpaceError("Could not reach Ditto. Check the connection and try again.", "offline");
    }
    if (response.ok)
      return response.json().catch(() => {
        throw new SovereignSpaceError("Ditto's answer could not be read. Try again.", "bad_response");
      });
    const code = await response.json().then((data) => String((data as { code?: unknown } | null)?.code ?? ""), () => "");
    throw new SovereignSpaceError(MESSAGES[code] ?? `Ditto refused the request (${response.status}).`, code || `http_${response.status}`);
  }
}

const MESSAGES: Record<string, string> = {
  sovereign_agent_unknown:
    "This agent isn't approved yet. Paste its connect code into the space's settings in the Ditto app. If you did, check this computer's clock.",
  sovereign_agent_removed: "This agent no longer has access to the space. Its owner can approve a new connection in the Ditto app.",
  sovereign_stale_epoch: "The space has a new key.",
  sovereign_seq_conflict:
    "Another copy of this connection has written to the space. Remove this one with: heyditto sovereign disconnect, then connect again.",
};
