import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Command } from "commander";

import {
  MIN_POLL_INTERVAL_MS,
  parseNetuid,
  parsePostArgs,
  registerSubnetDiscordCommands,
  resolveAgentReference,
  resolveSpaceKgId,
} from "../dist/subnet-discord-commands.js";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function addExamples(cmd, ex) {
  return cmd.addHelpText("after", `\nExamples:\n${ex}`);
}

const SAMPLE_AGENTS = [
  { id: "main", name: "Main Agent" },
  { id: "agent-sn118", name: "SN118 Bot" },
  { id: "agent-ops", name: "Ops Helper" },
];

const ORG_SPACE_KG_ID = "app_subnet-f9fe90_rzI0yMsGyKSXZJ4MPYhP9NazTIH2";

const SAMPLE_SPACES = [
  { alias: "main", kgId: "user_memories_u1", kind: "main", isMain: true, canRead: true, canWrite: true },
  { alias: "omniaura/ditto/subnet", kgId: ORG_SPACE_KG_ID, kind: "company", isMain: false, canRead: true, canWrite: true },
  { alias: "omniaura/ops", kgId: "app_ops-111111_owner", kind: "company", isMain: false, canRead: true, canWrite: true },
];

const ORG_SPACE_AGENTS = [
  { id: "main", name: "Main Agent" },
  { id: "1787925927699", name: "subnet" },
];

function makeConnection(overrides = {}) {
  return {
    id: "conn-118",
    netuid: 118,
    status: "active",
    agentId: "agent-sn118",
    subnetName: "HeyDitto",
    channelId: "1400000000000000001",
    channelName: "sn118-heyditto",
    guildId: "799672011265015819",
    mentionRoleName: "SN118 Agent",
    mentionRoleId: "1400000000000000099",
    onlyWhenMentioned: true,
    includeThreads: true,
    debounceMs: 1500,
    instructions: "Be concise and helpful to miners and validators.",
    webhookHealth: {
      total_delivered: 42,
      total_failed: 1,
      consecutive_failures: 0,
      pending_debounced_messages: 0,
      last_status_code: 200,
      last_delivery_at: "2026-12-22T18:00:00Z",
    },
    ...overrides,
  };
}

function makeChallengeResult(overrides = {}) {
  return {
    challengeId: "chg-118-abc",
    netuid: 118,
    remark: "bittensor-discord:118:chg-118-abc",
    expiresAt: "2026-12-22T20:15:00Z",
    ttlSeconds: 900,
    connection: makeConnection({
      status: "pending",
      channelId: "",
      channelName: "",
      guildId: "",
      mentionRoleId: "",
      webhookHealth: undefined,
      challengeId: "chg-118-abc",
      challengeRemark: "bittensor-discord:118:chg-118-abc",
      challengeExpiresAt: "2026-12-22T20:15:00Z",
    }),
    signingCommands: {
      netuid: 118,
      remark: "bittensor-discord:118:chg-118-abc",
      ownerColdkeyBtcli: "btcli tx remark --remark 'bittensor-discord:118:chg-118-abc' -w <wallet_name> --network finney",
      ownerProxyNote: "ProxyType::Owner excludes System.remark — use SubtensorModule.subnet_owner_remark(netuid, remark) via your Owner proxy.",
      ownerProxyBtcli: "btcli tx remark --remark 'bittensor-discord:118:chg-118-abc' -w <proxy_wallet_name> --proxy-for <owner_coldkey_ss58> --network finney",
      ownerProxyPython: 'inner_call = subtensor.substrate.compose_call(call_module="SubtensorModule", call_function="subnet_owner_remark")',
      hardwareLedgerBtcli: "btcli tx remark --remark 'bittensor-discord:118:chg-118-abc' -w <wallet_name> --ledger --network finney",
      hardwareExtensionBtcli: "btcli tx remark --remark 'bittensor-discord:118:chg-118-abc' -w <wallet_name> --signer extension --network finney",
      pythonSdkDirect: 'call = subtensor.substrate.compose_call(call_module="SubtensorModule", call_function="subnet_owner_remark")',
    },
    ...overrides,
  };
}

function makeHarness(handlers = {}, depOverrides = {}) {
  const calls = [];
  let stdout = "";
  let stderr = "";
  let exitCode = 0;
  let currentNow = depOverrides.initialNow ?? Date.parse("2026-12-22T20:00:00Z");
  const sleeps = [];

  const deps = {
    now: () => currentNow,
    sleep: async (ms) => {
      sleeps.push(ms);
      currentNow += ms;
    },
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    readStdin: async () => depOverrides.stdinText ?? "",
    isInteractive: () => depOverrides.interactive ?? false,
    confirmPrompt: async (msg) => {
      if (depOverrides.onConfirm) return depOverrides.onConfirm(msg);
      return true;
    },
    randomUUID: () => depOverrides.uuid ?? "11111111-2222-4333-8444-555555555555",
    setExitCode: (code) => {
      exitCode = code;
    },
    ...depOverrides.rawDeps,
  };

  const withMcp = async (fn) =>
    fn(async (name, args) => {
      calls.push({ name, args });
      const handler = handlers[name];
      if (!handler) {
        return { isError: true, text: `unexpected tool call: ${name}` };
      }
      const res = await handler(args, calls);
      if (res && typeof res === "object" && "isError" in res && "text" in res) {
        return res;
      }
      return { isError: false, text: JSON.stringify(res) };
    });

  const program = new Command().exitOverride();
  registerSubnetDiscordCommands(program, addExamples, withMcp, deps);

  return {
    calls,
    sleeps,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    get exitCode() {
      return exitCode;
    },
    run: (argv) => program.parseAsync(["subnet-discord", ...argv], { from: "user" }),
  };
}

test("parseNetuid and parsePostArgs validate inputs cleanly", () => {
  assert.equal(parseNetuid("0"), 0);
  assert.equal(parseNetuid("118"), 118);
  assert.equal(parseNetuid("65535"), 65535);
  assert.throws(() => parseNetuid("-1"), /integer between 0 and 65535/);
  assert.throws(() => parseNetuid("65536"), /integer between 0 and 65535/);
  assert.throws(() => parseNetuid("sn118"), /integer between 0 and 65535/);

  assert.deepEqual(parsePostArgs(["118", "hello", "world"], {}), { netuid: 118, positionalContent: "hello world" });
  assert.deepEqual(parsePostArgs(["hello", "world"], {}), { positionalContent: "hello world" });
  assert.deepEqual(parsePostArgs(["118"], { stdin: true }), { netuid: 118 });
  assert.deepEqual(parsePostArgs([], { file: "msg.md" }), {});
  assert.throws(() => parsePostArgs([], {}), /provide message content/);
  assert.throws(() => parsePostArgs(["118"], {}), /provide message content/);
  assert.throws(() => parsePostArgs(["118", "hi"], { stdin: true }), /use only one/);
  assert.throws(() => parsePostArgs(["hello"], { file: "msg.md" }), /use only one/);
  assert.throws(() => parsePostArgs([], { stdin: true, file: "msg.md" }), /use only one/);
  assert.throws(() => parsePostArgs(["99999", "hi"], {}), /integer between 0 and 65535/);
});

test("resolveAgentReference handles main, exact id, exact name, case-insensitive name, ambiguity, and unknown", async () => {
  const called = [];
  const makeCall = (agents) => async (name, args) => {
    called.push({ name, args });
    return { isError: false, text: JSON.stringify({ agents }) };
  };

  // "main" short-circuits without calling list_agents
  assert.deepEqual(await resolveAgentReference(makeCall(SAMPLE_AGENTS), "main"), { id: "main", name: "Main Agent" });
  assert.deepEqual(await resolveAgentReference(makeCall(SAMPLE_AGENTS), " MAIN "), { id: "main", name: "Main Agent" });
  assert.equal(called.length, 0);

  // Exact ID match
  assert.deepEqual(await resolveAgentReference(makeCall(SAMPLE_AGENTS), "agent-sn118"), {
    id: "agent-sn118",
    name: "SN118 Bot",
  });

  // Exact name match
  assert.deepEqual(await resolveAgentReference(makeCall(SAMPLE_AGENTS), "SN118 Bot"), {
    id: "agent-sn118",
    name: "SN118 Bot",
  });

  // Case-insensitive name match
  assert.deepEqual(await resolveAgentReference(makeCall(SAMPLE_AGENTS), "sn118 bot"), {
    id: "agent-sn118",
    name: "SN118 Bot",
  });

  // Exact name takes precedence over another case-variant name
  const caseAgents = [
    { id: "a1", name: "Subnet" },
    { id: "a2", name: "subnet" },
  ];
  assert.deepEqual(await resolveAgentReference(makeCall(caseAgents), "Subnet"), { id: "a1", name: "Subnet" });

  // Ambiguous exact name
  const dupExact = [
    { id: "a1", name: "Subnet" },
    { id: "a2", name: "Subnet" },
  ];
  await assert.rejects(
    resolveAgentReference(makeCall(dupExact), "Subnet"),
    /ambiguous agent name "Subnet".*a1.*a2/,
  );

  // Ambiguous case-insensitive name
  await assert.rejects(
    resolveAgentReference(makeCall(caseAgents), "SUBNET"),
    /ambiguous agent name "SUBNET".*a1.*a2/,
  );

  // Unknown agent lists available agents
  await assert.rejects(
    resolveAgentReference(makeCall(SAMPLE_AGENTS), "nonexistent"),
    /no Ditto agent matching "nonexistent".*SN118 Bot \(agent-sn118\)/,
  );

  // Empty agent string
  await assert.rejects(resolveAgentReference(makeCall(SAMPLE_AGENTS), "   "), /--agent must not be empty/);

  // Explicit space is forwarded to list_agents and surfaced in not-found errors
  const spaceCalls = [];
  const spaceCall = async (name, args) => {
    spaceCalls.push({ name, args });
    return { isError: false, text: JSON.stringify({ agents: ORG_SPACE_AGENTS }) };
  };
  assert.deepEqual(await resolveAgentReference(spaceCall, "subnet", "omniaura/ditto/subnet"), {
    id: "1787925927699",
    name: "subnet",
  });
  assert.deepEqual(spaceCalls, [{ name: "list_agents", args: { space: "omniaura/ditto/subnet" } }]);
  await assert.rejects(
    resolveAgentReference(spaceCall, "missing", "omniaura/ditto/subnet"),
    /in space "omniaura\/ditto\/subnet"/,
  );
});

test("resolveSpaceKgId handles main, --space alias, --kg raw id, ambiguity, and validation", async () => {
  const calls = [];
  const makeCall = (spaces) => async (name, args) => {
    calls.push({ name, args });
    return { isError: false, text: JSON.stringify({ spaces }) };
  };

  // Neither flag returns undefined without MCP calls
  assert.equal(await resolveSpaceKgId(makeCall(SAMPLE_SPACES), {}), undefined);
  assert.equal(calls.length, 0);

  // "main" maps to "" without calling list_spaces
  assert.deepEqual(await resolveSpaceKgId(makeCall(SAMPLE_SPACES), { space: "main" }), { kgId: "", alias: "main" });
  assert.deepEqual(await resolveSpaceKgId(makeCall(SAMPLE_SPACES), { space: " MAIN " }), { kgId: "", alias: "main" });
  assert.deepEqual(await resolveSpaceKgId(makeCall(SAMPLE_SPACES), { kg: "main" }), { kgId: "", alias: "main" });
  assert.equal(calls.length, 0);

  // --kg passes raw kgId directly without calling list_spaces
  assert.deepEqual(await resolveSpaceKgId(makeCall(SAMPLE_SPACES), { kg: ORG_SPACE_KG_ID }), {
    kgId: ORG_SPACE_KG_ID,
    agentSpace: ORG_SPACE_KG_ID,
  });
  assert.equal(calls.length, 0);

  // --space resolves alias via list_spaces
  assert.deepEqual(await resolveSpaceKgId(makeCall(SAMPLE_SPACES), { space: "omniaura/ditto/subnet" }), {
    kgId: ORG_SPACE_KG_ID,
    agentSpace: "omniaura/ditto/subnet",
    alias: "omniaura/ditto/subnet",
  });
  assert.deepEqual(calls, [{ name: "list_spaces", args: {} }]);

  // Case-insensitive alias match and matching by raw kgId in --space
  assert.deepEqual(await resolveSpaceKgId(makeCall(SAMPLE_SPACES), { space: "Omniaura/Ditto/Subnet" }), {
    kgId: ORG_SPACE_KG_ID,
    agentSpace: "omniaura/ditto/subnet",
    alias: "omniaura/ditto/subnet",
  });
  assert.deepEqual(await resolveSpaceKgId(makeCall(SAMPLE_SPACES), { space: ORG_SPACE_KG_ID }), {
    kgId: ORG_SPACE_KG_ID,
    agentSpace: "omniaura/ditto/subnet",
    alias: "omniaura/ditto/subnet",
  });

  // Conflicting or empty flags rejected
  await assert.rejects(
    resolveSpaceKgId(makeCall(SAMPLE_SPACES), { space: "omniaura/ditto/subnet", kg: ORG_SPACE_KG_ID }),
    /use either --space or --kg, not both/,
  );
  await assert.rejects(resolveSpaceKgId(makeCall(SAMPLE_SPACES), { space: "   " }), /--space must not be empty/);
  await assert.rejects(resolveSpaceKgId(makeCall(SAMPLE_SPACES), { kg: "   " }), /--kg must not be empty/);

  // Unknown space lists available spaces
  await assert.rejects(
    resolveSpaceKgId(makeCall(SAMPLE_SPACES), { space: "acme/missing" }),
    /no Space matching "acme\/missing".*omniaura\/ditto\/subnet/,
  );

  // Missing kgId on matched non-main space fails cleanly
  await assert.rejects(
    resolveSpaceKgId(makeCall([{ alias: "broken/space" }]), { space: "broken/space" }),
    /did not return a kgId/,
  );
});

test("connect starts challenge, resolves --agent by name, reads --instructions-file, and renders text & json", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "heyditto-sd-inst-"));
  const promptFile = path.join(dir, "instructions.md");
  await writeFile(promptFile, "Answer validator questions concisely.\n");
  try {
    const h = makeHarness({
      list_agents: () => ({ agents: SAMPLE_AGENTS }),
      subnet_discord_connect: (args) => makeChallengeResult({ netuid: args.netuid }),
    });

    await h.run([
      "connect",
      "118",
      "--agent",
      "sn118 bot",
      "--mention-role",
      "SN118 Agent",
      "--only-when-mentioned",
      "--no-include-threads",
      "--debounce-ms",
      "2500",
      "--instructions-file",
      promptFile,
    ]);

    assert.equal(h.calls.length, 2);
    assert.equal(h.calls[0].name, "list_agents");
    assert.deepEqual(h.calls[1], {
      name: "subnet_discord_connect",
      args: {
        netuid: 118,
        agent_id: "agent-sn118",
        mention_role_name: "SN118 Agent",
        only_when_mentioned: true,
        include_threads: false,
        debounce_ms: 2500,
        instructions: "Answer validator questions concisely.",
      },
    });
    assert.match(h.stdout, /SN118/);
    assert.match(h.stdout, /SN118 Bot \(agent-sn118\)/);
    assert.match(h.stdout, /bittensor-discord:118:chg-118-abc/);
    assert.match(h.stdout, /15m 0s remaining/);
    assert.match(h.stdout, /SubtensorModule\.subnet_owner_remark/);
    assert.match(h.stdout, /ProxyType::Owner/);
    assert.match(h.stdout, /heyditto subnet-discord confirm 118/);

    // JSON output + --all-messages + omitted include-threads stays undefined
    const hJson = makeHarness({
      subnet_discord_connect: () => makeChallengeResult(),
    });
    await hJson.run(["connect", "118", "--agent", "main", "--all-messages", "--output", "json"]);
    assert.equal(hJson.calls.length, 1);
    assert.deepEqual(hJson.calls[0].args, {
      netuid: 118,
      agent_id: "main",
      only_when_mentioned: false,
    });
    const parsed = JSON.parse(hJson.stdout);
    assert.equal(parsed.challengeId, "chg-118-abc");

    // Conflicting flags rejected before MCP call
    const hConflict = makeHarness({});
    await assert.rejects(
      hConflict.run(["connect", "118", "--only-when-mentioned", "--all-messages"]),
      /either --only-when-mentioned or --all-messages/,
    );
    await assert.rejects(
      hConflict.run(["connect", "118", "--instructions", "hi", "--instructions-file", promptFile]),
      /either --instructions or --instructions-file/,
    );
    assert.equal(hConflict.calls.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("connect --wait polls every 4s until confirmed (text and json modes)", async () => {
  let confirmAttempts = 0;
  const h = makeHarness({
    list_agents: () => ({ agents: SAMPLE_AGENTS }),
    subnet_discord_connect: () => makeChallengeResult(),
    subnet_discord_confirm: () => {
      confirmAttempts++;
      if (confirmAttempts < 2) {
        return {
          status: "pending",
          connection: makeConnection({ status: "pending", challengeExpiresAt: "2026-12-22T20:15:00Z" }),
        };
      }
      return {
        status: "confirmed",
        connection: makeConnection(),
        webhookSynced: true,
        webhookTest: { ok: true, status_code: 200, latency_ms: 85, event_id: "evt-test-1" },
      };
    },
  });

  await h.run(["connect", "118", "--agent", "SN118 Bot", "--wait", "--timeout", "60"]);
  assert.equal(confirmAttempts, 2);
  assert.deepEqual(h.sleeps, [MIN_POLL_INTERVAL_MS, MIN_POLL_INTERVAL_MS]);
  assert.match(h.stdout, /bittensor-discord:118:chg-118-abc/);
  assert.match(h.stdout, /Confirmed Bittensor Subnet Discord connection for SN118/);
  assert.match(h.stdout, /#sn118-heyditto/);
  assert.match(h.stdout, /@SN118 Agent/);
  assert.match(h.stdout, /ok · HTTP 200 · 85ms/);
  assert.match(h.stderr, /Polling gateway every 4s/);

  // JSON mode keeps stdout strictly valid JSON and prints remark hint to stderr
  let jsonAttempts = 0;
  const hJson = makeHarness({
    subnet_discord_connect: () => makeChallengeResult(),
    subnet_discord_confirm: () => {
      jsonAttempts++;
      return {
        status: "confirmed",
        connection: makeConnection(),
        webhookSynced: true,
        webhookTest: { ok: true, status_code: 200, latency_ms: 42 },
      };
    },
  });
  await hJson.run(["connect", "118", "--wait", "--output", "json"]);
  assert.equal(jsonAttempts, 1);
  assert.match(hJson.stderr, /bittensor-discord:118:chg-118-abc/);
  const parsed = JSON.parse(hJson.stdout);
  assert.equal(parsed.challenge.challengeId, "chg-118-abc");
  assert.equal(parsed.confirmation.status, "confirmed");
});

test("confirm handles single check, --wait with rate-limit backoff, timeout, and expired challenge", async () => {
  // Single check returning pending does not sleep
  const hSingle = makeHarness({
    list_agents: () => ({ agents: SAMPLE_AGENTS }),
    subnet_discord_confirm: () => ({
      status: "pending",
      connection: makeConnection({ status: "pending", challengeExpiresAt: "2026-12-22T20:15:00Z" }),
    }),
  });
  await hSingle.run(["confirm", "118", "--no-wait"]);
  assert.equal(hSingle.sleeps.length, 0);
  assert.match(hSingle.stdout, /confirmation still pending/i);
  assert.match(hSingle.stdout, /confirm 118 --wait/);

  // --wait with 429 rate-limit backoff (retry after 6 seconds) then confirmed
  let step = 0;
  const hBackoff = makeHarness({
    list_agents: () => ({ agents: SAMPLE_AGENTS }),
    subnet_discord_confirm: () => {
      step++;
      if (step === 1) {
        return {
          status: "pending",
          connection: makeConnection({ status: "pending", challengeExpiresAt: "2026-12-22T20:15:00Z" }),
        };
      }
      if (step === 2) {
        return {
          isError: true,
          text: "the Bittensor Discord Gateway rate-limited this request; retry after 6 seconds",
        };
      }
      return {
        status: "confirmed",
        connection: makeConnection(),
        webhookSynced: true,
        webhookTest: { ok: true, status_code: 200, latency_ms: 51 },
      };
    },
  });
  await hBackoff.run(["confirm", "--connection", "conn-118", "--wait", "--timeout", "120"]);
  assert.equal(step, 3);
  assert.deepEqual(hBackoff.sleeps, [4000, 6000, 4000]);
  assert.match(hBackoff.stderr, /backing off 6s/);
  assert.match(hBackoff.stdout, /Confirmed Bittensor Subnet Discord connection/);

  // Timeout failure
  const hTimeout = makeHarness({
    subnet_discord_confirm: () => ({
      status: "pending",
      connection: makeConnection({ status: "pending", challengeExpiresAt: "2026-12-22T20:30:00Z" }),
    }),
  });
  await assert.rejects(
    hTimeout.run(["confirm", "118", "--wait", "--timeout", "5"]),
    /timed out after 5s waiting for Finney confirmation/,
  );

  // Fatal expired error stops immediately
  const hExpired = makeHarness({
    subnet_discord_confirm: () => ({
      isError: true,
      text: "the verification challenge expired (15-minute TTL); start a new challenge with subnet_discord_connect",
    }),
  });
  await assert.rejects(
    hExpired.run(["confirm", "118", "--wait"]),
    /verification challenge expired/,
  );
  assert.equal(hExpired.sleeps.length, 0);
});

test("status renders multiple connections with resolved agent names, routing, and webhook health", async () => {
  const h = makeHarness({
    list_agents: () => ({ agents: SAMPLE_AGENTS }),
    subnet_discord_status: () => ({
      connections: [
        makeConnection(),
        makeConnection({
          id: "conn-64",
          netuid: 64,
          subnetName: "Chutes",
          agentId: "main",
          onlyWhenMentioned: false,
          includeThreads: false,
          debounceMs: 500,
          webhookHealth: {
            total_delivered: 10,
            total_failed: 3,
            consecutive_failures: 2,
            pending_debounced_messages: 1,
            last_status_code: 502,
            last_error: "upstream timeout",
          },
        }),
      ],
    }),
  });

  await h.run(["status"]);
  assert.match(h.stdout, /SN118 — HeyDitto \[active\]/);
  assert.match(h.stdout, /Ditto Agent:\s+SN118 Bot \(agent-sn118\)/);
  assert.match(h.stdout, /#sn118-heyditto \(1400000000000000001\)/);
  assert.match(h.stdout, /@SN118 Agent \(1400000000000000099\)/);
  assert.match(h.stdout, /only_when_mentioned=yes, include_threads=yes, debounce_ms=1500ms/);
  assert.match(h.stdout, /delivered=42, failed=1, consecutive_failures=0, pending=0/);
  assert.match(h.stdout, /SN64 — Chutes \[active\]/);
  assert.match(h.stdout, /Main Agent \(main\)/);
  assert.match(h.stdout, /degraded \(2 consecutive failures\)/);
  assert.match(h.stdout, /upstream timeout/);

  // Single connection JSON
  const hJson = makeHarness({
    subnet_discord_status: (args) => {
      assert.deepEqual(args, { netuid: 118 });
      return { connection: makeConnection() };
    },
  });
  await hJson.run(["status", "118", "--output", "json"]);
  assert.equal(JSON.parse(hJson.stdout).connection.netuid, 118);

  // Empty connections list
  const hEmpty = makeHarness({
    list_agents: () => ({ agents: [] }),
    subnet_discord_status: () => ({ connections: [] }),
  });
  await hEmpty.run(["status"]);
  assert.match(hEmpty.stdout, /No Bittensor Subnet Discord connections configured/);
});

test("configure and bind alias resolve agent, update webhook settings, and require at least one flag", async () => {
  const h = makeHarness({
    list_agents: () => ({ agents: SAMPLE_AGENTS }),
    subnet_discord_configure_webhook: (args) => ({
      connection: makeConnection({
        agentId: args.agent_id ?? "agent-sn118",
        onlyWhenMentioned: args.only_when_mentioned ?? true,
        debounceMs: args.debounce_ms ?? 1500,
      }),
    }),
  });

  await h.run(["bind", "118", "--agent", "ops helper", "--all-messages", "--include-threads", "--debounce-ms", "1200"]);
  assert.deepEqual(h.calls[1], {
    name: "subnet_discord_configure_webhook",
    args: {
      netuid: 118,
      agent_id: "agent-ops",
      only_when_mentioned: false,
      include_threads: true,
      debounce_ms: 1200,
    },
  });
  assert.match(h.stdout, /Updated Bittensor Subnet Discord configuration/);
  assert.match(h.stdout, /Ops Helper \(agent-ops\)/);

  // No settings fails cleanly
  const hNone = makeHarness({});
  await assert.rejects(hNone.run(["configure", "118"]), /provide at least one setting to update/);
  assert.equal(hNone.calls.length, 0);
});

test("connect, bind, and status support --space / --kg for company Spaces and display bound Space", async () => {
  // 1. connect with --space resolves Space kgId and resolves --agent inside that Space
  const hConnect = makeHarness({
    list_spaces: () => ({ spaces: SAMPLE_SPACES }),
    list_agents: (args) => ({ agents: args.space === "omniaura/ditto/subnet" ? ORG_SPACE_AGENTS : SAMPLE_AGENTS }),
    subnet_discord_connect: (args) =>
      makeChallengeResult({
        netuid: args.netuid,
        connection: makeConnection({
          status: "pending",
          agentId: args.agent_id,
          kgId: args.kg_id,
          channelId: "",
          channelName: "",
          guildId: "",
          mentionRoleId: "",
          webhookHealth: undefined,
        }),
      }),
  });
  await hConnect.run(["connect", "118", "--space", "omniaura/ditto/subnet", "--agent", "subnet"]);
  assert.deepEqual(hConnect.calls, [
    { name: "list_spaces", args: {} },
    { name: "list_agents", args: { space: "omniaura/ditto/subnet" } },
    {
      name: "subnet_discord_connect",
      args: { netuid: 118, agent_id: "1787925927699", kg_id: ORG_SPACE_KG_ID },
    },
  ]);
  assert.match(hConnect.stdout, /Ditto Agent:\s+subnet \(1787925927699\)/);
  assert.match(hConnect.stdout, new RegExp(`Space:\\s+omniaura/ditto/subnet \\(${ORG_SPACE_KG_ID}\\)`));

  // 2. connect with raw --kg skips list_spaces and passes kgId to list_agents
  const hKg = makeHarness({
    list_agents: (args) => ({ agents: args.space === ORG_SPACE_KG_ID ? ORG_SPACE_AGENTS : [] }),
    subnet_discord_connect: (args) => makeChallengeResult({ netuid: args.netuid }),
  });
  await hKg.run(["connect", "118", "--kg", ORG_SPACE_KG_ID, "--agent", "subnet", "--output", "json"]);
  assert.deepEqual(hKg.calls, [
    { name: "list_agents", args: { space: ORG_SPACE_KG_ID } },
    {
      name: "subnet_discord_connect",
      args: { netuid: 118, agent_id: "1787925927699", kg_id: ORG_SPACE_KG_ID },
    },
  ]);

  // 3. bind with --space alone is accepted as a valid update and sends kg_id
  const hBindSpaceOnly = makeHarness({
    list_spaces: () => ({ spaces: SAMPLE_SPACES }),
    list_agents: (args) => ({ agents: args.space ? ORG_SPACE_AGENTS : SAMPLE_AGENTS }),
    subnet_discord_configure_webhook: (args) => ({
      connection: makeConnection({ agentId: "1787925927699", kgId: args.kg_id }),
    }),
  });
  await hBindSpaceOnly.run(["bind", "118", "--space", "omniaura/ditto/subnet"]);
  assert.deepEqual(hBindSpaceOnly.calls.slice(0, 2), [
    { name: "list_spaces", args: {} },
    { name: "subnet_discord_configure_webhook", args: { netuid: 118, kg_id: ORG_SPACE_KG_ID } },
  ]);
  assert.match(hBindSpaceOnly.stdout, new RegExp(`Space:\\s+omniaura/ditto/subnet \\(${ORG_SPACE_KG_ID}\\)`));
  assert.match(hBindSpaceOnly.stdout, /Ditto Agent:\s+subnet \(1787925927699\)/);

  // 4. bind with --space main resets kg_id to ""
  const hBindMain = makeHarness({
    subnet_discord_configure_webhook: (args) => ({
      connection: makeConnection({ agentId: "main", kgId: args.kg_id }),
    }),
  });
  await hBindMain.run(["bind", "118", "--space", "main", "--output", "json"]);
  assert.deepEqual(hBindMain.calls, [
    { name: "subnet_discord_configure_webhook", args: { netuid: 118, kg_id: "" } },
  ]);

  // 5. bind with both --space and --kg fails before MCP call
  const hConflict = makeHarness({});
  await assert.rejects(
    hConflict.run(["bind", "118", "--space", "omniaura/ditto/subnet", "--kg", ORG_SPACE_KG_ID]),
    /use either --space or --kg, not both/,
  );
  assert.equal(hConflict.calls.length, 0);

  // 6. status displays Space with alias when kgId is set and resolves company-space agent name
  const hStatus = makeHarness({
    list_spaces: () => ({ spaces: SAMPLE_SPACES }),
    list_agents: (args) => ({ agents: args.space ? ORG_SPACE_AGENTS : SAMPLE_AGENTS }),
    subnet_discord_status: () => ({
      connections: [
        makeConnection({ agentId: "1787925927699", kgId: ORG_SPACE_KG_ID }),
        makeConnection({ id: "conn-64", netuid: 64, subnetName: "Chutes", agentId: "main" }),
      ],
    }),
  });
  await hStatus.run(["status"]);
  assert.match(hStatus.stdout, /Ditto Agent:\s+subnet \(1787925927699\)/);
  assert.match(hStatus.stdout, new RegExp(`Space:\\s+omniaura/ditto/subnet \\(${ORG_SPACE_KG_ID}\\)`));
  // Personal connection without kgId does not emit a Space line
  const [, secondBlock] = hStatus.stdout.split("\n\n");
  assert.doesNotMatch(secondBlock, /Space:/);

  // 7. status falls back to raw kgId when list_spaces does not include it
  const hStatusRawKg = makeHarness({
    list_spaces: () => ({ spaces: [] }),
    list_agents: () => ({ agents: [] }),
    subnet_discord_status: () => ({
      connection: makeConnection({ agentId: "1787925927699", kgId: "app_unknown_kg" }),
    }),
  });
  await hStatusRawKg.run(["status", "118"]);
  assert.match(hStatusRawKg.stdout, /Space:\s+app_unknown_kg\n/);
});

test("channels and read format text & json and sanitize terminal control sequences", async () => {
  const hChannels = makeHarness({
    subnet_discord_list_channels: (args) => {
      assert.deepEqual(args, { netuid: 118 });
      return {
        count: 2,
        channels: [
          { id: "1001", name: "owners", topic: "Subnet owners\x1b[31m chat" },
          { id: "1002", name: "sn118-heyditto", netuid: 118, topic: "Official SN118" },
        ],
      };
    },
  });
  await hChannels.run(["channels", "118"]);
  assert.match(hChannels.stdout, /1001\s+#owners/);
  assert.match(hChannels.stdout, /SN118/);
  assert.doesNotMatch(hChannels.stdout, /\x1b/);

  const hRead = makeHarness({
    subnet_discord_read: (args) => {
      assert.deepEqual(args, {
        channel_id: "1001",
        thread_id: "2002",
        limit: 10,
        before: "3000",
        after: "2900",
        include_threads: true,
      });
      return {
        channelId: "1001",
        messages: [
          {
            id: "m1",
            timestamp: "2026-12-22T18:01:00Z",
            content: "Hello \u202eSN118!",
            reply_to: "m0",
            mentioned_subnet: true,
            author: { id: "u1", username: "validator1", display_name: "Validator One", bot: false },
            attachments: [{ filename: "metrics.png" }],
          },
        ],
        threads: [{ id: "t1", name: "Upgrade Q&A", message_count: 5 }],
      };
    },
  });
  await hRead.run([
    "read",
    "--channel",
    "1001",
    "--thread",
    "2002",
    "--limit",
    "10",
    "--before",
    "3000",
    "--after",
    "2900",
    "--include-threads",
  ]);
  assert.match(hRead.stdout, /Validator One \(@validator1\)/);
  assert.match(hRead.stdout, /reply:m0/);
  assert.match(hRead.stdout, /@mentioned/);
  assert.match(hRead.stdout, /Attachments: metrics\.png/);
  assert.match(hRead.stdout, /Active Threads \(1\)/);
  assert.match(hRead.stdout, /Upgrade Q&A/);
  assert.doesNotMatch(hRead.stdout, /\u202e/);
});

test("post auto-generates idempotency key, supports --stdin and --file, reports guardrails, and prints key on error", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "heyditto-sd-post-"));
  const postFile = path.join(dir, "announcement.md");
  await writeFile(postFile, "Release v2.4 from file.");
  try {
    // Auto-generated UUID idempotency key + guardrail report
    const h = makeHarness(
      {
        subnet_discord_post: (args) => {
          assert.equal(args.netuid, 118);
          assert.equal(args.content, "Hello miners!");
          assert.equal(args.reply_to, "m99");
          assert.equal(args.thread_id, "t55");
          assert.equal(args.idempotency_key, "cli-11111111-2222-4333-8444-555555555555");
          return {
            netuid: 118,
            messageIds: ["m100", "m101"],
            chunksPosted: 2,
            sanitizeNotes: { NeutralizedEveryoneHere: 1, NeutralizedRoleMentions: 0, TrimmedUserMentions: 0 },
          };
        },
      },
      { uuid: "11111111-2222-4333-8444-555555555555" },
    );
    await h.run(["post", "118", "Hello", "miners!", "--reply-to", "m99", "--thread", "t55"]);
    assert.match(h.stdout, /Posted to SN118 \(2 chunk\(s\)\)/);
    assert.match(h.stdout, /m100, m101/);
    assert.match(h.stdout, /Idempotency Key: cli-11111111-2222-4333-8444-555555555555/);
    assert.match(h.stdout, /neutralized 1 @everyone\/@here/);

    // --stdin with JSON output includes idempotencyKey
    const hStdin = makeHarness(
      {
        subnet_discord_post: (args) => {
          assert.equal(args.netuid, undefined);
          assert.equal(args.content, "Piped update\nline 2");
          return { netuid: 118, messageIds: ["m102"], chunksPosted: 1 };
        },
      },
      { stdinText: "Piped update\nline 2", uuid: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" },
    );
    await hStdin.run(["post", "--stdin", "--output", "json"]);
    const parsed = JSON.parse(hStdin.stdout);
    assert.equal(parsed.idempotencyKey, "cli-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    assert.deepEqual(parsed.messageIds, ["m102"]);

    // --file with explicit --idempotency-key
    const hFile = makeHarness({
      subnet_discord_post: (args) => {
        assert.equal(args.netuid, 118);
        assert.equal(args.content, "Release v2.4 from file.");
        assert.equal(args.idempotency_key, "custom-key-1");
        return { netuid: 118, messageIds: ["m103"], chunksPosted: 1 };
      },
    });
    await hFile.run(["post", "118", "--file", postFile, "--idempotency-key", "custom-key-1"]);
    assert.match(hFile.stdout, /custom-key-1/);

    // Error surfaces the generated idempotency key for safe retries
    const hFail = makeHarness(
      {
        subnet_discord_post: () => ({ isError: true, text: "gateway temporarily unavailable" }),
      },
      { uuid: "99999999-8888-4777-8666-555555555555" },
    );
    await assert.rejects(
      hFail.run(["post", "118", "Retryable post"]),
      /gateway temporarily unavailable[\s\S]*--idempotency-key cli-99999999-8888-4777-8666-555555555555/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("thread validates auto-archive and creates thread", async () => {
  const h = makeHarness({
    subnet_discord_create_thread: (args) => {
      assert.deepEqual(args, {
        netuid: 118,
        name: "Upgrade Q&A",
        message_id: "m500",
        auto_archive_duration: 1440,
      });
      return { id: "th-1", name: "Upgrade Q&A", parent_id: "1400000000000000001", auto_archive_duration: 1440 };
    },
  });
  await h.run(["thread", "118", "Upgrade Q&A", "--message-id", "m500", "--auto-archive", "1440"]);
  assert.match(h.stdout, /Created Discord thread in SN118/);
  assert.match(h.stdout, /th-1/);

  const hBad = makeHarness({});
  await assert.rejects(
    hBad.run(["thread", "118", "Bad Archive", "--auto-archive", "999"]),
    /--auto-archive must be one of: 60, 1440, 4320, 10080/,
  );
  assert.equal(hBad.calls.length, 0);
});

test("disconnect prompts when interactive without --yes, skips when --yes or non-interactive, and respects --keep-mention-role", async () => {
  // Interactive abort
  let prompted = "";
  const hAbort = makeHarness(
    {},
    {
      interactive: true,
      onConfirm: (msg) => {
        prompted = msg;
        return false;
      },
    },
  );
  await assert.rejects(hAbort.run(["disconnect", "118"]), /disconnect aborted/);
  assert.match(prompted, /SN118/);
  assert.equal(hAbort.calls.length, 0);

  // Interactive accept with --keep-mention-role
  const hYes = makeHarness(
    {
      subnet_discord_disconnect: (args) => {
        assert.deepEqual(args, { netuid: 118, delete_mention_role: false });
        return { disconnected: true, webhookDeleted: true, tokenRevoked: true };
      },
    },
    { interactive: true, onConfirm: () => true },
  );
  await hYes.run(["disconnect", "118", "--keep-mention-role"]);
  assert.match(hYes.stdout, /Disconnected Bittensor Subnet Discord \(SN118\)/);
  assert.equal(hYes.exitCode, 0);

  // Non-interactive proceeds without prompting and deletes mention role by default
  const hNonInteractive = makeHarness(
    {
      subnet_discord_disconnect: (args) => {
        assert.deepEqual(args, { connection_id: "conn-118", delete_mention_role: true });
        return { disconnected: false, webhookDeleted: true, tokenRevoked: false, warning: "revoke failed" };
      },
    },
    { interactive: false },
  );
  await hNonInteractive.run(["disconnect", "--connection", "conn-118", "--output", "json"]);
  assert.equal(JSON.parse(hNonInteractive.stdout).disconnected, false);
  assert.equal(hNonInteractive.exitCode, 1);
});

function runCli(base, args, { stdin } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: {
        ...process.env,
        DITTO_API_BASE: base,
        DITTO_API_KEY: "ditto_mcp_test_key",
        DITTO_CLI_AUTO_UPDATE: "0",
      },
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

test("heyditto subnet-discord works end-to-end over StreamableHTTP /mcp and exposes help", async () => {
  const mcpCalls = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = (status, payload) => {
        res.statusCode = status;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(payload));
      };
      if (req.url?.startsWith("/mcp")) {
        if (req.method !== "POST") return res.writeHead(405).end();
        const msg = JSON.parse(body);
        if (msg.method === "initialize") {
          return json(200, {
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: msg.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "stub-ditto-mcp", version: "1.0.0" },
            },
          });
        }
        if (msg.method === "tools/call") {
          mcpCalls.push(structuredClone(msg.params));
          const { name, arguments: args } = msg.params;
          let payload;
          if (name === "list_spaces") payload = { spaces: SAMPLE_SPACES };
          else if (name === "list_agents") payload = { agents: args.space ? ORG_SPACE_AGENTS : SAMPLE_AGENTS };
          else if (name === "subnet_discord_status") payload = { connections: [makeConnection()] };
          else if (name === "subnet_discord_configure_webhook") payload = { connection: makeConnection({ agentId: args.agent_id ?? "agent-sn118", kgId: args.kg_id }) };
          else if (name === "subnet_discord_post") payload = { netuid: args.netuid ?? 118, messageIds: ["m-e2e"], chunksPosted: 1 };
          else payload = { error: `unexpected tool ${name}` };

          const result = payload.error
            ? { isError: true, content: [{ type: "text", text: payload.error }] }
            : { content: [{ type: "text", text: JSON.stringify(payload) }] };
          return json(200, { jsonrpc: "2.0", id: msg.id, result });
        }
        return res.writeHead(202).end();
      }
      return json(404, {});
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const help = await runCli(base, ["subnet-discord", "--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /subnet_discord_connect/);
    assert.match(help.stdout, /configure\|bind/);

    const status = await runCli(base, ["subnet-discord", "status"]);
    assert.equal(status.code, 0, status.stderr);
    assert.match(status.stdout, /SN118 — HeyDitto \[active\]/);
    assert.match(status.stdout, /SN118 Bot \(agent-sn118\)/);

    const bind = await runCli(base, ["subnet-discord", "bind", "118", "--agent", "Ops Helper", "--output", "json"]);
    assert.equal(bind.code, 0, bind.stderr);
    assert.equal(JSON.parse(bind.stdout).connection.agentId, "agent-ops");

    const bindSpace = await runCli(base, [
      "subnet-discord",
      "bind",
      "118",
      "--space",
      "omniaura/ditto/subnet",
      "--agent",
      "subnet",
      "--output",
      "json",
    ]);
    assert.equal(bindSpace.code, 0, bindSpace.stderr);
    const bindSpaceJson = JSON.parse(bindSpace.stdout);
    assert.equal(bindSpaceJson.connection.agentId, "1787925927699");
    assert.equal(bindSpaceJson.connection.kgId, ORG_SPACE_KG_ID);

    const posted = await runCli(base, ["subnet-discord", "post", "118", "--stdin"], { stdin: "Hello from e2e test!" });
    assert.equal(posted.code, 0, posted.stderr);
    assert.match(posted.stdout, /Posted to SN118 \(1 chunk\(s\)\)/);
    assert.match(posted.stdout, /Idempotency Key: cli-/);

    const postCall = mcpCalls.find((c) => c.name === "subnet_discord_post");
    assert.ok(postCall);
    assert.equal(postCall.arguments.content, "Hello from e2e test!");
    assert.match(postCall.arguments.idempotency_key, /^cli-[0-9a-f-]{36}$/);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
