import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  attachAccountArgs,
  looksLikeRawChatId,
  matchChatCandidate,
  pickAccountFromListResponse,
  resolveChatPlatform,
} from "../dist/msg-commands.js";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const EPHEMERAL_KEY = "ditto_inf_msg_ephemeral_12345";

test("resolveChatPlatform, looksLikeRawChatId, pickAccountFromListResponse, and matchChatCandidate", () => {
  assert.equal(resolveChatPlatform("dc").id, "discord");
  assert.equal(resolveChatPlatform("sms").id, "googlemessages");
  assert.equal(resolveChatPlatform("tg").id, "telegram");
  assert.throws(() => resolveChatPlatform("icq"), /unknown chat platform/);

  assert.equal(looksLikeRawChatId("discord", "1499448472246419608"), true);
  assert.equal(looksLikeRawChatId("discord", "#sn118-updates"), false);
  assert.equal(looksLikeRawChatId("slack", "external:slack:C123"), true);
  assert.equal(looksLikeRawChatId("slack", "C0123456789"), true);
  assert.equal(looksLikeRawChatId("slack", "general"), false);
  assert.equal(looksLikeRawChatId("telegram", "-1001234567890"), true);
  assert.equal(looksLikeRawChatId("telegram", "Saved"), false);

  const single = pickAccountFromListResponse(
    "discord",
    { local_accounts: [{ account_id: "217828620029132802", displayName: "Peyton", connected: true }], connections: [] },
    undefined,
  );
  assert.deepEqual(single, { mode: "desktop", accountId: "217828620029132802" });

  assert.throws(
    () =>
      pickAccountFromListResponse(
        "discord",
        {
          local_accounts: [
            { account_id: "1", displayName: "Personal", connected: true },
            { account_id: "2", displayName: "Work", connected: true },
          ],
          connections: [],
        },
        undefined,
      ),
    /multiple discord accounts connected/,
  );

  const chats = [
    { platform: "discord", id: "1499448472246419608", title: "sn118-updates", kind: "channel", guildName: "Ditto" },
    { platform: "discord", id: "1499448472246419609", title: "general", kind: "channel", guildName: "Ditto" },
  ];
  assert.equal(matchChatCandidate(chats, "#sn118-updates").id, "1499448472246419608");
  assert.equal(matchChatCandidate(chats, "sn118").id, "1499448472246419608");
  assert.throws(() => matchChatCandidate(chats, "Ditto"), /ambiguous/);

  // Write commands use exactOnly: never guess on a substring match.
  assert.equal(matchChatCandidate(chats, "#sn118-updates", { exactOnly: true }).id, "1499448472246419608");
  assert.throws(
    () => matchChatCandidate(chats, "sn118", { exactOnly: true }),
    /did not match an exact chat title or ID.*sn118-updates/,
  );

  // Explicit desktop account fails when tool schema omits account_id; automatic selection stays non-fatal.
  const explicitDesktop = pickAccountFromListResponse(
    "discord",
    { local_accounts: [{ account_id: "217828620029132802", displayName: "Peyton", connected: true }], connections: [] },
    "Peyton",
  );
  assert.equal(explicitDesktop.explicit, true);
  const noAcctTool = { name: "discord_cloud_only", inputSchema: { type: "object", properties: { session_id: { type: "string" } } } };
  assert.throws(
    () => attachAccountArgs({}, explicitDesktop, noAcctTool),
    /does not support selecting desktop account/,
  );
  const autoArgs = {};
  attachAccountArgs(autoArgs, single, noAcctTool);
  assert.equal(autoArgs.account_id, undefined);

  // Explicit cloud account fails when tool schema supports neither connection_id nor account_binding.
  const explicitCloud = pickAccountFromListResponse(
    "slack",
    [{ id: "conn-1", label: "Work", status: "connected", account_binding: "bind-1" }],
    "Work",
  );
  assert.equal(explicitCloud.explicit, true);
  assert.throws(
    () => attachAccountArgs({}, explicitCloud, noAcctTool),
    /does not support selecting cloud account/,
  );

  // Disconnected-only connection lists fail instead of selecting a disconnected account.
  assert.throws(
    () => pickAccountFromListResponse("slack", [{ id: "conn-dead", label: "Old", status: "needs_attention" }], undefined),
    /no connected slack account found/,
  );
  // Explicit --account distinguishes a matching disconnected row from an unknown account.
  assert.throws(
    () => pickAccountFromListResponse("slack", [{ id: "conn-dead", label: "Old", status: "needs_attention" }], "Old"),
    /slack connection "Old" exists but is not connected \(status: needs_attention\)/,
  );
  assert.throws(
    () => pickAccountFromListResponse("slack", [{ id: "conn-dead", label: "Old", status: "needs_attention" }], "Missing"),
    /no slack connection matching "Missing"/,
  );
});

function runCli(base, args, { env = {}, stdin } = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = {
      ...process.env,
      DITTO_API_BASE: base,
      DITTO_API_KEY: "ditto_mcp_login",
      DITTO_CLI_AUTO_UPDATE: "0",
      ...env,
    };
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: childEnv,
      cwd: os.tmpdir(),
      stdio: [stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (stdin !== undefined) {
      child.stdin.write(stdin);
      child.stdin.end();
    }
  });
}

test("heyditto msg ls, read, send (--stdin, #channel resolution, auto operation_id), and react work end-to-end", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "heyditto-msg-"));
  const calls = [];
  const server = http.createServer((req, res) => {
    let rawBody = "";
    req.on("data", (chunk) => (rawBody += chunk));
    req.on("end", () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      const urlPath = (req.url ?? "/").split("?")[0];
      const sendJson = (status, payload) => {
        res.statusCode = status;
        res.setHeader("content-type", "application/json");
        res.end(payload === undefined ? "" : JSON.stringify(payload));
      };
      if (urlPath === "/api/v5/companies") return sendJson(200, { companies: [] });
      if (urlPath === "/api/v5/inference/endpoints") {
        return sendJson(200, {
          baseUrl: `${base}/v1`,
          endpoints: [{ id: "ep-1", slug: "dev", name: "Dev", model: "native", status: "active" }],
        });
      }
      if (urlPath === "/api/v5/inference/endpoints/ep-1/keys" && req.method === "POST") {
        return sendJson(201, { id: "ekey-1", endpointId: "ep-1", name: "cli", keyHint: "1234", key: EPHEMERAL_KEY });
      }
      if (urlPath.startsWith("/api/v5/inference/endpoints/ep-1/keys/") && req.method === "DELETE") {
        return sendJson(204);
      }
      if (urlPath === "/v1/mcp") {
        return sendJson(200, {
          endpoint: "dev",
          approvalMode: "park",
          clientApprovals: false,
          servers: [
            {
              name: "Discord",
              url: `${base}/v1/mcp/discord`,
              tools: [
                { name: "discord_list_connections", tier: "read", approval: false },
                { name: "discord_list_channels", tier: "read", approval: false },
                { name: "discord_read_messages", tier: "read", approval: false },
                { name: "discord_send_message", tier: "gated", approval: true },
                { name: "discord_react_message", tier: "gated", approval: true },
              ],
            },
            {
              name: "slack",
              url: `${base}/v1/mcp/slack`,
              tools: [
                { name: "slack_personal_list_connections", tier: "read", approval: false },
                { name: "slack_personal_list_threads", tier: "read", approval: false },
              ],
            },
            {
              name: "groupme",
              url: `${base}/v1/mcp/groupme`,
              tools: [
                { name: "groupme_list_connections", tier: "read", approval: false },
                { name: "groupme_list_groups", tier: "read", approval: false },
                { name: "groupme_list_chats", tier: "read", approval: false },
                { name: "groupme_read_messages", tier: "read", approval: false },
              ],
            },
          ],
          unavailable: [],
        });
      }
      if (urlPath === "/v1/mcp/discord") {
        if (req.method === "DELETE") return sendJson(200, {});
        const rpc = rawBody ? JSON.parse(rawBody) : {};
        if (rpc.method === "initialize") {
          return sendJson(200, {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: rpc.params?.protocolVersion ?? "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "ditto-discord", version: "1.0.0" },
            },
          });
        }
        if (rpc.method === "notifications/initialized") {
          res.statusCode = 202;
          res.end();
          return;
        }
        if (rpc.method === "tools/list") {
          return sendJson(200, {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                { name: "discord_list_connections", inputSchema: { type: "object", properties: {} } },
                {
                  name: "discord_list_channels",
                  inputSchema: { type: "object", properties: { account_id: { type: "string" }, query: { type: "string" }, limit: { type: "integer" } } },
                },
                {
                  name: "discord_read_messages",
                  inputSchema: { type: "object", properties: { account_id: { type: "string" }, channel_id: { type: "string" }, limit: { type: "integer" } } },
                },
                {
                  name: "discord_send_message",
                  inputSchema: {
                    type: "object",
                    required: ["channel_id", "text"],
                    properties: {
                      account_id: { type: "string" },
                      channel_id: { type: "string" },
                      text: { type: "string" },
                      literal_at_names: { type: "boolean" },
                      reply_to_message_id: { type: "string" },
                      operation_id: { type: "string" },
                    },
                  },
                },
                {
                  name: "discord_react_message",
                  inputSchema: {
                    type: "object",
                    required: ["channel_id", "message_id", "emoji"],
                    properties: {
                      account_id: { type: "string" },
                      channel_id: { type: "string" },
                      message_id: { type: "string" },
                      emoji: { type: "string" },
                      remove: { type: "boolean" },
                    },
                  },
                },
              ],
            },
          });
        }
        if (rpc.method === "tools/call") {
          calls.push(rpc.params);
          const { name, arguments: args } = rpc.params;
          if (name === "discord_list_connections") {
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [{ type: "text", text: JSON.stringify({ local_accounts: [{ account_id: "217828620029132802", displayName: "Peyton", connected: true }], connections: [] }) }],
              },
            });
          }
          if (name === "discord_list_channels") {
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [{
                  type: "text",
                  text: JSON.stringify({
                    channels: [{ channel_id: "1499448472246419608", title: "sn118-updates", kind: "channel", guild_name: "Ditto" }],
                  }),
                }],
              },
            });
          }
          if (name === "discord_read_messages") {
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [{
                  type: "text",
                  text: JSON.stringify({
                    messages: [{ message_id: "m-1", sender_name: "Alex", sender_id: "101", mentions: [{ id: "202", displayName: "Renamed" }], reactions: [{ custom_emoji_id: "discord:wave:303", count: 2, by_me: true }], sent_at: "2026-12-08T00:00:00Z", text: "v19 looks great" }],
                  }),
                }],
              },
            });
          }
          if (name === "discord_send_message" || name === "discord_react_message") {
            if (args?.text === "TRIGGER_SEND_ERR") {
              return sendJson(200, {
                jsonrpc: "2.0",
                id: rpc.id,
                result: { isError: true, content: [{ type: "text", text: "uncertain timeout" }] },
              });
            }
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: { content: [{ type: "text", text: JSON.stringify({ sent: true, received: args }) }] },
            });
          }
        }
      }
      if (urlPath === "/v1/mcp/slack") {
        // Deliberately fail Slack to test all-platform `msg ls` error isolation.
        return sendJson(503, { error: "slack temporarily down" });
      }
      if (urlPath === "/v1/mcp/groupme") {
        if (req.method === "DELETE") return sendJson(200, {});
        const rpc = rawBody ? JSON.parse(rawBody) : {};
        if (rpc.method === "initialize") {
          return sendJson(200, {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: rpc.params?.protocolVersion ?? "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "ditto-groupme", version: "1.0.0" },
            },
          });
        }
        if (rpc.method === "notifications/initialized") {
          res.statusCode = 202;
          res.end();
          return;
        }
        if (rpc.method === "tools/list") {
          return sendJson(200, {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                { name: "groupme_list_groups", inputSchema: { type: "object", properties: { page: { type: "integer" }, page_size: { type: "integer" } } } },
                { name: "groupme_list_chats", inputSchema: { type: "object", properties: { page: { type: "integer" }, page_size: { type: "integer" } } } },
                {
                  name: "groupme_read_messages",
                  inputSchema: {
                    type: "object",
                    properties: { group_id: { type: "string" }, other_user_id: { type: "string" }, limit: { type: "integer" } },
                  },
                },
              ],
            },
          });
        }
        if (rpc.method === "tools/call") {
          calls.push(rpc.params);
          const { name, arguments: args } = rpc.params;
          if (name === "groupme_list_groups") {
            const page = args?.page ?? 1;
            const payload =
              page === 1
                ? { items: [{ id: "1111111", name: "First Page Group" }], has_more: true }
                : { items: [{ id: "2222222", name: "Second Page Group" }], has_more: false };
            return sendJson(200, { jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } });
          }
          if (name === "groupme_list_chats") {
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [{ type: "text", text: JSON.stringify({ items: [{ other_user: { id: "9876543", name: "Alex" } }] }) }],
              },
            });
          }
          if (name === "groupme_read_messages") {
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: { content: [{ type: "text", text: JSON.stringify({ messages: [], received: args }) }] },
            });
          }
        }
      }
      sendJson(404, { error: "not found" });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const cfg = path.join(dir, "config");
    const ls = await runCli(base, ["msg", "ls", "discord", "--json"], { env: { DITTO_CONFIG_DIR: cfg } });
    assert.equal(ls.code, 0, ls.stderr);
    assert.equal(JSON.parse(ls.stdout).chats[0].id, "1499448472246419608");

    const read = await runCli(base, ["msg", "read", "discord", "#sn118-updates"], { env: { DITTO_CONFIG_DIR: cfg } });
    assert.equal(read.code, 0, read.stderr);
    assert.match(read.stdout, /v19 looks great/);
    assert.match(read.stdout, /sender 101/);
    assert.ok(read.stdout.includes("User mentions: Renamed (202)"));
    assert.ok(read.stdout.includes("Reactions: discord:wave:303 ×2 (me)"));

    const body = "Update on v19 fixes:\n- Ready-slice-first\n";
    const send = await runCli(base, ["msg", "send", "discord", "#sn118-updates", "--reply", "m-1", "--stdin", "--json"], {
      env: { DITTO_CONFIG_DIR: cfg },
      stdin: body,
    });
    assert.equal(send.code, 0, send.stderr);
    assert.match(send.stderr, /note: target=1499448472246419608 \(Ditto \/ sn118-updates\)/);
    assert.match(send.stderr, /note: operation_id=[0-9a-f-]{36}/);
    const sendParsed = JSON.parse(send.stdout);
    assert.equal(sendParsed.received.channel_id, "1499448472246419608");
    assert.equal(sendParsed.received.account_id, "217828620029132802");
    assert.equal(sendParsed.received.reply_to_message_id, "m-1");
    assert.equal(sendParsed.received.text, body);
    assert.match(sendParsed.received.operation_id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

    const email = await runCli(base, ["msg", "send", "discord", "#sn118-updates", "support@here.com user_@example.com", "--json"], { env: { DITTO_CONFIG_DIR: cfg } });
    assert.equal(email.code, 0, email.stderr);
    assert.equal(JSON.parse(email.stdout).received.text, "support@here.com user_@example.com");
    const broadcast = await runCli(base, ["msg", "send", "discord", "#sn118-updates", ".@here", "--literal-at-names"], { env: { DITTO_CONFIG_DIR: cfg } });
    assert.notEqual(broadcast.code, 0);
    assert.match(broadcast.stderr, /mass mentions/);
    const ambiguous = await runCli(base, ["msg", "send", "discord", "#sn118-updates", "@Alex"], { env: { DITTO_CONFIG_DIR: cfg } });
    assert.notEqual(ambiguous.code, 0);
    assert.match(ambiguous.stderr, /plain text/);
    const literal = await runCli(base, ["msg", "send", "discord", "#sn118-updates", "@Alex", "--literal-at-names", "--json"], { env: { DITTO_CONFIG_DIR: cfg } });
    assert.equal(literal.code, 0, literal.stderr);
    assert.equal(JSON.parse(literal.stdout).received.literal_at_names, true);

    // Write commands reject substring guesses fail-closed.
    const sendPartial = await runCli(base, ["msg", "send", "discord", "sn118", "oops"], { env: { DITTO_CONFIG_DIR: cfg } });
    assert.notEqual(sendPartial.code, 0);
    assert.match(sendPartial.stderr, /did not match an exact chat title or ID/);

    // Failed send STILL prints operation_id to stderr before the call so the user can retry safely.
    const sendErr = await runCli(base, ["msg", "send", "discord", "#sn118-updates", "TRIGGER_SEND_ERR"], {
      env: { DITTO_CONFIG_DIR: cfg },
    });
    assert.notEqual(sendErr.code, 0);
    assert.match(sendErr.stderr, /note: operation_id=[0-9a-f-]{36}/);
    assert.match(sendErr.stderr, /uncertain timeout/);

    // All-platform `msg ls` matches case-insensitive `Discord` and survives `slack` failing.
    const lsAll = await runCli(base, ["msg", "ls", "--json"], { env: { DITTO_CONFIG_DIR: cfg } });
    assert.equal(lsAll.code, 0, lsAll.stderr);
    assert.match(lsAll.stderr, /warning: slack:/);
    const allParsed = JSON.parse(lsAll.stdout);
    assert.ok(allParsed.chats.some((c) => c.platform === "discord" && c.id === "1499448472246419608"));

    // Numeric GroupMe DM ID resolves via groupme_list_chats and sends other_user_id (not group_id).
    const gmRead = await runCli(base, ["msg", "read", "groupme", "9876543", "--json"], { env: { DITTO_CONFIG_DIR: cfg } });
    assert.equal(gmRead.code, 0, gmRead.stderr);
    const gmParsed = JSON.parse(gmRead.stdout);
    assert.equal(gmParsed.received.other_user_id, "9876543");
    assert.equal(gmParsed.received.group_id, undefined);

    // Numeric GroupMe group ID on page 2 resolves via paginated groupme_list_groups when DM lookup has no match.
    const gmGroupRead = await runCli(base, ["msg", "read", "groupme", "2222222", "--json"], { env: { DITTO_CONFIG_DIR: cfg } });
    assert.equal(gmGroupRead.code, 0, gmGroupRead.stderr);
    const gmGroupParsed = JSON.parse(gmGroupRead.stdout);
    assert.equal(gmGroupParsed.received.group_id, "2222222");
    assert.equal(gmGroupParsed.received.other_user_id, undefined);

    // Unknown numeric GroupMe ID not present in DM or group listings fails closed instead of assuming group_id.
    const gmUnknown = await runCli(base, ["msg", "read", "groupme", "7777777", "--json"], { env: { DITTO_CONFIG_DIR: cfg } });
    assert.notEqual(gmUnknown.code, 0);
    assert.match(gmUnknown.stderr, /could not confirm whether GroupMe ID "7777777" is a DM or group/);

    const react = await runCli(base, ["msg", "react", "discord", "1499448472246419608", "m-1", "🔥", "--json"], {
      env: { DITTO_CONFIG_DIR: cfg },
    });
    assert.equal(react.code, 0, react.stderr);
    assert.equal(JSON.parse(react.stdout).received.emoji, "🔥");
  } finally {
    await new Promise((done) => {
      server.closeAllConnections();
      server.close(done);
    });
    await rm(dir, { recursive: true, force: true });
  }
});

test("local files go through each gated adapter with verified, ordered references", async () => {
  const { writeFile } = await import("node:fs/promises");
  const { createHash } = await import("node:crypto");
  const dir = await mkdtemp(path.join(os.tmpdir(), "msg-files-"));
  const fixtures = new Map([
    ["drawing 1.svg", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
    ["pixel.png", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64")],
    ["empty.zip", Buffer.concat([Buffer.from("PK\x05\x06"), Buffer.alloc(18)])],
    ["sample.xyzbin", Buffer.from([0, 255, 128, 42])],
  ]);
  const operation = "4a71c595-8aa1-4924-8925-586809863643";
  let spec, desktop, corrupt = false;
  const sends = [], uploads = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const json = value => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(value));
    };
    const url = req.url.split("?")[0];
    if (url === "/api/v5/chat-attachments") {
      const name = decodeURIComponent(req.headers["x-file-name"]);
      uploads.push({ name, body });
      const idx = [...fixtures.keys()].indexOf(name);
      return json({ artifact_id: operation.slice(0, -1) + idx, agent_id: "main", revision: 1,
        sha256: corrupt ? "bad" : createHash("sha256").update(body).digest("hex") });
    }
    if (url === "/api/v5/companies") return json({ companies: [] });
    if (url === "/api/v5/inference/endpoints") return json({ baseUrl: base + "/v1", endpoints: [{ id: "ep", slug: "dev", status: "active", model: "native" }] });
    if (url.startsWith("/api/v5/inference/endpoints/ep/keys")) return json({ id: "key", key: EPHEMERAL_KEY });
    const props = Object.fromEntries(["operation_id", "text", desktop ? "account_id" : "connection_id",
      desktop ? "channel_id" : spec.id === "groupme" ? "group_id" : "session_id"].map(k => [k, { type: "string" }]));
    const tools = [spec.listConnectionsTool, spec.listChatsTool, spec.listDmChatsTool, spec.sendTool].filter(Boolean)
      .map(name => ({ name, inputSchema: { type: "object", properties: { ...props, artifacts: { type: "array" } } }, approval: name === spec.sendTool }));
    if (url === "/v1/mcp") return json({ endpoint: "dev", approvalMode: "park", servers: [{ name: spec.serverAlias, url: base + "/v1/mcp/mock", tools }] });
    const rpc = JSON.parse(body.toString() || "{}");
    const reply = result => json({ jsonrpc: "2.0", id: rpc.id, result });
    if (rpc.method === "initialize") return reply({ protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
    if (rpc.method === "tools/list") return reply({ tools });
    if (rpc.method !== "tools/call") { res.writeHead(202); return res.end(); }
    const { name, arguments: args } = rpc.params;
    const result = data => reply({ content: [{ type: "text", text: JSON.stringify(data) }] });
    if (name === spec.listConnectionsTool) return result(desktop ? { local_accounts: [{ account_id: "acct" }] } : [{ id: "acct", status: "connected" }]);
    if (name === spec.listChatsTool) return result({ items: [{ id: "chat", title: "fixture" }] });
    if (name === spec.sendTool) {
      sends.push(args);
      return result({ status: "pending", operation_id: args.operation_id, approval_id: "review" });
    }
    return result({});
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  try {
    for (const [name, data] of fixtures) await writeFile(path.join(dir, name), data);
    const run = (...args) => runCli(base, ["msg", "send", spec.id, "fixture", "--json", "--operation-id", operation,
      "--account", "acct", ...[...fixtures.keys()].flatMap(name => ["--attach", path.join(dir, name)]), ...args],
      { env: { DITTO_CONFIG_DIR: dir } });
    for (const platform of ["slack", "telegram", "whatsapp", "groupme", "googlemessages", "discord"]) {
      spec = resolveChatPlatform(platform);
      desktop = ["discord", "googlemessages"].includes(platform);
      const caption = desktop ? [] : ["caption"];
      const out = await run(...caption);
      assert.equal(out.code, 0, platform + out.stderr);
      assert.equal(JSON.parse(out.stdout).approval_id, "review");
      const args = sends.at(-1);
      assert.equal(args.text, caption.join(""));
      assert.equal(args[desktop ? "account_id" : "connection_id"], "acct");
      assert.equal(args[desktop ? "channel_id" : platform === "groupme" ? "group_id" : "session_id"], "chat");
      assert.equal(args.operation_id, operation);
      assert.deepEqual(args.artifacts, [...fixtures.keys()].map((_, i) => ({ artifact_id: operation.slice(0, -1) + i, agent_id: "main", revision: 1 })));
      assert.deepEqual(uploads.splice(0), [...fixtures].map(([name, body]) => ({ name, body })));
      assert.ok(!JSON.stringify(args).includes(dir));
    }
    const retry = await run();
    assert.equal(retry.code, 0, retry.stderr);
    assert.deepEqual(sends.at(-1), sends.at(-2));
    corrupt = true;
    assert.match((await run()).stderr, /invalid upload receipt/);
    assert.equal(sends.length, 7);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("reject invalid files, excess count and captions before upload", async () => {
  const { readAttachments } = await import("../dist/msg-attachments.js");
  await assert.rejects(readAttachments("discord", ["bad.exe"], ""), /executable/);
  await assert.rejects(readAttachments("googlemessages", Array(6).fill("missing"), ""), /5 files/);
  await assert.rejects(readAttachments("whatsapp", ["missing"], "a".repeat(1025)), /1024/);
  await assert.rejects(readAttachments("slack", ["./not-a-file.bin"], ""), /ENOENT/);
  assert.throws(() => pickAccountFromListResponse("slack", [{ id: "1", label: "same" }, { id: "2", label: "same" }], "same"), /ambiguous/);
});
