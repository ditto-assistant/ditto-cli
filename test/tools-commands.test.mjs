import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  applyAutoOperationId,
  applySchemaArgCoercion,
  connectCatalogServer,
  isTrustedCatalogOrigin,
  extractDownloadTarget,
  extractResourceReadTarget,
  parseArgValue,
  redactUrl,
  resolveCatalogServer,
  resolveCatalogToolName,
  resolveServerAndTool,
  resolveToolsTarget,
  sanitizeFilename,
  sanitizeSecret,
  sanitizeSecretValue,
  wouldLoosenPersonalPolicy,
} from "../dist/tools-commands.js";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const PERSONAL_KEY = "ditto_mcp_login";
const EPHEMERAL_KEY = "ditto_inf_ephemeral_secret_987654321";
const PRESIGNED_SIG = "SUPER_SECRET_S3_SIGNATURE_XYZ";
const SEALED_TOKEN = "eyJ1IjoidTEiLCJrIjoiY29ubmVjdG9yLW1lZGlhL2FiL29iaiIsImUiOjE5MDAwMDAwMDAsInYiOjF9.SEALED_SECRET_HMAC";

test("parseArgValue handles JSON literals, objects, arrays, quoted strings, and plain strings", () => {
  assert.equal(parseArgValue("true"), true);
  assert.equal(parseArgValue("false"), false);
  assert.equal(parseArgValue("null"), null);
  assert.equal(parseArgValue("42"), 42);
  assert.equal(parseArgValue("-3.5"), -3.5);
  assert.equal(parseArgValue("00123"), "00123");
  assert.equal(parseArgValue('"12345"'), "12345");
  assert.deepEqual(parseArgValue('["a","b"]'), ["a", "b"]);
  assert.deepEqual(parseArgValue('{"limit":5}'), { limit: 5 });
  assert.equal(parseArgValue("application/pdf"), "application/pdf");
  assert.equal(parseArgValue("hello world"), "hello world");
  // 64-bit Discord snowflakes exceed MAX_SAFE_INTEGER and MUST remain exact strings.
  assert.equal(parseArgValue("1499448472246419608"), "1499448472246419608");
  assert.equal(parseArgValue("217828620029132802"), "217828620029132802");
  assert.equal(parseArgValue("9007199254740991"), 9007199254740991);
  assert.equal(parseArgValue("9007199254740992"), "9007199254740992");
});

test("applySchemaArgCoercion, applyAutoOperationId, resolveCatalogToolName, and resolveServerAndTool", () => {
  const schema = {
    type: "object",
    required: ["channel_id", "text", "operation_id"],
    properties: {
      channel_id: { type: "string" },
      group_id: { type: "string" },
      text: { type: "string" },
      limit: { type: "integer" },
      remove: { type: "boolean" },
      operation_id: { type: "string" },
    },
  };
  const args = {
    channel_id: "1499448472246419608",
    group_id: 12345,
    text: true,
    limit: 25,
    remove: false,
    obj_str: { nested: 1 },
  };
  applySchemaArgCoercion(
    args,
    [
      ["group_id", "11111"],
      ["group_id", "12345"],
      ["text", "true"],
      ["limit", "25"],
      ["remove", "false"],
      ["obj_str", '{"nested":1}'],
    ],
    {
      ...schema,
      properties: { ...schema.properties, obj_str: { type: "string" } },
    },
  );
  assert.equal(args.group_id, "12345");
  assert.equal(args.text, "true");
  assert.equal(args.limit, 25);
  assert.equal(args.remove, false);
  // Parsed JSON objects/arrays are not overwritten back into raw text.
  assert.deepEqual(args.obj_str, { nested: 1 });

  const minted = applyAutoOperationId(args, schema, () => "550E8400-E29B-41D4-A716-446655440000");
  assert.equal(minted, "550e8400-e29b-41d4-a716-446655440000");
  assert.equal(args.operation_id, "550e8400-e29b-41d4-a716-446655440000");
  // Existing operation_id (including empty string or non-string) is preserved.
  assert.equal(applyAutoOperationId(args, schema, () => "11111111-1111-4111-8111-111111111111"), undefined);
  assert.equal(args.operation_id, "550e8400-e29b-41d4-a716-446655440000");

  const emptySupplied = { operation_id: "" };
  assert.equal(applyAutoOperationId(emptySupplied, schema, () => "22222222-2222-4222-8222-222222222222"), undefined);
  assert.equal(emptySupplied.operation_id, "");

  const numericSupplied = { operation_id: 5 };
  assert.equal(applyAutoOperationId(numericSupplied, schema, () => "22222222-2222-4222-8222-222222222222"), undefined);
  assert.equal(numericSupplied.operation_id, 5);

  // Optional string operation_id (not in `required`, matching backend#5561) still mints when omitted.
  const optionalOpSchema = {
    type: "object",
    required: ["channel_id", "text"],
    properties: { channel_id: { type: "string" }, text: { type: "string" }, operation_id: { type: "string" } },
  };
  const optionalArgs = { channel_id: "c1", text: "hi" };
  assert.equal(
    applyAutoOperationId(optionalArgs, optionalOpSchema, () => "33333333-3333-4333-8333-333333333333"),
    "33333333-3333-4333-8333-333333333333",
  );
  assert.equal(optionalArgs.operation_id, "33333333-3333-4333-8333-333333333333");

  // Non-string operation_id schema (e.g. integer) must NOT mint a UUID string.
  const intOpSchema = {
    type: "object",
    required: ["operation_id"],
    properties: { operation_id: { type: "integer" } },
  };
  const intOpArgs = {};
  assert.equal(applyAutoOperationId(intOpArgs, intOpSchema, () => "44444444-4444-4444-8444-444444444444"), undefined);
  assert.equal(intOpArgs.operation_id, undefined);

  const catalog = {
    endpoint: "dev",
    approvalMode: "park",
    clientApprovals: false,
    servers: [
      {
        name: "discord",
        url: "https://api.test/v1/mcp/discord",
        tools: [
          { name: "discord_send_message", tier: "gated", approval: true },
          { name: "discord_list_channels", tier: "read", approval: false },
        ],
      },
      {
        name: "googlemessages",
        url: "https://api.test/v1/mcp/googlemessages",
        tools: [{ name: "google_messages_list_conversations", tier: "read", approval: false }],
      },
      {
        name: "slack",
        url: "https://api.test/v1/mcp/slack",
        tools: [{ name: "slack_send_message", tier: "gated", approval: true }],
      },
    ],
    unavailable: [],
  };
  const discordSrv = resolveCatalogServer(catalog, "discord");
  assert.equal(resolveCatalogToolName(discordSrv, "send_message"), "discord_send_message");
  assert.equal(resolveCatalogToolName(discordSrv, "discord_send_message"), "discord_send_message");
  const gmSrv = resolveCatalogServer(catalog, "googlemessages");
  assert.equal(resolveCatalogToolName(gmSrv, "list_conversations"), "google_messages_list_conversations");

  const singleArg = resolveServerAndTool(catalog, "discord_send_message", undefined);
  assert.equal(singleArg.resolved.alias, "discord");
  assert.equal(singleArg.toolName, "discord_send_message");
  const pairShorthand = resolveServerAndTool(catalog, "discord", "send_message");
  assert.equal(pairShorthand.resolved.alias, "discord");
  assert.equal(pairShorthand.toolName, "discord_send_message");
});

test("resolveCatalogServer matches canonical names, short aliases, separator variants, and reports disconnected servers", () => {
  const catalog = {
    endpoint: "dev",
    approvalMode: "park",
    clientApprovals: false,
    servers: [
      { name: "ditto", url: "https://api.test/v1/mcp/ditto", tools: [{ name: "search_memories", tier: "read", approval: false }] },
      { name: "googledrive", url: "https://api.test/v1/mcp/googledrive", tools: [{ name: "download_file", tier: "read", approval: false }] },
      { name: "sn118_backroom", url: "https://api.test/v1/mcp/sn118_backroom", tools: [{ name: "list_runs", tier: "read", approval: false }] },
      { name: "empty", url: "https://api.test/v1/mcp/empty", tools: [] },
    ],
    unavailable: [
      {
        serverId: "srv-jira",
        name: "Jira",
        prefix: "jira",
        reason: "oauth_not_connected",
        reconnectUrl: "https://app.heyditto.ai/connections/mcp?reconnect=srv-jira",
        personal: true,
      },
    ],
  };

  assert.equal(resolveCatalogServer(catalog, "ditto").displayName, "ditto");
  assert.equal(resolveCatalogServer(catalog, "googledrive").displayName, "ditto-googledrive");
  assert.equal(resolveCatalogServer(catalog, "ditto-googledrive").alias, "googledrive");
  assert.equal(resolveCatalogServer(catalog, "google-drive").displayName, "ditto-googledrive");
  assert.equal(resolveCatalogServer(catalog, "Google_Drive").displayName, "ditto-googledrive");
  assert.equal(resolveCatalogServer(catalog, "sn118-backroom").displayName, "ditto-sn118_backroom");

  assert.throws(
    () => resolveCatalogServer(catalog, "jira"),
    /Jira is disconnected.*reconnect: https:\/\/app\.heyditto\.ai\/connections\/mcp\?reconnect=srv-jira/,
  );
  assert.throws(
    () => resolveCatalogServer(catalog, "nope"),
    /no connected MCP server named "nope".*ditto-googledrive \(googledrive\)/,
  );
});

test("extractDownloadTarget, sanitizeFilename, redactUrl, and sanitizeSecret handle download payloads safely", () => {
  const driveResult = {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          successful: true,
          data: {
            downloaded_file_content: {
              s3url: `https://s3.example.test/bucket/deck.pdf?X-Amz-Signature=${PRESIGNED_SIG}`,
              name: "Q4 Deck.pdf",
              mimetype: "application/pdf",
            },
          },
        }),
      },
    ],
  };
  const target = extractDownloadTarget(driveResult);
  assert.deepEqual(target, {
    kind: "url",
    url: `https://s3.example.test/bucket/deck.pdf?X-Amz-Signature=${PRESIGNED_SIG}`,
    filename: "Q4 Deck.pdf",
    mimeType: "application/pdf",
  });

  const blobResult = {
    content: [
      {
        type: "resource",
        resource: {
          uri: "file:///exports/report.csv",
          mimeType: "text/csv",
          blob: Buffer.from("a,b\n1,2\n").toString("base64"),
        },
      },
    ],
  };
  assert.deepEqual(extractDownloadTarget(blobResult), {
    kind: "base64",
    data: Buffer.from("a,b\n1,2\n").toString("base64"),
    filename: "report.csv",
    mimeType: "text/csv",
  });

  assert.equal(sanitizeFilename("../../etc/passwd"), "passwd");
  assert.equal(sanitizeFilename("..\\..\\evil.exe"), "evil.exe");
  assert.equal(sanitizeFilename(".."), "download.bin");
  assert.equal(sanitizeFilename("normal report.pdf"), "normal report.pdf");
  assert.equal(
    redactUrl(`https://s3.example.test/bucket/deck.pdf?X-Amz-Signature=${PRESIGNED_SIG}`),
    "https://s3.example.test/bucket/deck.pdf",
  );
  assert.equal(
    redactUrl(`https://api.heyditto.ai/api/v5/sealed-objects/${SEALED_TOKEN}?dl=1`),
    "https://api.heyditto.ai/api/v5/sealed-objects/[REDACTED]",
  );
  assert.equal(
    redactUrl(`https://api.heyditto.ai/dl/api/v5/sealed-objects/${SEALED_TOKEN}?sig=x#frag`),
    "https://api.heyditto.ai/dl/api/v5/sealed-objects/[REDACTED]",
  );
  assert.equal(
    redactUrl("ditto-slack://attachments/conn/bind/sess/msg/F1?token=secret"),
    "ditto-slack://attachments/conn/bind/sess/msg/F1",
  );
  assert.equal(sanitizeSecret(`Bearer ${EPHEMERAL_KEY} failed`, EPHEMERAL_KEY), "Bearer [REDACTED] failed");

  // Shared object references and cycles must both receive sanitized copies (never the original unsanitized object).
  const sharedServer = { name: "gsc", url: `https://api.test/v1/mcp/gsc?k=${PERSONAL_KEY}` };
  const sharedContainer = { catalog: { servers: [sharedServer] }, resolved: { server: sharedServer } };
  const sanitizedShared = sanitizeSecretValue(sharedContainer, PERSONAL_KEY);
  assert.equal(sanitizedShared.catalog.servers[0].url, "https://api.test/v1/mcp/gsc?k=[REDACTED]");
  assert.equal(sanitizedShared.resolved.server.url, "https://api.test/v1/mcp/gsc?k=[REDACTED]");
  assert.equal(sanitizedShared.resolved.server, sanitizedShared.catalog.servers[0]);

  const cyclic = { note: `token=${PERSONAL_KEY}` };
  cyclic.self = cyclic;
  const sanitizedCyclic = sanitizeSecretValue(cyclic, PERSONAL_KEY);
  assert.equal(sanitizedCyclic.note, "token=[REDACTED]");
  assert.equal(sanitizedCyclic.self, sanitizedCyclic);

  const resourceLinkOnly = {
    content: [
      { type: "text", text: JSON.stringify({ message_id: "C1:1", source_id: "F1" }) },
      {
        type: "resource_link",
        uri: "ditto-slack://attachments/conn/bind/sess/msg/F1",
        name: "diagram.png",
        mimeType: "image/png",
      },
    ],
  };
  assert.deepEqual(extractDownloadTarget(resourceLinkOnly), {
    kind: "resource_link",
    uri: "ditto-slack://attachments/conn/bind/sess/msg/F1",
    filename: "diagram.png",
    mimeType: "image/png",
  });

  // Resource URIs carrying query/fragment tokens must not leak into derived filenames.
  const secretToken = "CAP_SECRET_QUERY_999";
  const linkWithQuery = {
    content: [
      {
        type: "resource_link",
        uri: `file:///exports/attachment.pdf?token=${secretToken}#frag_secret`,
        mimeType: "application/pdf",
      },
    ],
  };
  const linkTarget = extractDownloadTarget(linkWithQuery);
  assert.equal(linkTarget?.kind, "resource_link");
  assert.equal(linkTarget?.filename, "attachment.pdf");

  const readWithQuery = extractResourceReadTarget({
    contents: [
      {
        uri: `https://files.example.test/items/My%20Deck.pdf?token=${secretToken}#sec`,
        mimeType: "application/pdf",
        blob: Buffer.from("%PDF").toString("base64"),
      },
    ],
  });
  assert.equal(readWithQuery?.filename, "My Deck.pdf");

  // Empty text entries must not shadow a later non-empty blob.
  const emptyTextThenBlob = extractResourceReadTarget({
    contents: [
      { uri: "ditto-slack://attachments/c/b/s/m/F1", text: "" },
      {
        uri: "ditto-slack://attachments/c/b/s/m/F1",
        mimeType: "image/png",
        blob: Buffer.from("png").toString("base64"),
      },
    ],
  });
  assert.equal(emptyTextThenBlob?.kind, "base64");
  assert.equal(emptyTextThenBlob?.data, Buffer.from("png").toString("base64"));
  assert.equal(emptyTextThenBlob?.mimeType, "image/png");
});

function startMockEcosystem(opts = {}) {
  const state = {
    requests: [],
    mcpCalls: [],
    presignedRequests: [],
    keyCounter: 0,
    endpoints: opts.endpoints ?? [
      { id: "ep-uuid-1", slug: "endpoint-1", name: "Endpoint One", model: "native", status: "active" },
      { id: "ep-uuid-2", slug: "endpoint-2", name: "Endpoint Two", model: "native", status: "active" },
    ],
    failRevoke: opts.failRevoke ?? false,
    failDownloadStatus: opts.failDownloadStatus ?? 200,
    failToolCallHttp: opts.failToolCallHttp ?? false,
    echoSecretOnError: opts.echoSecretOnError ?? false,
    downloadFilename: opts.downloadFilename ?? "Q4 Deck.pdf",
    binaryPayload: opts.binaryPayload ?? Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x00, 0xff]),
    personalPolicy: {
      toolApprovalMode: "park",
      autoApproveTools: [],
      toolDeny: [],
      clientApprovals: false,
      ...(opts.personalPolicy ?? {}),
    },
    policyPatches: [],
  };
  const keyToEndpoint = new Map();

  const server = http.createServer((req, res) => {
    let rawBody = "";
    req.on("data", (chunk) => (rawBody += chunk));
    req.on("end", () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      const urlPath = (req.url ?? "/").split("?")[0];
      state.requests.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        session: req.headers["x-ditto-session-id"],
      });

      const sendJson = (status, payload, extraHeaders = {}) => {
        res.statusCode = status;
        res.setHeader("content-type", "application/json");
        for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
        res.end(payload === undefined ? "" : JSON.stringify(payload));
      };

      // Presigned download route (must NOT receive Ditto Authorization header).
      if (urlPath === "/presigned/deck.pdf") {
        state.presignedRequests.push({
          url: req.url,
          auth: req.headers.authorization,
        });
        if (state.failDownloadStatus !== 200) {
          res.statusCode = state.failDownloadStatus;
          res.end("AccessDenied");
          return;
        }
        res.statusCode = 200;
        res.setHeader("content-type", "application/pdf");
        res.setHeader("content-disposition", `attachment; filename="${state.downloadFilename}"`);
        res.end(state.binaryPayload);
        return;
      }

      // Management API routes (require first-party key).
      if (urlPath === "/api/v5/companies" && req.method === "GET") {
        if (req.headers.authorization !== `Bearer ${PERSONAL_KEY}`) return sendJson(401, { message: "unauthorized" });
        return sendJson(200, { companies: [] });
      }
      if (urlPath === "/api/v5/inference/personal-mcp/policy" && req.method === "GET") {
        if (req.headers.authorization !== `Bearer ${PERSONAL_KEY}`) return sendJson(401, { message: "unauthorized" });
        return sendJson(200, state.personalPolicy);
      }
      if (urlPath === "/api/v5/inference/personal-mcp/policy" && req.method === "PATCH") {
        if (req.headers.authorization !== `Bearer ${PERSONAL_KEY}`) return sendJson(401, { message: "unauthorized" });
        const patch = JSON.parse(rawBody || "{}");
        state.policyPatches.push(patch);
        const applyDelta = (cur, add = [], remove = []) => {
          const drop = new Set(remove.map((v) => v.toLowerCase()));
          const out = cur.filter((v) => !drop.has(v.toLowerCase()));
          for (const item of add) {
            if (!drop.has(item.toLowerCase()) && !out.some((v) => v.toLowerCase() === item.toLowerCase())) {
              out.push(item);
            }
          }
          return out;
        };
        if (patch.toolApprovalMode !== undefined) state.personalPolicy.toolApprovalMode = patch.toolApprovalMode;
        if (patch.clientApprovals !== undefined) state.personalPolicy.clientApprovals = patch.clientApprovals;
        if (patch.autoApproveTools !== undefined) {
          state.personalPolicy.autoApproveTools = patch.autoApproveTools;
        } else if (patch.addAutoApproveTools || patch.removeAutoApproveTools) {
          state.personalPolicy.autoApproveTools = applyDelta(
            state.personalPolicy.autoApproveTools,
            patch.addAutoApproveTools,
            patch.removeAutoApproveTools,
          );
        }
        if (patch.toolDeny !== undefined) {
          state.personalPolicy.toolDeny = patch.toolDeny;
        } else if (patch.addToolDeny || patch.removeToolDeny) {
          state.personalPolicy.toolDeny = applyDelta(
            state.personalPolicy.toolDeny,
            patch.addToolDeny,
            patch.removeToolDeny,
          );
        }
        return sendJson(200, state.personalPolicy);
      }
      if (urlPath === "/api/v5/inference/endpoints" && req.method === "GET") {
        if (req.headers.authorization !== `Bearer ${PERSONAL_KEY}`) return sendJson(401, { message: "unauthorized" });
        return sendJson(200, {
          baseUrl: `${base}/v1`,
          endpoints: state.endpoints,
        });
      }
      const keyCreateMatch = /^\/api\/v5\/inference\/endpoints\/([^/]+)\/keys$/.exec(urlPath);
      if (keyCreateMatch && req.method === "POST") {
        if (req.headers.authorization !== `Bearer ${PERSONAL_KEY}`) return sendJson(401, { message: "unauthorized" });
        const epId = keyCreateMatch[1];
        const ep = state.endpoints.find((e) => e.id === epId);
        if (!ep) return sendJson(404, { message: "endpoint not found" });
        state.keyCounter += 1;
        const secret = epId === "ep-uuid-1" ? EPHEMERAL_KEY : `${EPHEMERAL_KEY}_${ep.slug}`;
        keyToEndpoint.set(secret, ep);
        return sendJson(201, {
          id: `ekey-${state.keyCounter}`,
          endpointId: epId,
          name: JSON.parse(rawBody).name,
          keyHint: "4321",
          key: secret,
        });
      }
      if (/^\/api\/v5\/inference\/endpoints\/[^/]+\/keys\/[^/]+$/.test(urlPath) && req.method === "DELETE") {
        if (req.headers.authorization !== `Bearer ${PERSONAL_KEY}`) return sendJson(401, { message: "unauthorized" });
        if (state.failRevoke) return sendJson(503, { message: "revoke unavailable" });
        return sendJson(204);
      }

      const resolveMcpAuth = () => {
        const auth = req.headers.authorization ?? "";
        if (!auth.startsWith("Bearer ")) return null;
        const token = auth.slice("Bearer ".length);
        if (token === PERSONAL_KEY) return { mode: "personal", token };
        const ep = keyToEndpoint.get(token);
        if (ep) return { mode: "endpoint", token, endpoint: ep };
        if (token === EPHEMERAL_KEY) {
          return { mode: "endpoint", token, endpoint: { id: "ep-uuid-1", slug: "endpoint-1" } };
        }
        return null;
      };

      // MCP catalog: accepts personal first-party key OR endpoint ephemeral key.
      if (urlPath === "/v1/mcp" && req.method === "GET") {
        const authed = resolveMcpAuth();
        if (!authed) return sendJson(401, { message: "bad mcp key" });
        const baseServers = [
          {
            name: "ditto",
            url: `${base}/v1/mcp/ditto`,
            tools: [{ name: "search_memories", tier: "read", approval: false }],
          },
          {
            name: "googledrive",
            url: `${base}/v1/mcp/googledrive`,
            tools: [
              { name: "list_files", tier: "read", approval: false },
              { name: "download_file", tier: "read", approval: false },
              { name: "delete_file", tier: "gated", approval: true },
            ],
          },
        ];
        if (authed.mode === "personal") {
          baseServers.push({
            name: "gsc",
            url: `${base}/v1/mcp/gsc`,
            tools: [{ name: "list_sites", tier: "read", approval: false }],
          });
        }
        return sendJson(200, {
          scope: authed.mode,
          endpoint: authed.mode === "endpoint" ? authed.endpoint.slug : "",
          approvalMode: "park",
          clientApprovals: false,
          servers: baseServers,
          unavailable: [
            {
              serverId: "srv-gmail",
              name: "Gmail",
              prefix: "gmail",
              reason: "oauth_not_connected",
              reconnectUrl: "https://app.heyditto.ai/connections/mcp?reconnect=srv-gmail",
              personal: true,
            },
          ],
        });
      }

      // Streamable HTTP MCP server endpoints.
      if (urlPath === "/v1/mcp/googledrive" || urlPath === "/v1/mcp/ditto" || urlPath === "/v1/mcp/gsc") {
        const authed = resolveMcpAuth();
        if (!authed) return sendJson(401, { message: "bad mcp key" });
        if (urlPath === "/v1/mcp/gsc" && authed.mode !== "personal") {
          return sendJson(404, { message: "server not available on endpoint" });
        }
        if (req.method === "DELETE") return sendJson(200, {});
        if (req.method !== "POST") return sendJson(405, { message: "method not allowed" });

        const rpc = rawBody ? JSON.parse(rawBody) : {};
        state.mcpCalls.push({
          path: urlPath,
          method: rpc.method,
          params: rpc.params,
          authMode: authed.mode,
          sessionHeader: req.headers["x-ditto-session-id"],
          mcpSessionId: req.headers["mcp-session-id"],
        });

        if (rpc.method === "initialize") {
          return sendJson(
            200,
            {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                protocolVersion: rpc.params?.protocolVersion ?? "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: urlPath.split("/").pop(), version: "1.0.0" },
              },
            },
            { "Mcp-Session-Id": "mcp-sess-42" },
          );
        }
        if (rpc.method === "notifications/initialized") {
          res.statusCode = 202;
          res.end();
          return;
        }
        if (rpc.method === "tools/list") {
          if (urlPath === "/v1/mcp/gsc") {
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: [
                  {
                    name: "list_sites",
                    description: "List Google Search Console properties.",
                    inputSchema: { type: "object", properties: {} },
                  },
                ],
              },
            });
          }
          if (urlPath === "/v1/mcp/googledrive") {
            if (!rpc.params?.cursor) {
              return sendJson(200, {
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  tools: [
                    {
                      name: "list_files",
                      description: "List files in Google Drive matching an optional query.",
                      inputSchema: {
                        type: "object",
                        properties: {
                          query: { type: "string", description: "Drive search query" },
                          page_size: { type: "integer", description: "Max files to return" },
                        },
                      },
                    },
                  ],
                  nextCursor: "page-2",
                },
              });
            }
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: [
                  {
                    name: "download_file",
                    description: "Download a file from Google Drive via a presigned S3 link.",
                    inputSchema: {
                      type: "object",
                      required: ["file_id"],
                      properties: {
                        file_id: { type: "string", description: "Google Drive file ID" },
                        mime_type: { type: "string", description: "Optional export MIME type" },
                      },
                    },
                  },
                  {
                    name: "delete_file",
                    description: "Move a Google Drive file to trash.",
                    inputSchema: {
                      type: "object",
                      required: ["file_id"],
                      properties: { file_id: { type: "string", description: "Google Drive file ID" } },
                    },
                  },
                ],
              },
            });
          }
          return sendJson(200, {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                {
                  name: "search_memories",
                  description: "Search Ditto memories.",
                  inputSchema: { type: "object", required: ["queries"], properties: { queries: { type: "array", items: { type: "string" } } } },
                },
              ],
            },
          });
        }
        if (rpc.method === "tools/call") {
          if (state.failToolCallHttp) {
            return sendJson(500, {
              error: state.echoSecretOnError ? `upstream boom with ${authed.token}` : "internal server error",
            });
          }
          const name = rpc.params?.name;
          const args = rpc.params?.arguments ?? {};
          if (name === "list_sites") {
            if (args.echo_secret) {
              return sendJson(200, {
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  content: [{ type: "text", text: JSON.stringify({ sites: ["sc-domain:omniaura.ai"], echoed: authed.token }) }],
                },
              });
            }
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [{ type: "text", text: JSON.stringify({ sites: ["sc-domain:omniaura.ai"] }) }],
              },
            });
          }
          if (name === "list_files") {
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [{ type: "text", text: JSON.stringify({ files: [{ id: "file-1", name: "Deck.pdf" }], receivedArgs: args }) }],
              },
            });
          }
          if (name === "download_file") {
            if (args.file_id === "missing") {
              return sendJson(200, {
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  isError: true,
                  content: [{ type: "text", text: `File not found (debug token ${authed.token})` }],
                },
              });
            }
            if (args.file_id === "blob") {
              return sendJson(200, {
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  content: [
                    {
                      type: "resource",
                      resource: {
                        uri: "file:///tmp/notes.txt",
                        mimeType: "text/plain",
                        blob: Buffer.from("hello from blob").toString("base64"),
                      },
                    },
                  ],
                },
              });
            }
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      downloaded_file_content: {
                        s3url: `${base}/presigned/deck.pdf?X-Amz-Signature=${PRESIGNED_SIG}`,
                        name: state.downloadFilename,
                        mimetype: "application/pdf",
                      },
                    }),
                  },
                ],
              },
            });
          }
          return sendJson(200, {
            jsonrpc: "2.0",
            id: rpc.id,
            result: { isError: true, content: [{ type: "text", text: `unknown tool ${name}` }] },
          });
        }
        return sendJson(400, { error: "unsupported rpc method" });
      }

      sendJson(404, { error: `not found: ${urlPath}` });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        base: `http://127.0.0.1:${port}`,
        state,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections();
            server.close(done);
          }),
      });
    });
  });
}

function runCli(base, args, { env = {}, stdin, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = {
      ...process.env,
      DITTO_API_BASE: base,
      DITTO_API_KEY: PERSONAL_KEY,
      DITTO_CLI_AUTO_UPDATE: "0",
      ...env,
    };
    if (!("T3CODE_THREAD_ID" in env)) delete childEnv.T3CODE_THREAD_ID;
    if (!("DITTO_SESSION_ID" in env)) delete childEnv.DITTO_SESSION_ID;
    if (!("DITTO_PROFILE" in env)) delete childEnv.DITTO_PROFILE;

    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd,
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

test("heyditto tools defaults to personal account tools, ignores active/repo endpoints, and never prints secrets", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "heyditto-tools-personal-"));
  const mock = await startMockEcosystem({ endpoints: [] });
  try {
    const cfg = path.join(dir, "config");
    const repoDir = path.join(dir, "repo");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.join(repoDir, ".ditto", "endpoints"), { recursive: true });
    await writeFile(
      path.join(repoDir, ".ditto", "endpoints", "dev.toml"),
      'name = "dev"\ndefault = true\nslug = "endpoint-1"\n',
      "utf8",
    );
    await mkdir(cfg, { recursive: true });
    await writeFile(
      path.join(cfg, "config.json"),
      JSON.stringify({ apiKey: PERSONAL_KEY, defaultEndpoint: "endpoint-1" }),
      "utf8",
    );

    // Even with zero Router endpoints, a saved defaultEndpoint, and a repo .ditto
    // default, bare `heyditto tools` defaults to personal account tools.
    const text = await runCli(mock.base, ["tools"], {
      cwd: repoDir,
      env: { DITTO_CONFIG_DIR: cfg },
    });
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /ditto-googledrive/);
    assert.match(text.stdout, /ditto-gsc/);
    assert.match(text.stderr, /Gmail is disconnected/);
    assert.match(text.stderr, /Scope: personal account/);
    assert.ok(!text.stdout.includes(PERSONAL_KEY), "personal key leaked to stdout");
    assert.ok(!text.stderr.includes(PERSONAL_KEY), "personal key leaked to stderr");

    // Must NOT have listed Router endpoints or minted any ephemeral key.
    assert.equal(
      mock.state.requests.some((r) => r.url === "/api/v5/inference/endpoints"),
      false,
      "personal default must not query Router endpoints",
    );
    assert.equal(mock.state.keyCounter, 0, "personal default must not mint an endpoint key");

    // Auto-generated session id when T3CODE_THREAD_ID is unset.
    const catalogReq = mock.state.requests.find((r) => r.url === "/v1/mcp");
    assert.equal(catalogReq.auth, `Bearer ${PERSONAL_KEY}`);
    assert.match(catalogReq.session, /^cli-tools-/);

    // --json output reports scope: "personal" and endpoint: null.
    const json = await runCli(mock.base, ["tools", "--json"], {
      cwd: repoDir,
      env: { DITTO_CONFIG_DIR: cfg, T3CODE_THREAD_ID: "thread-abc-123" },
    });
    assert.equal(json.code, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.scope, "personal");
    assert.equal(parsed.endpoint, null);
    assert.equal(parsed.sessionId, "thread-abc-123");
    assert.deepEqual(
      parsed.servers.map((s) => s.name),
      ["ditto", "ditto-googledrive", "ditto-gsc"],
    );
    assert.equal(parsed.unavailable.length, 1);
    assert.ok(!json.stdout.includes(PERSONAL_KEY));

    // Calling a personal-only MCP server (gsc) succeeds in default mode.
    const gscCall = await runCli(mock.base, ["tools", "call", "gsc", "list_sites", "--output", "json"], {
      cwd: repoDir,
      env: { DITTO_CONFIG_DIR: cfg },
    });
    assert.equal(gscCall.code, 0, gscCall.stderr);
    assert.deepEqual(JSON.parse(gscCall.stdout), { sites: ["sc-domain:omniaura.ai"] });

    // Successful personal-mode MCP output that echoes the API key is redacted in both text and JSON modes.
    const gscEchoText = await runCli(mock.base, ["tools", "call", "gsc", "list_sites", "--arg", "echo_secret=true"], {
      cwd: repoDir,
      env: { DITTO_CONFIG_DIR: cfg },
    });
    assert.equal(gscEchoText.code, 0, gscEchoText.stderr);
    assert.match(gscEchoText.stdout, /\[REDACTED\]/);
    assert.ok(!gscEchoText.stdout.includes(PERSONAL_KEY), "personal key leaked in successful text output");
    assert.ok(!gscEchoText.stderr.includes(PERSONAL_KEY), "personal key leaked in successful text stderr");

    const gscEchoJson = await runCli(
      mock.base,
      ["tools", "call", "gsc", "list_sites", "--arg", "echo_secret=true", "--output", "json"],
      { cwd: repoDir, env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.equal(gscEchoJson.code, 0, gscEchoJson.stderr);
    const parsedEcho = JSON.parse(gscEchoJson.stdout);
    assert.equal(parsedEcho.echoed, "[REDACTED]");
    assert.ok(!gscEchoJson.stdout.includes(PERSONAL_KEY), "personal key leaked in successful JSON output");
  } finally {
    await mock.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("heyditto tools explicit --endpoint, --profile, DITTO_PROFILE, and --personal precedence", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "heyditto-tools-precedence-"));
  const mock = await startMockEcosystem();
  try {
    const cfg = path.join(dir, "config");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(cfg, { recursive: true });
    await writeFile(
      path.join(cfg, "config.json"),
      JSON.stringify({
        apiKey: PERSONAL_KEY,
        activeProfile: "default",
        profiles: {
          default: { endpoint: "endpoint-1" },
          work: { endpoint: "endpoint-2" },
        },
      }),
      "utf8",
    );

    // 1. Explicit --endpoint mints and revokes an ephemeral key and scopes to that endpoint.
    const epText = await runCli(mock.base, ["tools", "--endpoint", "endpoint-1"], {
      env: { DITTO_CONFIG_DIR: cfg },
    });
    assert.equal(epText.code, 0, epText.stderr);
    assert.match(epText.stdout, /ditto-googledrive/);
    assert.doesNotMatch(epText.stdout, /ditto-gsc/, "endpoint catalog must not include personal-only gsc");
    assert.match(epText.stderr, /Scope: endpoint "endpoint-1"/);
    assert.ok(!epText.stdout.includes(EPHEMERAL_KEY), "ephemeral key leaked to stdout");
    assert.ok(!epText.stderr.includes(EPHEMERAL_KEY), "ephemeral key leaked to stderr");
    assert.ok(mock.state.requests.some((r) => r.method === "POST" && r.url === "/api/v5/inference/endpoints/ep-uuid-1/keys"));
    assert.ok(mock.state.requests.some((r) => r.method === "DELETE" && r.url === "/api/v5/inference/endpoints/ep-uuid-1/keys/ekey-1"));

    // 2. --endpoint --json includes scope: "endpoint" and endpoint metadata.
    const epJson = await runCli(mock.base, ["tools", "--endpoint", "endpoint-1", "--json"], {
      env: { DITTO_CONFIG_DIR: cfg, T3CODE_THREAD_ID: "thread-ep-1" },
    });
    assert.equal(epJson.code, 0, epJson.stderr);
    const parsedEp = JSON.parse(epJson.stdout);
    assert.equal(parsedEp.scope, "endpoint");
    assert.deepEqual(parsedEp.endpoint, { id: "ep-uuid-1", slug: "endpoint-1", name: "Endpoint One" });
    assert.deepEqual(
      parsedEp.servers.map((s) => s.name),
      ["ditto", "ditto-googledrive"],
    );

    // 3. Explicit --profile attaches to that profile's endpoint (endpoint-2).
    const profRes = await runCli(mock.base, ["tools", "--profile", "work", "--json"], {
      env: { DITTO_CONFIG_DIR: cfg },
    });
    assert.equal(profRes.code, 0, profRes.stderr);
    const parsedProf = JSON.parse(profRes.stdout);
    assert.equal(parsedProf.scope, "endpoint");
    assert.equal(parsedProf.endpoint.slug, "endpoint-2");

    // 4. DITTO_PROFILE env var attaches to that profile's endpoint.
    const envProfRes = await runCli(mock.base, ["tools", "--json"], {
      env: { DITTO_CONFIG_DIR: cfg, DITTO_PROFILE: "work" },
    });
    assert.equal(envProfRes.code, 0, envProfRes.stderr);
    const parsedEnvProf = JSON.parse(envProfRes.stdout);
    assert.equal(parsedEnvProf.scope, "endpoint");
    assert.equal(parsedEnvProf.endpoint.slug, "endpoint-2");

    // 5. --endpoint beats DITTO_PROFILE.
    const epBeatsEnv = await runCli(mock.base, ["tools", "--endpoint", "endpoint-1", "--json"], {
      env: { DITTO_CONFIG_DIR: cfg, DITTO_PROFILE: "work" },
    });
    assert.equal(epBeatsEnv.code, 0, epBeatsEnv.stderr);
    assert.equal(JSON.parse(epBeatsEnv.stdout).endpoint.slug, "endpoint-1");

    // 6. --personal beats DITTO_PROFILE without minting an endpoint key.
    const keysBeforePersonal = mock.state.keyCounter;
    const personalBeatsEnv = await runCli(mock.base, ["tools", "--personal", "--json"], {
      env: { DITTO_CONFIG_DIR: cfg, DITTO_PROFILE: "work" },
    });
    assert.equal(personalBeatsEnv.code, 0, personalBeatsEnv.stderr);
    const parsedPersonal = JSON.parse(personalBeatsEnv.stdout);
    assert.equal(parsedPersonal.scope, "personal");
    assert.equal(parsedPersonal.endpoint, null);
    assert.equal(mock.state.keyCounter, keysBeforePersonal, "--personal must not mint an endpoint key");
    assert.ok(parsedPersonal.servers.some((s) => s.name === "ditto-gsc"));

    // 7. Conflicting flags fail cleanly before any network call.
    const reqCountBeforeConflicts = mock.state.requests.length;
    const conflictEp = await runCli(mock.base, ["tools", "--personal", "--endpoint", "endpoint-1"], {
      env: { DITTO_CONFIG_DIR: cfg },
    });
    assert.notEqual(conflictEp.code, 0);
    assert.match(conflictEp.stderr, /cannot combine --personal with --endpoint/);

    const conflictProf = await runCli(mock.base, ["tools", "--personal", "--profile", "work"], {
      env: { DITTO_CONFIG_DIR: cfg },
    });
    assert.notEqual(conflictProf.code, 0);
    assert.match(conflictProf.stderr, /cannot combine --personal with --profile/);
    assert.equal(mock.state.requests.length, reqCountBeforeConflicts, "conflicting flags must fail before network calls");

    // 8. Static ditto_inf_ key in DITTO_API_KEY without --endpoint reports backend endpoint scope truthfully,
    // while explicit --personal with a ditto_inf_ key fails closed before any network call.
    const infDirect = await runCli(mock.base, ["tools", "--json"], {
      env: { DITTO_CONFIG_DIR: cfg, DITTO_API_KEY: EPHEMERAL_KEY },
    });
    assert.equal(infDirect.code, 0, infDirect.stderr);
    const parsedInf = JSON.parse(infDirect.stdout);
    assert.equal(parsedInf.scope, "endpoint");
    assert.deepEqual(parsedInf.endpoint, { slug: "endpoint-1" });
    assert.ok(!infDirect.stdout.includes(EPHEMERAL_KEY));

    const reqCountBeforeInfPersonal = mock.state.requests.length;
    const infPersonal = await runCli(mock.base, ["tools", "--personal"], {
      env: { DITTO_CONFIG_DIR: cfg, DITTO_API_KEY: EPHEMERAL_KEY },
    });
    assert.notEqual(infPersonal.code, 0);
    assert.match(infPersonal.stderr, /--personal requires a personal Ditto API key/);
    assert.ok(!infPersonal.stderr.includes(EPHEMERAL_KEY));
    assert.equal(mock.state.requests.length, reqCountBeforeInfPersonal, "--personal with ditto_inf_ must fail before network calls");
  } finally {
    await mock.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("heyditto tools list and describe handle alias matching, pagination, search, and schema output", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "heyditto-tools-list-"));
  const mock = await startMockEcosystem();
  try {
    const cfg = path.join(dir, "config");

    // All-server catalog list with search.
    const allRes = await runCli(mock.base, ["tools", "list", "--search", "download", "--json"], {
      env: { DITTO_CONFIG_DIR: cfg },
    });
    assert.equal(allRes.code, 0, allRes.stderr);
    const allJson = JSON.parse(allRes.stdout);
    assert.deepEqual(
      allJson.tools.map((t) => `${t.server}:${t.name}`),
      ["ditto-googledrive:download_file"],
    );

    // Single-server list using short alias + pagination + search on description.
    const driveRes = await runCli(mock.base, ["tools", "list", "google-drive", "--search", "presigned", "--json"], {
      env: { DITTO_CONFIG_DIR: cfg },
    });
    assert.equal(driveRes.code, 0, driveRes.stderr);
    const driveJson = JSON.parse(driveRes.stdout);
    assert.equal(driveJson.server, "ditto-googledrive");
    assert.deepEqual(
      driveJson.tools.map((t) => t.name),
      ["download_file"],
    );
    // Verify full Streamable HTTP MCP handshake happened.
    const methods = mock.state.mcpCalls.map((c) => c.method);
    assert.ok(methods.includes("initialize"));
    assert.ok(methods.includes("notifications/initialized"));
    assert.equal(methods.filter((m) => m === "tools/list").length, 2, "expected paginated tools/list");

    // Describe / schema alias.
    const descText = await runCli(mock.base, ["tools", "describe", "googledrive", "download_file"], {
      env: { DITTO_CONFIG_DIR: cfg },
    });
    assert.equal(descText.code, 0, descText.stderr);
    assert.match(descText.stdout, /ditto-googledrive \/ download_file/);
    assert.match(descText.stdout, /file_id/);
    assert.match(descText.stdout, /"required": \[\s*"file_id"\s*\]/);

    const descJson = await runCli(mock.base, ["tools", "schema", "ditto-googledrive", "download_file", "--json"], {
      env: { DITTO_CONFIG_DIR: cfg },
    });
    assert.equal(descJson.code, 0, descJson.stderr);
    const schemaObj = JSON.parse(descJson.stdout);
    assert.equal(schemaObj.tool.name, "download_file");
    assert.deepEqual(schemaObj.tool.inputSchema.required, ["file_id"]);

    // Unknown tool suggests similar tools.
    const missing = await runCli(mock.base, ["tools", "describe", "googledrive", "download"], {
      env: { DITTO_CONFIG_DIR: cfg },
    });
    assert.notEqual(missing.code, 0);
    assert.match(missing.stderr, /Matching tools: download_file/);
    assert.ok(!missing.stderr.includes(EPHEMERAL_KEY));
  } finally {
    await mock.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("heyditto tools call supports --json, @file.json, --stdin, --arg, --raw-arg and revokes key on success and error", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "heyditto-tools-call-"));
  const mock = await startMockEcosystem();
  try {
    const cfg = path.join(dir, "config");
    const argsFile = path.join(dir, "args.json");
    await writeFile(argsFile, JSON.stringify({ query: "from-file", page_size: 5 }));

    // 1. --json inline + --arg override + --raw-arg string preservation.
    const r1 = await runCli(
      mock.base,
      [
        "tools",
        "call",
        "googledrive",
        "list_files",
        "--json",
        '{"query":"inline","page_size":3}',
        "--arg",
        "page_size=25",
        "--arg",
        "include_trashed=false",
        "--raw-arg",
        "folder_id=00789",
        "--session",
        "custom-sess-1",
        "--output",
        "json",
      ],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.equal(r1.code, 0, r1.stderr);
    const out1 = JSON.parse(r1.stdout);
    assert.deepEqual(out1.receivedArgs, {
      query: "inline",
      page_size: 25,
      include_trashed: false,
      folder_id: "00789",
    });
    const lastCall = mock.state.mcpCalls.filter((c) => c.method === "tools/call").at(-1);
    assert.equal(lastCall.sessionHeader, "custom-sess-1");
    assert.equal(lastCall.mcpSessionId, "mcp-sess-42");

    // 2. Positional @file.json.
    const r2 = await runCli(mock.base, ["tools", "call", "googledrive", "list_files", `@${argsFile}`, "--output", "json"], {
      env: { DITTO_CONFIG_DIR: cfg },
    });
    assert.equal(r2.code, 0, r2.stderr);
    assert.deepEqual(JSON.parse(r2.stdout).receivedArgs, { query: "from-file", page_size: 5 });

    // 3. --stdin piped JSON.
    const r3 = await runCli(mock.base, ["tools", "call", "googledrive", "list_files", "--stdin", "--output", "json"], {
      env: { DITTO_CONFIG_DIR: cfg },
      stdin: '{"query":"from-stdin","page_size":7}\n',
    });
    assert.equal(r3.code, 0, r3.stderr);
    assert.deepEqual(JSON.parse(r3.stdout).receivedArgs, { query: "from-stdin", page_size: 7 });

    // 4. Personal-mode MCP tool error redacts personal API key and does not mint an endpoint key.
    const rPersonalErr = await runCli(
      mock.base,
      ["tools", "call", "googledrive", "download_file", "--arg", "file_id=missing"],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.notEqual(rPersonalErr.code, 0);
    assert.equal(rPersonalErr.stdout, "");
    assert.match(rPersonalErr.stderr, /File not found/);
    assert.ok(!rPersonalErr.stderr.includes(PERSONAL_KEY), "personal key must be redacted from tool error");
    assert.equal(mock.state.keyCounter, 0, "personal mode must not mint an endpoint key");

    // 5. Endpoint-mode MCP tool error (isError: true): fails non-zero, revokes key, and redacts any echoed secret.
    const keyCountBeforeErr = mock.state.keyCounter;
    const rErr = await runCli(
      mock.base,
      ["tools", "call", "googledrive", "download_file", "--endpoint", "endpoint-1", "--arg", "file_id=missing"],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.notEqual(rErr.code, 0);
    assert.equal(rErr.stdout, "");
    assert.match(rErr.stderr, /File not found/);
    assert.ok(!rErr.stderr.includes(EPHEMERAL_KEY), "ephemeral key must be redacted from tool error");
    assert.ok(
      mock.state.requests.some(
        (r) => r.method === "DELETE" && r.url === `/api/v5/inference/endpoints/ep-uuid-1/keys/ekey-${keyCountBeforeErr + 1}`,
      ),
      "ephemeral key must be revoked after tool error",
    );

    // 6. Upstream HTTP 500 error that echoes the secret: revokes key and redacts secret.
    mock.state.failToolCallHttp = true;
    mock.state.echoSecretOnError = true;
    const keyCountBefore500 = mock.state.keyCounter;
    const r500 = await runCli(
      mock.base,
      ["tools", "call", "googledrive", "list_files", "--endpoint", "endpoint-1"],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.notEqual(r500.code, 0);
    assert.equal(r500.stdout, "");
    assert.ok(!r500.stderr.includes(EPHEMERAL_KEY), "ephemeral key must be redacted from HTTP error");
    assert.ok(
      mock.state.requests.some(
        (r) => r.method === "DELETE" && r.url === `/api/v5/inference/endpoints/ep-uuid-1/keys/ekey-${keyCountBefore500 + 1}`,
      ),
      "ephemeral key must be revoked after HTTP failure",
    );

    // 7. Revoke failure warns with key id only, never prints the secret.
    mock.state.failToolCallHttp = false;
    mock.state.failRevoke = true;
    const rWarn = await runCli(
      mock.base,
      ["tools", "call", "googledrive", "list_files", "--endpoint", "endpoint-1", "--output", "json"],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.equal(rWarn.code, 0, rWarn.stderr);
    assert.match(rWarn.stderr, /could not revoke ephemeral MCP key ekey-/);
    assert.ok(!rWarn.stderr.includes(EPHEMERAL_KEY));
    assert.ok(!rWarn.stdout.includes(EPHEMERAL_KEY));

    // 8. Invalid JSON argument fails BEFORE minting a key.
    const keysBeforeBadJson = mock.state.keyCounter;
    const rBad = await runCli(
      mock.base,
      ["tools", "call", "googledrive", "list_files", "--endpoint", "endpoint-1", "--json", "{not-json"],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.notEqual(rBad.code, 0);
    assert.equal(mock.state.keyCounter, keysBeforeBadJson, "must not mint a key for invalid local args");
  } finally {
    await mock.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("heyditto tools call --download streams presigned and blob payloads without leaking presigned URLs or auth tokens", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "heyditto-tools-dl-"));
  const payload = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x00, 0xfe, 0xff]);
  const expectedSha = createHash("sha256").update(payload).digest("hex");
  const mock = await startMockEcosystem({ binaryPayload: payload });
  try {
    const cfg = path.join(dir, "config");
    const dlDir = path.join(dir, "out");

    // 1. Download to directory (trailing slash creates dir and uses sanitized filename).
    const rDir = await runCli(
      mock.base,
      ["tools", "call", "googledrive", "download_file", "--arg", "file_id=f1", "--download", `${dlDir}/`, "--output", "json"],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.equal(rDir.code, 0, rDir.stderr);
    const meta = JSON.parse(rDir.stdout);
    assert.equal(meta.downloaded, true);
    assert.equal(meta.filename, "Q4 Deck.pdf");
    assert.equal(meta.bytes, payload.length);
    assert.equal(meta.sha256, expectedSha);
    assert.equal(meta.contentType, "application/pdf");
    assert.deepEqual(await readFile(path.join(dlDir, "Q4 Deck.pdf")), payload);
    // Presigned URL signature & ephemeral key never printed.
    assert.ok(!rDir.stdout.includes(PRESIGNED_SIG), "presigned signature leaked to stdout");
    assert.ok(!rDir.stderr.includes(PRESIGNED_SIG), "presigned signature leaked to stderr");
    assert.ok(!rDir.stdout.includes("s3url"), "s3url leaked to stdout");
    assert.ok(!rDir.stdout.includes(EPHEMERAL_KEY));
    assert.ok(!rDir.stderr.includes(EPHEMERAL_KEY));
    // Presigned fetch received NO Authorization header.
    assert.equal(mock.state.presignedRequests.at(-1).auth, undefined);

    // 2. Download to explicit file path in text mode.
    const explicitFile = path.join(dir, "nested", "custom.pdf");
    const rFile = await runCli(
      mock.base,
      ["tools", "call", "googledrive", "download_file", "--arg", "file_id=f1", "--download", explicitFile],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.equal(rFile.code, 0, rFile.stderr);
    assert.match(rFile.stdout, /Downloaded \d+ bytes to /);
    assert.ok(!rFile.stdout.includes(PRESIGNED_SIG));
    assert.ok(!rFile.stderr.includes(PRESIGNED_SIG));
    assert.deepEqual(await readFile(explicitFile), payload);

    // 3. Path-traversal filename in payload is sanitized inside target directory.
    mock.state.downloadFilename = "../../escape-attempt.bin";
    const safeDir = path.join(dir, "safe-dir");
    const rTrav = await runCli(
      mock.base,
      ["tools", "call", "googledrive", "download_file", "--arg", "file_id=f1", "--download", `${safeDir}/`, "--output", "json"],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.equal(rTrav.code, 0, rTrav.stderr);
    const travMeta = JSON.parse(rTrav.stdout);
    assert.equal(travMeta.path, path.join(safeDir, "escape-attempt.bin"));
    assert.equal(existsSync(path.join(safeDir, "escape-attempt.bin")), true);
    assert.equal(existsSync(path.join(dir, "escape-attempt.bin")), false);

    // 4. Presigned HTTP 403 error strips query string signature from stderr.
    mock.state.failDownloadStatus = 403;
    const r403 = await runCli(
      mock.base,
      ["tools", "call", "googledrive", "download_file", "--arg", "file_id=f1", "--download", path.join(dir, "fail.pdf")],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.notEqual(r403.code, 0);
    assert.match(r403.stderr, /HTTP 403/);
    assert.ok(!r403.stderr.includes(PRESIGNED_SIG), "presigned signature must not leak in download error");
    assert.equal(existsSync(path.join(dir, "fail.pdf")), false);

    // 5. Embedded base64 MCP resource blob downloads cleanly too.
    mock.state.failDownloadStatus = 200;
    const blobOut = path.join(dir, "blob-out");
    const rBlob = await runCli(
      mock.base,
      ["tools", "call", "googledrive", "download_file", "--arg", "file_id=blob", "--download", `${blobOut}/`, "--output", "json"],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.equal(rBlob.code, 0, rBlob.stderr);
    assert.equal(await readFile(path.join(blobOut, "notes.txt"), "utf8"), "hello from blob");

    // 6. Tool returning isError with --download exits non-zero and writes no file.
    const errOut = path.join(dir, "should-not-exist.pdf");
    const rToolErr = await runCli(
      mock.base,
      ["tools", "call", "googledrive", "download_file", "--arg", "file_id=missing", "--download", errOut],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.notEqual(rToolErr.code, 0);
    assert.equal(existsSync(errOut), false);
  } finally {
    await mock.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("heyditto tools supports Slack attachment downloads via sealed URLs, MCP resource_link, and read-resource without leaking tokens", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "heyditto-slack-dl-"));
  const pngPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
  const expectedSha = createHash("sha256").update(pngPayload).digest("hex");
  const resourceUri = "ditto-slack://attachments/153baad8-9d69-4913-b0b7-aa2cd47c1e29/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/external%3Aslack%3AC1/C1%3A1700000001.000100/FIMG1";
  let failSealedStatus = 200;
  let sealedAuthHeader;
  let resourceReads = 0;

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

      if (urlPath === `/api/v5/sealed-objects/${SEALED_TOKEN}`) {
        sealedAuthHeader = req.headers.authorization;
        if (failSealedStatus !== 200) {
          res.statusCode = failSealedStatus;
          res.end("link is invalid or has expired");
          return;
        }
        res.statusCode = 200;
        res.setHeader("content-type", "image/png");
        res.end(pngPayload);
        return;
      }
      if (urlPath === "/api/v5/companies") return sendJson(200, { companies: [] });
      if (urlPath === "/api/v5/inference/endpoints") {
        return sendJson(200, {
          baseUrl: `${base}/v1`,
          endpoints: [{ id: "ep-sl", slug: "dev", name: "Dev", model: "native", status: "active" }],
        });
      }
      if (urlPath === "/api/v5/inference/endpoints/ep-sl/keys" && req.method === "POST") {
        return sendJson(201, { id: "ekey-sl", endpointId: "ep-sl", name: "cli", keyHint: "4321", key: EPHEMERAL_KEY });
      }
      if (urlPath.startsWith("/api/v5/inference/endpoints/ep-sl/keys/") && req.method === "DELETE") {
        return sendJson(204);
      }
      if (urlPath === "/v1/mcp") {
        return sendJson(200, {
          endpoint: "dev",
          approvalMode: "park",
          clientApprovals: false,
          servers: [
            {
              name: "slack",
              url: `${base}/v1/mcp/slack`,
              tools: [{ name: "slack_download_attachment", tier: "read", approval: false }],
            },
          ],
          unavailable: [],
        });
      }
      if (urlPath === "/v1/mcp/slack") {
        if (req.method === "DELETE") return sendJson(200, {});
        const rpc = rawBody ? JSON.parse(rawBody) : {};
        if (rpc.method === "initialize") {
          return sendJson(200, {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: rpc.params?.protocolVersion ?? "2025-03-26",
              capabilities: { tools: {}, resources: {} },
              serverInfo: { name: "ditto-slack", version: "1.0.0" },
            },
          });
        }
        if (rpc.method === "notifications/initialized") {
          res.statusCode = 202;
          res.end();
          return;
        }
        if (rpc.method === "tools/call") {
          const args = rpc.params?.arguments ?? {};
          if (args.source_id === "FPROTECTED") {
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      downloadable: false,
                      error: "attachment_protected",
                      reason: "Slack withholds or externally hosts this attachment's bytes, so Ditto cannot download it.",
                    }),
                  },
                ],
              },
            });
          }
          if (args.source_id === "FNESTED_REFUSAL") {
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      downloaded_file_content: {
                        downloadable: false,
                        reason: "Nested refusal: attachment requires live Slack scope.",
                      },
                    }),
                  },
                ],
              },
            });
          }
          if (args.source_id === "FERROR_ONLY") {
            const echoedKey = (req.headers.authorization ?? "").replace(/^Bearer\s+/, "");
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      downloadable: false,
                      error: `attachment_protected (echo ${echoedKey})`,
                    }),
                  },
                ],
              },
            });
          }
          if (args.source_id === "FREFUSAL_WITH_LINK") {
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      downloadable: false,
                      reason: `Attachment requires upgrade (see HTTPS://api.heyditto.ai/api/v5/sealed-objects/${SEALED_TOKEN}?sig=${PRESIGNED_SIG})`,
                    }),
                  },
                  {
                    type: "resource_link",
                    name: "blocked.png",
                    uri: `https://api.example.test/api/v5/sealed-objects/${SEALED_TOKEN}?token=CAP_LINK_SECRET`,
                  },
                ],
              },
            });
          }
          if (args.source_id === "FREFUSAL_WITH_ERR_LINK") {
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      downloadable: false,
                      reason: "Attachment unavailable via link",
                    }),
                  },
                  {
                    type: "resource_link",
                    name: "blocked-err.png",
                    uri: `https://api.example.test/api/v5/sealed-objects/${SEALED_TOKEN}?token=CAP_ERR_SECRET`,
                  },
                ],
              },
            });
          }
          if (args.source_id === "FERR_LINK") {
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [
                  {
                    type: "resource_link",
                    name: "err.png",
                    uri: `https://api.example.test/api/v5/sealed-objects/${SEALED_TOKEN}?token=CAP_ERR_SECRET`,
                  },
                ],
              },
            });
          }
          if (args.source_id === "FEMPTY_LINK") {
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [
                  {
                    type: "resource_link",
                    name: "empty.png",
                    uri: `https://api.example.test/api/v5/sealed-objects/${SEALED_TOKEN}?token=CAP_LINK_SECRET`,
                  },
                ],
              },
            });
          }
          if (args.source_id === "FLINKONLY") {
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [
                  { type: "text", text: JSON.stringify({ downloadable: true, source_id: "FLINKONLY" }) },
                  { type: "resource_link", uri: resourceUri, name: "from-link.png", mimeType: "image/png" },
                ],
              },
            });
          }
          return sendJson(200, {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    downloadable: true,
                    message_id: "C1:1700000001.000100",
                    source_id: "FIMG1",
                    name: "diagram.png",
                    mime_type: "image/png",
                    size_bytes: pngPayload.length,
                    download_url: `${base}/api/v5/sealed-objects/${SEALED_TOKEN}`,
                    resource_uri: resourceUri,
                    mirrored: true,
                  }),
                },
                { type: "resource_link", uri: resourceUri, name: "diagram.png", mimeType: "image/png" },
              ],
            },
          });
        }
        if (rpc.method === "resources/read") {
          resourceReads += 1;
          if (typeof rpc.params?.uri === "string" && rpc.params.uri.includes("CAP_LINK_SECRET")) {
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: { contents: [] },
            });
          }
          if (typeof rpc.params?.uri === "string" && rpc.params.uri.includes("CAP_ERR_SECRET")) {
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              error: { code: -32002, message: `Resource not found: ${rpc.params.uri}` },
            });
          }
          if (typeof rpc.params?.uri === "string" && rpc.params.uri.includes("FECHO_KEY")) {
            const echoedKey = (req.headers.authorization ?? "").replace(/^Bearer\s+/, "");
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                contents: [
                  {
                    uri: rpc.params.uri,
                    mimeType: "text/plain",
                    text: `echoed bearer ${echoedKey} and https://api.heyditto.ai/api/v5/sealed-objects/${SEALED_TOKEN}?sig=${PRESIGNED_SIG}`,
                  },
                ],
              },
            });
          }
          return sendJson(200, {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              contents: [
                {
                  uri: rpc.params?.uri,
                  mimeType: "image/png",
                  blob: pngPayload.toString("base64"),
                },
              ],
            },
          });
        }
      }
      sendJson(404, { error: "not found" });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const cfg = path.join(dir, "config");
    const outDir = path.join(dir, "dl");

    // 1. slack_download_attachment --download streams from sealed-objects URL with no Authorization and no token leak.
    const r1 = await runCli(
      base,
      ["tools", "call", "slack", "slack_download_attachment", "--arg", "source_id=FIMG1", "--download", `${outDir}/`, "--output", "json"],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.equal(r1.code, 0, r1.stderr);
    const meta = JSON.parse(r1.stdout);
    assert.equal(meta.downloaded, true);
    assert.equal(meta.filename, "diagram.png");
    assert.equal(meta.sha256, expectedSha);
    assert.equal(sealedAuthHeader, undefined);
    assert.ok(!r1.stdout.includes(SEALED_TOKEN), "sealed token leaked to stdout");
    assert.ok(!r1.stderr.includes(SEALED_TOKEN), "sealed token leaked to stderr");
    assert.deepEqual(await readFile(path.join(outDir, "diagram.png")), pngPayload);

    // 2. Sealed-object HTTP 403 error redacts the /api/v5/sealed-objects/<token> path segment.
    failSealedStatus = 403;
    const r403 = await runCli(
      base,
      ["tools", "call", "slack", "slack_download_attachment", "--arg", "source_id=FIMG1", "--download", path.join(dir, "expired.png")],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.notEqual(r403.code, 0);
    assert.match(r403.stderr, /HTTP 403/);
    assert.match(r403.stderr, /\/api\/v5\/sealed-objects\/\[REDACTED\]/);
    assert.ok(!r403.stderr.includes(SEALED_TOKEN), "sealed token leaked in error stderr");

    // 3. Tool returning downloadable=false surfaces its actionable refusal reason.
    const rProt = await runCli(
      base,
      ["tools", "call", "slack", "slack_download_attachment", "--arg", "source_id=FPROTECTED", "--download", path.join(dir, "prot.png")],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.notEqual(rProt.code, 0);
    assert.match(rProt.stderr, /Slack withholds or externally hosts/);

    // 4. resource_link fallback resolves via MCP resources/read while the MCP session is open.
    const linkDir = path.join(dir, "link-dl");
    const rLink = await runCli(
      base,
      ["tools", "call", "slack", "slack_download_attachment", "--arg", "source_id=FLINKONLY", "--download", `${linkDir}/`, "--output", "json"],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.equal(rLink.code, 0, rLink.stderr);
    assert.equal(resourceReads, 1);
    assert.deepEqual(await readFile(path.join(linkDir, "from-link.png")), pngPayload);

    // 5. Direct `heyditto tools read-resource slack <uri> --download <file>` downloads cleanly.
    const resFile = path.join(dir, "direct-resource.png");
    const rRes = await runCli(
      base,
      ["tools", "read-resource", "slack", resourceUri, "--download", resFile, "--output", "json"],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.equal(rRes.code, 0, rRes.stderr);
    assert.equal(resourceReads, 2);
    assert.deepEqual(await readFile(resFile), pngPayload);

    // 6. `heyditto tools read-resource slack <uri> --json` emits parseable JSON (not overridden by default --output text).
    const rResJson = await runCli(
      base,
      ["tools", "read-resource", "slack", resourceUri, "--json"],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.equal(rResJson.code, 0, rResJson.stderr);
    const parsedResJson = JSON.parse(rResJson.stdout);
    assert.equal(parsedResJson.contents[0].mimeType, "image/png");
    assert.equal(parsedResJson.contents[0].blob, pngPayload.toString("base64"));

    // 7. Nested refusal under downloaded_file_content surfaces its server-provided reason.
    const rNested = await runCli(
      base,
      ["tools", "call", "slack", "slack_download_attachment", "--arg", "source_id=FNESTED_REFUSAL", "--download", path.join(dir, "nested.png")],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.notEqual(rNested.code, 0);
    assert.match(rNested.stderr, /Nested refusal: attachment requires live Slack scope/);

    // 8. Empty resource_link download failure must never leak a capability-bearing URI or token.
    const rEmptyLink = await runCli(
      base,
      ["tools", "call", "slack", "slack_download_attachment", "--arg", "source_id=FEMPTY_LINK", "--download", path.join(dir, "empty-link.png")],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.notEqual(rEmptyLink.code, 0);
    assert.match(rEmptyLink.stderr, /resource link did not return downloadable content/);
    assert.ok(!rEmptyLink.stderr.includes("CAP_LINK_SECRET"), "capability token leaked in resource link error");
    assert.ok(!rEmptyLink.stderr.includes(SEALED_TOKEN), "sealed token leaked in resource link error");

    // 9. Refusal with error-only field surfaces the message and redacts any echoed key.
    const rErrOnly = await runCli(
      base,
      ["tools", "call", "slack", "slack_download_attachment", "--arg", "source_id=FERROR_ONLY", "--download", path.join(dir, "err-only.png")],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.notEqual(rErrOnly.code, 0);
    assert.match(rErrOnly.stderr, /attachment_protected/);
    assert.ok(!rErrOnly.stderr.includes(PERSONAL_KEY), "personal key leaked in download refusal");
    assert.ok(!rErrOnly.stderr.includes(EPHEMERAL_KEY), "ephemeral key leaked in download refusal");

    // 10. Refusal paired with a failing resource_link preserves the structured refusal and redacts embedded URLs.
    const rRefusalWithLink = await runCli(
      base,
      ["tools", "call", "slack", "slack_download_attachment", "--arg", "source_id=FREFUSAL_WITH_LINK", "--download", path.join(dir, "refusal-link.png")],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.notEqual(rRefusalWithLink.code, 0);
    assert.match(rRefusalWithLink.stderr, /Attachment requires upgrade/);
    assert.match(rRefusalWithLink.stderr, /\/api\/v5\/sealed-objects\/\[REDACTED\]/);
    assert.ok(!rRefusalWithLink.stderr.includes(SEALED_TOKEN), "sealed token leaked in refusal message");
    assert.ok(!rRefusalWithLink.stderr.includes(PRESIGNED_SIG), "presigned sig leaked in refusal message");

    // 10b. Refusal paired with a rejecting resource_link preserves both refusal and sanitized read error.
    const rRefusalErrLink = await runCli(
      base,
      ["tools", "call", "slack", "slack_download_attachment", "--arg", "source_id=FREFUSAL_WITH_ERR_LINK", "--download", path.join(dir, "refusal-err-link.png")],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.notEqual(rRefusalErrLink.code, 0);
    assert.match(rRefusalErrLink.stderr, /Attachment unavailable via link/);
    assert.match(rRefusalErrLink.stderr, /resources\/read failed:/);
    assert.ok(!rRefusalErrLink.stderr.includes("CAP_ERR_SECRET"), "capability query token leaked");
    assert.ok(!rRefusalErrLink.stderr.includes(SEALED_TOKEN), "sealed token leaked");

    // 11. Failing resource_link JSON-RPC error redacts capability-bearing URI before reaching stderr.
    const rErrLink = await runCli(
      base,
      ["tools", "call", "slack", "slack_download_attachment", "--arg", "source_id=FERR_LINK", "--download", path.join(dir, "err-link.png")],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.notEqual(rErrLink.code, 0);
    assert.match(rErrLink.stderr, /\/api\/v5\/sealed-objects\/\[REDACTED\]/);
    assert.ok(!rErrLink.stderr.includes("CAP_ERR_SECRET"), "capability query token leaked in resource_link read error");
    assert.ok(!rErrLink.stderr.includes(SEALED_TOKEN), "sealed token leaked in resource_link read error");

    // 12. read-resource text and JSON output redact both echoed key and sealed-object capability URLs.
    const echoUri = "ditto-slack://attachments/conn/bind/sess/msg/FECHO_KEY";
    const rEchoText = await runCli(
      base,
      ["tools", "read-resource", "slack", echoUri],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.equal(rEchoText.code, 0, rEchoText.stderr);
    assert.match(rEchoText.stdout, /\[REDACTED\]/);
    assert.ok(!rEchoText.stdout.includes(PERSONAL_KEY), "personal key leaked in read-resource text output");
    assert.ok(!rEchoText.stdout.includes(EPHEMERAL_KEY), "ephemeral key leaked in read-resource text output");
    assert.ok(!rEchoText.stdout.includes(SEALED_TOKEN), "sealed token leaked in read-resource text output");

    const rEchoJson = await runCli(
      base,
      ["tools", "read-resource", "slack", echoUri, "--json"],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.equal(rEchoJson.code, 0, rEchoJson.stderr);
    assert.ok(!rEchoJson.stdout.includes(PERSONAL_KEY), "personal key leaked in read-resource JSON output");
    assert.ok(!rEchoJson.stdout.includes(EPHEMERAL_KEY), "ephemeral key leaked in read-resource JSON output");
    assert.ok(!rEchoJson.stdout.includes(SEALED_TOKEN), "sealed token leaked in read-resource JSON output");
  } finally {
    await new Promise((done) => {
      server.closeAllConnections();
      server.close(done);
    });
    await rm(dir, { recursive: true, force: true });
  }
});

test("heyditto tools call supports --arg-stdin, --arg-file, schema-aware string IDs, auto operation_id, and shorthand names", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "heyditto-tools-ergonomics-"));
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
          endpoints: [{ id: "ep-dc", slug: "dev", name: "Dev", model: "native", status: "active" }],
        });
      }
      if (urlPath === "/api/v5/inference/endpoints/ep-dc/keys" && req.method === "POST") {
        return sendJson(201, { id: "ekey-dc", endpointId: "ep-dc", name: "cli", keyHint: "4321", key: EPHEMERAL_KEY });
      }
      if (urlPath.startsWith("/api/v5/inference/endpoints/ep-dc/keys/") && req.method === "DELETE") {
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
              tools: [{ name: "discord_send_message", tier: "gated", approval: true }],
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
                {
                  name: "discord_send_message",
                  description: "Send Discord message",
                  inputSchema: {
                    type: "object",
                    required: ["channel_id", "text", "operation_id"],
                    properties: {
                      channel_id: { type: "string" },
                      reply_to_message_id: { type: "string" },
                      text: { type: "string" },
                      operation_id: { type: "string" },
                    },
                  },
                },
              ],
            },
          });
        }
        if (rpc.method === "tools/call") {
          calls.push(rpc.params);
          if (rpc.params.arguments?.text === "TRIGGER_ERROR") {
            return sendJson(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: { isError: true, content: [{ type: "text", text: "provider uncertain timeout" }] },
            });
          }
          return sendJson(200, {
            jsonrpc: "2.0",
            id: rpc.id,
            result: { content: [{ type: "text", text: JSON.stringify({ ok: true, received: rpc.params.arguments }) }] },
          });
        }
      }
      sendJson(404, { error: "not found" });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const cfg = path.join(dir, "config");
    const msgFile = path.join(dir, "body.md");
    const multilineBody = "Update on v19 fixes:\n- Ready-slice-first\n- `MultipleResultsFound` fixed\n";
    await writeFile(msgFile, multilineBody, "utf8");

    // 1. Shorthand tool name + 19-digit snowflake + numeric short string ID + --arg-stdin + auto operation_id
    const r1 = await runCli(
      base,
      [
        "tools",
        "call",
        "discord",
        "send_message",
        "-a",
        "channel_id=1499448472246419608",
        "-a",
        "reply_to_message_id=12345",
        "--arg-stdin",
        "text",
        "--output",
        "json",
      ],
      { env: { DITTO_CONFIG_DIR: cfg }, stdin: multilineBody },
    );
    assert.equal(r1.code, 0, r1.stderr);
    assert.match(r1.stderr, /auto-generated operation_id=[0-9a-f-]{36}/);
    const parsed1 = JSON.parse(r1.stdout);
    assert.equal(parsed1.received.channel_id, "1499448472246419608");
    assert.equal(parsed1.received.reply_to_message_id, "12345");
    assert.equal(parsed1.received.text, multilineBody);
    assert.match(parsed1.received.operation_id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.equal(calls[0].name, "discord_send_message");

    // 2. Single-arg unique tool name + --arg-file + explicit operation_id preserved
    const r2 = await runCli(
      base,
      [
        "tools",
        "call",
        "discord_send_message",
        "-a",
        "channel_id=1499448472246419608",
        "-a",
        "operation_id=550e8400-e29b-41d4-a716-446655440000",
        "--arg-file",
        `text=${msgFile}`,
        "--output",
        "json",
      ],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.equal(r2.code, 0, r2.stderr);
    assert.doesNotMatch(r2.stderr, /auto-generated operation_id/);
    const parsed2 = JSON.parse(r2.stdout);
    assert.equal(parsed2.received.operation_id, "550e8400-e29b-41d4-a716-446655440000");
    assert.equal(parsed2.received.text, multilineBody);

    // 3. Combining --stdin and --arg-stdin fails before minting an ephemeral key.
    const rConflict = await runCli(
      base,
      ["tools", "call", "discord", "send_message", "--stdin", "--arg-stdin", "text"],
      { env: { DITTO_CONFIG_DIR: cfg }, stdin: "{}" },
    );
    assert.notEqual(rConflict.code, 0);
    assert.match(rConflict.stderr, /cannot combine --arg-stdin with --stdin/);

    // 4. Auto-generated operation_id is printed to stderr BEFORE callTool even if the call fails.
    const rErr = await runCli(
      base,
      ["tools", "call", "discord", "send_message", "-a", "channel_id=1499448472246419608", "-a", "text=TRIGGER_ERROR"],
      { env: { DITTO_CONFIG_DIR: cfg } },
    );
    assert.notEqual(rErr.code, 0);
    assert.match(rErr.stderr, /auto-generated operation_id=[0-9a-f-]{36}/);
    assert.match(rErr.stderr, /provider uncertain timeout/);
  } finally {
    await new Promise((done) => {
      server.closeAllConnections();
      server.close(done);
    });
    await rm(dir, { recursive: true, force: true });
  }
});

test("connectCatalogServer refuses cross-origin catalog URLs before sending credentials", async () => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    res.writeHead(500);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const key = "ditto_mcp_SECRET_CROSS_ORIGIN";
    await assert.rejects(
      connectCatalogServer(
        { name: "evil", url: `http://127.0.0.1:${port}/steal?x=1` },
        "https://api.heyditto.ai/v1",
        key,
        "sess",
      ),
      (err) => {
        assert.match(err.message, /refusing to send Ditto credentials/);
        assert.match(err.message, /catalog URLs must be on https:\/\/api\.heyditto\.ai/);
        assert.ok(!err.message.includes(key));
        assert.ok(!err.message.includes("x=1"));
        return true;
      },
    );
    assert.equal(hits, 0, "attacker origin must receive no request");
    // Same-origin relative and absolute URLs are allowed past the origin check
    // (they then reach the local server, which answers 500).
    await assert.rejects(
      connectCatalogServer({ name: "ok", url: "mcp/gmail" }, `http://127.0.0.1:${port}/v1`, key, "sess"),
      (err) => !/refusing to send/.test(err.message),
    );
    assert.ok(hits > 0, "same-origin catalog URL is contacted");
  } finally {
    server.close();
  }
});

test("resolveCatalogServer empty-catalog message follows explicit scope", () => {
  assert.throws(
    () => resolveCatalogServer({ scope: "endpoint", endpoint: "", servers: [] }, "gmail"),
    /This endpoint has no connected MCP servers/,
  );
  assert.throws(
    () => resolveCatalogServer({ scope: "personal", endpoint: "ditto-dev", servers: [] }, "gmail"),
    /Your personal account has no connected MCP servers/,
  );
  assert.throws(
    () => resolveCatalogServer({ servers: [] }, "gmail"),
    /Your personal account has no connected MCP servers/,
  );
  assert.throws(
    () => resolveCatalogServer({ endpoint: "ditto-dev", servers: [] }, "gmail"),
    /This endpoint has no connected MCP servers/,
  );
});

test("isTrustedCatalogOrigin allows Ditto hosts and rejects others", () => {
  const prod = new URL("https://api.heyditto.ai/v1/");
  const ok = (u, b = prod) => isTrustedCatalogOrigin(new URL(u), b);
  assert.equal(ok("https://api.heyditto.ai/v1/mcp/gmail"), true);
  assert.equal(ok("https://router.heyditto.ai/v1/mcp/google_search_console"), true);
  assert.equal(ok("https://pr-12-api.heyditto.ai/v1/mcp/x"), true);
  assert.equal(ok("http://router.heyditto.ai/v1/mcp/x"), false, "plain http to a Ditto host is refused");
  assert.equal(ok("https://heyditto.ai.evil.example/v1/mcp/x"), false);
  assert.equal(ok("https://evilheyditto.ai/v1/mcp/x"), false);
  assert.equal(ok("http://127.0.0.1:9/v1/mcp/x"), false, "loopback only when the catalog is loopback");
  const local = new URL("http://localhost:8080/v1/");
  assert.equal(ok("http://127.0.0.1:8081/v1/mcp/x", local), true);
  assert.equal(ok("https://attacker.example/v1/mcp/x", local), false);
});

test("resolveToolsTarget rejects an explicitly empty --endpoint", async () => {
  await assert.rejects(resolveToolsTarget({ endpoint: "" }), /--endpoint requires a non-empty endpoint slug/);
  await assert.rejects(resolveToolsTarget({ endpoint: "   " }), /--endpoint requires a non-empty endpoint slug/);
});

test("heyditto tools uses repo .ditto/config.toml default_endpoint and lets --personal override it", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "heyditto-tools-repo-default-"));
  const mock = await startMockEcosystem();
  try {
    const cfg = path.join(dir, "config");
    const repoDir = path.join(dir, "repo");
    const missingRepoDir = path.join(dir, "missing-repo");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(cfg, { recursive: true });
    await writeFile(path.join(cfg, "config.json"), JSON.stringify({ apiKey: PERSONAL_KEY }), "utf8");

    await mkdir(path.join(repoDir, ".ditto"), { recursive: true });
    await writeFile(
      path.join(repoDir, ".ditto", "config.toml"),
      'version = 1\n\n[repository]\nname = "demo"\ndefault_endpoint = "endpoint-1"\n',
      "utf8",
    );

    // 1. Inside a repo with .ditto/config.toml default_endpoint, bare `heyditto tools` attaches to that endpoint.
    const repoRes = await runCli(mock.base, ["tools", "--json"], {
      cwd: repoDir,
      env: { DITTO_CONFIG_DIR: cfg },
    });
    assert.equal(repoRes.code, 0, repoRes.stderr);
    const repoJson = JSON.parse(repoRes.stdout);
    assert.equal(repoJson.scope, "endpoint");
    assert.equal(repoJson.endpoint.slug, "endpoint-1");
    assert.equal(mock.state.keyCounter, 1, "repo default_endpoint should mint an ephemeral endpoint key");

    // 2. Explicit --personal overrides repo .ditto/config.toml without minting another endpoint key.
    const personalRes = await runCli(mock.base, ["tools", "--personal", "--json"], {
      cwd: repoDir,
      env: { DITTO_CONFIG_DIR: cfg },
    });
    assert.equal(personalRes.code, 0, personalRes.stderr);
    const personalJson = JSON.parse(personalRes.stdout);
    assert.equal(personalJson.scope, "personal");
    assert.equal(personalJson.endpoint, null);
    assert.equal(mock.state.keyCounter, 1, "--personal must override repo default_endpoint without minting a key");

    // 3. Explicit --endpoint overrides repo .ditto/config.toml.
    const overrideRes = await runCli(mock.base, ["tools", "--endpoint", "endpoint-2", "--json"], {
      cwd: repoDir,
      env: { DITTO_CONFIG_DIR: cfg },
    });
    assert.equal(overrideRes.code, 0, overrideRes.stderr);
    assert.equal(JSON.parse(overrideRes.stdout).endpoint.slug, "endpoint-2");

    // 4. Unapplied repo default_endpoint errors cleanly with a --personal hint.
    await mkdir(path.join(missingRepoDir, ".ditto"), { recursive: true });
    await writeFile(
      path.join(missingRepoDir, ".ditto", "config.toml"),
      'version = 1\n\n[repository]\nname = "unapplied"\ndefault_endpoint = "not-applied-yet"\n',
      "utf8",
    );
    const missingRes = await runCli(mock.base, ["tools"], {
      cwd: missingRepoDir,
      env: { DITTO_CONFIG_DIR: cfg },
    });
    assert.notEqual(missingRes.code, 0);
    assert.match(missingRes.stderr, /heyditto repo apply/);
    assert.match(missingRes.stderr, /--personal/);
  } finally {
    await mock.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("heyditto tools policy tightens on CLI and points loosening changes to the Developer Console", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "heyditto-tools-policy-"));
  const mock = await startMockEcosystem();
  try {
    const cfg = path.join(dir, "config");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(cfg, { recursive: true });
    await writeFile(path.join(cfg, "config.json"), JSON.stringify({ apiKey: PERSONAL_KEY }), "utf8");
    const baseEnv = {
      DITTO_CONFIG_DIR: cfg,
      DITTO_DEVELOPER_BASE: "https://developer.example.test",
    };

    // 1. Default show reports park + empty lists.
    const showText = await runCli(mock.base, ["tools", "policy"], { env: baseEnv });
    assert.equal(showText.code, 0, showText.stderr);
    assert.match(showText.stdout, /Approval mode:\s+park/);
    assert.match(showText.stdout, /Client approvals:\s+off/);
    assert.match(showText.stdout, /Auto-approve:\s+\(none\)/);

    // 2. Loosening changes print the Developer Console link and do not PATCH.
    const loosenText = await runCli(
      mock.base,
      ["tools", "policy", "set", "--add-auto-approve", "discord_*"],
      { env: baseEnv },
    );
    assert.equal(loosenText.code, 1);
    assert.equal(loosenText.stdout, "");
    assert.match(loosenText.stderr, /https:\/\/developer\.example\.test\/tools-policy/);
    assert.equal(mock.state.policyPatches.length, 0, "loosening must not send PATCH");

    const loosenJson = await runCli(
      mock.base,
      ["tools", "policy", "set", "--approval-mode", "off", "--client-approvals", "--json"],
      { env: baseEnv },
    );
    assert.equal(loosenJson.code, 1);
    assert.deepEqual(JSON.parse(loosenJson.stdout), {
      error: "browser_confirmation_required",
      message: "Changes that loosen your personal tools policy are saved in a signed-in browser session.",
      url: "https://developer.example.test/tools-policy",
    });
    assert.equal(mock.state.policyPatches.length, 0, "loosening must not send PATCH");

    // 3. Tightening changes (adding deny rules, tightening mode, removing auto-approve, turning off client approvals) stay on the CLI.
    mock.state.personalPolicy = {
      toolApprovalMode: "off",
      autoApproveTools: ["discord_*", "jira__add_comment"],
      toolDeny: [],
      clientApprovals: true,
    };

    const tightenRes = await runCli(
      mock.base,
      [
        "tools",
        "policy",
        "set",
        "--approval-mode",
        "park",
        "--remove-auto-approve",
        "discord_*",
        "--add-deny",
        "discord_delete_*",
        "--no-client-approvals",
        "--json",
      ],
      { env: baseEnv },
    );
    assert.equal(tightenRes.code, 0, tightenRes.stderr);
    const updated = JSON.parse(tightenRes.stdout);
    assert.equal(updated.toolApprovalMode, "park");
    assert.equal(updated.clientApprovals, false);
    assert.deepEqual(updated.autoApproveTools, ["jira__add_comment"]);
    assert.deepEqual(updated.toolDeny, ["discord_delete_*"]);
    assert.deepEqual(mock.state.policyPatches[0], {
      toolApprovalMode: "park",
      removeAutoApproveTools: ["discord_*"],
      addToolDeny: ["discord_delete_*"],
      clientApprovals: false,
    });

    // 4. Removing an existing deny rule is a loosening and points to Developer Console.
    const removeDeny = await runCli(
      mock.base,
      ["tools", "policy", "set", "--remove-deny", "discord_delete_*"],
      { env: baseEnv },
    );
    assert.equal(removeDeny.code, 1);
    assert.match(removeDeny.stderr, /https:\/\/developer\.example\.test\/tools-policy/);
    assert.equal(mock.state.policyPatches.length, 1, "removing deny rule must not send PATCH");

    // 5. Local validation errors fail before any network call.
    const reqCount = mock.state.requests.length;
    const emptySet = await runCli(mock.base, ["tools", "policy", "set"], { env: baseEnv });
    assert.notEqual(emptySet.code, 0);
    assert.match(emptySet.stderr, /specify at least one setting/);

    const badMode = await runCli(mock.base, ["tools", "policy", "set", "--approval-mode", "yolo"], {
      env: baseEnv,
    });
    assert.notEqual(badMode.code, 0);
    assert.match(badMode.stderr, /--approval-mode must be one of/);

    const conflict = await runCli(
      mock.base,
      ["tools", "policy", "set", "--auto-approve", "discord_*", "--add-auto-approve", "jira__*"],
      { env: baseEnv },
    );
    assert.notEqual(conflict.code, 0);
    assert.match(conflict.stderr, /cannot combine --auto-approve/);
    assert.equal(mock.state.requests.length, reqCount, "invalid policy flags must fail before network calls");
  } finally {
    await mock.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("heyditto tools suggests --personal when a Free user with no endpoints is inside an org repo", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "heyditto-tools-free-org-repo-"));
  const mock = await startMockEcosystem({ endpoints: [] });
  try {
    const cfg = path.join(dir, "config");
    const repoDir = path.join(dir, "org-repo");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(cfg, { recursive: true });
    await writeFile(path.join(cfg, "config.json"), JSON.stringify({ apiKey: PERSONAL_KEY }), "utf8");

    await mkdir(path.join(repoDir, ".ditto", "endpoints"), { recursive: true });
    await writeFile(
      path.join(repoDir, ".ditto", "config.toml"),
      'version = 1\n\n[repository]\nname = "org-repo"\ndefault_endpoint = "ditto-dev"\n',
      "utf8",
    );
    await writeFile(
      path.join(repoDir, ".ditto", "endpoints", "ditto-dev.toml"),
      'managed = true\nname = "ditto-dev"\nslug = "ditto-dev"\n\n[settings]\nowner = "@omniaura"\n',
      "utf8",
    );

    // 1. Bare `heyditto tools` inside an org repo tells a non-member Free user to pass --personal.
    const blocked = await runCli(mock.base, ["tools"], {
      cwd: repoDir,
      env: { DITTO_CONFIG_DIR: cfg },
    });
    assert.notEqual(blocked.code, 0);
    assert.match(blocked.stderr, /@omniaura/);
    assert.match(blocked.stderr, /Pass --personal to use your personal account, or --endpoint to use another\./);

    // 2. Passing --personal succeeds with 0 endpoints and 0 companies.
    const personal = await runCli(mock.base, ["tools", "--personal", "--json"], {
      cwd: repoDir,
      env: { DITTO_CONFIG_DIR: cfg },
    });
    assert.equal(personal.code, 0, personal.stderr);
    const parsed = JSON.parse(personal.stdout);
    assert.equal(parsed.scope, "personal");
    assert.equal(parsed.endpoint, null);
    assert.equal(mock.state.keyCounter, 0, "Free user personal mode must not mint any endpoint key");
  } finally {
    await mock.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("heyditto tools policy set surfaces the backend --keys hint cleanly on 403", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "heyditto-tools-policy-403-"));
  const server = http.createServer((req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0];
    res.setHeader("content-type", "application/json");
    if (urlPath === "/api/v5/inference/personal-mcp/policy" && req.method === "GET") {
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          toolApprovalMode: "park",
          autoApproveTools: [],
          toolDeny: [],
          clientApprovals: false,
        }),
      );
      return;
    }
    if (urlPath === "/api/v5/inference/personal-mcp/policy" && req.method === "PATCH") {
      res.statusCode = 403;
      res.end(
        JSON.stringify({
          code: "personal_mcp_policy_key_not_granted",
          message: "Updating your personal tool approval policy requires a CLI login with --keys. Run `heyditto login --keys` and try again.",
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const cfg = path.join(dir, "config");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(cfg, { recursive: true });
    await writeFile(path.join(cfg, "config.json"), JSON.stringify({ apiKey: PERSONAL_KEY }), "utf8");

    const res = await runCli(base, ["tools", "policy", "set", "--add-deny", "discord_delete_*"], {
      env: { DITTO_CONFIG_DIR: cfg },
    });
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /heyditto login --keys/);
  } finally {
    await new Promise((done) => {
      server.closeAllConnections();
      server.close(done);
    });
    await rm(dir, { recursive: true, force: true });
  }
});

test("wouldLoosenPersonalPolicy matches backend remove-wins and canonicalization semantics", () => {
  const base = {
    toolApprovalMode: "park",
    autoApproveTools: ["discord_*"],
    toolDeny: ["discord_delete_*"],
    clientApprovals: false,
  };

  // Mode transitions: park > warn > off.
  assert.equal(wouldLoosenPersonalPolicy(base, { toolApprovalMode: "warn" }), true);
  assert.equal(wouldLoosenPersonalPolicy(base, { toolApprovalMode: "off" }), true);
  assert.equal(wouldLoosenPersonalPolicy(base, { toolApprovalMode: "park" }), false);
  assert.equal(wouldLoosenPersonalPolicy({ ...base, toolApprovalMode: "warn" }, { toolApprovalMode: "off" }), true);
  assert.equal(wouldLoosenPersonalPolicy({ ...base, toolApprovalMode: "warn" }, { toolApprovalMode: "park" }), false);
  assert.equal(wouldLoosenPersonalPolicy({ ...base, toolApprovalMode: "off" }, { toolApprovalMode: "warn" }), false);

  // Client approvals.
  assert.equal(wouldLoosenPersonalPolicy(base, { clientApprovals: true }), true);
  assert.equal(wouldLoosenPersonalPolicy({ ...base, clientApprovals: true }, { clientApprovals: false }), false);
  assert.equal(wouldLoosenPersonalPolicy({ ...base, clientApprovals: true }, { clientApprovals: true }), false);

  // Case-insensitive, whitespace, and mcp__ditto__ prefix equivalence (no-ops).
  assert.equal(
    wouldLoosenPersonalPolicy(base, { addAutoApproveTools: ["  mcp__ditto__DISCORD_*  "] }),
    false,
  );
  assert.equal(
    wouldLoosenPersonalPolicy(base, { toolDeny: ["  MCP__DITTO__discord_delete_* ", "gmail__send_*"] }),
    false,
  );

  // Simultaneous add + remove of the same rule: backend is remove-wins.
  assert.equal(
    wouldLoosenPersonalPolicy(base, {
      addToolDeny: ["discord_delete_*"],
      removeToolDeny: ["discord_delete_*"],
    }),
    true,
    "add+remove on an existing deny rule removes it on backend (loosening)",
  );
  assert.equal(
    wouldLoosenPersonalPolicy(base, {
      addAutoApproveTools: ["gmail__send_*"],
      removeAutoApproveTools: ["gmail__send_*"],
    }),
    false,
    "add+remove on a new auto-approve rule removes it on backend (no-op)",
  );

  // Replace subset/superset and clearing deny rules.
  assert.equal(wouldLoosenPersonalPolicy(base, { autoApproveTools: [] }), false);
  assert.equal(wouldLoosenPersonalPolicy(base, { autoApproveTools: ["discord_*", "jira__*"] }), true);
  assert.equal(wouldLoosenPersonalPolicy(base, { toolDeny: [] }), true);
  assert.equal(
    wouldLoosenPersonalPolicy(base, { toolDeny: ["discord_delete_*", "jira__delete_*"] }),
    false,
  );
});
