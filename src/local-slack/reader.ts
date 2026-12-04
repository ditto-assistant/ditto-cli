import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";
import zlib from "node:zlib";

/**
 * Strictly read-only local Slack Desktop reader for macOS.
 *
 * Reads ONLY Slack's unencrypted local cache files via standard OS permissions:
 *   - storage/root-state.json (workspace names, icons, local download paths)
 *   - IndexedDB/https_app.slack.com_0.indexeddb.leveldb (active key -> blob map)
 *   - IndexedDB/https_app.slack.com_0.indexeddb.blob (Snappy/V8 Redux snapshots)
 *
 * Never touches Cookies, Local Storage auth tokens, Safe Storage, or Keychain.
 * Works completely offline without any Ditto sign-in or API key.
 */

export const MACOS_DIRECT_RELATIVE = path.join("Library", "Application Support", "Slack");
export const MACOS_APPSTORE_RELATIVE = path.join(
  "Library",
  "Containers",
  "com.tinyspeck.slackmacgap",
  "Data",
  "Library",
  "Application Support",
  "Slack",
);

const MAX_SNAPPY_BYTES = 128 * 1024 * 1024;
const MAX_BLOB_FILE_BYTES = 64 * 1024 * 1024;
const MAX_LDB_FILE_BYTES = 32 * 1024 * 1024;
const MAX_MANIFEST_FILES = 128;
const MAX_MANIFEST_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_FALLBACK_BLOB_FILES = 32;
const MAX_FALLBACK_TOTAL_BYTES = 64 * 1024 * 1024;
const CACHE_TTL_MS = 5000;
const PERSIST_KEY_PREFIX = "persist:slack-client-";
const PERSIST_KEY_PREFIX_UTF16BE = utf16beBytes(PERSIST_KEY_PREFIX);
const SLACK_ID_PATTERN = /^[A-Z0-9]{6,20}$/;
const SLACK_TS_PATTERN = /^\d{9,12}\.\d{3,9}$/;
const HOST_V8_SERIALIZATION_VERSION = v8.serialize({ a: 1 })[1] ?? 0x0f;

export interface LocalSlackParticipant {
  id: string;
  displayName: string;
  handle?: string;
  avatarUrl?: string;
  isSelf: boolean;
  isBot: boolean;
}

export interface LocalSlackAttachment {
  id: string;
  filename: string;
  contentType?: string;
  size?: number;
  url?: string;
  localPath?: string;
  downloadedOnDisk: boolean;
}

export interface LocalSlackReaction {
  emoji: string;
  count: number;
  byMe: boolean;
}

export interface LocalSlackMessage {
  id: string;
  accountId: string;
  channelId: string;
  guildId: string;
  content: string;
  timestamp: string;
  editedAt?: string;
  replyToId?: string;
  threadId?: string;
  hasMoreOlder?: boolean;
  author: LocalSlackParticipant;
  attachments: LocalSlackAttachment[];
  reactions?: LocalSlackReaction[];
}

export interface LocalSlackSearchHit extends LocalSlackMessage {
  channelTitle: string;
  channelKind: string;
  workspaceName: string;
}

export interface LocalSlackConversation {
  id: string;
  accountId: string;
  title: string;
  kind: "channel" | "direct" | "group";
  topic?: string;
  avatarUrl?: string;
  handle?: string;
  guildId: string;
  guildName: string;
  guildAvatarUrl?: string;
  categoryName?: string;
  lastMessageId?: string;
  latestMessageAt?: string;
  hasUnread: boolean;
  mentionCount: number;
  archived: boolean;
  cachedMessageCount: number;
  participants?: LocalSlackParticipant[];
}

export interface LocalSlackFile {
  id: string;
  filename: string;
  title: string;
  contentType: string;
  filetype: string;
  size: number;
  permalink: string;
  localPath?: string;
  downloadedOnDisk: boolean;
  createdAt: string;
  userId: string;
  accountId: string;
  workspaceName: string;
  channelIds: string[];
  authorName: string;
}

export interface LocalSlackWorkspaceStats {
  channels: number;
  channelsWithMessages: number;
  messages: number;
  members: number;
  files: number;
  downloadedFiles: number;
}

export interface LocalSlackWorkspaceSummary {
  accountId: string;
  workspaceName: string;
  domain: string;
  avatarUrl?: string;
  selfUserId: string;
  selfDisplayName: string;
  stats: LocalSlackWorkspaceStats;
}

export interface LocalSlackStatus {
  connected: boolean;
  readOnly: true;
  permissionDenied: boolean;
  reason: "connected" | "permission_denied" | "not_installed" | "empty_cache" | "unsupported_platform";
  installKind?: string;
  dataDir?: string;
  permissionRequired?: "app_data_or_full_disk_access" | "full_disk_access";
  detail: string;
  workspaces: LocalSlackWorkspaceSummary[];
  stats?: {
    workspaces: number;
    channels: number;
    messages: number;
    files: number;
    downloadedFiles: number;
  };
}

export interface LocalSlackReaderOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  dataDir?: string;
  dataDirs?: string[];
}

interface ParsedWorkspace {
  accountId: string;
  workspaceName: string;
  domain: string;
  avatarUrl: string;
  selfUserId: string;
  selfDisplayName: string;
  selfHandle: string;
  conversations: LocalSlackConversation[];
  messagesByChannel: Map<string, LocalSlackMessage[]>;
  files: LocalSlackFile[];
  stats: LocalSlackWorkspaceStats;
}

interface ProbeResult {
  state: "readable" | "permission_denied" | "not_installed" | "unsupported_platform";
  dir: string;
  installKind: string;
  permissionRequired?: "app_data_or_full_disk_access" | "full_disk_access";
  detail: string;
}

interface RootDownload {
  id: string;
  teamId: string;
  userId: string;
  url: string;
  downloadState: string;
  downloadPath: string;
  filename: string;
  existsOnDisk: boolean;
  sizeBytes: number;
  startTime: number;
  endTime: number;
}

interface RootState {
  workspaces: Map<string, { id: string; name: string; domain: string; url: string; avatarUrl: string }>;
  selectedWorkspaceId: string;
  selectedUserId: string;
  downloads: RootDownload[];
}

function utf16beBytes(str: string): Buffer {
  const out = Buffer.alloc(str.length * 2);
  for (let i = 0; i < str.length; i += 1) {
    out.writeUInt16BE(str.charCodeAt(i), i * 2);
  }
  return out;
}

function decodeUtf16be(buf: Buffer): string {
  if (buf.length % 2 !== 0) return "";
  let out = "";
  for (let i = 0; i < buf.length; i += 2) {
    out += String.fromCharCode(buf.readUInt16BE(i));
  }
  return out;
}

function readVarint(buf: Buffer, offset: number): { value: number; nextOffset: number } | null {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length && shift <= 49) {
    const byte = buf[pos]!;
    pos += 1;
    result += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return { value: result, nextOffset: pos };
    shift += 7;
  }
  return null;
}

export function snappyDecompress(src: Buffer, maxBytes = MAX_SNAPPY_BYTES): Buffer {
  const hdr = readVarint(src, 0);
  if (!hdr) throw new Error("Invalid Snappy header.");
  const declaredLen = hdr.value;
  if (!Number.isSafeInteger(declaredLen) || declaredLen < 0 || declaredLen > maxBytes) {
    throw new Error("Snappy payload exceeds safety size limit.");
  }
  const compressedRemaining = src.length - hdr.nextOffset;
  // Max Snappy expansion is 64 bytes per 3-byte copy (21.33x); cap at 32x + 64 before allocating.
  if (declaredLen > compressedRemaining * 32 + 64) {
    throw new Error("Snappy declared length is implausible for compressed input.");
  }
  const out = Buffer.allocUnsafe(declaredLen);
  let srcPos = hdr.nextOffset;
  let dstPos = 0;

  while (srcPos < src.length) {
    const tag = src[srcPos]!;
    srcPos += 1;
    const tagType = tag & 0x03;
    if (tagType === 0) {
      const lenCode = tag >> 2;
      let length: number;
      if (lenCode < 60) {
        length = lenCode + 1;
      } else {
        const extra = lenCode - 59;
        if (srcPos + extra > src.length) throw new Error("Truncated Snappy literal length.");
        let rawLen = 0;
        for (let k = 0; k < extra; k += 1) {
          rawLen += src[srcPos + k]! * 256 ** k;
        }
        srcPos += extra;
        length = rawLen + 1;
      }
      if (
        !Number.isSafeInteger(length) ||
        length <= 0 ||
        length > maxBytes ||
        srcPos + length > src.length ||
        dstPos + length > declaredLen
      ) {
        throw new Error("Truncated Snappy literal.");
      }
      src.copy(out, dstPos, srcPos, srcPos + length);
      srcPos += length;
      dstPos += length;
    } else {
      let length: number;
      let offset: number;
      if (tagType === 1) {
        if (srcPos >= src.length) throw new Error("Truncated Snappy copy-1.");
        length = ((tag >> 2) & 0x07) + 4;
        offset = ((tag & 0xe0) << 3) | src[srcPos]!;
        srcPos += 1;
      } else if (tagType === 2) {
        if (srcPos + 2 > src.length) throw new Error("Truncated Snappy copy-2.");
        length = (tag >> 2) + 1;
        offset = src[srcPos]! | (src[srcPos + 1]! << 8);
        srcPos += 2;
      } else {
        if (srcPos + 4 > src.length) throw new Error("Truncated Snappy copy-4.");
        length = (tag >> 2) + 1;
        offset =
          (src[srcPos]! | (src[srcPos + 1]! << 8) | (src[srcPos + 2]! << 16) | (src[srcPos + 3]! << 24)) >>> 0;
        srcPos += 4;
      }
      if (offset === 0 || offset > dstPos || dstPos + length > declaredLen) {
        throw new Error("Invalid Snappy copy offset.");
      }
      for (let k = 0; k < length; k += 1) {
        out[dstPos + k] = out[dstPos - offset + k]!;
      }
      dstPos += length;
    }
  }
  return out.subarray(0, dstPos);
}

function tryDeserializeV8(v8Slice: Buffer): { ok: true; value: unknown } | { ok: false } {
  if (v8Slice.length < 2 || v8Slice[0] !== 0xff) return { ok: false };
  try {
    return { ok: true, value: v8.deserialize(v8Slice) };
  } catch {
    if (v8Slice[1] !== HOST_V8_SERIALIZATION_VERSION) {
      const patched = Buffer.from(v8Slice);
      patched[1] = HOST_V8_SERIALIZATION_VERSION;
      try {
        return { ok: true, value: v8.deserialize(patched) };
      } catch {
        return { ok: false };
      }
    }
    return { ok: false };
  }
}

export function decodeIdbValueWrapper(raw: Buffer): unknown {
  if (!Buffer.isBuffer(raw) || raw.length < 4) return null;

  let payload = raw;
  // Chromium Blink IDBValueWrapper compression tags (verified on live macOS Slack Desktop 4.52.162
  // blob 2/10/1012 header `ff 11 02 9d d2 ac 06 0c ff 15 fe 00`):
  // 0x01 = uncompressed, 0x02 = Snappy, 0x03 = Zstd.
  if (raw[0] === 0xff && raw[1] === 0x11 && raw.length > 3) {
    const compression = raw[2];
    if (compression === 0x01) {
      payload = raw.subarray(3);
    } else if (compression === 0x02) {
      payload = snappyDecompress(raw.subarray(3));
    } else if (compression === 0x03 && typeof (zlib as { zstdDecompressSync?: unknown }).zstdDecompressSync === "function") {
      const fn = (zlib as unknown as { zstdDecompressSync: (buf: Buffer, opts: { maxOutputLength: number }) => Buffer })
        .zstdDecompressSync;
      payload = fn(raw.subarray(3), { maxOutputLength: MAX_SNAPPY_BYTES });
    } else {
      return null;
    }
  }

  const candidateOffsets: number[] = [];
  if (payload.length >= 2 && payload[0] === 0xff && payload[1]! >= 0x11) {
    if (payload.length >= 16 && payload[2] === 0xfe) {
      candidateOffsets.push(16);
    }
    candidateOffsets.push(2);
  } else {
    candidateOffsets.push(0);
  }

  const scanLimit = Math.min(payload.length - 3, 64);
  for (let i = 0; i <= scanLimit; i += 1) {
    if (payload[i] === 0xff && payload[i + 1]! >= 0x0d && payload[i + 1]! <= 0x12 && payload[i + 2] === 0x6f) {
      if (!candidateOffsets.includes(i)) candidateOffsets.push(i);
    }
  }

  for (const offset of candidateOffsets) {
    if (offset < 0 || offset >= payload.length || payload[offset] !== 0xff) continue;
    const decoded = tryDeserializeV8(payload.subarray(offset));
    if (decoded.ok) return decoded.value;
  }
  return null;
}

interface ParsedPersistKey {
  key: string;
  dbId: number;
  indexId: number;
  teamId: string;
  userId: string;
}

function decodeIdbKeyPrefix(keyBuf: Buffer): { dbId: number; storeId: number; indexId: number; nextOffset: number } | null {
  if (keyBuf.length < 4) return null;
  const header = keyBuf[0]!;
  // Chromium IndexedDB KeyPrefix byte 0 packs byte lengths (1..8) of (database_id, object_store_id, index_id).
  const dbBytes = ((header >> 5) & 0x07) + 1;
  const storeBytes = ((header >> 2) & 0x07) + 1;
  const indexBytes = (header & 0x03) + 1;
  const totalLen = 1 + dbBytes + storeBytes + indexBytes;
  if (totalLen > keyBuf.length) return null;
  const readLE = (off: number, len: number): number => {
    let val = 0;
    for (let i = 0; i < len; i += 1) val += keyBuf[off + i]! * 256 ** i;
    return val;
  };
  const dbId = readLE(1, dbBytes);
  const storeId = readLE(1 + dbBytes, storeBytes);
  const indexId = readLE(1 + dbBytes + storeBytes, indexBytes);
  if (!Number.isSafeInteger(dbId) || !Number.isSafeInteger(storeId) || !Number.isSafeInteger(indexId)) return null;
  return { dbId, storeId, indexId, nextOffset: totalLen };
}

function parseIdbPersistKey(keyBuf: Buffer): ParsedPersistKey | null {
  const prefix = decodeIdbKeyPrefix(keyBuf);
  if (!prefix) return null;
  const idx = keyBuf.indexOf(PERSIST_KEY_PREFIX_UTF16BE, prefix.nextOffset);
  if (idx < prefix.nextOffset) return null;
  const keyStr = decodeUtf16be(keyBuf.subarray(idx));
  if (!keyStr.startsWith(PERSIST_KEY_PREFIX)) return null;
  const suffix = keyStr.slice(PERSIST_KEY_PREFIX.length);
  const parts = suffix.split("-");
  const teamId = parts[0] && SLACK_ID_PATTERN.test(parts[0]) ? parts[0] : "";
  const userId = parts[1] && SLACK_ID_PATTERN.test(parts[1]) ? parts[1] : "";
  return { key: keyStr, dbId: prefix.dbId, indexId: prefix.indexId, teamId, userId };
}

function parseBlobEntryValue(valBuf: Buffer): { blobNumber: number } | null {
  if (!Buffer.isBuffer(valBuf) || valBuf.length < 2 || valBuf[0] !== 0x00) return null;
  const blobNum = readVarint(valBuf, 1);
  if (!blobNum || blobNum.value <= 0) return null;
  return { blobNumber: blobNum.value };
}

type LevelDbEmit = (entry: { seq: number; type: number; key: Buffer; value: Buffer }) => void;

const CRC32C_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function levelDbMaskedCrc32c(fragType: number, payload: Buffer): number {
  let crc = 0xffffffff;
  crc = CRC32C_TABLE[(crc ^ fragType) & 0xff]! ^ (crc >>> 8);
  for (let i = 0; i < payload.length; i += 1) {
    crc = CRC32C_TABLE[(crc ^ payload[i]!) & 0xff]! ^ (crc >>> 8);
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  return ((((crc >>> 15) | (crc << 17)) >>> 0) + 0xa282ead8) >>> 0;
}

function readLevelDbWal(buf: Buffer, emitEntry: LevelDbEmit): void {
  const BLOCK_SIZE = 32768;
  let blockStart = 0;
  let pending: Buffer[] = [];

  const processRecord = (record: Buffer) => {
    if (record.length < 12) return;
    let seq = record.readUInt32LE(0) + record.readUInt32LE(4) * 2 ** 32;
    const count = record.readUInt32LE(8);
    let pos = 12;
    for (let i = 0; i < count && pos < record.length; i += 1) {
      const recType = record[pos]!;
      pos += 1;
      const keyLen = readVarint(record, pos);
      if (!keyLen || keyLen.nextOffset + keyLen.value > record.length) break;
      const key = record.subarray(keyLen.nextOffset, keyLen.nextOffset + keyLen.value);
      pos = keyLen.nextOffset + keyLen.value;
      if (recType === 1) {
        const valLen = readVarint(record, pos);
        if (!valLen || valLen.nextOffset + valLen.value > record.length) break;
        const value = record.subarray(valLen.nextOffset, valLen.nextOffset + valLen.value);
        pos = valLen.nextOffset + valLen.value;
        emitEntry({ seq, type: 1, key, value });
      } else if (recType === 0) {
        emitEntry({ seq, type: 0, key, value: Buffer.alloc(0) });
      } else {
        break;
      }
      seq += 1;
    }
  };

  while (blockStart < buf.length) {
    const blockEnd = Math.min(blockStart + BLOCK_SIZE, buf.length);
    let pos = blockStart;
    while (pos + 7 <= blockEnd) {
      const storedCrc = buf.readUInt32LE(pos);
      const length = buf.readUInt16LE(pos + 4);
      const fragType = buf[pos + 6]!;
      pos += 7;
      if (fragType === 0 || fragType > 4 || pos + length > blockEnd) {
        pending = [];
        break;
      }
      const slice = buf.subarray(pos, pos + length);
      pos += length;
      if (levelDbMaskedCrc32c(fragType, slice) !== storedCrc) {
        pending = [];
        continue;
      }
      if (fragType === 1) {
        pending = [];
        processRecord(slice);
      } else if (fragType === 2) {
        pending = [slice];
      } else if (fragType === 3) {
        if (pending.length > 0) pending.push(slice);
      } else if (fragType === 4) {
        if (pending.length > 0) {
          pending.push(slice);
          processRecord(Buffer.concat(pending));
          pending = [];
        }
      }
    }
    blockStart += BLOCK_SIZE;
  }
}

function readSstBlock(fileBuf: Buffer, offset: number, size: number): { key: Buffer; value: Buffer }[] {
  if (offset < 0 || size < 4 || offset + size + 5 > fileBuf.length) return [];
  const compressionType = fileBuf[offset + size];
  const rawBlock = fileBuf.subarray(offset, offset + size);
  let block: Buffer;
  if (compressionType === 0) {
    block = rawBlock;
  } else if (compressionType === 1) {
    try {
      block = snappyDecompress(rawBlock, MAX_LDB_FILE_BYTES);
    } catch {
      return [];
    }
  } else {
    return [];
  }
  if (block.length < 4) return [];
  const numRestarts = block.readUInt32LE(block.length - 4);
  if (numRestarts === 0 || numRestarts > Math.floor((block.length - 4) / 4)) return [];
  const limit = block.length - 4 - numRestarts * 4;
  if (limit < 0 || limit > block.length) return [];
  const restartOffsets = new Set<number>();
  let prevRestart = -1;
  for (let i = 0; i < numRestarts; i += 1) {
    const rOff = block.readUInt32LE(limit + i * 4);
    if (i === 0 && rOff !== 0) return [];
    if (rOff >= limit || rOff <= prevRestart) return [];
    prevRestart = rOff;
    restartOffsets.add(rOff);
  }

  const entries: { key: Buffer; value: Buffer }[] = [];
  const seenOffsets = new Set<number>();
  let pos = 0;
  let prevKey: Buffer = Buffer.alloc(0);
  while (pos < limit) {
    seenOffsets.add(pos);
    const shared = readVarint(block, pos);
    if (!shared) return [];
    const nonShared = readVarint(block, shared.nextOffset);
    if (!nonShared) return [];
    const valLen = readVarint(block, nonShared.nextOffset);
    if (!valLen) return [];
    pos = valLen.nextOffset;
    if (pos + nonShared.value + valLen.value > limit || shared.value > prevKey.length) return [];
    const key = Buffer.concat([
      prevKey.subarray(0, shared.value),
      block.subarray(pos, pos + nonShared.value),
    ]);
    pos += nonShared.value;
    const value = block.subarray(pos, pos + valLen.value);
    pos += valLen.value;
    prevKey = key;
    entries.push({ key, value });
  }
  if (pos !== limit) return [];
  for (const rOff of restartOffsets) {
    if (!seenOffsets.has(rOff)) return [];
  }
  return entries;
}

function readLevelDbSst(buf: Buffer, emitEntry: LevelDbEmit): void {
  if (buf.length < 48) return;
  const footer = buf.subarray(buf.length - 48);
  if (footer.readUInt32LE(40) !== 0x8b80fb57 || footer.readUInt32LE(44) !== 0xdb477524) return;
  const metaOff = readVarint(footer, 0);
  if (!metaOff) return;
  const metaSize = readVarint(footer, metaOff.nextOffset);
  if (!metaSize) return;
  const idxOff = readVarint(footer, metaSize.nextOffset);
  if (!idxOff) return;
  const idxSize = readVarint(footer, idxOff.nextOffset);
  if (!idxSize) return;

  for (const idxEntry of readSstBlock(buf, idxOff.value, idxSize.value)) {
    const blkOff = readVarint(idxEntry.value, 0);
    if (!blkOff) continue;
    const blkSize = readVarint(idxEntry.value, blkOff.nextOffset);
    if (!blkSize) continue;
    for (const entry of readSstBlock(buf, blkOff.value, blkSize.value)) {
      if (entry.key.length < 8) continue;
      const userKey = entry.key.subarray(0, entry.key.length - 8);
      const tagBuf = entry.key.subarray(entry.key.length - 8);
      const recType = tagBuf[0]!;
      let seq = 0;
      for (let b = 7; b >= 1; b -= 1) {
        seq = seq * 256 + tagBuf[b]!;
      }
      emitEntry({ seq, type: recType, key: userKey, value: entry.value });
    }
  }
}

function readSlackIndexedDbManifest(leveldbDir: string) {
  let names: string[];
  try {
    names = fs.readdirSync(leveldbDir);
  } catch {
    return { blobs: [], inlineValues: [] };
  }

  const latest = new Map<string, { seq: number; type: number; parsed: ParsedPersistKey; value: Buffer }>();
  const consider: LevelDbEmit = ({ seq, type, key, value }) => {
    const parsed = parseIdbPersistKey(key);
    if (!parsed || (parsed.indexId !== 1 && parsed.indexId !== 3)) return;
    const composite = `${parsed.indexId}:${parsed.key}`;
    const prev = latest.get(composite);
    if (prev && prev.seq > seq) return;
    latest.set(composite, { seq, type, parsed, value: Buffer.from(value) });
  };

  // Process newest LevelDB file numbers first (numeric order so 1000000.ldb > 999999.ldb).
  const parseFileNum = (name: string) => {
    const m = /^(\d+)\.(?:ldb|sst|log)$/.exec(name);
    return m ? Number.parseInt(m[1]!, 10) : -1;
  };
  const candidates = names
    .filter((n) => n.endsWith(".ldb") || n.endsWith(".sst") || n.endsWith(".log"))
    .sort((a, b) => parseFileNum(b) - parseFileNum(a) || b.localeCompare(a));

  let filesRead = 0;
  let bytesRead = 0;
  for (const name of candidates) {
    if (filesRead >= MAX_MANIFEST_FILES || bytesRead >= MAX_MANIFEST_TOTAL_BYTES) break;
    const full = path.join(leveldbDir, name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_LDB_FILE_BYTES) continue;
    if (bytesRead + stat.size > MAX_MANIFEST_TOTAL_BYTES) continue;
    let buf: Buffer;
    try {
      buf = fs.readFileSync(full);
    } catch {
      continue;
    }
    filesRead += 1;
    bytesRead += buf.length;
    if (name.endsWith(".log")) readLevelDbWal(buf, consider);
    else readLevelDbSst(buf, consider);
  }

  const blobs: { key: string; dbId: number; teamId: string; userId: string; blobNumber: number; seq: number }[] = [];
  const inlineValues: { key: string; dbId: number; teamId: string; userId: string; rawValue: Buffer; seq: number }[] = [];

  for (const entry of latest.values()) {
    if (entry.type !== 1) continue;
    if (entry.parsed.indexId === 3) {
      const meta = parseBlobEntryValue(entry.value);
      if (meta) {
        blobs.push({ ...entry.parsed, blobNumber: meta.blobNumber, seq: entry.seq });
      }
    } else if (entry.parsed.indexId === 1) {
      const ver = readVarint(entry.value, 0);
      if (ver && ver.nextOffset < entry.value.length) {
        inlineValues.push({ ...entry.parsed, rawValue: entry.value.subarray(ver.nextOffset), seq: entry.seq });
      }
    }
  }

  blobs.sort((a, b) => b.seq - a.seq);
  inlineValues.sort((a, b) => b.seq - a.seq);
  return { blobs, inlineValues };
}

function blobPathForRef(blobRoot: string, dbId: number, blobNumber: number): string {
  // Chromium IndexedDBBackingStore::GetBlobFileNameForKey formats both bucket (`blobNumber >> 8`)
  // and filename as lowercase hexadecimal (verified on live macOS Slack Desktop 4.52.162: buckets
  // `00`..`0f`, `10`, and Redux blob file `2/10/1012` for blobNumber 0x1012).
  const hex = blobNumber.toString(16);
  const bucket = Math.floor(blobNumber / 256).toString(16).padStart(2, "0");
  return path.join(blobRoot, String(dbId), bucket, hex);
}

function collectBlobFiles(blobRoot: string): { path: string; size: number; mtimeMs: number }[] {
  const found: { path: string; size: number; mtimeMs: number }[] = [];
  function walk(dir: string, depth: number) {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        try {
          const stat = fs.statSync(full);
          if (stat.size > 0 && stat.size <= MAX_BLOB_FILE_BYTES) {
            found.push({ path: full, size: stat.size, mtimeMs: stat.mtimeMs });
          }
        } catch {
          // Skip transient unreadable files.
        }
      }
    }
  }
  walk(blobRoot, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs || b.size - a.size);
  return found;
}

function safeHttpsUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2048) return "";
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return "";
    return parsed.toString();
  } catch {
    return "";
  }
}

function stripUrlQuery(raw: unknown): string {
  const safe = safeHttpsUrl(raw);
  if (!safe) return "";
  try {
    const parsed = new URL(safe);
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return "";
  }
}

function slackTsToIso(ts: unknown): string {
  if (typeof ts !== "string" && typeof ts !== "number") return "";
  const num = Number.parseFloat(String(ts));
  if (!Number.isFinite(num) || num <= 0) return "";
  return new Date(Math.round(num * 1000)).toISOString();
}

function compareSlackTsAsc(a: string, b: string): number {
  const na = Number.parseFloat(a || "0") || 0;
  const nb = Number.parseFloat(b || "0") || 0;
  if (na !== nb) return na - nb;
  return (a || "").localeCompare(b || "");
}

function extractBlockKitText(blocks: unknown): string {
  if (!Array.isArray(blocks) || blocks.length === 0) return "";
  const lines: string[] = [];
  const visitElements = (elements: unknown): string => {
    if (!Array.isArray(elements)) return "";
    const parts: string[] = [];
    for (const el of elements as Record<string, unknown>[]) {
      if (!el || typeof el !== "object") continue;
      if (el.type === "text" && typeof el.text === "string") parts.push(el.text);
      else if (el.type === "link") parts.push(String(el.text || el.url || ""));
      else if (el.type === "user" && typeof el.user_id === "string") parts.push(`<@${el.user_id}>`);
      else if (el.type === "channel" && typeof el.channel_id === "string") parts.push(`<#${el.channel_id}>`);
      else if (el.type === "emoji" && typeof el.name === "string") parts.push(`:${el.name}:`);
      else if (el.type === "broadcast" && typeof el.range === "string") parts.push(`@${el.range}`);
      else if (Array.isArray(el.elements)) {
        const inner = visitElements(el.elements);
        if (inner) parts.push(inner);
      }
    }
    return parts.join("");
  };

  for (const block of blocks as Record<string, unknown>[]) {
    if (!block || typeof block !== "object") continue;
    const textObj = block.text as Record<string, unknown> | undefined;
    if (textObj && typeof textObj.text === "string") {
      lines.push(textObj.text);
    } else if (Array.isArray(block.elements)) {
      const inner = visitElements(block.elements);
      if (inner.trim()) lines.push(inner.trim());
    }
  }
  return lines.join("\n").trim();
}

function extractSlackAttachmentsText(attachments: unknown): string {
  if (!Array.isArray(attachments) || attachments.length === 0) return "";
  const blocks: string[] = [];
  for (const att of attachments as Record<string, unknown>[]) {
    if (!att || typeof att !== "object") continue;
    const parts: string[] = [];
    if (typeof att.pretext === "string" && att.pretext.trim()) parts.push(att.pretext.trim());
    if (typeof att.author_name === "string" && att.author_name.trim()) parts.push(att.author_name.trim());
    if (typeof att.title === "string" && att.title.trim()) {
      const link = safeHttpsUrl(att.title_link);
      parts.push(link ? `${att.title.trim()} (${link})` : att.title.trim());
    }
    if (typeof att.text === "string" && att.text.trim()) parts.push(att.text.trim());
    if (Array.isArray(att.fields)) {
      for (const field of att.fields as Record<string, unknown>[]) {
        if (!field || typeof field !== "object") continue;
        const t = typeof field.title === "string" ? field.title.trim() : "";
        const v = typeof field.value === "string" ? field.value.trim() : "";
        if (t && v) parts.push(`${t}: ${v}`);
        else if (v) parts.push(v);
      }
    }
    if (parts.length === 0 && typeof att.fallback === "string" && att.fallback.trim()) {
      parts.push(att.fallback.trim());
    }
    if (parts.length > 0) blocks.push(parts.join("\n"));
  }
  return blocks.join("\n\n").trim();
}

function formatSlackText(
  rawText: string,
  memberLookup: Map<string, LocalSlackParticipant>,
  channelLookup: Map<string, string>,
): string {
  if (!rawText) return "";
  return rawText
    .replace(/<@([A-Z0-9]+)(?:\|([^>]+))?>/g, (_m, userId: string, fallback?: string) => {
      const name = memberLookup.get(userId)?.displayName || fallback || userId;
      return `@${name}`;
    })
    .replace(/<#([A-Z0-9]+)(?:\|([^>]+))?>/g, (_m, channelId: string, fallback?: string) => {
      const name = fallback || channelLookup.get(channelId) || channelId;
      return `#${name}`;
    })
    .replace(/<!subteam\^[^|>]+(?:\|([^>]+))?>/g, (_m, label?: string) => label || "@group")
    .replace(/<!(here|channel|everyone)(?:\|[^>]+)?>/g, (_m, kw: string) => `@${kw}`)
    .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/<(https?:\/\/[^>]+)>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function formatMpimName(
  rawName: unknown,
  members: Map<string, LocalSlackParticipant>,
  selfUserId: string,
): string {
  if (typeof rawName === "string" && rawName.startsWith("mpdm-")) {
    const cleaned = rawName.replace(/^mpdm-/, "").replace(/-\d+$/, "").split("--").filter(Boolean);
    if (cleaned.length > 0) {
      const resolved = cleaned.map((handle) => {
        for (const m of members.values()) {
          if (m.handle && m.handle.toLowerCase() === handle.toLowerCase()) return m.displayName || handle;
        }
        return handle;
      });
      const self = selfUserId ? members.get(selfUserId) : undefined;
      const others = self ? resolved.filter((name) => name !== self.displayName) : resolved;
      return (others.length > 0 ? others : resolved).join(", ");
    }
  }
  return typeof rawName === "string" && rawName ? rawName : "Group DM";
}

function readRootState(slackDir: string): RootState {
  const raw = fs.readFileSync(path.join(slackDir, "storage", "root-state.json"), "utf8");
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const workspaces = new Map<string, { id: string; name: string; domain: string; url: string; avatarUrl: string }>();
  if (parsed?.workspaces && typeof parsed.workspaces === "object") {
    for (const [id, rawWs] of Object.entries(parsed.workspaces as Record<string, Record<string, unknown>>)) {
      if (!rawWs || typeof rawWs !== "object") continue;
      const wsId = typeof rawWs.id === "string" && rawWs.id ? rawWs.id : id;
      const icon = rawWs.icon as Record<string, unknown> | undefined;
      workspaces.set(wsId, {
        id: wsId,
        name: typeof rawWs.name === "string" ? rawWs.name : wsId,
        domain: typeof rawWs.domain === "string" ? rawWs.domain : "",
        url: safeHttpsUrl(rawWs.url),
        avatarUrl: safeHttpsUrl(icon?.image_88 || icon?.image_68),
      });
    }
  }

  const downloads: RootDownload[] = [];
  if (parsed?.downloads && typeof parsed.downloads === "object") {
    for (const [teamId, teamDownloads] of Object.entries(parsed.downloads as Record<string, Record<string, Record<string, unknown>>>)) {
      if (!teamDownloads || typeof teamDownloads !== "object") continue;
      for (const [downloadId, dl] of Object.entries(teamDownloads)) {
        if (!dl || typeof dl !== "object") continue;
        const downloadPath = typeof dl.downloadPath === "string" ? dl.downloadPath : "";
        let existsOnDisk = false;
        let sizeBytes = 0;
        if (downloadPath) {
          try {
            const st = fs.statSync(downloadPath);
            if (st.isFile()) {
              existsOnDisk = true;
              sizeBytes = st.size;
            }
          } catch {
            existsOnDisk = false;
          }
        }
        downloads.push({
          id: typeof dl.id === "string" && dl.id ? dl.id : downloadId,
          teamId: typeof dl.teamId === "string" && dl.teamId ? dl.teamId : teamId,
          userId: typeof dl.userId === "string" ? dl.userId : "",
          url: stripUrlQuery(dl.url),
          downloadState: typeof dl.downloadState === "string" ? dl.downloadState : "",
          downloadPath,
          filename: downloadPath ? path.basename(downloadPath) : "",
          existsOnDisk,
          sizeBytes,
          startTime: typeof dl.startTime === "number" ? dl.startTime : 0,
          endTime: typeof dl.endTime === "number" ? dl.endTime : 0,
        });
      }
    }
  }

  const meta = parsed?.workspacesMeta as Record<string, unknown> | undefined;
  return {
    workspaces,
    selectedWorkspaceId: typeof meta?.selectedWorkspaceId === "string" ? meta.selectedWorkspaceId : "",
    selectedUserId: typeof meta?.selectedUserId === "string" ? meta.selectedUserId : "",
    downloads,
  };
}

function buildReactionIndex(rawReactions: unknown) {
  const byChannelTs = new Map<string, { emoji: string; count: number; users: string[] }[]>();
  if (!rawReactions || typeof rawReactions !== "object") return byChannelTs;
  for (const [key, list] of Object.entries(rawReactions as Record<string, unknown>)) {
    if (!Array.isArray(list) || list.length === 0) continue;
    const match = /^message-(\d+\.\d+)-([A-Z0-9]+)$/.exec(key);
    if (!match) continue;
    const [, ts, channelId] = match;
    const normalized = list
      .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object" && typeof (r as Record<string, unknown>).name === "string"))
      .map((r) => ({
        emoji: `:${r.name as string}:`,
        count: Number.isFinite(Number(r.count))
          ? Number(r.count)
          : Array.isArray(r.users)
            ? r.users.length
            : 1,
        users: Array.isArray(r.users) ? r.users.filter((u): u is string => typeof u === "string") : [],
      }));
    if (normalized.length > 0) byChannelTs.set(`${channelId}:${ts}`, normalized);
  }
  return byChannelTs;
}

function parseSlackReduxState(
  rawRedux: unknown,
  meta: { teamId?: string; userId?: string } = {},
  rootState: RootState | null = null,
): ParsedWorkspace | null {
  if (!rawRedux || typeof rawRedux !== "object") return null;
  const redux = rawRedux as Record<string, unknown>;
  if (!redux.channels && !redux.messages && !redux.teams) return null;

  const teamsObj = (redux.teams && typeof redux.teams === "object" ? redux.teams : {}) as Record<string, Record<string, unknown>>;
  const workspaceObj = redux.workspace as { focusedWorkspaces?: unknown[] } | undefined;

  let teamId = meta.teamId || "";
  if (!teamId && Array.isArray(workspaceObj?.focusedWorkspaces) && workspaceObj.focusedWorkspaces[0]) {
    teamId = String(workspaceObj.focusedWorkspaces[0]);
  }
  if (!teamId) {
    const primaryTeam = Object.values(teamsObj).find((t) => t && !t._other_account && typeof t.id === "string");
    teamId = (primaryTeam?.id as string) || Object.keys(teamsObj)[0] || rootState?.selectedWorkspaceId || "local-workspace";
  }

  const rootWs = rootState?.workspaces.get(teamId);
  const reduxTeam = teamsObj[teamId];
  const reduxTeamIcon = reduxTeam?.icon as Record<string, unknown> | undefined;
  const workspaceName = rootWs?.name || (typeof reduxTeam?.name === "string" && reduxTeam.name) || teamId;
  const workspaceDomain = rootWs?.domain || (typeof reduxTeam?.domain === "string" && reduxTeam.domain) || "";
  const workspaceAvatarUrl = rootWs?.avatarUrl || safeHttpsUrl(reduxTeamIcon?.image_88 || reduxTeamIcon?.image_68);

  const bootData = redux.bootData as Record<string, unknown> | undefined;
  let selfUserId =
    meta.userId ||
    (typeof bootData?.user_id === "string" ? bootData.user_id : "") ||
    (rootState?.selectedUserId && (!rootState.selectedWorkspaceId || rootState.selectedWorkspaceId === teamId)
      ? rootState.selectedUserId
      : "");

  const members = new Map<string, LocalSlackParticipant>();
  if (redux.members && typeof redux.members === "object") {
    for (const [id, m] of Object.entries(redux.members as Record<string, Record<string, unknown>>)) {
      if (!m || typeof m !== "object") continue;
      const memberId = typeof m.id === "string" && m.id ? m.id : id;
      if (m.is_self && !selfUserId) selfUserId = memberId;
      const profile = m.profile as Record<string, unknown> | undefined;
      const displayName =
        (typeof profile?.display_name === "string" && profile.display_name.trim()) ||
        (typeof profile?.real_name === "string" && profile.real_name.trim()) ||
        (typeof m.real_name === "string" && m.real_name.trim()) ||
        (typeof m.name === "string" && m.name.trim()) ||
        memberId;
      members.set(memberId, {
        id: memberId,
        displayName,
        handle: typeof m.name === "string" ? m.name : "",
        avatarUrl: safeHttpsUrl(profile?.image_72 || profile?.image_192 || profile?.image_48) || undefined,
        isBot: Boolean(m.is_bot || m.is_app_user),
        isSelf: Boolean(m.is_self || (selfUserId && memberId === selfUserId)),
      });
    }
  }
  if (selfUserId && members.has(selfUserId)) {
    members.get(selfUserId)!.isSelf = true;
  }

  const bots = new Map<string, LocalSlackParticipant>();
  if (redux.bots && typeof redux.bots === "object") {
    for (const [id, b] of Object.entries(redux.bots as Record<string, Record<string, unknown>>)) {
      if (!b || typeof b !== "object") continue;
      const botId = typeof b.id === "string" && b.id ? b.id : id;
      const icons = b.icons as Record<string, unknown> | undefined;
      bots.set(botId, {
        id: botId,
        displayName: (typeof b.name === "string" && b.name.trim()) || botId,
        avatarUrl: safeHttpsUrl(icons?.image_72 || icons?.image_48 || icons?.image_36) || undefined,
        isBot: true,
        isSelf: false,
      });
    }
  }

  const downloads = (rootState?.downloads ?? []).filter((d) => !d.teamId || d.teamId === teamId);
  const downloadByUrl = new Map<string, RootDownload>();
  for (const dl of downloads) {
    if (dl.url) downloadByUrl.set(dl.url, dl);
  }

  const reduxFiles = new Map<string, Record<string, unknown>>();
  if (redux.files && typeof redux.files === "object") {
    for (const [id, f] of Object.entries(redux.files as Record<string, Record<string, unknown>>)) {
      if (!f || typeof f !== "object") continue;
      const fileId = typeof f.id === "string" && f.id ? f.id : id;
      reduxFiles.set(fileId, f);
    }
  }

  const normalizeFile = (rawFile: unknown) => {
    if (!rawFile || typeof rawFile !== "object") return null;
    const f = rawFile as Record<string, unknown>;
    const id = typeof f.id === "string" ? f.id : "";
    const enriched = (id ? reduxFiles.get(id) : undefined) ?? f;
    const cleanPrivate = stripUrlQuery(enriched.url_private ?? f.url_private);
    const cleanDownload = stripUrlQuery(enriched.url_private_download ?? f.url_private_download);
    const matchedDl =
      (cleanDownload ? downloadByUrl.get(cleanDownload) : undefined) ??
      (cleanPrivate ? downloadByUrl.get(cleanPrivate) : undefined);
    const filename =
      (typeof enriched.name === "string" && enriched.name) ||
      (typeof enriched.title === "string" && enriched.title) ||
      matchedDl?.filename ||
      id ||
      "Attachment";
    return {
      id: id || filename,
      filename,
      title: typeof enriched.title === "string" ? enriched.title : filename,
      contentType: typeof enriched.mimetype === "string" ? enriched.mimetype : "",
      filetype: typeof enriched.filetype === "string" ? enriched.filetype : "",
      size: Number.isFinite(Number(enriched.size)) ? Number(enriched.size) : matchedDl?.sizeBytes ?? 0,
      permalink: safeHttpsUrl(enriched.permalink),
      localPath: matchedDl?.downloadPath || undefined,
      downloadedOnDisk: Boolean(matchedDl?.downloadPath && matchedDl.existsOnDisk),
      createdAt:
        typeof enriched.created === "number" && enriched.created > 0
          ? new Date(enriched.created * 1000).toISOString()
          : "",
      userId: typeof enriched.user === "string" ? enriched.user : "",
    };
  };

  const channelLookup = new Map<string, string>();
  const channelsObj = (redux.channels && typeof redux.channels === "object" ? redux.channels : {}) as Record<
    string,
    Record<string, unknown>
  >;
  for (const [id, ch] of Object.entries(channelsObj)) {
    if (ch && typeof ch.name === "string" && ch.name) channelLookup.set(id, ch.name);
  }

  const reactionIndex = buildReactionIndex(redux.reactions);
  const messagesByChannel = new Map<string, LocalSlackMessage[]>();
  const latestTsByChannel = new Map<string, string>();
  if (redux.channelLatests && typeof redux.channelLatests === "object") {
    for (const [cid, ts] of Object.entries(redux.channelLatests as Record<string, unknown>)) {
      if (typeof ts === "string" && ts) latestTsByChannel.set(cid, ts);
    }
  }

  let totalMessages = 0;
  if (redux.messages && typeof redux.messages === "object") {
    for (const [channelId, tsMap] of Object.entries(redux.messages as Record<string, Record<string, Record<string, unknown>>>)) {
      if (!tsMap || typeof tsMap !== "object") continue;
      const list: LocalSlackMessage[] = [];
      let maxTs = latestTsByChannel.get(channelId) ?? "";
      for (const [tsKey, rawMsg] of Object.entries(tsMap)) {
        if (!rawMsg || typeof rawMsg !== "object" || rawMsg.is_ephemeral || rawMsg.no_display) continue;
        const ts =
          (typeof rawMsg.ts === "string" && SLACK_TS_PATTERN.test(rawMsg.ts) && rawMsg.ts) ||
          (SLACK_TS_PATTERN.test(tsKey) ? tsKey : "");
        if (!ts) continue;

        const primaryText =
          (typeof rawMsg.text === "string" && rawMsg.text.trim()) || extractBlockKitText(rawMsg.blocks);
        const attachmentText = extractSlackAttachmentsText(rawMsg.attachments);
        const rawText =
          primaryText && attachmentText && !primaryText.includes(attachmentText)
            ? `${primaryText}\n${attachmentText}`
            : primaryText || attachmentText;
        const formattedText = formatSlackText(rawText, members, channelLookup);

        const attachments: LocalSlackAttachment[] = [];
        if (Array.isArray(rawMsg.files)) {
          for (const f of rawMsg.files) {
            const norm = normalizeFile(typeof f === "string" ? reduxFiles.get(f) : f);
            if (norm) {
              attachments.push({
                id: norm.id,
                filename: norm.filename,
                ...(norm.contentType ? { contentType: norm.contentType } : {}),
                ...(norm.size ? { size: norm.size } : {}),
                ...(norm.permalink ? { url: norm.permalink } : {}),
                ...(norm.localPath ? { localPath: norm.localPath } : {}),
                downloadedOnDisk: norm.downloadedOnDisk,
              });
            }
          }
        }
        if (!formattedText.trim() && attachments.length === 0) continue;

        const userId = typeof rawMsg.user === "string" ? rawMsg.user : "";
        const botId = typeof rawMsg.bot_id === "string" ? rawMsg.bot_id : "";
        const member = userId ? members.get(userId) : undefined;
        const bot = botId ? bots.get(botId) : undefined;
        const botProfile = rawMsg.bot_profile as Record<string, unknown> | undefined;
        const author: LocalSlackParticipant = member
          ? { ...member }
          : bot
            ? { ...bot }
            : {
                id: userId || botId || "unknown",
                displayName:
                  (typeof rawMsg.username === "string" && rawMsg.username.trim()) ||
                  (typeof botProfile?.name === "string" ? botProfile.name : "") ||
                  userId ||
                  botId ||
                  "Unknown",
                isSelf: Boolean(selfUserId && userId === selfUserId),
                isBot: Boolean(botId || rawMsg.subtype === "bot_message"),
              };

        const threadTs =
          typeof rawMsg.thread_ts === "string" && SLACK_TS_PATTERN.test(rawMsg.thread_ts) ? rawMsg.thread_ts : "";
        const isThreadReply = Boolean(threadTs && threadTs !== ts);
        const edited = rawMsg.edited as Record<string, unknown> | undefined;
        const editedTs = typeof edited?.ts === "string" ? edited.ts : "";
        const rawRxns = reactionIndex.get(`${channelId}:${ts}`) ?? [];
        const reactions: LocalSlackReaction[] = rawRxns.map((r) => ({
          emoji: r.emoji,
          count: r.count,
          byMe: Boolean(selfUserId && r.users.includes(selfUserId)),
        }));

        if (!maxTs || compareSlackTsAsc(maxTs, ts) < 0) maxTs = ts;
        list.push({
          id: ts,
          accountId: teamId,
          channelId,
          guildId: teamId,
          content: formattedText,
          timestamp: slackTsToIso(ts) || new Date(0).toISOString(),
          ...(editedTs ? { editedAt: slackTsToIso(editedTs) } : {}),
          ...(isThreadReply ? { replyToId: threadTs, threadId: threadTs } : {}),
          ...(!isThreadReply && threadTs && Number(rawMsg.reply_count) > 0 ? { threadId: threadTs } : {}),
          author,
          attachments,
          ...(reactions.length > 0 ? { reactions } : {}),
        });
      }

      if (list.length > 0) {
        list.sort((a, b) => compareSlackTsAsc(a.id, b.id));
        messagesByChannel.set(channelId, list);
        latestTsByChannel.set(channelId, maxTs);
        totalMessages += list.length;
      }
    }
  }

  const conversations: LocalSlackConversation[] = [];
  const seenChannels = new Set<string>();
  const unreadCounts = (redux.unreadChannelCounts && typeof redux.unreadChannelCounts === "object"
    ? redux.unreadChannelCounts
    : {}) as Record<string, Record<string, unknown>>;

  const addChannel = (channelId: string, ch: Record<string, unknown> | null) => {
    if (seenChannels.has(channelId)) return;
    seenChannels.add(channelId);
    const cachedMsgs = messagesByChannel.get(channelId) ?? [];
    const isIm = Boolean(ch?.is_im || channelId.startsWith("D"));
    const isMpim = Boolean(ch?.is_mpim);
    const isPrivate = Boolean(ch?.is_private || ch?.is_group);

    let kind: "channel" | "direct" | "group" = "channel";
    let title = (typeof ch?.name === "string" && ch.name.trim()) || channelId;
    let avatarUrl = "";
    let handle = "";
    let participants: LocalSlackParticipant[] | undefined;

    if (isIm) {
      kind = "direct";
      const peerId = typeof ch?.user === "string" ? ch.user : "";
      const peer = peerId ? members.get(peerId) : undefined;
      if (peer) {
        title = peer.displayName;
        avatarUrl = peer.avatarUrl ?? "";
        handle = peer.handle ?? "";
        participants = [peer];
      } else if (cachedMsgs.length > 0) {
        const other = cachedMsgs.find((m) => !m.author.isSelf);
        if (other?.author.displayName) title = other.author.displayName;
      }
    } else if (isMpim) {
      kind = "group";
      title = formatMpimName(ch?.name, members, selfUserId);
    }

    const latestTs = latestTsByChannel.get(channelId) ?? "";
    const latestMessageAt =
      slackTsToIso(latestTs) ||
      (typeof ch?.updated === "number" && ch.updated > 0 ? new Date(ch.updated).toISOString() : "");
    const unreadEntry = unreadCounts[channelId];
    const unreadCnt = Number(unreadEntry?.unreadCnt) || 0;
    const mentionCount = Number(unreadEntry?.unreadHighlightCnt) || 0;
    const topicObj = ch?.topic as Record<string, unknown> | undefined;
    const purposeObj = ch?.purpose as Record<string, unknown> | undefined;
    const topic =
      (typeof topicObj?.value === "string" && topicObj.value.trim()) ||
      (typeof purposeObj?.value === "string" && purposeObj.value.trim()) ||
      "";

    conversations.push({
      id: channelId,
      accountId: teamId,
      title,
      kind,
      ...(topic ? { topic } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
      ...(handle ? { handle } : {}),
      guildId: teamId,
      guildName: workspaceName,
      ...(workspaceAvatarUrl ? { guildAvatarUrl: workspaceAvatarUrl } : {}),
      ...(!isIm && !isMpim ? { categoryName: isPrivate ? "Private Channels" : "Channels" } : {}),
      ...(latestTs ? { lastMessageId: latestTs } : {}),
      ...(latestMessageAt ? { latestMessageAt } : {}),
      hasUnread: unreadCnt > 0 || mentionCount > 0,
      mentionCount,
      archived: Boolean(ch?.is_archived),
      cachedMessageCount: cachedMsgs.length,
      ...(participants ? { participants } : {}),
    });
  };

  for (const [channelId, ch] of Object.entries(channelsObj)) {
    if (!ch || typeof ch !== "object" || ch.isNonExistent) continue;
    addChannel(channelId, ch);
  }
  for (const channelId of messagesByChannel.keys()) {
    addChannel(channelId, null);
  }

  conversations.sort((a, b) => {
    const hasA = a.cachedMessageCount > 0 ? 1 : 0;
    const hasB = b.cachedMessageCount > 0 ? 1 : 0;
    if (hasA !== hasB) return hasB - hasA;
    const ta = Date.parse(a.latestMessageAt || "") || 0;
    const tb = Date.parse(b.latestMessageAt || "") || 0;
    if (ta !== tb) return tb - ta;
    return a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
  });

  const fileById = new Map<string, LocalSlackFile>();
  for (const [id, rawFile] of reduxFiles.entries()) {
    const norm = normalizeFile(rawFile);
    if (!norm) continue;
    const chIds = [
      ...(Array.isArray(rawFile.channels) ? rawFile.channels : []),
      ...(Array.isArray(rawFile.ims) ? rawFile.ims : []),
      ...(Array.isArray(rawFile.groups) ? rawFile.groups : []),
    ].filter((c): c is string => typeof c === "string");
    fileById.set(id, {
      ...norm,
      accountId: teamId,
      workspaceName,
      channelIds: chIds,
      authorName: (norm.userId ? members.get(norm.userId)?.displayName : undefined) ?? "",
    });
  }
  for (const [channelId, msgs] of messagesByChannel.entries()) {
    for (const msg of msgs) {
      for (const att of msg.attachments) {
        const existing = fileById.get(att.id);
        if (existing) {
          if (!existing.channelIds.includes(channelId)) existing.channelIds.push(channelId);
        } else {
          fileById.set(att.id, {
            id: att.id,
            filename: att.filename,
            title: att.filename,
            contentType: att.contentType ?? "",
            filetype: "",
            size: att.size ?? 0,
            permalink: att.url ?? "",
            ...(att.localPath ? { localPath: att.localPath } : {}),
            downloadedOnDisk: att.downloadedOnDisk,
            createdAt: msg.timestamp,
            userId: msg.author.id,
            accountId: teamId,
            workspaceName,
            channelIds: [channelId],
            authorName: msg.author.displayName,
          });
        }
      }
    }
  }
  for (const dl of downloads) {
    if ([...fileById.values()].some((f) => f.localPath && dl.downloadPath && f.localPath === dl.downloadPath)) continue;
    fileById.set(`download:${dl.id}`, {
      id: dl.id,
      filename: dl.filename || dl.id,
      title: dl.filename || dl.id,
      contentType: "",
      filetype: path.extname(dl.filename || "").replace(/^\./, ""),
      size: dl.sizeBytes,
      permalink: "",
      localPath: dl.downloadPath,
      downloadedOnDisk: dl.existsOnDisk,
      createdAt: dl.endTime ? new Date(dl.endTime).toISOString() : "",
      userId: dl.userId,
      accountId: teamId,
      workspaceName,
      channelIds: [],
      authorName: (dl.userId ? members.get(dl.userId)?.displayName : undefined) ?? "",
    });
  }

  const selfMember = selfUserId ? members.get(selfUserId) : undefined;
  return {
    accountId: teamId,
    workspaceName,
    domain: workspaceDomain,
    avatarUrl: workspaceAvatarUrl,
    selfUserId,
    selfDisplayName: selfMember?.displayName ?? "",
    selfHandle: selfMember?.handle ?? "",
    conversations,
    messagesByChannel,
    files: [...fileById.values()].sort(
      (a, b) => (Date.parse(b.createdAt || "") || 0) - (Date.parse(a.createdAt || "") || 0),
    ),
    stats: {
      channels: conversations.length,
      channelsWithMessages: messagesByChannel.size,
      messages: totalMessages,
      members: members.size,
      files: fileById.size,
      downloadedFiles: [...fileById.values()].filter((f) => f.downloadedOnDisk).length,
    },
  };
}

function isPermissionError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "EPERM" || code === "EACCES";
}

export class LocalSlackReader {
  private readonly platform: NodeJS.Platform;
  private readonly homeDir: string;
  private readonly customDirs: { kind: string; dir: string }[] | null;
  private readonly cacheTtlMs = CACHE_TTL_MS;
  private cached: {
    dir: string;
    fingerprint: string;
    loadedAt: number;
    checkedAt: number;
    snapshot: { probe: ProbeResult; workspaces: Map<string, ParsedWorkspace>; permissionDenied: boolean };
  } | null = null;

  constructor(options: LocalSlackReaderOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.homeDir = options.homeDir ?? os.homedir();
    const envDir = process.env.DITTO_LOCAL_SLACK_DIR?.trim();
    if (Array.isArray(options.dataDirs) && options.dataDirs.length > 0) {
      this.customDirs = options.dataDirs.map((dir) => ({ kind: "custom", dir }));
    } else if (typeof options.dataDir === "string" && options.dataDir.trim()) {
      this.customDirs = [{ kind: "custom", dir: options.dataDir.trim() }];
    } else if (envDir) {
      this.customDirs = [{ kind: "custom", dir: envDir }];
    } else {
      this.customDirs = null;
    }
  }

  private computeFingerprint(slackDir: string): string {
    const parts = [slackDir];
    const check = (filePath: string, label = path.basename(filePath)) => {
      try {
        const st = fs.statSync(filePath);
        parts.push(`${label}:${st.size}:${Math.trunc(st.mtimeMs)}`);
      } catch {
        // Absent
      }
    };
    check(path.join(slackDir, "storage", "root-state.json"));
    const ldbDir = path.join(slackDir, "IndexedDB", "https_app.slack.com_0.indexeddb.leveldb");
    try {
      for (const name of fs.readdirSync(ldbDir).sort()) {
        if (
          name.endsWith(".ldb") ||
          name.endsWith(".sst") ||
          name.endsWith(".log") ||
          name === "CURRENT" ||
          name.startsWith("MANIFEST-")
        ) {
          check(path.join(ldbDir, name));
        }
      }
    } catch {
      // Absent
    }
    const blobRoot = path.join(slackDir, "IndexedDB", "https_app.slack.com_0.indexeddb.blob");
    check(blobRoot, "blob-root");
    try {
      for (const dbEntry of fs.readdirSync(blobRoot, { withFileTypes: true })) {
        if (!dbEntry.isDirectory()) continue;
        const dbDir = path.join(blobRoot, dbEntry.name);
        check(dbDir, `blob-db:${dbEntry.name}`);
        try {
          for (const bucketEntry of fs.readdirSync(dbDir, { withFileTypes: true })) {
            if (!bucketEntry.isDirectory()) continue;
            check(path.join(dbDir, bucketEntry.name), `blob-b:${dbEntry.name}/${bucketEntry.name}`);
          }
        } catch {
          // Ignore unreadable db dir
        }
      }
    } catch {
      // Absent
    }
    return parts.join("|");
  }

  private candidates() {
    if (this.customDirs) return this.customDirs;
    return [
      { kind: "direct", dir: path.join(this.homeDir, MACOS_DIRECT_RELATIVE) },
      { kind: "appstore", dir: path.join(this.homeDir, MACOS_APPSTORE_RELATIVE) },
    ];
  }

  private probeLocation(): ProbeResult {
    if (this.platform !== "darwin" && !this.customDirs) {
      return {
        state: "unsupported_platform",
        dir: "",
        installKind: "",
        detail: "Direct local Slack data access is currently supported on macOS.",
      };
    }

    let deniedCandidate: { kind: string; dir: string } | null = null;
    for (const candidate of this.candidates()) {
      try {
        const stat = fs.statSync(candidate.dir);
        if (!stat.isDirectory()) continue;
      } catch (err) {
        if (isPermissionError(err)) deniedCandidate ??= candidate;
        continue;
      }

      try {
        fs.readdirSync(candidate.dir);
      } catch (err) {
        if (isPermissionError(err)) deniedCandidate ??= candidate;
        continue;
      }

      return { state: "readable", dir: candidate.dir, installKind: candidate.kind, detail: "" };
    }

    if (deniedCandidate) {
      const isAppStore = deniedCandidate.kind === "appstore";
      return {
        state: "permission_denied",
        dir: deniedCandidate.dir,
        installKind: deniedCandidate.kind,
        permissionRequired: isAppStore ? "app_data_or_full_disk_access" : "full_disk_access",
        detail: isAppStore
          ? 'Allow this app or terminal to access Slack data in macOS ("Access data from other apps" or System Settings → Privacy & Security → Full Disk Access).'
          : "Allow this app or terminal in System Settings → Privacy & Security → Full Disk Access to read local Slack Desktop data.",
      };
    }

    return {
      state: "not_installed",
      dir: "",
      installKind: "",
      detail: "Slack Desktop local data was not found on this Mac. Install and open Slack Desktop to populate local cache.",
    };
  }

  private loadSnapshot(): { probe: ProbeResult; workspaces: Map<string, ParsedWorkspace>; permissionDenied: boolean } {
    const probe = this.probeLocation();
    if (probe.state !== "readable") {
      return { probe, workspaces: new Map(), permissionDenied: probe.state === "permission_denied" };
    }

    const now = Date.now();
    let fingerprint: string | null = null;
    if (this.cached && this.cached.dir === probe.dir && now - this.cached.loadedAt < this.cacheTtlMs) {
      if (now - this.cached.checkedAt < 500) {
        return this.cached.snapshot;
      }
      fingerprint = this.computeFingerprint(probe.dir);
      if (fingerprint === this.cached.fingerprint) {
        this.cached.checkedAt = now;
        return this.cached.snapshot;
      }
    }
    if (fingerprint === null) {
      fingerprint = this.computeFingerprint(probe.dir);
    }

    let rootState: RootState | null = null;
    let permDenied = false;
    try {
      rootState = readRootState(probe.dir);
    } catch (err) {
      if (isPermissionError(err)) permDenied = true;
    }

    const idbRoot = path.join(probe.dir, "IndexedDB");
    const ldbDir = path.join(idbRoot, "https_app.slack.com_0.indexeddb.leveldb");
    const blobRoot = path.join(idbRoot, "https_app.slack.com_0.indexeddb.blob");
    try {
      if (fs.existsSync(ldbDir)) fs.readdirSync(ldbDir);
      if (fs.existsSync(blobRoot)) fs.readdirSync(blobRoot);
    } catch (err) {
      if (isPermissionError(err)) permDenied = true;
    }

    if (permDenied) {
      const isAppStore = probe.installKind === "appstore";
      return {
        probe: {
          state: "permission_denied",
          dir: probe.dir,
          installKind: probe.installKind,
          permissionRequired: isAppStore ? "app_data_or_full_disk_access" : "full_disk_access",
          detail: isAppStore
            ? 'Allow this app or terminal to access Slack data in macOS ("Access data from other apps" or System Settings → Privacy & Security → Full Disk Access).'
            : "Allow this app or terminal in System Settings → Privacy & Security → Full Disk Access to read local Slack Desktop data.",
        },
        workspaces: new Map(),
        permissionDenied: true,
      };
    }

    const workspaces = new Map<string, ParsedWorkspace>();
    const seenKeys = new Set<string>();
    const manifest = readSlackIndexedDbManifest(ldbDir);

    for (const ref of manifest.blobs) {
      const dedupeKey = ref.teamId ? `${ref.teamId}:${ref.userId}` : ref.key;
      if (seenKeys.has(dedupeKey)) continue;
      const blobPath = blobPathForRef(blobRoot, ref.dbId, ref.blobNumber);
      try {
        const stat = fs.statSync(blobPath);
        if (!stat.isFile() || stat.size === 0 || stat.size > MAX_BLOB_FILE_BYTES) continue;
        const decoded = decodeIdbValueWrapper(fs.readFileSync(blobPath));
        const ws = parseSlackReduxState(decoded, ref, rootState);
        if (ws && !workspaces.has(ws.accountId)) {
          seenKeys.add(dedupeKey);
          workspaces.set(ws.accountId, ws);
        }
      } catch (err) {
        if (isPermissionError(err)) {
          return {
            probe: {
              state: "permission_denied",
              dir: probe.dir,
              installKind: probe.installKind,
              permissionRequired: probe.installKind === "appstore" ? "app_data_or_full_disk_access" : "full_disk_access",
              detail:
                "Allow this app or terminal in System Settings → Privacy & Security → Full Disk Access to read local Slack Desktop data.",
            },
            workspaces: new Map(),
            permissionDenied: true,
          };
        }
      }
    }

    for (const inlineRef of manifest.inlineValues) {
      const dedupeKey = inlineRef.teamId ? `${inlineRef.teamId}:${inlineRef.userId}` : inlineRef.key;
      if (seenKeys.has(dedupeKey)) continue;
      try {
        const decoded = decodeIdbValueWrapper(inlineRef.rawValue);
        const ws = parseSlackReduxState(decoded, inlineRef, rootState);
        if (ws && !workspaces.has(ws.accountId)) {
          seenKeys.add(dedupeKey);
          workspaces.set(ws.accountId, ws);
        }
      } catch {
        // Ignore undecodable inline values.
      }
    }

    if (workspaces.size === 0) {
      let scannedFiles = 0;
      let scannedBytes = 0;
      for (const blob of collectBlobFiles(blobRoot)) {
        if (scannedFiles >= MAX_FALLBACK_BLOB_FILES || scannedBytes + blob.size > MAX_FALLBACK_TOTAL_BYTES) {
          break;
        }
        scannedFiles += 1;
        scannedBytes += blob.size;
        try {
          const decoded = decodeIdbValueWrapper(fs.readFileSync(blob.path));
          const ws = parseSlackReduxState(decoded, {}, rootState);
          if (ws && !workspaces.has(ws.accountId)) workspaces.set(ws.accountId, ws);
        } catch {
          // Ignore non-Redux blobs.
        }
      }
    }

    const snapshot = { probe, workspaces, permissionDenied: false };
    this.cached = {
      dir: probe.dir,
      fingerprint,
      loadedAt: now,
      checkedAt: now,
      snapshot,
    };
    return snapshot;
  }

  private resolveWorkspaces(snap: { workspaces: Map<string, ParsedWorkspace> }, workspaceFilter?: string): ParsedWorkspace[] {
    const all = [...snap.workspaces.values()];
    if (!workspaceFilter?.trim()) return all;
    const needle = workspaceFilter.trim().toLowerCase();
    const matched = all.filter(
      (ws) =>
        ws.accountId.toLowerCase() === needle ||
        ws.workspaceName.toLowerCase() === needle ||
        (ws.domain && ws.domain.toLowerCase() === needle),
    );
    if (matched.length === 0) {
      throw new Error(`Local Slack workspace "${workspaceFilter}" was not found.`);
    }
    return matched;
  }

  status(): LocalSlackStatus {
    const snap = this.loadSnapshot();
    if (snap.probe.state !== "readable") {
      return {
        connected: false,
        readOnly: true,
        permissionDenied: snap.probe.state === "permission_denied",
        reason: snap.probe.state,
        ...(snap.probe.installKind ? { installKind: snap.probe.installKind } : {}),
        ...(snap.probe.dir ? { dataDir: snap.probe.dir } : {}),
        ...(snap.probe.permissionRequired ? { permissionRequired: snap.probe.permissionRequired } : {}),
        detail: snap.probe.detail,
        workspaces: [],
      };
    }

    const workspaces = [...snap.workspaces.values()];
    if (workspaces.length === 0) {
      return {
        connected: false,
        readOnly: true,
        permissionDenied: false,
        reason: "empty_cache",
        installKind: snap.probe.installKind,
        dataDir: snap.probe.dir,
        detail: "Slack Desktop is installed, but no local workspace cache was found yet. Open Slack Desktop and visit a channel to populate local cache.",
        workspaces: [],
      };
    }

    const totalMessages = workspaces.reduce((sum, w) => sum + w.stats.messages, 0);
    const totalChannels = workspaces.reduce((sum, w) => sum + w.stats.channels, 0);
    return {
      connected: true,
      readOnly: true,
      permissionDenied: false,
      reason: "connected",
      installKind: snap.probe.installKind,
      dataDir: snap.probe.dir,
      detail: `Reading local Slack cache (${workspaces.length} ${workspaces.length === 1 ? "workspace" : "workspaces"}, ${totalChannels} channels, ${totalMessages} cached messages). Read-only; no Ditto sign-in required.`,
      workspaces: workspaces.map((ws) => ({
        accountId: ws.accountId,
        workspaceName: ws.workspaceName,
        domain: ws.domain,
        ...(ws.avatarUrl ? { avatarUrl: ws.avatarUrl } : {}),
        selfUserId: ws.selfUserId,
        selfDisplayName: ws.selfDisplayName,
        stats: ws.stats,
      })),
      stats: {
        workspaces: workspaces.length,
        channels: totalChannels,
        messages: totalMessages,
        files: workspaces.reduce((sum, w) => sum + w.stats.files, 0),
        downloadedFiles: workspaces.reduce((sum, w) => sum + w.stats.downloadedFiles, 0),
      },
    };
  }

  private assertReadable(snap: { probe: ProbeResult; permissionDenied: boolean }): void {
    if (snap.permissionDenied || snap.probe.state === "unsupported_platform") {
      throw new Error(snap.probe.detail);
    }
  }

  listWorkspaces(): LocalSlackWorkspaceSummary[] {
    const status = this.status();
    if (status.permissionDenied || status.reason === "unsupported_platform") {
      throw new Error(status.detail);
    }
    return status.workspaces;
  }

  listChannels(options: { workspace?: string; query?: string; limit?: number } = {}): LocalSlackConversation[] {
    const snap = this.loadSnapshot();
    this.assertReadable(snap);
    const targetWorkspaces = this.resolveWorkspaces(snap, options.workspace);
    const q = options.query?.trim().toLowerCase() ?? "";
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(options.limit ?? 100) || 100));

    let rows = targetWorkspaces.flatMap((ws) => ws.conversations);
    if (q) {
      rows = rows.filter((c) => `${c.title} ${c.id} ${c.topic ?? ""} ${c.handle ?? ""} ${c.guildName}`.toLowerCase().includes(q));
    }
    rows.sort((a, b) => {
      const hasA = a.cachedMessageCount > 0 ? 1 : 0;
      const hasB = b.cachedMessageCount > 0 ? 1 : 0;
      if (hasA !== hasB) return hasB - hasA;
      const ta = Date.parse(a.latestMessageAt || "") || 0;
      const tb = Date.parse(b.latestMessageAt || "") || 0;
      if (ta !== tb) return tb - ta;
      return a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
    });
    return rows.slice(0, safeLimit);
  }

  readMessages(
    channelId: string,
    options: { workspace?: string; limit?: number; before?: string } = {},
  ): LocalSlackMessage[] {
    if (!channelId?.trim()) throw new Error("Choose a Slack channel or DM id.");
    const before = options.before?.trim();
    if (before && !SLACK_TS_PATTERN.test(before)) {
      throw new Error(
        `Invalid --before timestamp "${options.before}". Expected a Slack message timestamp such as 1760000010.000100.`,
      );
    }
    const snap = this.loadSnapshot();
    this.assertReadable(snap);
    const targetWorkspaces = this.resolveWorkspaces(snap, options.workspace);
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 80) || 80));

    let list: LocalSlackMessage[] | undefined;
    for (const ws of targetWorkspaces) {
      if (ws.messagesByChannel.has(channelId)) {
        list = ws.messagesByChannel.get(channelId);
        break;
      }
    }
    if (!list) return [];

    const filtered = before ? list.filter((msg) => compareSlackTsAsc(msg.id, before) < 0) : list;
    const start = Math.max(0, filtered.length - safeLimit);
    const page = filtered.slice(start);
    if (page.length > 0 && start > 0) {
      return page.map((msg, idx) => (idx === 0 ? { ...msg, hasMoreOlder: true } : msg));
    }
    return page;
  }

  searchMessages(
    query: string,
    options: { workspace?: string; channelId?: string; limit?: number } = {},
  ): LocalSlackSearchHit[] {
    const q = query?.trim() ?? "";
    if (!q) return [];
    const snap = this.loadSnapshot();
    this.assertReadable(snap);
    const targetWorkspaces = this.resolveWorkspaces(snap, options.workspace);
    const channelFilter = options.channelId?.trim() ?? "";
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(options.limit ?? 30) || 30));
    const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);

    const hits: LocalSlackSearchHit[] = [];
    for (const ws of targetWorkspaces) {
      const convById = new Map(ws.conversations.map((c) => [c.id, c]));
      for (const [channelId, msgs] of ws.messagesByChannel.entries()) {
        if (channelFilter && channelId !== channelFilter) continue;
        const conv = convById.get(channelId);
        const channelTitle = conv?.title ?? channelId;
        for (const msg of msgs) {
          const fileNames = msg.attachments.map((a) => a.filename).join(" ");
          const haystack = `${msg.content} ${msg.author.displayName} ${msg.author.handle ?? ""} ${channelTitle} ${fileNames}`.toLowerCase();
          if (tokens.every((tok) => haystack.includes(tok))) {
            hits.push({
              ...msg,
              channelTitle,
              channelKind: conv?.kind ?? "channel",
              workspaceName: ws.workspaceName,
            });
          }
        }
      }
    }

    hits.sort((a, b) => compareSlackTsAsc(b.id, a.id));
    return hits.slice(0, safeLimit);
  }

  listFiles(options: { workspace?: string; channelId?: string; downloadedOnly?: boolean; limit?: number } = {}): LocalSlackFile[] {
    const snap = this.loadSnapshot();
    this.assertReadable(snap);
    const targetWorkspaces = this.resolveWorkspaces(snap, options.workspace);
    const channelFilter = options.channelId?.trim() ?? "";
    const downloadedOnly = Boolean(options.downloadedOnly);
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50) || 50));

    const files: LocalSlackFile[] = [];
    for (const ws of targetWorkspaces) {
      for (const file of ws.files) {
        if (downloadedOnly && !file.downloadedOnDisk) continue;
        if (channelFilter && !file.channelIds.includes(channelFilter)) continue;
        files.push(file);
      }
    }
    files.sort((a, b) => (Date.parse(b.createdAt || "") || 0) - (Date.parse(a.createdAt || "") || 0));
    return files.slice(0, safeLimit);
  }
}
