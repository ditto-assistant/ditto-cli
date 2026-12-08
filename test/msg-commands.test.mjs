import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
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
  assert.equal(looksLikeRawChatId("slack", "general"), false);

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
              name: "discord",
              url: `${base}/v1/mcp/discord`,
              tools: [
                { name: "discord_list_connections", tier: "read", approval: false },
                { name: "discord_list_channels", tier: "read", approval: false },
                { name: "discord_read_messages", tier: "read", approval: false },
                { name: "discord_send_message", tier: "gated", approval: true },
                { name: "discord_react_message", tier: "gated", approval: true },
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
                    required: ["channel_id", "text", "operation_id"],
                    properties: {
                      account_id: { type: "string" },
                      channel_id: { type: "string" },
                      text: { type: "string" },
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
                    messages: [{ message_id: "m-1", sender_name: "Peyton", sent_at: "2026-12-08T00:00:00Z", text: "v19 looks great" }],
                  }),
                }],
              },
            });
          }
          if (name === "discord_send_message" || name === "discord_react_message") {
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: { content: [{ type: "text", text: JSON.stringify({ sent: true, received: args }) }] },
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

    const body = "Update on v19 fixes:\n- Ready-slice-first\n";
    const send = await runCli(base, ["msg", "send", "discord", "#sn118-updates", "--reply", "m-1", "--stdin", "--json"], {
      env: { DITTO_CONFIG_DIR: cfg },
      stdin: body,
    });
    assert.equal(send.code, 0, send.stderr);
    const sendParsed = JSON.parse(send.stdout);
    assert.equal(sendParsed.received.channel_id, "1499448472246419608");
    assert.equal(sendParsed.received.account_id, "217828620029132802");
    assert.equal(sendParsed.received.reply_to_message_id, "m-1");
    assert.equal(sendParsed.received.text, body);
    assert.match(sendParsed.received.operation_id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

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
