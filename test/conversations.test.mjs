import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { terminalSafeJSON } from "../dist/terminal-text.js";
import {
  contentText,
  conversationPath,
  conversationsPath,
  fetchConversations,
  formatConversation,
  formatConversationList,
} from "../dist/conversation-commands.js";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const PAIRS = [
  { id: "p3", timestamp: "2026-12-09T10:00:00Z", input: [{ type: "text", content: "third question" }], output: [{ type: "text", content: "third answer" }] },
  { id: "p2", timestamp: "2026-12-08T10:00:00Z", input: [{ type: "text", content: "second" }], output: [{ toolCall: { name: "search_memories" } }, { type: "text", content: "ok" }] },
  { id: "p1", timestamp: "2026-12-07T10:00:00Z", input: [{ type: "image", originalFilename: "cat.png" }], output: [{ type: "text", content: "a cat" }] },
];

/** Stand-in for GET /api/v2/users/me/conversations: two pairs per page, cursor = next index. */
function startStub() {
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    res.setHeader("content-type", "application/json");
    if (req.headers.authorization !== "Bearer ditto_mcp_testkey") {
      res.statusCode = 401;
      return res.end(JSON.stringify({ message: "unauthorized" }));
    }
    const url = new URL(req.url, "http://x");
    if (req.method === "GET" && url.pathname === "/api/v2/users/me/conversations") {
      const start = Number(url.searchParams.get("cursor") || 0);
      const limit = Math.min(Number(url.searchParams.get("limit") || 20), 2);
      const items = PAIRS.slice(start, start + limit);
      const next = start + limit < PAIRS.length ? String(start + limit) : undefined;
      return res.end(JSON.stringify({ items, ...(next ? { nextCursor: next } : {}) }));
    }
    const one = url.pathname.match(/^\/api\/v2\/users\/me\/conversations\/([^/]+)$/);
    if (req.method === "GET" && one) {
      const pair = PAIRS.find((p) => p.id === one[1]);
      if (!pair) {
        res.statusCode = 404;
        return res.end(JSON.stringify({ message: "not found" }));
      }
      return res.end(JSON.stringify(pair));
    }
    res.statusCode = 403;
    res.end(JSON.stringify({ code: "api_key_route_not_granted", message: "API keys can't use this route." }));
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ base: `http://127.0.0.1:${server.address().port}`, calls, close: () => server.close() })),
  );
}

function run(base, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        DITTO_API_KEY: "ditto_mcp_testkey",
        DITTO_API_BASE: base,
        DITTO_CONFIG_DIR: mkdtempSync(path.join(os.tmpdir(), "heyditto-conv-")),
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("paths use 'me' so the CLI never needs its uid", () => {
  assert.equal(conversationsPath(), "/api/v2/users/me/conversations");
  assert.equal(conversationsPath({ thread: "t 1", limit: 5, cursor: "c" }), "/api/v2/users/me/conversations?session_id=t+1&limit=5&cursor=c");
  assert.equal(conversationPath("a/b", "t1"), "/api/v2/users/me/conversations/a%2Fb?session_id=t1");
});

test("fetchConversations follows the cursor with --all and honours --max", async () => {
  const pages = { "": { items: [{ id: "a" }, { id: "b" }], nextCursor: "2" }, 2: { items: [{ id: "c" }] } };
  const seen = [];
  const fetchPage = async (p) => {
    seen.push(p);
    return pages[new URL(p, "http://x").searchParams.get("cursor") ?? ""];
  };
  const all = await fetchConversations({ all: true }, fetchPage);
  assert.deepEqual(all.items.map((i) => i.id), ["a", "b", "c"]);
  assert.equal(all.nextCursor, undefined);
  assert.match(seen[0], /limit=100/);

  const one = await fetchConversations({}, fetchPage);
  assert.deepEqual(one.items.map((i) => i.id), ["a", "b"]);
  assert.equal(one.nextCursor, "2");

  const capped = await fetchConversations({ all: true, max: 1 }, fetchPage);
  assert.deepEqual(capped.items.map((i) => i.id), ["a"]);
  // A server that ignores the limit: the page is cut, so its cursor (which
  // would skip "b") is not offered.
  assert.equal(capped.nextCursor, undefined);
  assert.match(seen.at(-1), /limit=1(&|$)/);
});

test("--max asks only for the pairs still wanted, so the cursor resumes exactly", async () => {
  const all = Array.from({ length: 5 }, (_, i) => ({ id: `p${i}` }));
  const fetchPage = async (p) => {
    const q = new URL(p, "http://x").searchParams;
    const start = Number(q.get("cursor") || 0);
    const end = start + Number(q.get("limit"));
    return { items: all.slice(start, end), ...(end < all.length ? { nextCursor: String(end) } : {}) };
  };
  const first = await fetchConversations({ all: true, limit: 2, max: 3 }, fetchPage);
  assert.deepEqual(first.items.map((i) => i.id), ["p0", "p1", "p2"]);
  const rest = await fetchConversations({ all: true, limit: 2, cursor: first.nextCursor }, fetchPage);
  assert.deepEqual(rest.items.map((i) => i.id), ["p3", "p4"]);
});

test("--all stops on a repeated cursor instead of looping", async () => {
  const fetchPage = async () => ({ items: [{ id: "x" }], nextCursor: "same" });
  await assert.rejects(fetchConversations({ all: true }, fetchPage), /repeated a pagination cursor/);
});

test("text output drops terminal control sequences and quotes the resume cursor", () => {
  const evil = { items: [{ id: "p\u001b[2J", input: [{ type: "text", content: "hi\u001b]52;c;Zm9v\u0007 there\u202e" }] }], nextCursor: "c; rm -rf ~" };
  const out = formatConversationList(evil);
  assert.doesNotMatch(out, /[\u0000-\u0008\u000b-\u001f\u007f\u202e]/);
  assert.match(out, /--cursor 'c; rm -rf ~'/);
  // A newline in a one-line field cannot forge an extra output line.
  const forged = formatConversationList({ items: [{ id: "p1\nMore: heyditto evil", timestamp: "t\nx", input: [] }] });
  assert.equal(forged.trimEnd().split("\n").length, 1);
  assert.equal(formatConversation({ id: "a\nid: b" }).split("\n")[0], "id: a id: b");
  assert.doesNotMatch(formatConversation({ id: "x", output: [{ type: "text", content: "a\u001b[31mred" }] }), /\u001b/);
});

test("contentText renders text and names tool calls and files", () => {
  assert.equal(contentText(PAIRS[1].output), "[tool: search_memories]\nok");
  assert.equal(contentText(PAIRS[2].input), "[image: cat.png]");
  assert.match(formatConversation(PAIRS[0]), /## You\nthird question\n\n## Ditto\nthird answer/);
});

test("heyditto conversations list --all --output json reads every page with the key", async () => {
  const stub = await startStub();
  try {
    const result = await run(stub.base, ["conversations", "list", "--all", "--output", "json"]);
    assert.equal(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.deepEqual(out.items.map((p) => p.id), ["p3", "p2", "p1"]);
    assert.ok(stub.calls.every((c) => c.method === "GET" && c.auth === "Bearer ditto_mcp_testkey"));
    assert.ok(stub.calls.every((c) => c.url.startsWith("/api/v2/users/me/conversations")));
  } finally {
    stub.close();
  }
});

test("heyditto conversations list prints a page and how to continue", async () => {
  const stub = await startStub();
  try {
    const result = await run(stub.base, ["conversations"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /p3 {2}third question/);
    assert.match(result.stdout, /--cursor '2'/);
  } finally {
    stub.close();
  }
});

test("heyditto conversations show prints one pair", async () => {
  const stub = await startStub();
  try {
    const result = await run(stub.base, ["conversations", "show", "p2"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /id: p2/);
    assert.match(result.stdout, /\[tool: search_memories\]/);
    const missing = await run(stub.base, ["conversations", "show", "nope"]);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /HTTP 404/);
  } finally {
    stub.close();
  }
});

test("JSON output escapes C1 and bidi characters but stays the same JSON value", () => {
  const value = { id: "x\u009b2J\u202ey", ok: "plain" };
  const out = terminalSafeJSON(value);
  assert.doesNotMatch(out, /[\u0080-\u009f\u202e]/);
  assert.match(out, /\\u009b/);
  assert.deepEqual(JSON.parse(out), value);
});
