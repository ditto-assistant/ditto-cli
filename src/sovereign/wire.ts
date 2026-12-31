/**
 * The encryption of a sovereign space, for an agent connector (DITTO-4967).
 *
 * Byte for byte what the Ditto app does in `src/lib/sovereign` and the relay
 * reads in `pkg/services/sovereignsync`. `test/fixtures/sovereign` has vectors
 * from both. Nothing here talks to the network or the disk.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign as signRaw,
  timingSafeEqual,
  verify as verifyRaw,
} from "node:crypto";

export class SovereignWireError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "SovereignWireError";
  }
}
const malformed = () => new SovereignWireError("malformed");

const uint = (value: number, size: 1 | 2 | 4 | 8): Buffer => {
  if (!Number.isSafeInteger(value) || value < 0) throw malformed();
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(value));
  if (out.subarray(0, 8 - size).some((byte) => byte !== 0)) throw malformed();
  return out.subarray(8 - size);
};
const utf8 = (value: string) => Buffer.from(value, "utf8");
const b64 = (value: Uint8Array) => Buffer.from(value).toString("base64");

/** Strict: a second spelling of the same bytes would escape a comparison. */
export function fromB64(value: unknown, length?: number): Buffer {
  if (typeof value !== "string") throw malformed();
  const out = Buffer.from(value, "base64");
  if (out.toString("base64") !== value || (length !== undefined && out.length !== length)) throw malformed();
  return out;
}

export const sha256 = (...parts: Uint8Array[]) => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest();
};

/** `sovereigncrypto.Bind`: every part with its length in front. */
export const bind = (domain: string, ...parts: Uint8Array[]): Buffer =>
  Buffer.concat([utf8(domain), ...parts].flatMap((part) => [uint(part.length, 4), part]));

const extract = (salt: Uint8Array, ikm: Uint8Array) =>
  createHmac("sha256", salt.length ? salt : Buffer.alloc(32)).update(ikm).digest();

function expand(prk: Uint8Array, info: Uint8Array, length: number): Buffer {
  const blocks: Buffer[] = [];
  let previous = Buffer.alloc(0);
  for (let counter = 1; blocks.length * 32 < length; counter++) {
    previous = createHmac("sha256", prk).update(previous).update(info).update(uint(counter, 1)).digest();
    blocks.push(previous);
  }
  return Buffer.concat(blocks).subarray(0, length);
}

function gcmOpen(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array, aad: Uint8Array): Buffer {
  if (sealed.length < 16) throw malformed();
  const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
  decipher.setAAD(aad);
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  try {
    return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
  } catch {
    throw new SovereignWireError("wrong_key");
  }
}

// --- Keys -------------------------------------------------------------------

/** DER headers of a raw 32-byte public key (RFC 8410). */
const SPKI = {
  ed25519: Buffer.from("302a300506032b6570032100", "hex"),
  x25519: Buffer.from("302a300506032b656e032100", "hex"),
};
const publicKey = (kind: keyof typeof SPKI, raw: Buffer): KeyObject => {
  if (raw.length !== 32) throw malformed();
  return createPublicKey({ key: Buffer.concat([SPKI[kind], raw]), format: "der", type: "spki" });
};
const privateKey = (pkcs8: string) => createPrivateKey({ key: fromB64(pkcs8), format: "der", type: "pkcs8" });
const rawPublic = (pkcs8: string) =>
  createPublicKey(privateKey(pkcs8).export({ format: "pem", type: "pkcs8" })).export({ format: "der", type: "spki" }).subarray(-32);

export interface AgentIdentity {
  agentId: string;
  /** PKCS#8, base64. These never leave this computer. */
  signKey: string;
  kemKey: string;
}
/** Public halves in standard base64, as on the wire. */
export interface AgentKeys {
  agentId: string;
  signPub: string;
  kemPub: string;
}

export function newAgentIdentity(): AgentIdentity {
  const pkcs8 = (key: KeyObject) => b64(key.export({ format: "der", type: "pkcs8" }));
  return {
    agentId: `dev_${randomBytes(16).toString("hex")}`,
    signKey: pkcs8(generateKeyPairSync("ed25519").privateKey),
    kemKey: pkcs8(generateKeyPairSync("x25519").privateKey),
  };
}

export const agentKeys = (agent: AgentIdentity): AgentKeys => ({
  agentId: agent.agentId,
  signPub: b64(rawPublic(agent.signKey)),
  kemPub: b64(rawPublic(agent.kemKey)),
});

const sign = (agent: AgentIdentity, message: Uint8Array) => signRaw(null, message, privateKey(agent.signKey));

function verify(pub: string, signature: unknown, message: Uint8Array): boolean {
  try {
    return verifyRaw(null, message, publicKey("ed25519", fromB64(pub)), fromB64(signature, 64));
  } catch {
    return false;
  }
}

const HEX_ID = /^dev_[0-9a-f]{32}$/;
const idBytes = (id: unknown) => {
  if (typeof id !== "string" || !HEX_ID.test(id)) throw malformed();
  return Buffer.from(id.slice(4), "hex");
};

// --- Codes between the connector and its owner ------------------------------

/** What the owner pastes into the app. It holds public keys only. */
export function connectCode(agent: AgentIdentity): string {
  const keys = agentKeys(agent);
  const body = Buffer.concat([idBytes(keys.agentId), fromB64(keys.signPub), fromB64(keys.kemPub)]);
  const sum = sha256(bind("ditto.sovereign.agent-connect.v1", body)).subarray(0, 4);
  return `dac1_${Buffer.concat([body, sum]).toString("base64url")}`;
}

const CHECK_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** What the app shows once it approved the agent: it ties the agent to one account and space. */
export function checkCode(root: { userId: string; rootIdentityPub: string; namespaceId: string }, agent: AgentIdentity): string {
  const keys = agentKeys(agent);
  const digest = sha256(
    bind(
      "ditto.sovereign.agent-check.v1",
      utf8(root.userId),
      fromB64(root.rootIdentityPub, 32),
      Buffer.from(root.namespaceId, "hex"),
      utf8(keys.agentId),
      fromB64(keys.signPub),
      fromB64(keys.kemPub),
    ),
  );
  let bits = BigInt(`0x${digest.subarray(0, 10).toString("hex")}`);
  let out = "";
  for (let i = 0; i < 16; i++, bits >>= 5n) out = CHECK_ALPHABET[Number(bits & 31n)] + out;
  return out.match(/.{4}/g)!.join("-");
}

/** Forgives case, spaces and the letters people mix up with digits. */
export function sameCheckCode(typed: string, expected: string): boolean {
  const plain = (code: string) =>
    utf8(code.toUpperCase().replace(/[^0-9A-Z]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1"));
  const a = plain(typed);
  const b = plain(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// --- Requests ---------------------------------------------------------------

/** `sovereignsync.AgentRequestMessage`: the connector has no account sign-in. */
export function requestHeaders(
  agent: AgentIdentity,
  request: { method: string; target: string; body: string; timestamp: number },
): Record<string, string> {
  const message = bind(
    "ditto.sovereign.agent-request.v1",
    utf8(agent.agentId),
    uint(request.timestamp, 8),
    utf8(request.method),
    utf8(request.target),
    sha256(utf8(request.body)),
  );
  return {
    "X-Ditto-Agent-Id": agent.agentId,
    "X-Ditto-Agent-Timestamp": String(request.timestamp),
    "X-Ditto-Agent-Signature": b64(sign(agent, message)),
  };
}

// --- Who may write: the owner's devices, and the agents they approved --------

export interface RosterEntry {
  deviceId: string;
  action: string;
  prevHash: string;
  deviceSignPub: string;
  deviceKemPub: string;
  signerPub: string;
  signature: string;
  entrySeq: number;
}
export interface Writer {
  signPub: string;
  active: boolean;
  isAgent: boolean;
}

/**
 * Replay the signed device list from its first entry. A relay that adds, drops,
 * reorders or edits an entry fails here.
 */
export function verifyRoster(entries: readonly RosterEntry[], rootIdentityPub: string, userId: string): Map<string, Writer> {
  const broken = () => new SovereignWireError("device_list_rejected");
  const devices = new Map<string, Writer>();
  let head = Buffer.alloc(32);
  entries.forEach((entry, index) => {
    const byRoot = entry.signerPub === rootIdentityPub;
    const known = devices.get(entry.deviceId);
    const add = entry.action === "ADD";
    if (
      entry.entrySeq !== index ||
      !fromB64(entry.prevHash, 32).equals(head) ||
      (!add && entry.action !== "REVOKE") ||
      (index === 0 && !(byRoot && add)) ||
      (!byRoot && ![...devices.values()].some((d) => d.active && d.signPub === entry.signerPub)) ||
      add === (known?.active === true)
    )
      throw broken();
    idBytes(entry.deviceId);
    const hash = sha256(
      bind(
        "ditto-sovereign-roster-v1",
        utf8(userId),
        uint(index, 8),
        head,
        utf8(entry.deviceId),
        fromB64(entry.deviceSignPub, 32),
        fromB64(entry.deviceKemPub, 32),
        utf8(entry.action),
        fromB64(entry.signerPub, 32),
      ),
    );
    if (!verify(entry.signerPub, entry.signature, hash)) throw broken();
    devices.set(entry.deviceId, { signPub: add ? entry.deviceSignPub : known!.signPub, active: add, isAgent: false });
    head = hash;
  });
  if (devices.size === 0) throw broken();
  return devices;
}

export interface AgentGrant {
  agentId: string;
  grantorDeviceId: string;
  namespaceId: string;
  signPub: string;
  kemPub: string;
  hpkeEnc?: string;
  hpkeCt?: string;
  keyHash?: string;
  signature: string;
  epoch: number;
}

/** True when a device on the verified list signed this approval. */
export function verifyGrant(grant: AgentGrant, devices: ReadonlyMap<string, Writer>, userId: string): boolean {
  const grantor = devices.get(grant.grantorDeviceId);
  try {
    if (!grantor || grantor.isAgent) return false;
    idBytes(grant.agentId);
    return verify(
      grantor.signPub,
      grant.signature,
      bind(
        "ditto.sovereign.agent-grant.v1",
        utf8(userId),
        utf8(grant.grantorDeviceId),
        fromB64(grant.namespaceId, 32),
        uint(grant.epoch, 4),
        utf8(grant.agentId),
        fromB64(grant.signPub, 32),
        fromB64(grant.kemPub, 32),
        fromB64(grant.keyHash, 32),
      ),
    );
  } catch {
    return false;
  }
}

/** Open the space's key that an approval sealed to this agent (HPKE, RFC 9180 base mode). */
export function openGrant(grant: AgentGrant, agent: AgentIdentity, userId: string): Buffer {
  const enc = fromB64(grant.hpkeEnc, 32);
  const ct = fromB64(grant.hpkeCt);
  if (b64(sha256(bind("ditto.sovereign.agent-key.v1", enc, ct))) !== grant.keyHash) throw malformed();
  const key = privateKey(agent.kemKey);
  let dh: Buffer;
  try {
    dh = diffieHellman({ privateKey: key, publicKey: publicKey("x25519", enc) });
  } catch {
    throw new SovereignWireError("wrong_key");
  }
  const V1 = utf8("HPKE-v1");
  const none = Buffer.alloc(0);
  const labeled = (suite: Buffer) => ({
    extract: (salt: Buffer, label: string, ikm: Buffer) => extract(salt, Buffer.concat([V1, suite, utf8(label), ikm])),
    expand: (prk: Buffer, label: string, info: Buffer, length: number) =>
      expand(prk, Buffer.concat([uint(length, 2), V1, suite, utf8(label), info]), length),
  });
  const kem = labeled(Buffer.concat([utf8("KEM"), uint(0x20, 2)]));
  const shared = kem.expand(kem.extract(none, "eae_prk", dh), "shared_secret", Buffer.concat([enc, rawPublic(agent.kemKey)]), 32);
  const suite = labeled(Buffer.concat([utf8("HPKE"), uint(0x20, 2), uint(1, 2), uint(2, 2)]));
  const info = bind("ditto-sovereign-ek-v1", utf8(userId), fromB64(grant.namespaceId, 32), uint(grant.epoch, 4), utf8(grant.agentId));
  const context = Buffer.concat([uint(0, 1), suite.extract(none, "psk_id_hash", none), suite.extract(none, "info_hash", info)]);
  const secret = suite.extract(shared, "secret", none);
  const epochKey = gcmOpen(suite.expand(secret, "key", context, 32), suite.expand(secret, "base_nonce", context, 12), ct, none);
  if (epochKey.length !== 32) throw malformed();
  return epochKey;
}

// --- Envelopes (dse1) --------------------------------------------------------

export const OP_CHANGES = 1;
export const OP_SNAPSHOT = 3;
const MAX_PADDED = 1024 * 1024;

export interface Op {
  id: string;
  value: Record<string, unknown> | null;
  deleted?: boolean;
  at?: number;
  by?: string;
}
export interface Header {
  userId: string;
  namespaceId: string;
  epoch: number;
  deviceId: string;
  seq: number;
  table: string;
  opKind: number;
}
/** One writer's key chain in one epoch. Only the next key is ever kept. */
export interface Chain {
  epoch: number;
  nextSeq: number;
  chainKey: string;
  prevHash: string;
}

export const newChain = (epochKey: Uint8Array, h: Pick<Header, "userId" | "namespaceId" | "epoch" | "deviceId">): Chain => ({
  epoch: h.epoch,
  nextSeq: 0,
  chainKey: b64(
    expand(
      epochKey,
      bind("ditto-sync-chain-v1", utf8(h.userId), Buffer.from(h.namespaceId, "hex"), uint(h.epoch, 4), idBytes(h.deviceId)),
      32,
    ),
  ),
  prevHash: "0".repeat(64),
});

const step = (chain: Chain, raw: Uint8Array): Chain => ({
  epoch: chain.epoch,
  nextSeq: chain.nextSeq + 1,
  chainKey: b64(expand(fromB64(chain.chainKey, 32), utf8("step"), 32)),
  prevHash: sha256(raw).toString("hex"),
});
const messageKey = (chain: Chain) => expand(fromB64(chain.chainKey, 32), utf8("msg"), 32);

function aad(h: Header): Buffer {
  const zero = Buffer.alloc(1);
  const field = (value: Uint8Array) => Buffer.concat([uint(value.length, 2), value, zero]);
  return Buffer.concat([
    utf8("dse1"), zero,
    field(utf8(h.userId)), field(Buffer.from(h.namespaceId, "hex")), field(idBytes(h.deviceId)), field(utf8(h.table)),
    uint(h.epoch, 4), zero, uint(h.seq, 8), zero, uint(h.opKind, 1), zero, uint(1, 1),
  ]);
}
const signedDigest = (head: Buffer, nonce: Uint8Array, ct: Uint8Array) => sha256(utf8("dse1-sig"), Buffer.alloc(1), head, nonce, ct);

const cborHead = (major: number, value: number): Buffer => {
  const m = major << 5;
  if (value < 24) return uint(m | value, 1);
  const size = value < 0x100 ? 1 : value < 0x10000 ? 2 : value < 0x100000000 ? 4 : 8;
  return Buffer.concat([uint(m | (23 + { 1: 1, 2: 2, 4: 3, 8: 4 }[size]!), 1), uint(value, size as 1 | 2 | 4 | 8)]);
};
const encode = (value: number | string | Uint8Array): Buffer => {
  if (typeof value === "number") return cborHead(0, value);
  const bytes = typeof value === "string" ? utf8(value) : value;
  return Buffer.concat([cborHead(typeof value === "string" ? 3 : 2, bytes.length), bytes]);
};

/** Seal the next envelope. Save the returned chain before sending: a key must never be used twice. */
export function sealEnvelope(input: {
  agent: AgentIdentity;
  header: Omit<Header, "seq" | "epoch" | "deviceId">;
  chain: Chain;
  ops: Op[];
  now: number;
}): { raw: Buffer; chain: Chain } {
  const { agent, chain } = input;
  const h: Header = { ...input.header, deviceId: agent.agentId, epoch: chain.epoch, seq: chain.nextSeq };
  const payload = utf8(
    JSON.stringify({
      hlc: { physicalMs: input.now, logical: 0, deviceId: agent.agentId },
      prevEnvHash: chain.prevHash,
      schemaVersion: 1,
      ops: input.ops,
    }),
  );
  let size = 256;
  while (size < payload.length + 1) size *= 2;
  if (size > MAX_PADDED) throw new SovereignWireError("too_large");
  const padded = Buffer.alloc(size);
  payload.copy(padded);
  padded[payload.length] = 0x80;
  const head = aad(h);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", messageKey(chain), nonce);
  cipher.setAAD(head);
  const ct = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);
  const fields = [
    utf8("dse1"), 1, 1, h.userId, Buffer.from(h.namespaceId, "hex"), h.epoch, idBytes(h.deviceId),
    h.seq, h.table, h.opKind, nonce, ct, sign(agent, signedDigest(head, nonce, ct)),
  ];
  const raw = Buffer.concat([cborHead(5, fields.length), ...fields.flatMap((value, key) => [encode(key), encode(value)])]);
  return { raw, chain: step(chain, raw) };
}

export interface Envelope extends Header {
  nonce: Buffer;
  ciphertext: Buffer;
  signature: Buffer;
}

/** Parse an envelope, in its one canonical encoding only. */
export function decodeEnvelope(raw: Buffer): Envelope {
  let at = 0;
  const take = (n: number) => {
    if (at + n > raw.length) throw malformed();
    return raw.subarray(at, (at += n));
  };
  const read = (): { major: number; value: number | Buffer } => {
    const first = take(1)[0]!;
    const major = first >> 5;
    const info = first & 31;
    let value = info;
    if (info >= 24) {
      if (info > 27) throw malformed();
      const bytes = take(1 << (info - 24));
      value = Number(BigInt(`0x${bytes.toString("hex")}`));
      if (!Number.isSafeInteger(value) || !cborHead(major, value).subarray(1).equals(bytes)) throw malformed();
    }
    return { major, value: major === 2 || major === 3 ? take(value) : value };
  };
  const map = read();
  if (map.major !== 5 || map.value !== 13) throw malformed();
  const majors = [2, 0, 0, 3, 2, 0, 2, 0, 3, 0, 2, 2, 2];
  const v = majors.map((major, index) => {
    const key = read();
    const field = read();
    if (key.major !== 0 || key.value !== index || field.major !== major) throw malformed();
    return field.value;
  });
  const bytes = (i: number) => v[i] as Buffer;
  if (
    at !== raw.length || bytes(0).toString("latin1") !== "dse1" || v[1] !== 1 || v[2] !== 1 ||
    bytes(4).length !== 32 || bytes(6).length !== 16 || bytes(10).length !== 12 || bytes(12).length !== 64
  )
    throw malformed();
  return {
    userId: bytes(3).toString("utf8"),
    namespaceId: bytes(4).toString("hex"),
    epoch: v[5] as number,
    deviceId: `dev_${bytes(6).toString("hex")}`,
    seq: v[7] as number,
    table: bytes(8).toString("utf8"),
    opKind: v[9] as number,
    nonce: bytes(10),
    ciphertext: bytes(11),
    signature: bytes(12),
  };
}

/** Check who wrote an envelope and that none before it is missing, then open it. */
export function openEnvelope(raw: Buffer, e: Envelope, writer: Writer, chain: Chain): { ops: Op[]; writtenAt: number; chain: Chain } {
  const head = aad(e);
  if (!verify(writer.signPub, b64(e.signature), signedDigest(head, e.nonce, e.ciphertext)))
    throw new SovereignWireError("bad_signature");
  if (e.seq !== chain.nextSeq || e.epoch !== chain.epoch) throw new SovereignWireError("chain_gap");
  const padded = gcmOpen(messageKey(chain), e.nonce, e.ciphertext, head);
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  if (end < 0 || padded[end] !== 0x80) throw malformed();
  let payload: { hlc?: { physicalMs?: unknown }; prevEnvHash?: unknown; ops?: unknown };
  try {
    payload = JSON.parse(padded.subarray(0, end).toString("utf8"));
  } catch {
    throw malformed();
  }
  if (payload?.prevEnvHash !== chain.prevHash) throw new SovereignWireError("chain_gap");
  const writtenAt = payload.hlc?.physicalMs;
  const ops = payload.ops;
  if (
    !Number.isFinite(writtenAt) ||
    !Array.isArray(ops) ||
    !ops.every(
      (op) =>
        op && typeof op.id === "string" && typeof op.value === "object" &&
        (op.at === undefined || Number.isFinite(op.at)) && (op.by === undefined || typeof op.by === "string"),
    )
  )
    throw malformed();
  return { ops: ops as Op[], writtenAt: writtenAt as number, chain: step(chain, raw) };
}
