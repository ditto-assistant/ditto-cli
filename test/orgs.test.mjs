import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const OMNI = {
  id: "aaaaaaaa-0000-0000-0000-000000000001",
  slug: "omni-aura",
  name: "Omni Aura",
  kind: "company",
  role: "owner",
};
const KLYRO = {
  id: "aaaaaaaa-0000-0000-0000-000000000002",
  slug: "klyro",
  name: "Klyro Labs",
  kind: "company",
  role: "member",
};

const LINEAR = {
  id: "conn-linear",
  companyId: OMNI.id,
  name: "Linear",
  transport: "streamable_http",
  prefix: "linear",
  oauthStatus: "connected",
  enabled: true,
  config: { url: "https://mcp.linear.app/mcp", authType: "oauth", headerNames: [] },
};
const INTERNAL = {
  id: "conn-internal",
  companyId: OMNI.id,
  name: "Internal tools",
  transport: "sse",
  prefix: "internal_tools",
  oauthStatus: "",
  enabled: false,
  config: { url: "https://tools.internal/mcp", authType: "headers", headerNames: ["Authorization"] },
};

const APPROVALS = [
  {
    id: "ap-1",
    status: "pending",
    companyId: OMNI.id,
    requestId: "req-1",
    seq: 1,
    toolName: "github__delete_repo",
    toolTitle: "Delete repository",
    summary: "github__delete_repo(repo: legacy)",
    tier: "gated",
    tierSource: "annotations",
  },
  {
    id: "ap-2",
    status: "pending",
    companyId: OMNI.id,
    requestId: "req-1",
    seq: 0,
    toolName: "linear__delete_issue",
    toolTitle: "Delete issue",
    summary: "linear__delete_issue(id: ENG-402)",
    tier: "gated",
    tierSource: "heuristic",
  },
];

/** Stubs the organization, connection and approval routes the CLI calls. */
/**
 * The backend's bearer-key auth rules, mirrored from ditto-assistant/backend
 * main.go (`middleware.WithBearerKeyAuth`).
 *
 * This stub used to accept any request with any token, which meant the whole
 * suite passed against a server shape that does not exist: five of the six
 * routes these commands call were never registered for `ditto_mcp_` keys and
 * answered 401 in production, and nothing here could see it. A stub that
 * authenticates nothing cannot catch an auth-routing bug, so it now enforces
 * the same (path prefix, methods) grants the real middleware does.
 *
 * Keep this list in sync with main.go. If a new command needs a route that is
 * not here, the correct fix is a backend PR that registers it — not a wider
 * rule in this file.
 */
const BEARER_KEY_RULES = [
  { prefix: "/api/v5/inference/", methods: null },
  { prefix: "/api/v5/chat-agents", methods: null },
  { prefix: "/api/v5/tool-approvals", methods: ["GET"] },
  { prefix: "/api/v5/tool-approvals/*/reject", methods: ["POST"], exact: true },
  // Read-only: this prefix also covers member management, invitations and a
  // credits transfer that moves money, none of which belong to a stored key.
  { prefix: "/api/v5/companies", methods: ["GET"], exact: true },
  { prefix: "/api/v5/companies/*/members", methods: ["GET"], exact: true },
  { prefix: "/api/v5/companies/*/members/*", methods: ["PATCH"], exact: true },
  // A `*` matches exactly one segment, so an organization's tool connections
  // are reachable for writes without opening its siblings.
  { prefix: "/api/v5/companies/*/mcp-servers", methods: null },
  { prefix: "/api/v2/mcp/servers/", methods: ["GET", "POST"] },
  // The paste step of the MCP OAuth loopback relay.
  { prefix: "/api/v2/mcp/oauth/complete", methods: ["POST"], exact: true },
  // Personal custom MCP summary + on-demand refresh (secret-safe v5 routes).
  { prefix: "/api/v5/mcp-servers", methods: ["GET"], exact: true },
  { prefix: "/api/v5/mcp-servers/*/refresh", methods: ["POST"], exact: true },
];

/** Whether a ditto_mcp_ key is accepted on this method+path at all. */
function bearerKeyAccepted(method, url) {
  const path = url.split("?")[0];
  return BEARER_KEY_RULES.some((rule) => {
    if (rule.methods !== null && !rule.methods.includes(method)) return false;
    if (!rule.prefix.includes("*")) return rule.exact ? path === rule.prefix : path.startsWith(rule.prefix);
    const want = rule.prefix.replace(/^\/|\/$/g, "").split("/");
    const got = path.replace(/^\/|\/$/g, "").split("/");
    if (got.length < want.length || (rule.exact && got.length !== want.length)) return false;
    return want.every((segment, i) => (segment === "*" ? !!got[i] : got[i] === segment));
  });
}

const ENDPOINTS = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    slug: "endpoint-1",
    name: "Endpoint One",
    model: "native",
    status: "active",
  },
  {
    id: "22222222-2222-4222-8222-222222222222",
    slug: "org-ep",
    name: "Org Endpoint",
    companyId: OMNI.id,
    model: "native",
    status: "active",
  },
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function startStub({ companies = [OMNI, KLYRO], endpoints = ENDPOINTS, canManage = true, canDecide = true, directorySize = 1, allowanceError = false, personalConnections = undefined, refreshStatusById = {}, oauthRedirectMode = undefined } = {}) {
  const calls = [];
  const connections = [structuredClone(LINEAR), structuredClone(INTERNAL)];
  const personalServers = structuredClone(
    personalConnections ?? [
      {
        id: "pers-backroom",
        name: "sn118_backroom",
        prefix: "sn118_backroom",
        transport: "streamable_http",
        enabled: true,
        config: {
          url: "https://backroom.dittobench.ai/mcp",
          authType: "headers",
          headerNames: ["Authorization"],
        },
      },
    ],
  );
  const approvals = structuredClone(APPROVALS);
  const members = Array.from({length:directorySize},(_,i)=>({id:i===0?"member-one":`member-${i}`,userUid:`user-${i}`,handle:i===0?"Teammate":`member-${i}`,email:i===0?"teammate@example.com":"",role:"viewer",status:"active"}));
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const parsed = body ? JSON.parse(body) : undefined;
      calls.push({ method: req.method, url: req.url, body: parsed });
      res.setHeader("content-type", "application/json");
      const json = (status, payload) => {
        res.statusCode = status;
        res.end(payload === undefined ? "" : JSON.stringify(payload));
      };

      // Auth first, exactly as the real middleware does. A CLI key on a route
      // nobody registered is a 401 before any handler runs.
      const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/, "");
      if (!token.startsWith("ditto_mcp_")) {
        return json(401, { message: "unauthorized", status: 401 });
      }
      if (req.url === "/mcp") {
        if (req.method !== "POST") return json(405, {});
        if (parsed.method === "initialize") return json(200, { jsonrpc: "2.0", id: parsed.id,
          result: { protocolVersion: parsed.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "0" } } });
        if (parsed.method === "tools/call") {
          assert.equal(parsed.params.name, "get_org_member_allowance");
          return json(200, { jsonrpc: "2.0", id: parsed.id, result: {
            content: [{ type: "text", text: allowanceError ? "Your current role does not permit this action." : JSON.stringify({ exists: true, enabled: true, limit_tokens: 1000, used_tokens: 200 }) }],
            ...(allowanceError ? { isError: true } : {}),
          } });
        }
        return json(202);
      }
      if (!bearerKeyAccepted(req.method, req.url)) {
        return json(401, { message: "unauthorized", status: 401 });
      }

      if (req.url === `/api/v5/companies/${OMNI.id}/members?limit=2000` && req.method === "GET") return json(200,{members});
      if (req.url === `/api/v5/companies/${OMNI.id}/members/member-one` && req.method === "PATCH") {
        if (!canManage) return json(403,{message:"this action requires the owner or admin role"});
        members[0].role=parsed.role; return json(200,members[0]);
      }
      if (req.url === "/api/v5/companies" && req.method === "GET") {
        return json(200, { companies });
      }
      if (req.url === "/api/v5/inference/endpoints" && req.method === "GET") {
        return json(200, { baseUrl: "http://127.0.0.1/v1", endpoints: endpoints.filter((e) => !e.companyId) });
      }
      const orgEps = req.url.match(/^\/api\/v5\/inference\/endpoints\?company=([^&]+)$/);
      if (orgEps && req.method === "GET") {
        return json(200, { baseUrl: "http://127.0.0.1/v1", endpoints: endpoints.filter((e) => e.companyId === orgEps[1]) });
      }
      const epTools = req.url.match(/^\/api\/v5\/inference\/endpoints\/([^/]+)\/tools$/);
      if (epTools && req.method === "GET") {
        if (!UUID_RE.test(epTools[1])) {
          return json(400, { message: "invalid inference endpoint request" });
        }
        return json(200, {
          tools: [
            { name: "googledrive__download_file", group: "Google Drive", enabled: true, requiresApproval: false },
            { name: "gmail__send_email", group: "Gmail", enabled: true, requiresApproval: true },
          ],
          selected: ["googledrive__download_file"],
          toolApprovalMode: "park",
          autoApproveTools: [],
        });
      }
      const list = req.url.match(/^\/api\/v5\/companies\/([^/]+)\/mcp-servers$/);
      if (list && req.method === "GET") return json(200, { servers: connections, canManage });
      if (list && req.method === "POST") {
        if (!canManage) return json(403, { message: "this action requires the owner or admin role" });
        const created = {
          id: "conn-new",
          companyId: list[1],
          name: parsed.name,
          transport: parsed.transport,
          prefix: String(parsed.name).toLowerCase().replace(/[^a-z0-9]+/g, "_"),
          oauthStatus: parsed.config?.authType === "oauth" ? "not_connected" : "",
          enabled: true,
          config: {
            url: parsed.config?.url ?? "",
            authType: parsed.config?.authType ?? "oauth",
            headerNames: Object.keys(parsed.config?.headers ?? {}),
          },
        };
        connections.push(created);
        return json(201, created);
      }
      const one = req.url.match(/^\/api\/v5\/companies\/([^/]+)\/mcp-servers\/([^/]+)$/);
      if (one && req.method === "DELETE") {
        if (!canManage) return json(403, { message: "this action requires the owner or admin role" });
        return json(204);
      }
      if (one && req.method === "PATCH") {
        const found = connections.find((c) => c.id === one[2]);
        if (found && parsed.enabled !== undefined) found.enabled = parsed.enabled;
        return json(200, found);
      }
      const orgRefresh = req.url.match(/^\/api\/v5\/companies\/([^/]+)\/mcp-servers\/([^/]+)\/refresh$/);
      if (orgRefresh && req.method === "POST") {
        if (!canManage) return json(403, { message: "this action requires the owner or admin role" });
        const found = connections.find((c) => c.id === orgRefresh[2]);
        if (!found) return json(404, { message: "MCP connection not found" });
        const customStatus = refreshStatusById[found.id];
        if (customStatus) return json(customStatus.status, customStatus.body);
        return json(200, {
          serverId: found.id,
          serverName: found.name,
          prefix: found.prefix,
          scope: "organization",
          companyId: orgRefresh[1],
          added: ["new_org_tool"],
          updated: [],
          removed: [],
          total: 4,
          refreshedAt: "2026-11-29T19:00:00Z",
        });
      }
      if (req.url === "/api/v5/mcp-servers" && req.method === "GET") {
        return json(200, { servers: personalServers });
      }
      const personalRefresh = req.url.match(/^\/api\/v5\/mcp-servers\/([^/]+)\/refresh$/);
      if (personalRefresh && req.method === "POST") {
        const found = personalServers.find((c) => c.id === personalRefresh[1]);
        if (!found) return json(404, { message: "MCP connection not found" });
        const customStatus = refreshStatusById[found.id];
        if (customStatus) return json(customStatus.status, customStatus.body);
        return json(200, {
          serverId: found.id,
          serverName: found.name,
          prefix: found.prefix,
          scope: "personal",
          added: ["list_new_jobs", "score_miner"],
          updated: ["get_leaderboard"],
          removed: ["deprecated_ping"],
          total: 7,
          refreshedAt: "2026-11-29T19:00:00Z",
        });
      }
      const oauthStart = req.url.match(/^\/api\/v2\/mcp\/servers\/([^/?]+)\/oauth\/start(\?.*)?$/);
      if (oauthStart && req.method === "POST") {
        const port = parsed?.loopback_port;
        return json(200, {
          authorization_url: "https://auth.example.test/authorize?state=s",
          redirect_mode: oauthRedirectMode ?? (port ? "loopback" : "paste"),
          redirect_uri: `http://127.0.0.1:${port ?? 53682}/callback`,
        });
      }
      if (req.url.startsWith("/api/v2/mcp/oauth/complete") && req.method === "POST") {
        return json(200, { success: true });
      }
      if (req.url.startsWith("/api/v5/tool-approvals") && req.method === "GET") {
        return json(200, {
          approvals: approvals.filter((a) => a.status === "pending"),
          canDecide,
        });
      }
      const decide = req.url.match(/^\/api\/v5\/tool-approvals\/([^/]+)\/(approve|reject)$/);
      if (decide && req.method === "POST") {
        const found = approvals.find((a) => a.id === decide[1]);
        if (!found) return json(404, { message: "tool approval not found" });
        found.status = decide[2] === "approve" ? "applied" : "rejected";
        return json(200, found);
      }
      json(404, {});
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        base: `http://127.0.0.1:${port}`,
        calls,
        close: () => {
          server.closeAllConnections();
          server.close();
        },
      });
    });
  });
}

/**
 * Async `spawn`, not `spawnSync`.
 *
 * The stub HTTP server runs on this process's event loop, and `spawnSync`
 * blocks it — so the child's request could never be accepted and both sides
 * would wait forever. The funnel tests use `spawn` for the same reason.
 */
function run(base, args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        // A realistically shaped first-party key. The stub enforces the
        // backend's bearer-key prefix, and "test-key" would be rejected there
        // exactly as it would be in production.
        DITTO_API_KEY: "ditto_mcp_testkey",
        DITTO_API_BASE: base,
        DITTO_CONFIG_DIR: mkdtempSync(path.join(os.tmpdir(), "heyditto-org-")),
        ...extraEnv,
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

test("orgs lists the organizations you belong to, with your role", async () => {
  const stub = await startStub();
  try {
    const result = await run(stub.base, ["orgs"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /omni-aura/);
    assert.match(result.stdout, /owner/);
    assert.match(result.stdout, /klyro/);
    assert.match(result.stdout, /member/);
  } finally {
    stub.close();
  }
});

test("orgs use remembers the organization so --org can be omitted", async () => {
  const stub = await startStub();
  const configDir = mkdtempSync(path.join(os.tmpdir(), "heyditto-org-"));
  try {
    const set = await run(stub.base, ["orgs", "use", "omni-aura"], { DITTO_CONFIG_DIR: configDir });
    assert.equal(set.status, 0, set.stderr);
    const listed = await run(stub.base, ["mcp", "list"], { DITTO_CONFIG_DIR: configDir });
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /Linear/);
  } finally {
    stub.close();
  }
});

// A 404 that leaves you guessing whether you typed it wrong or were never a
// member is a bad error. Name the organizations they ARE in.
test("an unknown --org names the organizations you do belong to", async () => {
  const stub = await startStub();
  try {
    const result = await run(stub.base, ["mcp", "list", "--org", "nope"]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /not a member of an organization called "nope"/);
    assert.match(result.stderr, /omni-aura/);
  } finally {
    stub.close();
  }
});

test("a command that needs an organization says how to give it one", async () => {
  const stub = await startStub();
  try {
    const result = await run(stub.base, ["mcp", "list"]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--org <slug>/);
    assert.match(result.stderr, /heyditto orgs use/);
  } finally {
    stub.close();
  }
});

test("mcp list shows each connection's tool prefix and live state", async () => {
  const stub = await startStub();
  try {
    const result = await run(stub.base, ["mcp", "list", "--org", "omni-aura"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /linear__/);
    assert.match(result.stdout, /connected/);
    // A paused connection is not "ready" — its endpoints cannot use it.
    assert.match(result.stdout, /paused/);
  } finally {
    stub.close();
  }
});

test("mcp connect scopes the OAuth start to the organization and reports the redirect mode", async () => {
  const stub = await startStub();
  try {
    const result = await run(stub.base, ["mcp", "connect", "Linear", "--org", "omni-aura", "--output", "json"]);
    assert.equal(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.equal(out.authorizationUrl, "https://auth.example.test/authorize?state=s");
    // --json never listens, so a loopback-only connector comes back as paste.
    assert.equal(out.redirectMode, "paste");
    assert.equal(out.redirectUri, "http://127.0.0.1:53682/callback");
    const start = stub.calls.find((c) => c.url.includes("/oauth/start"));
    assert.equal(start.url, `/api/v2/mcp/servers/conn-linear/oauth/start?company_id=${OMNI.id}`);
    assert.equal(start.body, undefined);
    // JSON callers get the non-interactive way to finish a paste flow.
    assert.match(out.next, /heyditto mcp complete '.*' --org omni-aura/);
  } finally {
    stub.close();
  }
});

test("mcp complete finishes a paste sign-in non-interactively", async () => {
  const stub = await startStub();
  try {
    const address = "http://127.0.0.1:53682/callback?code=c&state=s";
    const result = await run(stub.base, ["mcp", "complete", address, "--org", "omni-aura", "--output", "json"]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { success: true });
    const call = stub.calls.find((c) => c.url.startsWith("/api/v2/mcp/oauth/complete"));
    assert.equal(call.url, `/api/v2/mcp/oauth/complete?company_id=${OMNI.id}`);
    assert.deepEqual(call.body, { url: address });
  } finally {
    stub.close();
  }
});

test("mcp connect in paste mode gives rerun guidance when input ends", async () => {
  const stub = await startStub();
  try {
    // --no-browser never listens, and stdin is closed: readline aborts.
    const result = await run(stub.base, ["mcp", "connect", "Linear", "--org", "omni-aura", "--no-browser"]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /no address pasted; run the connect command again/);
    assert.doesNotMatch(result.stderr, /AbortError/);
  } finally {
    stub.close();
  }
});

test("mcp connect refuses an OAuth redirect mode it does not know", async () => {
  const stub = await startStub({ oauthRedirectMode: "teleport" });
  try {
    const result = await run(stub.base, ["mcp", "connect", "Linear", "--org", "omni-aura", "--output", "json"]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /redirect mode this CLI does not support \(teleport\)/);
  } finally {
    stub.close();
  }
});

test("mcp connect refuses an empty OAuth redirect mode", async () => {
  const stub = await startStub({ oauthRedirectMode: "" });
  try {
    const result = await run(stub.base, ["mcp", "connect", "Linear", "--org", "omni-aura", "--output", "json"]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /redirect mode this CLI does not support/);
  } finally {
    stub.close();
  }
});

test("mcp add defaults to OAuth and streamable HTTP", async () => {
  const stub = await startStub();
  try {
    const result = await run(stub.base, [
      "mcp",
      "add",
      "Notion",
      "https://mcp.notion.com/mcp",
      "--org",
      "omni-aura",
    ]);
    assert.equal(result.status, 0, result.stderr);
    const post = stub.calls.find((c) => c.method === "POST" && c.url.endsWith("/mcp-servers"));
    assert.ok(post, "expected a create call");
    assert.equal(post.body.transport, "streamable_http");
    assert.equal(post.body.config.authType, "oauth");
    // The next step is not obvious, so the CLI says it.
    assert.match(result.stderr, /heyditto mcp connect Notion/);
  } finally {
    stub.close();
  }
});

test("mcp add --auth headers requires a header and sends it", async () => {
  const stub = await startStub();
  try {
    const missing = await run(stub.base, [
      "mcp", "add", "Internal", "https://tools.internal/mcp",
      "--org", "omni-aura", "--auth", "headers",
    ]);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /--header/);

    const ok = await run(stub.base, [
      "mcp", "add", "Internal", "https://tools.internal/mcp",
      "--org", "omni-aura", "--auth", "headers",
      "--header", "Authorization: Bearer secret-value",
    ]);
    assert.equal(ok.status, 0, ok.stderr);
    const post = stub.calls.filter((c) => c.method === "POST" && c.url.endsWith("/mcp-servers")).pop();
    assert.equal(post.body.config.headers.Authorization, "Bearer secret-value");
    // The value went to the server and must not come back out at the terminal.
    assert.ok(!ok.stdout.includes("secret-value"), ok.stdout);
    assert.ok(!ok.stderr.includes("secret-value"), ok.stderr);
  } finally {
    stub.close();
  }
});

// The CLI does not re-implement the role check. It sends the request and shows
// what the server said, so the two can never disagree.
test("a member's refusal comes from the server, not from the client", async () => {
  const stub = await startStub({ canManage: false });
  try {
    const result = await run(stub.base, [
      "mcp", "add", "Notion", "https://mcp.notion.com/mcp", "--org", "omni-aura",
    ]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /owner or admin role/);
  } finally {
    stub.close();
  }
});

test("approvals says nothing has run, and how to decide", async () => {
  const stub = await startStub();
  try {
    const result = await run(stub.base, ["approvals", "--org", "omni-aura"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Delete repository/);
    assert.match(result.stderr, /None of these has run/);
    // The reading people reach for, and it is wrong.
    assert.match(result.stderr, /does not\n?resume the run/);
  } finally {
    stub.close();
  }
});

// "The server declared it" and "we guessed from the name" are different
// evidence for the same decision.
test("approvals distinguishes a declared classification from an inferred one", async () => {
  const stub = await startStub();
  try {
    const result = await run(stub.base, ["approvals", "--org", "omni-aura"]);
    assert.match(result.stdout, /server-declared/);
    assert.match(result.stdout, /name heuristic/);
  } finally {
    stub.close();
  }
});

test("approvals allow directs the caller to the browser link without calling approve", async () => {
  const stub = await startStub();
  try {
    const result = await run(stub.base, ["approvals", "allow", "ap-1", "--org", "omni-aura"]);
    assert.equal(result.status, 1);
    assert.ok(!stub.calls.some((c) => c.url.endsWith("/approve")), "must not POST /approve");
    assert.match(result.stderr, /signed-in browser session/);
    assert.match(result.stderr, /https:\/\/developer\.heyditto\.ai\/approvals\?id=ap-1/);
    assert.match(result.stderr, /heyditto approvals deny ap-1/);
  } finally {
    stub.close();
  }
});

test("approvals allow --request lists browser links in sequence order without calling approve", async () => {
  const stub = await startStub();
  try {
    const result = await run(stub.base, [
      "approvals", "allow", "--request", "req-1", "--org", "omni-aura",
    ]);
    assert.equal(result.status, 1);
    assert.ok(!stub.calls.some((c) => c.url.endsWith("/approve")), "must not POST /approve");
    const first = result.stderr.indexOf("approvals?id=ap-2");
    const second = result.stderr.indexOf("approvals?id=ap-1");
    assert.ok(first !== -1 && second !== -1 && first < second, result.stderr);
    assert.match(result.stderr, /heyditto approvals deny --request req-1/);
  } finally {
    stub.close();
  }
});

test("approvals allow --output json returns the browser URL and exits non-zero", async () => {
  const stub = await startStub();
  try {
    const result = await run(stub.base, [
      "approvals", "allow", "ap-1", "--org", "omni-aura", "--output", "json",
    ]);
    assert.equal(result.status, 1);
    const body = JSON.parse(result.stdout);
    assert.equal(body.error, "browser_approval_required");
    assert.equal(body.url, "https://developer.heyditto.ai/approvals?id=ap-1");
    assert.deepEqual(body.approvals, [
      { id: "ap-1", url: "https://developer.heyditto.ai/approvals?id=ap-1" },
    ]);
  } finally {
    stub.close();
  }
});

test("approvals allow with no id prints the approvals queue URL", async () => {
  const stub = await startStub();
  try {
    const result = await run(stub.base, ["approvals", "allow", "--org", "omni-aura"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /https:\/\/developer\.heyditto\.ai\/approvals\b/);
  } finally {
    stub.close();
  }
});

test("approvals deny refuses without running the tool", async () => {
  const stub = await startStub();
  try {
    const result = await run(stub.base, ["approvals", "deny", "ap-1", "--org", "omni-aura"]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(stub.calls.some((c) => c.url === "/api/v5/tool-approvals/ap-1/reject"));
    assert.ok(!stub.calls.some((c) => c.url.endsWith("/approve")));
    assert.match(result.stderr, /was not run/);
  } finally {
    stub.close();
  }
});

test("approvals deny --request refuses a whole request, in sequence order", async () => {
  const stub = await startStub();
  try {
    const result = await run(stub.base, [
      "approvals", "deny", "--request", "req-1", "--org", "omni-aura",
    ]);
    assert.equal(result.status, 0, result.stderr);
    const rejected = stub.calls
      .filter((c) => c.url.endsWith("/reject"))
      .map((c) => c.url.split("/")[4]);
    assert.deepEqual(rejected, ["ap-2", "ap-1"]);
  } finally {
    stub.close();
  }
});

test("approvals deny with neither an id nor --request explains what it needs", async () => {
  const stub = await startStub();
  try {
    const result = await run(stub.base, ["approvals", "deny", "--org", "omni-aura"]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--request/);
  } finally {
    stub.close();
  }
});

test("--output json is machine-readable on every new command", async () => {
  const stub = await startStub();
  try {
    for (const args of [
      ["orgs", "--output", "json"],
      ["mcp", "list", "--org", "omni-aura", "--output", "json"],
      ["approvals", "--org", "omni-aura", "--output", "json"],
    ]) {
      const result = await run(stub.base, args);
      assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
      assert.doesNotThrow(() => JSON.parse(result.stdout), `${args.join(" ")} emitted non-JSON`);
    }
  } finally {
    stub.close();
  }
});

// Reading an organization endpoint's queue is wider than deciding it. Saying so
// here beats letting `approvals deny` answer 404 to someone who just read the
// row on screen.
test("approvals tells a read-only viewer they cannot decide", async () => {
  const stub = await startStub({ canDecide: false });
  try {
    const result = await run(stub.base, ["approvals", "--org", "omni-aura"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Delete repository/);
    assert.match(result.stderr, /see these but not decide them/);
    // The commands it cannot run must not be advertised.
    assert.doesNotMatch(result.stderr, /heyditto approvals deny </);
    assert.doesNotMatch(result.stderr, /Approve in your browser/);
  } finally {
    stub.close();
  }
});

test("approvals --output json carries canDecide", async () => {
  const stub = await startStub({ canDecide: false });
  try {
    const result = await run(stub.base, ["approvals", "--org", "omni-aura", "--output", "json"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).canDecide, false);
  } finally {
    stub.close();
  }
});

// Every route these commands call must be one the backend accepts a first-party
// key on.
//
// This is the assertion that was missing when five of six routes answered 401 in
// production: the stub above accepted anything, so the suite proved only that
// the CLI formats a response it would never receive. Enumerating the calls
// against the same rules the middleware applies turns "did we register it" into
// a test rather than a code review.
test("every route the org commands call accepts a first-party CLI key", () => {
  const calls = [
    ["GET", "/api/v5/companies"],
    ["GET", `/api/v5/companies/${OMNI.id}/mcp-servers`],
    ["POST", `/api/v5/companies/${OMNI.id}/mcp-servers`],
    ["PATCH", `/api/v5/companies/${OMNI.id}/mcp-servers/conn-linear`],
    ["DELETE", `/api/v5/companies/${OMNI.id}/mcp-servers/conn-linear`],
    ["POST", `/api/v5/companies/${OMNI.id}/mcp-servers/conn-linear/refresh`],
    ["GET", "/api/v5/mcp-servers"],
    ["POST", "/api/v5/mcp-servers/pers-backroom/refresh"],
    ["GET", "/api/v5/tool-approvals"],
    ["GET", `/api/v5/tool-approvals?company=${OMNI.id}`],
    ["POST", "/api/v5/tool-approvals/approval-1/reject"],
    ["POST", "/api/v2/mcp/servers/conn-linear/oauth/start"],
    ["GET", "/api/v5/inference/endpoints"],
    ["GET", "/api/v5/inference/endpoints/ep-1/tools"],
  ];
  for (const [method, url] of calls) {
    assert.equal(bearerKeyAccepted(method, url), true, `${method} ${url} must accept a CLI key`);
  }
});

// And the grants stay as narrow as the commands need. A stored key must not
// reach an organization's members, invitations or money just because it can
// list the organization.
test("a CLI key does not reach the rest of the organization surface", () => {
  for (const [method, url] of [
    ["POST", "/api/v5/companies"],
    ["POST", `/api/v5/companies/${OMNI.id}/credits/transfer`],
    ["POST", `/api/v5/companies/${OMNI.id}/members`],
    ["DELETE", `/api/v5/companies/${OMNI.id}/members/someone`],
    ["POST", `/api/v5/companies/${OMNI.id}/invites`],
    ["POST", "/api/v5/tool-approvals/approval-1/approve"],
    ["GET", "/api/v5/admin/feature-flags"],
  ]) {
    assert.equal(bearerKeyAccepted(method, url), false, `${method} ${url} must NOT accept a CLI key`);
  }
});


test("org directory and exact role change preserve scope and show the inverse", async () => {
 const stub=await startStub();
 try {
  const members=await run(stub.base,["orgs","members","--org","omni-aura","--output","json"]);
  assert.equal(members.status,0,members.stderr); assert.equal(JSON.parse(members.stdout).members[0].role,"viewer");
  const dry=await run(stub.base,["orgs","set-role","@teammate","member","--org","omni-aura","--expected-role","viewer","--dry-run"]);
  assert.equal(dry.status,0,dry.stderr);assert.equal(stub.calls.filter(c=>c.method==="PATCH").length,0);
  const changed=await run(stub.base,["orgs","set-role","teammate@example.com","member","--org","omni-aura","--expected-role","viewer","--output","json"]);
  assert.equal(changed.status,0,changed.stderr);assert.equal(JSON.parse(changed.stdout).previousRole,"viewer");
  assert.deepEqual(stub.calls.find(c=>c.method==="PATCH"),{method:"PATCH",url:`/api/v5/companies/${OMNI.id}/members/member-one`,body:{role:"member"}});
  const stale=await run(stub.base,["orgs","set-role","member-one","viewer","--org","omni-aura","--expected-role","viewer"]);
  assert.equal(stale.status,1);assert.match(stale.stderr,/expected role viewer, found member/);
 } finally {stub.close();}
});

test("member role changes preserve server denials", async()=>{
 const stub=await startStub({canManage:false});
 try {const r=await run(stub.base,["orgs","set-role","member-one","member","--org","omni-aura"]);assert.equal(r.status,1);assert.match(r.stderr,/403/);assert.match(r.stderr,/owner or admin/);}finally{stub.close();}
});


test("role selection rejects blanks and capped directories before any mutation",async()=>{
 const stub=await startStub({directorySize:2000});
 try {
  for(const member of ["@"," ","member-one"]){const r=await run(stub.base,["orgs","set-role",member,"member","--org","omni-aura"]);assert.equal(r.status,1,r.stdout);}
  assert.equal(stub.calls.filter(c=>c.method==="PATCH").length,0);
  const listed=await run(stub.base,["orgs","members","--org","omni-aura","--output","json"]);
  assert.equal(listed.status,0,listed.stderr);assert.equal(JSON.parse(listed.stdout).possiblyTruncated,true);
 }finally{stub.close();}
});

test("role confirmations respect text and JSON output",async()=>{
 const stub=await startStub();
 try {
  const text=await run(stub.base,["orgs","set-role","member-one","member","--org","omni-aura","--dry-run"]);
  assert.equal(text.status,0,text.stderr);assert.match(text.stdout,/Would change.*viewer -> member/);
  const json=await run(stub.base,["orgs","set-role","member-one","member","--org","omni-aura","--dry-run","--output","json"]);
  assert.equal(json.status,0,json.stderr);assert.equal(JSON.parse(json.stdout).dryRun,true);
  const changed=await run(stub.base,["orgs","set-role","member-one","member","--org","omni-aura"]);
  assert.equal(changed.status,0,changed.stderr);assert.match(changed.stdout,/Changed.*viewer -> member/);
 }finally{stub.close();}
});


test("orgs allowance resolves the exact member and reads only through MCP", async () => {
  const stub = await startStub();
  try {
    const r = await run(stub.base, ["orgs", "allowance", "teammate@example.com", "--org", "omni-aura", "--output", "json"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).limit_tokens, 1000);
    const call = stub.calls.find(c => c.body?.method === "tools/call");
    assert.deepEqual(call.body.params.arguments, { org: OMNI.id, member_uid: "user-0" });
    assert(stub.calls.every(c => c.method === "GET" || c.url === "/mcp"));
    assert(!stub.calls.some(c => c.url.includes("/credits")));
  } finally { stub.close(); }
});

test("orgs allowance defaults to yourself without resolving the directory", async () => {
  const stub = await startStub();
  try {
    const r = await run(stub.base, ["orgs", "allowance", "--org", "omni-aura", "--output", "raw"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).content[0].type, "text");
    assert.deepEqual(stub.calls.find(c => c.body?.method === "tools/call").body.params.arguments, { org: OMNI.id });
    assert(!stub.calls.some(c => c.url.includes("/members")));
  } finally { stub.close(); }
});

test("orgs allowance reports MCP denial with a failing exit code", async () => {
  const stub = await startStub({ allowanceError: true });
  try {
    const r = await run(stub.base, ["orgs", "allowance", "--org", "omni-aura", "--output", "json"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /current role does not permit/);
    assert.equal(r.stdout, "");
  } finally { stub.close(); }
});

test("orgs allowance refuses an unresolved member before calling MCP", async () => {
  const stub = await startStub();
  try {
    const r = await run(stub.base, ["orgs", "allowance", "nobody@example.com", "--org", "omni-aura"]);
    assert.equal(r.status, 1);
    assert(!stub.calls.some(c => c.url === "/mcp"));
  } finally { stub.close(); }
});

test("mcp list auto-selects the only organization when --org is omitted", async () => {
  const stub = await startStub({ companies: [OMNI] });
  try {
    const result = await run(stub.base, ["mcp", "list"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Linear/);
  } finally {
    stub.close();
  }
});

test("mcp list with no organizations points users to heyditto tools", async () => {
  const stub = await startStub({ companies: [] });
  try {
    const result = await run(stub.base, ["mcp", "list"]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /not a member of any organization/);
    assert.match(result.stderr, /heyditto tools/);
  } finally {
    stub.close();
  }
});

test("mcp tools resolves endpoint slugs, display names, and --org instead of sending raw slugs to /tools", async () => {
  const stub = await startStub();
  try {
    const bySlug = await run(stub.base, ["mcp", "tools", "endpoint-1"]);
    assert.equal(bySlug.status, 0, bySlug.stderr);
    assert.match(bySlug.stdout, /googledrive__download_file/);
    assert.ok(
      stub.calls.some((c) => c.url === `/api/v5/inference/endpoints/${ENDPOINTS[0].id}/tools`),
      "expected resolved UUID in /tools request",
    );

    const byName = await run(stub.base, ["mcp", "tools", "Endpoint One", "--all", "--output", "json"]);
    assert.equal(byName.status, 0, byName.stderr);
    assert.equal(JSON.parse(byName.stdout).tools.length, 2);

    const byOrgSlug = await run(stub.base, ["mcp", "tools", "org-ep", "--org", "omni-aura"]);
    assert.equal(byOrgSlug.status, 0, byOrgSlug.stderr);
    assert.ok(
      stub.calls.some((c) => c.url === `/api/v5/inference/endpoints/${ENDPOINTS[1].id}/tools`),
    );

    const unknown = await run(stub.base, ["mcp", "tools", "does-not-exist"]);
    assert.notEqual(unknown.status, 0);
    assert.match(unknown.stderr, /no endpoint named "does-not-exist"/);
    assert.match(unknown.stderr, /endpoint-1/);
    assert.ok(
      !stub.calls.some((c) => c.url.includes("does-not-exist/tools")),
      "must not send unresolved slug to /tools",
    );
  } finally {
    stub.close();
  }
});

test("mcp refresh and tools refresh cover personal and organization servers with human and JSON output", async () => {
  const stub = await startStub();
  try {
    // Personal server via `heyditto mcp refresh`
    const personalHuman = await run(stub.base, ["mcp", "refresh", "sn118_backroom"]);
    assert.equal(personalHuman.status, 0, personalHuman.stderr);
    assert.match(personalHuman.stdout, /Refreshed sn118_backroom \(personal\): 7 tools \(\+2 added, ~1 updated, -1 removed\)/);
    assert.match(personalHuman.stdout, /added: list_new_jobs, score_miner/);
    assert.match(personalHuman.stdout, /updated: get_leaderboard/);
    assert.match(personalHuman.stdout, /removed: deprecated_ping/);

    // Personal server via `heyditto tools refresh --json` (accepts normalized ditto- alias)
    const toolsJson = await run(stub.base, ["tools", "refresh", "ditto-sn118-backroom", "--json"]);
    assert.equal(toolsJson.status, 0, toolsJson.stderr);
    const parsedPersonal = JSON.parse(toolsJson.stdout);
    assert.equal(parsedPersonal.serverId, "pers-backroom");
    assert.equal(parsedPersonal.scope, "personal");
    assert.equal(parsedPersonal.total, 7);
    assert.deepEqual(parsedPersonal.added, ["list_new_jobs", "score_miner"]);

    // Organization server with explicit --org
    const orgJson = await run(stub.base, ["mcp", "refresh", "Linear", "--org", "omni-aura", "--output", "json"]);
    assert.equal(orgJson.status, 0, orgJson.stderr);
    const parsedOrg = JSON.parse(orgJson.stdout);
    assert.equal(parsedOrg.serverId, LINEAR.id);
    assert.equal(parsedOrg.scope, "organization");
    assert.equal(parsedOrg.companyId, OMNI.id);
    assert.deepEqual(parsedOrg.added, ["new_org_tool"]);

    // --all --personal refreshes personal enabled servers
    const allPersonal = await run(stub.base, ["mcp", "refresh", "--all", "--personal", "--json"]);
    assert.equal(allPersonal.status, 0, allPersonal.stderr);
    const parsedBatch = JSON.parse(allPersonal.stdout);
    assert.equal(parsedBatch.refreshedCount, 1);
    assert.equal(parsedBatch.failedCount, 0);
    assert.equal(parsedBatch.servers[0].serverName, "sn118_backroom");

    // Missing server without --all errors clearly
    const missing = await run(stub.base, ["mcp", "refresh"]);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /provide a custom MCP server name/);

    // Unknown server errors with available servers list
    const unknown = await run(stub.base, ["mcp", "refresh", "does-not-exist", "--personal"]);
    assert.notEqual(unknown.status, 0);
    assert.match(unknown.stderr, /no custom MCP server called "does-not-exist"/);
    assert.match(unknown.stderr, /sn118_backroom/);
  } finally {
    stub.close();
  }
});

test("mcp refresh surfaces 409 reconnect-required errors and rejects conflicting scope flags", async () => {
  const stub = await startStub({
    refreshStatusById: {
      "pers-backroom": {
        status: 409,
        body: {
          code: "mcp_oauth_reconnect_required",
          message: "This MCP server needs to be reconnected before its tools can be refreshed.",
        },
      },
    },
  });
  try {
    const conflict = await run(stub.base, ["mcp", "refresh", "sn118_backroom", "--personal", "--org", "omni-aura"]);
    assert.notEqual(conflict.status, 0);
    assert.match(conflict.stderr, /cannot combine --personal and --org/);

    const allWithServer = await run(stub.base, ["mcp", "refresh", "sn118_backroom", "--all"]);
    assert.notEqual(allWithServer.status, 0);
    assert.match(allWithServer.stderr, /cannot combine a server name with --all/);

    const reconnect = await run(stub.base, ["mcp", "refresh", "sn118_backroom", "--personal"]);
    assert.notEqual(reconnect.status, 0);
    assert.match(reconnect.stderr, /reconnected/i);
  } finally {
    stub.close();
  }
});
