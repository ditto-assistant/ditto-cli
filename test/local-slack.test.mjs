import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LocalSlackReader, decodeIdbValueWrapper, snappyDecompress } from "../dist/local-slack/reader.js";
import { createLocalSlackMcpServer } from "../dist/local-slack/mcp-server.js";

const execFileAsync = promisify(execFile);
const CLI_ENTRY = path.resolve(import.meta.dirname, "../dist/entry.js");

function encodeVarint(value) {
  const bytes = [];
  let v = value;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  bytes.push(v & 0x7f);
  return Buffer.from(bytes);
}

function snappyCompressLiterals(src) {
  const parts = [encodeVarint(src.length)];
  let offset = 0;
  while (offset < src.length) {
    const chunkLen = Math.min(60, src.length - offset);
    parts.push(Buffer.from([(chunkLen - 1) << 2]));
    parts.push(src.subarray(offset, offset + chunkLen));
    offset += chunkLen;
  }
  return Buffer.concat(parts);
}

function encodeIdbBlob(obj, v8VersionOverride = 0x10) {
  const v8Buf = Buffer.from(v8.serialize(obj));
  if (v8VersionOverride !== null) v8Buf[1] = v8VersionOverride;
  const blinkHeader = Buffer.alloc(16);
  blinkHeader[0] = 0xff;
  blinkHeader[1] = 0x15;
  blinkHeader[2] = 0xfe;
  const payload = Buffer.concat([blinkHeader, v8Buf]);
  return Buffer.concat([Buffer.from([0xff, 0x11, 0x02]), snappyCompressLiterals(payload)]);
}

function encodeUtf16be(str) {
  const out = Buffer.alloc(str.length * 2);
  for (let i = 0; i < str.length; i += 1) out.writeUInt16BE(str.charCodeAt(i), i * 2);
  return out;
}

function buildBlobEntryKey(dbId, storeId, keyStr) {
  return Buffer.concat([
    Buffer.from([0x00, dbId, storeId, 0x03, 0x01]),
    encodeVarint(keyStr.length),
    encodeUtf16be(keyStr),
  ]);
}

function buildBlobEntryValue(blobNumber) {
  const mime = "application/vnd.blink-idb-value-wrapper";
  return Buffer.concat([
    Buffer.from([0x00]),
    encodeVarint(blobNumber),
    encodeVarint(mime.length),
    encodeUtf16be(mime),
    encodeVarint(2048),
  ]);
}

const TEST_CRC32C_TABLE = (() => {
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

function levelDbMaskedCrc32c(fragType, payload) {
  let crc = 0xffffffff;
  crc = TEST_CRC32C_TABLE[(crc ^ fragType) & 0xff] ^ (crc >>> 8);
  for (let i = 0; i < payload.length; i += 1) {
    crc = TEST_CRC32C_TABLE[(crc ^ payload[i]) & 0xff] ^ (crc >>> 8);
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  return ((((crc >>> 15) | (crc << 17)) >>> 0) + 0xa282ead8) >>> 0;
}

function buildLevelDbWal(entries) {
  const parts = [];
  const hdr = Buffer.alloc(12);
  hdr.writeUInt32LE(entries[0]?.seq ?? 1, 0);
  hdr.writeUInt32LE(0, 4);
  hdr.writeUInt32LE(entries.length, 8);
  parts.push(hdr);
  for (const e of entries) {
    parts.push(Buffer.from([e.type]));
    parts.push(encodeVarint(e.key.length));
    parts.push(e.key);
    if (e.type === 1) {
      parts.push(encodeVarint(e.value.length));
      parts.push(e.value);
    }
  }
  const batch = Buffer.concat(parts);
  const recHdr = Buffer.alloc(7);
  recHdr.writeUInt32LE(levelDbMaskedCrc32c(1, batch), 0);
  recHdr.writeUInt16LE(batch.length, 4);
  recHdr[6] = 1;
  return Buffer.concat([recHdr, batch]);
}

function createFixture(root) {
  const slackDir = path.join(root, "Slack");
  const storageDir = path.join(slackDir, "storage");
  const ldbDir = path.join(slackDir, "IndexedDB", "https_app.slack.com_0.indexeddb.leveldb");
  const blobDir = path.join(slackDir, "IndexedDB", "https_app.slack.com_0.indexeddb.blob", "2", "10");
  const downloaded = path.join(root, "spec-sheet.txt");
  fs.mkdirSync(storageDir, { recursive: true });
  fs.mkdirSync(ldbDir, { recursive: true });
  fs.mkdirSync(blobDir, { recursive: true });
  fs.writeFileSync(downloaded, "synthetic spec content");

  fs.writeFileSync(
    path.join(storageDir, "root-state.json"),
    JSON.stringify({
      workspaces: {
        T0CLI00001: { id: "T0CLI00001", name: "CLI Synthetic", domain: "cli-synthetic" },
      },
      workspacesMeta: { selectedWorkspaceId: "T0CLI00001", selectedUserId: "U0ME000001" },
      downloads: {
        T0CLI00001: {
          DL1: {
            id: "DL1",
            teamId: "T0CLI00001",
            userId: "U0BOB00001",
            url: "https://files.slack.com/files-pri/T0CLI00001-F0SPEC0001/download/spec-sheet.txt?t=ignored",
            downloadState: "completed",
            downloadPath: downloaded,
            endTime: 1760000010000,
          },
        },
      },
    }),
  );

  const redux = {
    bootData: { user_id: "U0ME000001" },
    teams: { T0CLI00001: { id: "T0CLI00001", name: "CLI Synthetic", domain: "cli-synthetic" } },
    members: {
      U0ME000001: { id: "U0ME000001", name: "me", is_self: true, profile: { display_name: "Me" } },
      U0BOB00001: { id: "U0BOB00001", name: "bob", is_self: false, profile: { display_name: "Bob" } },
    },
    channels: {
      C0PROJ0001: { id: "C0PROJ0001", name: "launch", is_channel: true, topic: { value: "Launch notes" } },
      D0BOB00001: { id: "D0BOB00001", is_im: true, user: "U0BOB00001" },
    },
    files: {
      F0SPEC0001: {
        id: "F0SPEC0001",
        name: "spec-sheet.txt",
        mimetype: "text/plain",
        size: 22,
        user: "U0BOB00001",
        url_private_download: "https://files.slack.com/files-pri/T0CLI00001-F0SPEC0001/download/spec-sheet.txt",
        channels: ["C0PROJ0001"],
      },
    },
    messages: {
      C0PROJ0001: {
        "1760000010.000100": {
          ts: "1760000010.000100",
          user: "U0BOB00001",
          text: "Uploaded spec sheet for <@U0ME000001>",
          files: ["F0SPEC0001"],
        },
      },
      D0BOB00001: {
        "1760000020.000200": {
          ts: "1760000020.000200",
          user: "U0BOB00001",
          text: "Offline local check works without Ditto sign-in!",
        },
      },
    },
  };

  fs.writeFileSync(path.join(blobDir, "1012"), encodeIdbBlob(redux));
  const key = buildBlobEntryKey(2, 1, "persist:slack-client-T0CLI00001-U0ME000001");
  fs.writeFileSync(
    path.join(ldbDir, "000001.log"),
    buildLevelDbWal([{ seq: 1, type: 1, key, value: buildBlobEntryValue(0x1012) }]),
  );

  return { slackDir, downloaded };
}

test("local-slack reader decodes Snappy+V8 Redux cache and supports search & local files", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "heyditto-local-slack-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { slackDir, downloaded } = createFixture(root);

  const raw = Buffer.from("snappy check ".repeat(10));
  assert.deepEqual(snappyDecompress(snappyCompressLiterals(raw)), raw);
  assert.deepEqual(decodeIdbValueWrapper(encodeIdbBlob({ ok: 1 })), { ok: 1 });

  const reader = new LocalSlackReader({ dataDir: slackDir });
  const status = reader.status();
  assert.equal(status.connected, true);
  assert.equal(status.readOnly, true);
  assert.equal(status.workspaces.length, 1);
  assert.equal(status.stats.messages, 2);

  const hits = reader.searchMessages("without Ditto sign-in");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].channelId, "D0BOB00001");

  const files = reader.listFiles({ downloadedOnly: true });
  assert.equal(files.length, 1);
  assert.equal(files[0].localPath, downloaded);
});

test("heyditto local-slack CLI commands run completely offline without Ditto sign-in or API key", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "heyditto-local-slack-cli-"));
  const emptyHome = path.join(root, "empty-home");
  fs.mkdirSync(emptyHome, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { slackDir } = createFixture(root);

  const env = {
    PATH: process.env.PATH,
    HOME: emptyHome,
    XDG_CONFIG_HOME: path.join(emptyHome, ".config"),
  };

  const runCli = async (args) => {
    const { stdout } = await execFileAsync(process.execPath, [CLI_ENTRY, ...args], { env });
    return JSON.parse(stdout);
  };

  const status = await runCli(["local-slack", "status", "--data-dir", slackDir, "--output", "json"]);
  assert.equal(status.connected, true);
  assert.equal(status.workspaces[0].workspaceName, "CLI Synthetic");

  const channels = await runCli(["local-slack", "channels", "--data-dir", slackDir, "--output", "json"]);
  assert.equal(channels.channels.length, 2);

  const messages = await runCli([
    "local-slack",
    "messages",
    "C0PROJ0001",
    "--data-dir",
    slackDir,
    "--output",
    "json",
  ]);
  assert.equal(messages.messages[0].content, "Uploaded spec sheet for @Me");

  const search = await runCli([
    "local-slack",
    "search",
    "Offline",
    "local",
    "--data-dir",
    slackDir,
    "--output",
    "json",
  ]);
  assert.equal(search.results.length, 1);

  const files = await runCli([
    "local-slack",
    "files",
    "--downloaded-only",
    "--data-dir",
    slackDir,
    "--output",
    "json",
  ]);
  assert.equal(files.files.length, 1);
  assert.equal(files.files[0].downloadedOnDisk, true);
});

test("local-slack MCP server serves all 6 read-only tools over MCP without Ditto auth", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "heyditto-local-slack-mcp-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { slackDir } = createFixture(root);

  const server = createLocalSlackMcpServer({ dataDir: slackDir });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  const listed = await client.listTools();
  const names = listed.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "local_slack_list_channels",
    "local_slack_list_files",
    "local_slack_list_workspaces",
    "local_slack_read_messages",
    "local_slack_search_messages",
    "local_slack_status",
  ]);
  for (const tool of listed.tools) {
    assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} should declare readOnlyHint`);
  }

  const statusRes = await client.callTool({ name: "local_slack_status", arguments: {} });
  const statusJson = JSON.parse(statusRes.content[0].text);
  assert.equal(statusJson.connected, true);

  const searchRes = await client.callTool({
    name: "local_slack_search_messages",
    arguments: { query: "spec sheet" },
  });
  const searchJson = JSON.parse(searchRes.content[0].text);
  assert.equal(searchJson.results.length, 1);
  assert.equal(searchJson.results[0].channelId, "C0PROJ0001");

  // String "false" for downloaded_only must fail validation instead of being coerced to true.
  const badBool = await client.callTool({
    name: "local_slack_list_files",
    arguments: { downloaded_only: "false" },
  });
  assert.equal(badBool.isError, true);
});

test("local-slack parser hardens Snappy bounds, multi-byte IDB keys, newest snapshot precedence, CLI limit validation, and valid-JSON MCP truncation", async (t) => {
  // 1. Snappy 4-byte literal length with high bit set (0x80+) must throw instead of looping.
  assert.throws(() => snappyDecompress(Buffer.from([0x10, 0xfc, 0xfa, 0xff, 0xff, 0xff])));
  // 2. Implausible Snappy declared uncompressed length must fail before allocating.
  assert.throws(() => snappyDecompress(Buffer.from([0x80, 0x80, 0x80, 0x20, 0x00, 0x41])));

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "heyditto-local-slack-hardened-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { slackDir } = createFixture(root);

  // 3. Multi-byte KeyPrefix (dbId=300 -> 2 bytes 0x2c 0x01, storeId=260 -> 2 bytes 0x04 0x01) + newest snapshot wins.
  const multiDbDir = path.join(slackDir, "IndexedDB", "https_app.slack.com_0.indexeddb.blob", "300", "10");
  fs.mkdirSync(multiDbDir, { recursive: true });
  const newerRedux = {
    bootData: { user_id: "U0NEW00001" },
    teams: { T0CLI00001: { id: "T0CLI00001", name: "CLI Synthetic", domain: "cli-synthetic" } },
    members: { U0NEW00001: { id: "U0NEW00001", name: "newuser", is_self: true, profile: { display_name: "New User" } } },
    channels: {
      G0GRP00001: { id: "G0GRP00001", name: "mpdm-a--b", is_mpim: true },
    },
    messages: {
      G0GRP00001: Object.fromEntries(
        Array.from({ length: 40 }, (_, i) => [
          `1760000${String(100 + i)}.000100`,
          {
            ts: `1760000${String(100 + i)}.000100`,
            user: "U0NEW00001",
            text: `newest-snapshot-marker-${i} ${"x".repeat(2200)}`,
          },
        ]),
      ),
    },
  };
  fs.writeFileSync(path.join(multiDbDir, "1020"), encodeIdbBlob(newerRedux));
  const multiBytePrefix = Buffer.from([((1 << 5) | (1 << 2) | 0), 0x2c, 0x01, 0x04, 0x01, 0x03, 0x01]);
  const newerKeyStr = "persist:slack-client-T0CLI00001-U0NEW00001";
  const newerKey = Buffer.concat([multiBytePrefix, encodeVarint(newerKeyStr.length), encodeUtf16be(newerKeyStr)]);
  const olderKey = buildBlobEntryKey(2, 1, "persist:slack-client-T0CLI00001-U0ME000001");
  fs.writeFileSync(
    path.join(slackDir, "IndexedDB", "https_app.slack.com_0.indexeddb.leveldb", "000002.log"),
    buildLevelDbWal([
      { seq: 10, type: 1, key: olderKey, value: buildBlobEntryValue(0x1012) },
      { seq: 20, type: 1, key: newerKey, value: buildBlobEntryValue(0x1020) },
    ]),
  );

  const reader = new LocalSlackReader({ dataDir: slackDir });
  const hits = reader.searchMessages("newest-snapshot-marker-0");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].channelKind, "group");

  // 4. Oversized MCP payload must remain valid parseable JSON with truncated=true.
  const server = createLocalSlackMcpServer({ dataDir: slackDir });
  const client = new Client({ name: "test-trunc", version: "1.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const big = await client.callTool({
    name: "local_slack_read_messages",
    arguments: { channel_id: "G0GRP00001", limit: 40 },
  });
  const bigJson = JSON.parse(big.content[0].text);
  assert.equal(bigJson.truncated, true);
  assert.ok(bigJson.returnedCount < 40 && bigJson.returnedCount > 0);

  // 5. Invalid --limit must fail non-zero, and group DM search text uses `group:` prefix.
  const emptyHome = path.join(root, "empty-home");
  fs.mkdirSync(emptyHome, { recursive: true });
  const env = { PATH: process.env.PATH, HOME: emptyHome, XDG_CONFIG_HOME: path.join(emptyHome, ".config") };
  await assert.rejects(
    execFileAsync(process.execPath, [CLI_ENTRY, "local-slack", "channels", "--limit", "abc", "--data-dir", slackDir], { env }),
  );
  await assert.rejects(
    execFileAsync(process.execPath, [CLI_ENTRY, "local-slack", "channels", "--limit", "0", "--data-dir", slackDir], { env }),
  );
  const { stdout: textSearch } = await execFileAsync(
    process.execPath,
    [CLI_ENTRY, "local-slack", "search", "newest-snapshot-marker-0", "--data-dir", slackDir],
    { env },
  );
  assert.match(textSearch, /\[group:/);

  // 6. Malformed --before timestamp must fail instead of returning empty list.
  await assert.rejects(
    execFileAsync(
      process.execPath,
      [CLI_ENTRY, "local-slack", "messages", "G0GRP00001", "--before", "yesterday", "--data-dir", slackDir],
      { env },
    ),
  );

  // 7. Unsupported platform must throw in listWorkspaces() rather than returning empty array.
  const linuxReader = new LocalSlackReader({ platform: "linux", homeDir: emptyHome });
  assert.throws(() => linuxReader.listWorkspaces(), /supported on macOS/i);

  // 8. Corrupted WAL CRC32C record stops scanning the rest of that block so trailing fragments are ignored.
  const badCrcRoot = fs.mkdtempSync(path.join(os.tmpdir(), "heyditto-local-slack-badcrc-"));
  t.after(() => fs.rmSync(badCrcRoot, { recursive: true, force: true }));
  const { slackDir: badSlackDir } = createFixture(badCrcRoot);
  const walPath = path.join(badSlackDir, "IndexedDB", "https_app.slack.com_0.indexeddb.leveldb", "000001.log");
  const validRec = Buffer.from(fs.readFileSync(walPath));
  const badRec = Buffer.from(validRec);
  badRec[0] ^= 0xff; // corrupt CRC32C on first fragment
  // Append a valid-CRC record inside the same 32 KiB block; reader must break on mismatch and skip it.
  fs.writeFileSync(walPath, Buffer.concat([badRec, validRec]));
  fs.rmSync(path.join(badSlackDir, "IndexedDB", "https_app.slack.com_0.indexeddb.blob"), {
    recursive: true,
    force: true,
  });
  const badReader = new LocalSlackReader({ dataDir: badSlackDir });
  assert.equal(badReader.status().connected, false);
});
