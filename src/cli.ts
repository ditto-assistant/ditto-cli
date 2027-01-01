#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { detectAgent, MEMORY_KINDS, memoryLabelArgs, memoryLabelFilterArgs } from "./memory-labels.js";
import { createInterface } from "node:readline/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Command, Option } from "commander";
import {
  type ApiKeySource,
  agentSignupURL,
  apiBaseURL,
  authFilePath,
  clientHeaders,
  mcpServerURL,
  newKeyURL,
  packageName,
  packageVersion,
  resolveApiKey,
} from "./config.js";
import { describePlanLimit, failedRunAdvice } from "./plan-limit.js";
import { clearStoredKey, readStoredAuth, saveLogin, writeStoredAuth } from "./store.js";
import {
  printAgents,
  printAgentThreads,
  printAgentThread,
  type AgentThreadResult,
  printAgentMessage,
  agentStatusChange,
  printAgentStatusChanges,
  cmdAgentMove,
  type AgentStatusChange,
  type AgentMessageResult,
  type AgentMoveOptions,
  cmdSessions,
  cmdSessionsRm,
  registerEndpointCommands,
  registerHarnessCommands,
  registerSessionCommands,
} from "./commands.js";
import { type ActiveSession, markSessionUsed, resolveActiveSession, sessionHeaders } from "./mcp-session.js";
import { NO_KEY_MESSAGE, formatCLIPermissionHelp, parseCLIPermissions } from "./api.js";
import { openInBrowser } from "./browser.js";
import { runConsent } from "./consent.js";
import { registerTodos } from "./todo-commands.js";
import { registerOrgCommands } from "./org-commands.js";
import { registerGarden } from "./garden.js";
import { registerMergeCommands } from "./merge-commands.js";
import { registerReviewCommands } from "./review-commands.js";
import { registerCodeCommands } from "./code-commands.js";
import { registerComputerCommands } from "./computer-commands.js";
import { registerVMCommands } from "./vm-commands.js";
import { registerTeleportCommands } from "./teleport/commands.js";
import { registerForkCommand } from "./remote/fork-command.js";
import { registerCodexAppCommand } from "./agents/codexapp.js";
import { registerAppCommands } from "./app-commands.js";
import { type WithMcp, registerConfigCommands } from "./dittoconfig/commands.js";
import { type RepoMemoryContext, repoMemoryConfig } from "./dittoconfig/memory.js";
import {
  type HookToolCaller,
  type MemoryAfterSaveEvent,
  type MemoryAfterSearchEvent,
  type MemoryAfterSearchHookResult,
  type MemoryAfterUpdateEvent,
  type MemorySaveHookResult,
  type MemorySaveInput,
  type MemorySearchHookResult,
  type MemorySearchInput,
  type MemoryUpdateHookResult,
  type MemoryUpdateInput,
  applyBeforeSaveResult,
  applyBeforeSearchResult,
  applyBeforeUpdateResult,
  runMemoryHook,
} from "./dittoconfig/memory-hooks.js";
import { registerMemoryCommands } from "./dittoconfig/memory-types.js";
import { registerWorkflowCommands } from "./workflow-commands.js";
import { deviceLogin, startHeadlessDeviceLogin } from "./device-login.js";
import { registerKeyCommands } from "./provider-keys.js";
import { registerFileCommands } from "./file-commands.js";
import { registerPartnerCommands } from "./partner-commands.js";
import { registerConversationCommands } from "./conversation-commands.js";
import { registerSelfUpdateCommands } from "./self-update.js";
import { registerRelayCommands } from "./relay/commands.js";
import { registerMcpConfigCommand } from "./agents/mcp-config.js";
import { registerT3Commands } from "./t3/setup.js";
import { registerHostCommands } from "./host-commands.js";
import { registerToolsCommands } from "./tools-commands.js";
import { registerMsgCommands } from "./msg-commands.js";
import { registerSubnetDiscordCommands } from "./subnet-discord-commands.js";
import { registerGammaCommands, addChatOptions, checkChatOptions } from "./gamma/commands.js";
import { registerAccountCommands, cmdApproveLoginCode, cmdHotkeyLogin, revokeAllSessions, type HotkeyLoginOptions } from "./gamma/account-commands.js";
import { registerLocalSlackCommands } from "./local-slack/commands.js";
import { registerSovereignCommands } from "./sovereign/commands.js";
import { registerSpaceManagementCommands } from "./space-commands.js";
import { registerAgentManageCommands } from "./agent-manage-commands.js";
import { apiKeyOnlyMessage, resolveCredential } from "./gamma/credential.js";
import { addProfileOption, installProfileHook, registerProfileCommands, selectedProfile } from "./profiles.js";
import { installNodeWarningFilter } from "./node-warnings.js";

type OutputFormat = "json" | "text" | "markdown" | "raw";
const OUTPUT_FORMATS: readonly OutputFormat[] = ["json", "text", "markdown", "raw"];

type MemoryFormat = "full" | "outline" | "blocks";
const MEMORY_FORMATS: readonly MemoryFormat[] = ["full", "outline", "blocks"];

interface CommonOptions {
  output?: string;
}

interface SaveOptions extends CommonOptions {
  contentFile?: string;
  source?: string;
  sourceContext?: string;
  response?: string;
  vendorId?: string;
  routing?: "auto" | "manual";
  topic?: string;
  metadata?: string;
  metadataFile?: string;
  related?: string[];
  importance?: string;
  kind?: string;
  repo?: string[];
  agent?: string;
  space?: string;
  hooks?: boolean;
}

interface SearchOptions extends CommonOptions {
  includePublic?: boolean;
  filterUsername?: string;
  limit?: string;
  minSimilarity?: string;
  since?: string;
  until?: string;
  timezone?: string;
  filter?: string;
  space?: string;
  hooks?: boolean;
}

interface AggregateOptions extends CommonOptions {
  metrics?: string[];
  limit?: string;
  since?: string;
  until?: string;
  timezone?: string;
  filter?: string;
  space?: string;
  kg?: string;
}

interface FetchOptions extends CommonOptions {
  memoryFormat?: string;
  space?: string;
}

interface ListOptions extends CommonOptions {
  username?: string;
  limit?: string;
  offset?: string;
  source?: string;
  archived?: boolean;
  includeArchived?: boolean;
  space?: string;
  minImportance?: string;
  kind?: string;
  repo?: string[];
  onlyRepos?: boolean;
}

interface UpdateOptions extends CommonOptions {
  content?: string;
  contentFile?: string;
  title?: string;
  metadata?: string;
  metadataFile?: string;
  sourceContext?: string;
  editsJson?: string;
  editsFile?: string;
  baseRevision?: string;
  space?: string;
  hooks?: boolean;
  importance?: string;
  kind?: string;
  repo?: string[];
  clearRepos?: boolean;
  agent?: string;
}

interface PublishOptions extends CommonOptions {
  title?: string;
  privacyMode?: string;
  visibility?: string;
  sharedWith?: string[];
}

interface UnpublishOptions extends CommonOptions {
  memoryId?: string;
  shareId?: string;
}

interface SubjectsOptions extends CommonOptions {
  topK?: string;
  space?: string;
}

interface MemoriesOptions extends CommonOptions {
  query?: string;
  space?: string;
}

interface NetworkOptions extends CommonOptions {
  limit?: string;
  space?: string;
}

interface MyMemoriesOptions extends CommonOptions {
  limit?: string;
  offset?: string;
  source?: string;
  archived?: boolean;
  includeArchived?: boolean;
  space?: string;
}

interface SubjectEdgesOptions extends CommonOptions {
  space?: string;
  kg?: string;
  limit?: string;
  minWeight?: string;
}

interface GraphSharingOptions extends CommonOptions {
  enable?: boolean;
  disable?: boolean;
  title?: string;
  description?: string;
}

interface DeleteOptions extends CommonOptions {
  confirm?: boolean;
  space?: string;
  kg?: string;
}

interface ArchiveOptions extends CommonOptions {
  space?: string;
  kg?: string;
}

interface SpaceCreateOptions extends CommonOptions {
  description?: string;
  parent?: string;
  app?: string;
}

interface InitOptions extends CommonOptions {
  agent?: boolean;
  agentCaller?: string;
  name?: string;
  subscribe?: string[];
  json?: boolean;
}

interface LoginOptions extends CommonOptions, HotkeyLoginOptions {
  paste?: boolean;
  stdin?: boolean;
  /** Approve key access too (device intent "keys"). */
  keys?: boolean;
  permission?: string[];
  /** Start device login in the background and print the URL + code immediately. */
  headless?: boolean;
  /** Wait in the foreground for approval even without a TTY. */
  wait?: boolean;
  /** Commander --no-open sets open=false. */
  open?: boolean;
  json?: boolean;
  /** A browser login code to approve with the current login. */
  approve?: string;
  yes?: boolean;
  expires?: string;
}

function resolveSpaceOption(options: { space?: string; kg?: string }, command: string): string | undefined {
  const space = options.space?.trim();
  const kg = options.kg?.trim();
  if (options.space !== undefined && !space) {
    throw new Error(`${command}: --space must not be empty`);
  }
  if (options.kg !== undefined && !kg) {
    throw new Error(`${command}: --kg must not be empty`);
  }
  if (space && kg && space !== kg) {
    throw new Error(`${command}: use either --space or --kg, not both`);
  }
  return space || kg || undefined;
}

async function resolveSpaceWithRepoDefault(
  options: { space?: string; kg?: string },
  command: string,
  repoCtx?: RepoMemoryContext,
): Promise<string | undefined> {
  const explicit = resolveSpaceOption(options, command);
  if (explicit) return explicit;
  const ctx = repoCtx ?? (await repoMemoryConfig(process.cwd()));
  return ctx?.memory.defaultSpace;
}

function spaceAliasOption(): Option {
  return new Option("--space <alias>", "space alias from 'heyditto spaces available' (default: [memory].default_space or main)");
}

function legacyKgOption(): Option {
  return new Option("--kg <alias>", "deprecated alias for --space").hideHelp();
}

function outputOption(): Option {
  return new Option("--output <format>", "output format")
    .choices([...OUTPUT_FORMATS])
    .default("text");
}

/**
 * Which organization a command acts on.
 *
 * Repeated per command rather than declared globally: only the commands that
 * genuinely act on an organization should advertise it, and a global --org on
 * `heyditto search` would be a promise the memory tools do not keep.
 */
function orgOption(): Option {
  return new Option("--org <org>", "organization slug or id (default: heyditto orgs use)");
}

function hiddenOutputOption(): Option {
  return outputOption().hideHelp();
}

function memoryFormatOption(): Option {
  return new Option("--memory-format <format>", "memory body format")
    .choices([...MEMORY_FORMATS])
    .default("full");
}

function parseOutputFormat(value: string | undefined): OutputFormat {
  if (!value) return "text";
  if ((OUTPUT_FORMATS as readonly string[]).includes(value)) return value as OutputFormat;
  throw new Error(`--output must be one of: ${OUTPUT_FORMATS.join(", ")}`);
}

function parseMemoryFormat(value: string | undefined): MemoryFormat {
  if (!value) return "full";
  if ((MEMORY_FORMATS as readonly string[]).includes(value)) return value as MemoryFormat;
  throw new Error(`--memory-format must be one of: ${MEMORY_FORMATS.join(", ")}`);
}

function parseIntegerOption(value: string | undefined, name: string): number | undefined {
  if (!value) return undefined;
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) throw new Error(`${name} must be an integer`);
  return n;
}

function parseNumberOption(value: string | undefined, name: string): number | undefined {
  if (!value) return undefined;
  const n = Number.parseFloat(value);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
  return n;
}

function parseJSONOption(value: string, name: string): unknown {
  try {
    return JSON.parse(value);
  } catch (err) {
    throw new Error(`${name} must be valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function parseMetadataOption(
  json: string | undefined,
  file: string | undefined,
  command: string,
): Promise<Record<string, unknown> | undefined> {
  if (json !== undefined && file !== undefined) {
    throw new Error(`${command}: use either --metadata or --metadata-file, not both`);
  }
  if (json === undefined && file === undefined) return undefined;
  const flag = json !== undefined ? "--metadata" : "--metadata-file";
  const raw = json ?? (await readTextFile(file!, "--metadata-file"));
  const parsed = parseJSONOption(raw, flag);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${command}: ${flag} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function collectOption(value: string, prev: string[] = []): string[] {
  return [...prev, value];
}

async function readTextFile(path: string, name: string): Promise<string> {
  try {
    return await readFile(path, "utf-8");
  } catch (err) {
    throw new Error(`failed to read ${name} at ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function extractTextBlock(result: unknown): string | undefined {
  const r = result as { content?: unknown };
  if (!Array.isArray(r.content)) return undefined;
  const block = r.content[0];
  if (block && typeof block === "object" && "type" in block && (block as { type: unknown }).type === "text" && "text" in block) {
    return String((block as { text: unknown }).text);
  }
  return undefined;
}

function formatToolResult(result: unknown, format: OutputFormat): string {
  if (format === "raw") return JSON.stringify(result, null, 2);
  const text = extractTextBlock(result);
  if (format === "json") {
    if (text === undefined) return JSON.stringify(result, null, 2);
    try {
      return JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      return JSON.stringify({ text }, null, 2);
    }
  }
  // text / markdown: pass the text block through; fall back to raw envelope.
  return text ?? JSON.stringify(result, null, 2);
}

async function getClient(): Promise<Client> {
  const { key, source } = await resolveApiKey();
  if (!key) {
    if ((await readStoredAuth().catch(() => undefined))?.hotkey) {
      process.stderr.write(`error: ${apiKeyOnlyMessage("This command")}\n`);
      process.exit(1);
    }
    process.stderr.write(`error: ${NO_KEY_MESSAGE}  Human-owned keys are also available at ${newKeyURL()}.\n`);
    process.exit(1);
  }
  // An explicit session (heyditto session new / DITTO_SESSION_ID) tags every
  // request so the server groups this run's saves and searches into one thread.
  let session: ActiveSession | undefined;
  try {
    session = await resolveActiveSession();
  } catch (err) {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
  // "@heyditto/cli" is the identity Ditto routes on: CLI saves file into the
  // dedicated Ditto CLI container (DITTO-3930). See test/client-identity.
  const client = new Client({ name: packageName, version: packageVersion });
  const transport = new StreamableHTTPClientTransport(new URL(mcpServerURL()), {
    requestInit: {
      headers: { Authorization: `Bearer ${key}`, ...clientHeaders(), ...sessionHeaders(session) },
    },
  });
  try {
    await client.connect(transport);
    await markSessionUsed(session);
  } catch (err) {
    process.stderr.write(
      `error: failed to connect to ${mcpServerURL()} (key source: ${source}).\n` +
        `${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }
  return client;
}

async function callAndPrint(
  name: string,
  args: Record<string, unknown>,
  format: OutputFormat,
  failOnError = false,
): Promise<void> {
  const client = await getClient();
  try {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) {
      const limit = await describePlanLimit(extractTextBlock(result));
      if (limit !== undefined) {
        // Machine formats keep the server's own error on stdout.
        if (format === "json" || format === "raw") process.stdout.write(`${formatToolResult(result, format)}\n`);
        throw new Error(limit);
      }
      if (failOnError) throw new Error(formatToolResult(result, "text"));
    }
    process.stdout.write(`${formatToolResult(result, format)}\n`);
  } finally {
    await client.close();
  }
}

/**
 * One memory tool call with whichever login is saved: the API host's MCP
 * server for an API key, or the Router's btauth/1-signed MCP surface for a
 * hotkey login. Output is formatted the same way for both.
 */
async function callUnified(name: string, args: Record<string, unknown>, format: OutputFormat): Promise<void> {
  const credential = await resolveCredential();
  if (credential.kind !== "hotkey") {
    await callAndPrint(name, args, format);
    return;
  }
  const { storedHotkeyClient } = await import("./gamma/credential.js");
  const { callRouterTool } = await import("./gamma/client.js");
  const client = await storedHotkeyClient(credential.stored);
  const result = await callRouterTool(client, name, args);
  // Same as callAndPrint's default: a tool error is printed, not thrown.
  process.stdout.write(`${formatToolResult(result, format)}\n`);
}

/**
 * Calls one MCP tool and returns its JSON result for the command to render
 * itself (`--output text`), or prints it the way callAndPrint does for the
 * machine formats. A tool error exits non-zero with the tool's own message.
 */
async function callToolRendered<T>(
  name: string,
  args: Record<string, unknown>,
  format: OutputFormat,
  render: (out: T) => number | void,
): Promise<void> {
  const client = await getClient();
  // The server may hold a call open for wait_seconds (up to 300): the SDK's
  // 60 s default request timeout would cut a long --wait short.
  const wait = typeof args.wait_seconds === "number" ? args.wait_seconds : 45;
  let result: Awaited<ReturnType<Client["callTool"]>>;
  try {
    result = await client.callTool({ name, arguments: args }, undefined, { timeout: (wait + 30) * 1000 });
  } finally {
    await client.close();
  }
  if (result.isError) {
    process.stderr.write(`error: ${(await describePlanLimit(extractTextBlock(result))) ?? formatToolResult(result, "text")}\n`);
    process.exit(1);
  }
  const text = extractTextBlock(result);
  let parsed: T | undefined;
  try {
    const value: unknown = JSON.parse(text ?? "");
    parsed = value !== null && typeof value === "object" ? (value as T) : undefined;
  } catch {
    parsed = undefined;
  }
  if (format !== "text" || parsed === undefined) {
    process.stdout.write(`${formatToolResult(result, format)}\n`);
  }
  // A failed agent turn fails the command in every output format; so does a
  // fan-out where only some targets started (start_coding_task "partial").
  const overall = (parsed as { status?: unknown } | undefined)?.status;
  const advice = await failedRunAdvice(parsed);
  if ((overall === "failed" || overall === "partial") && format !== "text") {
    if (advice) process.stderr.write(`${advice}\n`);
    process.exit(1);
  }
  if (format !== "text" || parsed === undefined) return;
  const code = render(parsed);
  if (advice) process.stderr.write(`${advice}\n`);
  if (typeof code === "number" && code !== 0) process.exit(code);
}

/**
 * Runs `fn` with one connected MCP client, handing it a call function that
 * returns the first text block and the tool's error flag. Used where one
 * command makes several calls (repo apply plans every workflow, then writes).
 */
const withMcp: WithMcp = async (fn) => {
  const client = await getClient();
  try {
    return await fn(async (name, args) => {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
      const text = extractTextBlock(result) ?? JSON.stringify(result);
      return { isError: result.isError === true, text: (result.isError ? await describePlanLimit(text) : undefined) ?? text };
    });
  } finally {
    await client.close();
  }
};

interface ChatOptions extends CommonOptions {
  model?: string;
  session?: string;
  newSession?: boolean;
  stream?: boolean;
  streamTimeout?: string;
  idleTimeout?: string;
  agent?: string;
}

interface AgentChatOptions extends CommonOptions {
  space?: string;
  agent?: string;
  thread?: string;
  wait?: string;
  clientMessageId?: string;
  outputSchema?: string;
}

/** --output-schema: a JSON Schema object written inline, or a file holding one. */
async function readOutputSchema(value: string): Promise<Record<string, unknown>> {
  const text = value.trimStart().startsWith("{") ? value : await readFile(value, "utf8");
  let schema: unknown;
  try {
    schema = JSON.parse(text);
  } catch {
    throw new Error("--output-schema is not valid JSON");
  }
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) throw new Error("--output-schema must be a JSON Schema object");
  return schema as Record<string, unknown>;
}

/** --wait for the agent tools: whole seconds, 0 (return at once) to 300. */
function parseAgentWait(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isInteger(n) || n < 0 || n > 300) throw new Error("--wait must be a whole number of seconds from 0 to 300");
  return n;
}

function agentChatArgs(options: AgentChatOptions): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  if (options.space) args.space = options.space;
  if (options.agent) args.agent = options.agent;
  if (options.thread) args.thread = options.thread;
  const wait = parseAgentWait(options.wait);
  if (wait !== undefined) args.wait_seconds = wait;
  return args;
}

function spaceOption(): Option {
  return new Option("--space <alias>", "space whose agents to use, e.g. a company space (heyditto spaces available lists them); default: your own");
}

async function readKeyFromStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = "";
    process.stdin.setEncoding("utf-8");
    process.stdin.on("data", (chunk) => (buf += chunk));
    process.stdin.on("end", () => resolve(buf));
    process.stdin.on("error", reject);
  });
}

async function promptForKey(message: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(message);
  } finally {
    rl.close();
  }
}

async function cmdLogin(keyArg: string | undefined, options: LoginOptions): Promise<void> {
  const format = options.json ? "json" : parseOutputFormat(options.output);

  const hotkeyFlags = options.hotkey !== undefined || options.hotkeyFile !== undefined || options.hotkeyEnv === true;
  const hotkeyOnly = options.bind !== undefined || options.coldkey !== undefined || options.coldkeyWallet !== undefined || options.coldkeySignature !== undefined || options.bindChallenge !== undefined || options.coldkeyCrypto !== undefined || options.acceptTerms || options.walletPath !== undefined || options.services !== undefined || options.receiver !== undefined || options.crypto !== undefined || options.allowUntrustedOrigin === true;
  const noOpen = options.open === false;
  const deviceFlowFlags = Boolean(options.headless || options.wait || noOpen);

  if (options.headless && options.wait) {
    throw new Error("login: use either --headless or --wait, not both");
  }
  if (options.permission?.length && (options.approve !== undefined || hotkeyFlags)) {
    throw new Error("--permission goes with a browser sign-in ('heyditto login --permission files:trash'); drop --approve and the hotkey options");
  }
  if (options.approve !== undefined) {
    if (keyArg || hotkeyFlags || hotkeyOnly || options.paste || options.stdin || options.keys || deviceFlowFlags) {
      throw new Error("--approve approves a browser code with the login you already have; drop the other login options");
    }
    await cmdApproveLoginCode(options.approve, { yes: options.yes, expires: options.expires, output: options.json ? "json" : options.output });
    return;
  }
  if (options.yes || options.expires !== undefined) throw new Error("--yes and --expires go with --approve");
  if (hotkeyFlags) {
    if (keyArg || options.paste || options.stdin || options.keys || deviceFlowFlags) {
      throw new Error("a hotkey login takes no API key; drop the key, --paste, --stdin and --keys");
    }
    await cmdHotkeyLogin(options);
    return;
  }
  if (hotkeyOnly) throw new Error("--bind, --coldkey, --coldkey-wallet, --coldkey-signature, --bind-challenge, --coldkey-crypto, --accept-terms, --wallet-path, --services, --receiver, --crypto and --allow-untrusted-origin go with --hotkey, --hotkey-file or --hotkey-env");

  let key = keyArg?.trim();
  let viaDevice = false;
  let defaultEndpoint: string | undefined;
  let pickedEndpoint: string | undefined;

  if (options.permission?.length && (key || options.stdin || options.paste)) {
    throw new Error("--permission signs in through the browser, where you approve it; drop the key, --stdin and --paste");
  }
  if (options.keys && (key || options.stdin || options.paste)) {
    throw new Error("--keys signs in through the browser; drop the key, --stdin and --paste");
  }
  if (deviceFlowFlags && (key || options.stdin || options.paste)) {
    throw new Error("--headless, --wait and --no-open go with browser device login; drop the key, --stdin and --paste");
  }

  if (!key && options.stdin) {
    key = (await readKeyFromStdin()).trim();
  } else if (!key && !options.paste) {
    const intent = options.keys ? "keys" : "login";
    const permissions = parseCLIPermissions(options.permission);
    const headless = Boolean(options.headless) || (!process.stdin.isTTY && !options.wait);

    if (headless) {
      // Non-TTY / headless device flow: request a device code, spawn a
      // detached self-terminating background worker to poll & save on
      // approval, and print the tappable URL + user code immediately.
      const pending = await startHeadlessDeviceLogin({ intent, permissions });
      if (format === "json") {
        process.stdout.write(`${JSON.stringify(pending, null, 2)}\n`);
        return;
      }
      const mins = Math.max(1, Math.round(pending.expiresIn / 60));
      process.stdout.write(
        `\nSign in to Ditto${options.keys ? " (with access to your provider keys)" : ""} on your phone or browser:\n\n` +
          `  ${pending.url}\n\n` +
          `  Code: ${pending.userCode}\n\n` +
          `Waiting in the background (up to ${mins} min) — your login will save automatically once approved.\n` +
          `Run 'heyditto status' to verify once you approve.\n`,
      );
      if (process.env.DITTO_API_KEY) {
        process.stderr.write(
          `note: DITTO_API_KEY is set in your environment and will override the saved key for this session.\n`,
        );
      }
      return;
    }

    // Foreground browser device flow: no key to copy around. The page signs
    // the user in (or creates the account) and hands the key back to this process.
    const shouldOpenBrowser = Boolean(process.stdin.isTTY) && !noOpen;
    const result = await deviceLogin({
      intent,
      permissions,
      onCode: (userCode, url) => {
        process.stderr.write(
          `\nSign in to Ditto in your browser${options.keys ? " (with access to your provider keys)" : ""}:\n\n` +
            `  ${url}\n\n` +
            `  Code: ${userCode}\n\n` +
            (shouldOpenBrowser ? `Opening your browser…\n` : ""),
        );
        if (shouldOpenBrowser) openInBrowser(url);
        process.stderr.write("Waiting for approval in the browser (Ctrl+C to cancel)…\n");
      },
    });
    key = result.apiKey;
    viaDevice = true;
    pickedEndpoint = result.endpoint?.slug;
    if (result.setDefault && result.endpoint) defaultEndpoint = result.endpoint.slug;
  } else if (!key) {
    if (options.paste) {
      if (process.stdin.isTTY && !noOpen) {
        process.stderr.write(`Opening ${newKeyURL()} in your browser...\n`);
        openInBrowser(newKeyURL());
      }
    }
    if (!process.stdin.isTTY) {
      throw new Error(
        `no key provided and stdin is not a TTY. Pass the key as an argument or pipe it via --stdin.`,
      );
    }
    key = (await promptForKey(`Paste your Ditto API key (from ${newKeyURL()}): `)).trim();
  }

  if (!key) throw new Error("no key provided");
  if (!key.startsWith("ditto_mcp_")) {
    process.stderr.write(`warning: key does not start with "ditto_mcp_" - proceeding anyway\n`);
  }

  const stored = await saveLogin(key, defaultEndpoint ? { defaultEndpoint } : {});
  const active = await selectedProfile();
  const inProfile = active.implicit ? "" : ` (profile ${active.name})`;
  if (format === "json") {
    process.stdout.write(
      `${JSON.stringify(
        {
          loggedIn: true,
          viaDevice,
          configPath: authFilePath(),
          ...(defaultEndpoint ? { defaultEndpoint } : stored.defaultEndpoint ? { defaultEndpoint: stored.defaultEndpoint } : {}),
          ...(pickedEndpoint ? { pickedEndpoint } : {}),
        },
        null,
        2,
      )}\n`,
    );
    return;
  }
  process.stdout.write(`${viaDevice ? "Logged in. " : ""}Saved key to ${authFilePath()}\n`);
  if (defaultEndpoint) {
    process.stdout.write(`Default endpoint: ${defaultEndpoint}${inProfile}\n`);
  } else if (pickedEndpoint) {
    process.stdout.write(`Endpoint picked in the browser: ${pickedEndpoint} (make it the default with 'heyditto endpoints use ${pickedEndpoint}')\n`);
  } else if (stored.defaultEndpoint) {
    process.stdout.write(`Default endpoint: ${stored.defaultEndpoint}${inProfile} (kept)\n`);
  }
  if (process.env.DITTO_API_KEY) {
    process.stderr.write(
      `note: DITTO_API_KEY is set in your environment and will override the saved key for this session.\n`,
    );
  }
  process.stdout.write(`Run 'heyditto status' to verify, or 'heyditto claude' to start coding.\n`);
}

interface AgentSignupResponse {
  accountID: string;
  userID: string;
  apiKeyID: number;
  apiKey: string;
  agentCaller?: string;
  claimURL: string;
  status: "unclaimed";
  createdAt: string;
  subscribedGraphs?: string[];
  failedGraphs?: string[];
}

function defaultAgentCaller(): string {
  return process.env.DITTO_AGENT_CALLER?.trim() || process.env.CURSOR_AGENT?.trim() || "agent";
}

async function cmdInit(graphs: string[], options: InitOptions): Promise<void> {
  const output = options.json ? "json" : parseOutputFormat(options.output);
  // --agent is accepted for backward compatibility. Agent init is the default.
  if (options.agentCaller && options.name && options.agentCaller !== options.name) {
    throw new Error("init: use either --name or --agent-caller, not both");
  }
  // --subscribe pre-subscribes the new agent to public foundation knowledge
  // graphs (e.g. the @minos mentor KG). Accepts repeats and comma-separated
  // lists, plus bare positional graph names: --subscribe @minos @a,@b.
  // De-duped; '@' optional.
  const subscribeGraphs = Array.from(
    new Set(
      [...(options.subscribe ?? []), ...graphs]
        .flatMap((v) => v.split(","))
        .map((g) => g.trim().replace(/^@/, ""))
        .filter((g) => g.length > 0),
    ),
  );

  const stored = await readStoredAuth();
  if (stored?.apiKey && stored.agentMode) {
    const existing = {
      created: false,
      accountID: stored.agentAccountID,
      userID: stored.agentUserID,
      apiKeyStored: true,
      agentCaller: stored.agentCaller,
      claimURL: stored.claimURL,
      status: "configured",
      configPath: authFilePath(),
    };
    if (output === "json" || output === "raw") {
      process.stdout.write(`${JSON.stringify(existing, null, 2)}\n`);
    } else {
      process.stdout.write(`Agent account already configured at ${authFilePath()}\n`);
      if (stored.claimURL) process.stdout.write(`Claim later: ${stored.claimURL}\n`);
    }
    return;
  }
  if (stored?.apiKey || stored?.hotkey) {
    throw new Error(`a ${stored.hotkey ? "hotkey login" : "Ditto API key"} is already saved at ${authFilePath()}; run 'heyditto logout' before creating an agent account`);
  }

  const agentCaller = options.name?.trim() || options.agentCaller?.trim() || defaultAgentCaller();
  const response = await fetch(agentSignupURL(), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": `${packageName}/${packageVersion}`,
      ...clientHeaders(),
    },
    body: JSON.stringify({
      agentCaller,
      ...(subscribeGraphs.length > 0 ? { subscribeGraphs } : {}),
      metadata: {
        package: packageName,
        version: packageVersion,
        platform: process.platform,
        arch: process.arch,
      },
    }),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`agent signup failed: HTTP ${response.status}${body ? ` - ${body}` : ""}`);
  }
  const signupRaw = (await response.json()) as Partial<AgentSignupResponse>;
  if (
    typeof signupRaw.accountID !== "string" ||
    typeof signupRaw.userID !== "string" ||
    typeof signupRaw.apiKeyID !== "number" ||
    typeof signupRaw.apiKey !== "string" ||
    typeof signupRaw.claimURL !== "string" ||
    signupRaw.status !== "unclaimed" ||
    typeof signupRaw.createdAt !== "string"
  ) {
    throw new Error("agent signup failed: invalid response payload");
  }
  const signup: AgentSignupResponse = signupRaw as AgentSignupResponse;
  await writeStoredAuth({
    apiKey: signup.apiKey,
    agentMode: true,
    agentAccountID: signup.accountID,
    agentUserID: signup.userID,
    agentCaller: signup.agentCaller || agentCaller,
    claimURL: signup.claimURL,
    createdAt: signup.createdAt,
  });

  const result = {
    created: true,
    accountID: signup.accountID,
    userID: signup.userID,
    apiKeyID: signup.apiKeyID,
    apiKeyStored: true,
    agentCaller: signup.agentCaller || agentCaller,
    claimURL: signup.claimURL,
    status: signup.status,
    configPath: authFilePath(),
    ...(subscribeGraphs.length > 0
      ? {
          subscribedGraphs: signup.subscribedGraphs ?? [],
          failedGraphs: signup.failedGraphs ?? [],
        }
      : {}),
  };
  if (output === "json" || output === "raw") {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  process.stdout.write(`Created agent account ${signup.userID}\n`);
  process.stdout.write(`Saved key to ${authFilePath()}\n`);
  if (subscribeGraphs.length > 0) {
    const subscribed = signup.subscribedGraphs ?? [];
    const failed = signup.failedGraphs ?? [];
    if (subscribed.length > 0) {
      process.stdout.write(
        `Subscribed to ${subscribed.map((g) => `@${g}`).join(", ")}\n`,
      );
    }
    if (failed.length > 0) {
      process.stdout.write(
        `Could not subscribe (not found or not public): ${failed
          .map((g) => `@${g}`)
          .join(", ")}\n`,
      );
    }
  }
  process.stdout.write(`Claim later: ${signup.claimURL}\n`);
}

async function cmdLogout(options: CommonOptions & { allSessions?: boolean }): Promise<void> {
  parseOutputFormat(options.output);
  // Revoke first: if it fails the local login stays, so the user can retry.
  // A 401 means the saved credential itself is no longer accepted, which a
  // retry cannot fix, so the local login is removed anyway.
  if (options.allSessions) {
    try {
      await revokeAllSessions();
    } catch (error) {
      // Only a refusal of the credential itself: a btauth/1 refusal such as
      // stale_request or wrong_receiver is fixable and keeps the login.
      const e = error as { status?: unknown; code?: unknown };
      // Only a hotkey login reaches the server here (an API-key login revokes
      // nothing), so the refusal must name itself; an uncoded 401 keeps it.
      if (e.status !== 401 || (e.code !== "unauthorized" && e.code !== "hotkey_linked")) throw error;
      process.stderr.write(`warning: browser sessions were not revoked: the saved login is no longer accepted (${error instanceof Error ? error.message : String(error)}). Revoke them from the app or another login.\n`);
    }
  }
  const removed = await clearStoredKey();
  if (removed) {
    process.stdout.write(`Removed ${authFilePath()}\n`);
  } else {
    process.stdout.write(`No saved login found at ${authFilePath()}\n`);
  }
  if (process.env.DITTO_API_KEY) {
    process.stderr.write(`note: DITTO_API_KEY is still set in your environment and will continue to be used.\n`);
  }
}

async function cmdSave(content: string[], options: SaveOptions): Promise<void> {
  const format = parseOutputFormat(options.output);
  if (content.length > 0 && options.contentFile !== undefined) {
    throw new Error("save: use positional content or --content-file, not both");
  }
  if (content.length === 0 && options.contentFile === undefined) {
    throw new Error("save: provide memory content or --content-file");
  }
  const text =
    options.contentFile !== undefined
      ? await readTextFile(options.contentFile, "--content-file")
      : content.join(" ");
  if (!text.trim()) {
    throw new Error("save: memory content must not be empty");
  }
  const cliMeta = await parseMetadataOption(options.metadata, options.metadataFile, "save");
  if ((await resolveCredential()).kind === "hotkey") throw new Error(apiKeyOnlyMessage("`heyditto save`"));
  const repoCtx = await repoMemoryConfig(process.cwd());
  const space = await resolveSpaceWithRepoDefault(options, "save", repoCtx);
  const mergedMeta =
    repoCtx?.memory.metadata || cliMeta
      ? { ...(repoCtx?.memory.metadata ?? {}), ...(cliMeta ?? {}) }
      : undefined;

  const agent = options.agent ?? detectAgent(process.env);
  let input: MemorySaveInput = {
    content: text,
    source: options.source ?? repoCtx?.memory.defaultSource ?? "cli",
    ...(options.sourceContext ?? repoCtx?.memory.defaultSourceContext
      ? { sourceContext: options.sourceContext ?? repoCtx?.memory.defaultSourceContext }
      : {}),
    ...(options.response ? { response: options.response } : {}),
    ...(options.vendorId ? { vendorId: options.vendorId } : {}),
    ...(options.routing ? { routing: options.routing } : {}),
    ...(options.topic ? { topic: options.topic } : {}),
    ...(options.related && options.related.length > 0 ? { relatedMemories: options.related } : {}),
    ...memoryLabelArgs(options),
    // Agents sign what they save. The signed-in person is recorded by the server.
    ...(agent ? { authorAgent: agent } : {}),
    ...(space ? { space } : {}),
    ...(mergedMeta ? { metadata: mergedMeta } : {}),
  };

  const hooksEnabled = options.hooks !== false;
  const hooks = hooksEnabled ? repoCtx?.memory.hooks : undefined;
  if (!hooks?.beforeSave && !hooks?.afterSave) {
    const args: Record<string, unknown> = { ...input };
    await callAndPrint("save_memory", args, format);
    return;
  }

  let sharedClient: Client | undefined;
  const getSharedClient = async (): Promise<Client> => {
    if (!sharedClient) sharedClient = await getClient();
    return sharedClient;
  };
  const callTool: HookToolCaller = async (name, toolArgs) => {
    const c = await getSharedClient();
    return c.callTool({ name, arguments: toolArgs ?? {} });
  };

  try {
    if (hooks.beforeSave && repoCtx) {
      const hookRes = await runMemoryHook<MemorySaveInput, MemorySaveHookResult>(
        "before_save",
        hooks.beforeSave,
        repoCtx,
        input,
        { space: input.space, callTool },
      );
      const applied = applyBeforeSaveResult(input, hookRes);
      if (applied.skipped) {
        if (format === "json" || format === "raw") {
          process.stdout.write(`${JSON.stringify({ skipped: true, ...(applied.reason ? { reason: applied.reason } : {}) }, null, 2)}\n`);
        } else {
          process.stdout.write(`Skipped saving memory${applied.reason ? `: ${applied.reason}` : ""}.\n`);
        }
        return;
      }
      input = applied.input;
    }

    const args: Record<string, unknown> = { ...input };
    const c = await getSharedClient();
    const result = await c.callTool({ name: "save_memory", arguments: args });
    if (result.isError) {
      const limit = await describePlanLimit(extractTextBlock(result));
      if (limit !== undefined) {
        if (format === "json" || format === "raw") process.stdout.write(`${formatToolResult(result, format)}\n`);
        throw new Error(limit);
      }
    } else if (hooks.afterSave && repoCtx) {
      const event: MemoryAfterSaveEvent = {
        input,
        result,
        rawText: extractTextBlock(result),
      };
      await runMemoryHook<MemoryAfterSaveEvent, void>(
        "after_save",
        hooks.afterSave,
        repoCtx,
        event,
        { space: input.space, callTool },
      );
    }
    process.stdout.write(`${formatToolResult(result, format)}\n`);
  } finally {
    if (sharedClient) await sharedClient.close();
  }
}

async function cmdSearch(queries: string[], options: SearchOptions): Promise<void> {
  const format = parseOutputFormat(options.output);
  const minSimilarity = parseNumberOption(options.minSimilarity, "--min-similarity");
  if (minSimilarity !== undefined && (minSimilarity < 0 || minSimilarity > 1)) {
    throw new Error("search: --min-similarity must be between 0 and 1");
  }
  const repoCtx = await repoMemoryConfig(process.cwd());
  const space = await resolveSpaceWithRepoDefault(options, "search", repoCtx);
  const limit = parseIntegerOption(options.limit, "--limit") ?? repoCtx?.memory.defaultLimit;
  let input: MemorySearchInput = {
    queries,
    ...(options.includePublic ? { includePublic: true } : {}),
    ...(options.filterUsername ? { filterUsername: options.filterUsername } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(minSimilarity !== undefined ? { minSimilarity } : {}),
    ...(options.since ? { since: options.since } : {}),
    ...(options.until ? { until: options.until } : {}),
    ...(options.timezone ? { timezone: options.timezone } : {}),
    ...(options.filter ? { filter: parseJSONOption(options.filter, "--filter") } : {}),
    ...(space ? { space } : {}),
  };

  const hooksEnabled = options.hooks !== false;
  const hooks = hooksEnabled ? repoCtx?.memory.hooks : undefined;
  if (!hooks?.beforeSearch && !hooks?.afterSearch) {
    await callUnified("search_memories", { ...input }, format);
    return;
  }

  let sharedClient: Client | undefined;
  const getSharedClient = async (): Promise<Client> => {
    if (!sharedClient) sharedClient = await getClient();
    return sharedClient;
  };
  const callTool: HookToolCaller = async (name, toolArgs) => {
    const credential = await resolveCredential();
    if (credential.kind === "hotkey") {
      const { storedHotkeyClient } = await import("./gamma/credential.js");
      const { callRouterTool } = await import("./gamma/client.js");
      const client = await storedHotkeyClient(credential.stored);
      return callRouterTool(client, name, toolArgs ?? {});
    }
    const c = await getSharedClient();
    return c.callTool({ name, arguments: toolArgs ?? {} });
  };

  try {
    if (hooks.beforeSearch && repoCtx) {
      const hookRes = await runMemoryHook<MemorySearchInput, MemorySearchHookResult>(
        "before_search",
        hooks.beforeSearch,
        repoCtx,
        input,
        { space: input.space, callTool },
      );
      input = applyBeforeSearchResult(input, hookRes);
    }

    const args: Record<string, unknown> = { ...input };
    const credential = await resolveCredential();
    let result: unknown;
    if (credential.kind === "hotkey") {
      const { storedHotkeyClient } = await import("./gamma/credential.js");
      const { callRouterTool } = await import("./gamma/client.js");
      const client = await storedHotkeyClient(credential.stored);
      result = await callRouterTool(client, "search_memories", args);
    } else {
      const c = await getSharedClient();
      const res = await c.callTool({ name: "search_memories", arguments: args });
      if (res.isError) {
        const limitErr = await describePlanLimit(extractTextBlock(res));
        if (limitErr !== undefined) {
          if (format === "json" || format === "raw") process.stdout.write(`${formatToolResult(res, format)}\n`);
          throw new Error(limitErr);
        }
      }
      result = res;
    }

    if (hooks.afterSearch && repoCtx) {
      const event: MemoryAfterSearchEvent = {
        input,
        result,
        rawText: extractTextBlock(result),
      };
      const after = await runMemoryHook<MemoryAfterSearchEvent, MemoryAfterSearchHookResult>(
        "after_search",
        hooks.afterSearch,
        repoCtx,
        event,
        { space: input.space, callTool },
      );
      if (after && typeof after === "object") {
        if (typeof after.rawText === "string" && (format === "text" || format === "markdown")) {
          process.stdout.write(`${after.rawText}\n`);
          return;
        }
        if (after.result !== undefined) {
          result = after.result;
        }
      }
    }
    process.stdout.write(`${formatToolResult(result, format)}\n`);
  } finally {
    if (sharedClient) await sharedClient.close();
  }
}

async function cmdAggregate(groupBy: string, options: AggregateOptions): Promise<void> {
  const format = parseOutputFormat(options.output);
  const args: Record<string, unknown> = { groupBy };
  if (options.metrics && options.metrics.length > 0) args.metrics = options.metrics;
  const limit = parseIntegerOption(options.limit, "--limit");
  if (limit !== undefined) args.limit = limit;
  if (options.since) args.since = options.since;
  if (options.until) args.until = options.until;
  if (options.timezone) args.timezone = options.timezone;
  if (options.filter) args.filter = parseJSONOption(options.filter, "--filter");
  const space = await resolveSpaceWithRepoDefault(options, "aggregate");
  if (space) args.space = space;
  await callAndPrint("aggregate_memories", args, format);
}

async function cmdFetch(ids: string[], options: FetchOptions): Promise<void> {
  const format = parseOutputFormat(options.output);
  const memoryFormat = parseMemoryFormat(options.memoryFormat);
  const args: Record<string, unknown> = { ids, format: memoryFormat };
  const space = await resolveSpaceWithRepoDefault(options, "fetch");
  if (space) args.space = space;
  await callUnified("fetch_memories", args, format);
}

async function cmdList(options: ListOptions): Promise<void> {
  const format = parseOutputFormat(options.output);
  const args: Record<string, unknown> = {};
  if (options.username) args.username = options.username;
  const limit = parseIntegerOption(options.limit, "--limit");
  if (limit !== undefined) args.limit = limit;
  const offset = parseIntegerOption(options.offset, "--offset");
  if (offset !== undefined) args.offset = offset;
  if (options.source) args.source = options.source;
  const archived = archiveListFilter(options, "list");
  if (archived) args.archived = archived;
  Object.assign(args, memoryLabelFilterArgs(options));
  const space = await resolveSpaceWithRepoDefault(options, "list");
  if (space) args.space = space;
  await callAndPrint("list_memories", args, format);
}

// archiveListFilter maps --archived / --include-archived to list_memories'
// archived filter (DITTO-4035). Archived memories are hidden by default.
function archiveListFilter(
  options: { archived?: boolean; includeArchived?: boolean; username?: string },
  command: string,
): "only" | "include" | undefined {
  if (options.archived && options.includeArchived) {
    throw new Error(`${command}: use only one of --archived or --include-archived`);
  }
  if ((options.archived || options.includeArchived) && options.username) {
    throw new Error(`${command}: --archived and --include-archived apply to your saved memories, not --username`);
  }
  if (options.archived) return "only";
  if (options.includeArchived) return "include";
  return undefined;
}

async function cmdUpdate(id: string, options: UpdateOptions): Promise<void> {
  const format = parseOutputFormat(options.output);
  if (options.content && options.contentFile) {
    throw new Error("update: use either --content or --content-file, not both");
  }
  if (options.editsJson && options.editsFile) {
    throw new Error("update: use either --edits-json or --edits-file, not both");
  }
  if ((options.content || options.contentFile) && (options.editsJson || options.editsFile)) {
    throw new Error("update: content replacement and block edits are mutually exclusive");
  }

  const metadata = await parseMetadataOption(options.metadata, options.metadataFile, "update");
  const repoCtx = await repoMemoryConfig(process.cwd());
  const space = await resolveSpaceWithRepoDefault(options, "update", repoCtx);
  let input: MemoryUpdateInput = {
    memoryId: id,
    ...(options.content ? { content: options.content } : {}),
    ...(options.contentFile ? { content: await readTextFile(options.contentFile, "--content-file") } : {}),
    ...(options.title !== undefined ? { title: options.title } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    ...memoryLabelArgs(options),
    ...(options.agent !== undefined ? { authorAgent: options.agent } : {}),
    ...(options.sourceContext !== undefined ? { sourceContext: options.sourceContext } : {}),
    ...(space ? { space } : {}),
  };

  if (options.editsJson || options.editsFile) {
    const raw = options.editsJson ?? (await readTextFile(options.editsFile!, "--edits-file"));
    input.edits = parseJSONOption(raw, options.editsJson ? "--edits-json" : "--edits-file");
    const baseRevision = parseIntegerOption(options.baseRevision, "--base-revision");
    if (baseRevision === undefined) {
      throw new Error("update: --base-revision is required with block edits");
    }
    input.baseRevision = baseRevision;
  } else {
    const baseRevision = parseIntegerOption(options.baseRevision, "--base-revision");
    if (baseRevision !== undefined) input.baseRevision = baseRevision;
  }

  const hooksEnabled = options.hooks !== false;
  const hooks = hooksEnabled ? repoCtx?.memory.hooks : undefined;
  if (!hooks?.beforeUpdate && !hooks?.afterUpdate) {
    await callAndPrint("update_memory", { ...input }, format);
    return;
  }

  let sharedClient: Client | undefined;
  const getSharedClient = async (): Promise<Client> => {
    if (!sharedClient) sharedClient = await getClient();
    return sharedClient;
  };
  const callTool: HookToolCaller = async (name, toolArgs) => {
    const c = await getSharedClient();
    return c.callTool({ name, arguments: toolArgs ?? {} });
  };

  try {
    if (hooks.beforeUpdate && repoCtx) {
      const hookRes = await runMemoryHook<MemoryUpdateInput, MemoryUpdateHookResult>(
        "before_update",
        hooks.beforeUpdate,
        repoCtx,
        input,
        { space: input.space, callTool },
      );
      const applied = applyBeforeUpdateResult(input, hookRes);
      if (applied.skipped) {
        if (format === "json" || format === "raw") {
          process.stdout.write(`${JSON.stringify({ skipped: true, ...(applied.reason ? { reason: applied.reason } : {}) }, null, 2)}\n`);
        } else {
          process.stdout.write(`Skipped updating memory${applied.reason ? `: ${applied.reason}` : ""}.\n`);
        }
        return;
      }
      input = applied.input;
    }

    const c = await getSharedClient();
    const result = await c.callTool({ name: "update_memory", arguments: { ...input } });
    if (result.isError) {
      const limit = await describePlanLimit(extractTextBlock(result));
      if (limit !== undefined) {
        if (format === "json" || format === "raw") process.stdout.write(`${formatToolResult(result, format)}\n`);
        throw new Error(limit);
      }
    } else if (hooks.afterUpdate && repoCtx) {
      const event: MemoryAfterUpdateEvent = {
        input,
        result,
        rawText: extractTextBlock(result),
      };
      await runMemoryHook<MemoryAfterUpdateEvent, void>(
        "after_update",
        hooks.afterUpdate,
        repoCtx,
        event,
        { space: input.space, callTool },
      );
    }
    process.stdout.write(`${formatToolResult(result, format)}\n`);
  } finally {
    if (sharedClient) await sharedClient.close();
  }
}

async function cmdPublish(id: string, options: PublishOptions): Promise<void> {
  const format = parseOutputFormat(options.output);
  if (
    options.sharedWith &&
    options.sharedWith.length > 0 &&
    options.visibility !== undefined &&
    options.visibility !== "shared"
  ) {
    throw new Error("publish: --shared-with requires --visibility shared (or omit --visibility)");
  }
  const args: Record<string, unknown> = { memoryId: id };
  if (options.title !== undefined) args.title = options.title;
  if (options.privacyMode !== undefined) args.privacyMode = options.privacyMode;
  if (options.visibility !== undefined) args.visibility = options.visibility;
  if (options.sharedWith && options.sharedWith.length > 0) {
    args.sharedWith = options.sharedWith;
    if (options.visibility === undefined) args.visibility = "shared";
  }
  await callAndPrint("publish_memory", args, format);
}

async function cmdUnpublish(id: string | undefined, options: UnpublishOptions): Promise<void> {
  const format = parseOutputFormat(options.output);
  const provided = [options.memoryId, options.shareId, id].filter(Boolean);
  if (provided.length !== 1) {
    throw new Error("unpublish: provide exactly one of --memory-id, --share-id, or positional id");
  }
  const args: Record<string, unknown> = {};
  if (options.memoryId) {
    args.memoryId = options.memoryId;
  } else if (options.shareId) {
    args.shareId = options.shareId;
  } else {
    args.memoryId = id;
  }
  await callAndPrint("unpublish_memory", args, format);
}

async function cmdSubjects(query: string[], options: SubjectsOptions): Promise<void> {
  const format = parseOutputFormat(options.output);
  const args: Record<string, unknown> = { query: query.join(" ") };
  const topK = parseIntegerOption(options.topK, "--top-k");
  if (topK !== undefined) args.topK = topK;
  const space = await resolveSpaceWithRepoDefault(options, "subjects");
  if (space) args.space = space;
  await callAndPrint("search_subjects", args, format);
}

async function cmdMemories(subjectIds: string[], options: MemoriesOptions): Promise<void> {
  const format = parseOutputFormat(options.output);
  const args: Record<string, unknown> = { subjectIds };
  if (options.query) args.query = options.query;
  const space = await resolveSpaceWithRepoDefault(options, "memories");
  if (space) args.space = space;
  await callAndPrint("search_memories_in_subjects", args, format);
}

async function cmdNetwork(pairId: string, options: NetworkOptions): Promise<void> {
  const format = parseOutputFormat(options.output);
  const args: Record<string, unknown> = { pairId };
  const limit = parseIntegerOption(options.limit, "--limit");
  if (limit !== undefined) args.limit = limit;
  const space = await resolveSpaceWithRepoDefault(options, "network");
  if (space) args.space = space;
  await callAndPrint("get_memory_network", args, format);
}

async function cmdFriends(options: CommonOptions): Promise<void> {
  await callAndPrint("list_friends", {}, parseOutputFormat(options.output));
}

async function cmdKnowledgeGraphs(options: CommonOptions): Promise<void> {
  await callAndPrint("list_spaces", {}, parseOutputFormat(options.output));
}

async function cmdMyMemories(options: MyMemoriesOptions): Promise<void> {
  const args: Record<string, unknown> = {};
  const limit = parseIntegerOption(options.limit, "--limit");
  if (limit !== undefined) args.limit = limit;
  const offset = parseIntegerOption(options.offset, "--offset");
  if (offset !== undefined) args.offset = offset;
  if (options.source) args.source = options.source;
  const archived = archiveListFilter(options, "my-memories");
  if (archived) args.archived = archived;
  const space = await resolveSpaceWithRepoDefault(options, "my-memories");
  if (space) args.space = space;
  await callAndPrint("list_memories", args, parseOutputFormat(options.output));
}

async function cmdSubjectEdges(subjectId: string, options: SubjectEdgesOptions): Promise<void> {
  const args: Record<string, unknown> = { subjectId };
  const space = await resolveSpaceWithRepoDefault(options, "subject-edges");
  if (space) args.space = space;
  const limit = parseIntegerOption(options.limit, "--limit");
  if (limit !== undefined) args.limit = limit;
  const minWeight = parseNumberOption(options.minWeight, "--min-weight");
  if (minWeight !== undefined) args.minWeight = minWeight;
  await callAndPrint("get_subject_edges", args, parseOutputFormat(options.output));
}

async function cmdGraphSharing(options: GraphSharingOptions): Promise<void> {
  if (!!options.enable === !!options.disable) {
    throw new Error("sharing: provide exactly one of --enable or --disable");
  }
  const args: Record<string, unknown> = {
    publicSubscriptionsEnabled: !!options.enable,
  };
  if (options.title !== undefined) args.title = options.title;
  if (options.description !== undefined) args.description = options.description;
  await callAndPrint("set_space_sharing", args, parseOutputFormat(options.output));
}

async function cmdDelete(memoryId: string, options: DeleteOptions): Promise<void> {
  if (!options.confirm) {
    throw new Error("delete: pass --confirm to permanently delete this memory");
  }
  const args: Record<string, unknown> = { memoryId, confirm: true };
  const space = await resolveSpaceWithRepoDefault(options, "delete");
  if (space) args.space = space;
  await callAndPrint("delete_memory", args, parseOutputFormat(options.output));
}

// cmdSetArchived archives (hides from recall and search, reversibly) or
// restores memories through set_memory_archived (DITTO-4035).
async function cmdSetArchived(archived: boolean, memoryIds: string[], options: ArchiveOptions): Promise<void> {
  const args: Record<string, unknown> = { memoryIds, archived };
  const space = await resolveSpaceWithRepoDefault(options, "archive");
  if (space) args.space = space;
  await callAndPrint("set_memory_archived", args, parseOutputFormat(options.output), true);
}

interface StatusReport {
  session?: { id: string; name?: string; source: "env" | "config" };
  defaultEndpoint?: string;
  profile?: { name: string; source: "flag" | "env" | "active"; endpoint?: string; count: number };
  package: string;
  version: string;
  endpoint: string;
  apiKey: { present: boolean; source: ApiKeySource };
  hotkey?: { address: string; source: string };
  hotkeyError?: string;
  agent?: {
    enabled: boolean;
    accountID?: string;
    userID?: string;
    caller?: string;
    claimURL?: string;
  };
  tools?: string[];
  toolsError?: string;
  connect?: { ok: boolean; error?: string };
}

async function cmdStatus(options: CommonOptions): Promise<void> {
  const format = parseOutputFormat(options.output);

  const [{ key, source }, stored, session] = await Promise.all([
    resolveApiKey(),
    readStoredAuth(),
    resolveActiveSession(),
  ]);
  const report: StatusReport = {
    package: packageName,
    version: packageVersion,
    endpoint: mcpServerURL(),
    apiKey: { present: !!key, source },
  };
  if (session) report.session = { id: session.id, name: session.name, source: session.source };
  // A saved hotkey login is a login too: search, fetch and chat sign with it.
  // Reported only if the saved reference still loads to that address.
  if (!key && stored?.hotkey?.address) {
    try {
      const { loadStoredHotkey } = await import("./gamma/credential.js");
      await loadStoredHotkey(stored.hotkey, false);
      report.hotkey = { address: stored.hotkey.address, source: stored.hotkey.source };
    } catch (err) {
      report.hotkeyError = err instanceof Error ? err.message : String(err);
    }
  }
  const profile = await selectedProfile();
  if (profile.profile.endpoint) report.defaultEndpoint = profile.profile.endpoint;
  if (!profile.implicit || profile.source !== "active") {
    report.profile = { name: profile.name, source: profile.source, endpoint: profile.profile.endpoint, count: Object.keys(stored?.profiles ?? {}).length };
  }
  if (source === "config" && stored?.agentMode) {
    report.agent = {
      enabled: true,
      accountID: stored.agentAccountID,
      userID: stored.agentUserID,
      caller: stored.agentCaller,
      claimURL: stored.claimURL,
    };
  }

  if (key) {
    try {
      const client = await getClient();
      try {
        // The initialize handshake inside getClient() succeeded, so the
        // connection is healthy. tools/list is a separate probe that may fail
        // (e.g. the server returns an empty body) without the account being unusable.
        report.connect = { ok: true };
        try {
          const tools = await client.listTools();
          report.tools = tools.tools.map((t) => t.name);
        } catch (err) {
          report.toolsError = err instanceof Error ? err.message : String(err);
        }
      } finally {
        await client.close();
      }
    } catch (err) {
      report.connect = { ok: false, error: err instanceof Error ? err.message : String(err) };
      process.exitCode = 1;
    }
  } else if (!report.hotkey) {
    process.exitCode = 1;
  }

  if (format === "json" || format === "raw") {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  const lines = [
    `${report.package} ${report.version}`,
    `endpoint:  ${report.endpoint}`,
    `api key:   ${report.apiKey.present ? "set" : "MISSING"}  (source: ${report.apiKey.source})`,
  ];
  if (report.hotkeyError) {
    lines.push(`hotkey:    saved login no longer loads (${report.hotkeyError}); run 'heyditto login --hotkey' again`);
  } else if (report.hotkey) {
    lines.push(`hotkey:    ${report.hotkey.address}  (source: ${report.hotkey.source}; search, fetch, chat and terms sign with it; API-key commands need 'heyditto login')`);
  } else if (!report.apiKey.present) {
    lines.push(``, `Run 'heyditto login' to sign in through your browser, 'heyditto init --json' for no-human agent setup, or get a key at ${newKeyURL()} and run 'heyditto login <key>'.`);
  } else if (report.tools) {
    lines.push(`tools:     ${report.tools.join(", ")}`);
  } else if (report.toolsError) {
    lines.push(`connect:   ok`, `tools:     unavailable (tools/list failed: ${report.toolsError})`);
  } else if (report.connect && !report.connect.ok) {
    lines.push(`connect:   FAILED - ${report.connect.error}`);
  }
  if (report.profile) lines.push(`profile:   ${report.profile.name}${report.profile.source === "env" ? "  (DITTO_PROFILE)" : report.profile.source === "flag" ? "  (--profile)" : ""}`);
  if (report.defaultEndpoint) lines.push(`endpoint:  ${report.defaultEndpoint}  (default for heyditto claude / codex)`);
  if (report.agent?.claimURL) {
    lines.push(`agent:     unclaimed (${report.agent.caller || "agent"})`, `claim:     ${report.agent.claimURL}`);
  }
  if (report.session) {
    const pinned = report.session.source === "env" ? "  [DITTO_SESSION_ID]" : "";
    lines.push(`session:   ${report.session.id}${report.session.name ? ` (${report.session.name})` : ""}${pinned}`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

async function cmdConsent(options: CommonOptions & { wait?: boolean; open?: boolean }): Promise<void> {
  const format = parseOutputFormat(options.output);
  const stored = await readStoredAuth();
  const client = await getClient();
  try {
    const outcome = await runConsent(client, {
      wait: options.wait !== false,
      open: options.open !== false && process.stdout.isTTY === true,
      json: format === "json",
      claimURL: stored?.agentMode ? stored.claimURL : undefined,
    }, {
      out: (text) => process.stdout.write(text),
      err: (text) => process.stderr.write(text),
      openURL: openInBrowser,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: () => Date.now(),
    });
    // A person still has to act: claim the agent first.
    if (outcome === "needs_claim") process.exitCode = 2;
  } finally {
    await client.close().catch(() => undefined);
  }
}

function cmdConfig(options: CommonOptions): void {
  parseOutputFormat(options.output); // accepted; output is always JSON
  const config = {
    mcpServers: {
      ditto: {
        url: mcpServerURL(),
        headers: { Authorization: "Bearer ${DITTO_API_KEY}", ...clientHeaders() },
      },
    },
    notes: { apiBase: apiBaseURL(), newKey: newKeyURL() },
  };
  process.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
}

// These commands mirror the MCP space & subscription tools. Subscriptions only ever
// cover other users' public spaces by @username; they do not modify your own
// space or an app space.
async function cmdSpacesCreate(
  nameParts: string[],
  options: SpaceCreateOptions,
): Promise<void> {
  const parent = options.parent?.trim();
  const app = options.app?.trim();
  if (options.parent !== undefined && !parent) {
    throw new Error("spaces create: --parent must not be empty");
  }
  if (options.app !== undefined && !app) {
    throw new Error("spaces create: --app must not be empty");
  }
  if (parent && app) {
    throw new Error("spaces create: pass either --parent or --app, not both");
  }
  const args: Record<string, unknown> = { name: nameParts.join(" ") };
  const description = options.description?.trim();
  if (description) args.description = description;
  if (parent) args.parent = parent;
  if (app) args.app = app;
  await callAndPrint(
    "create_space",
    args,
    parseOutputFormat(options.output),
  );
}

async function cmdGraphsList(options: CommonOptions): Promise<void> {
  await callAndPrint(
    "list_space_subscriptions",
    {},
    parseOutputFormat(options.output),
  );
}

async function cmdGraphsSubscribers(options: CommonOptions): Promise<void> {
  await callAndPrint(
    "list_space_subscriptions",
    { include: "subscribers" },
    parseOutputFormat(options.output),
  );
}

async function cmdGraphsAdd(username: string, options: CommonOptions): Promise<void> {
  await callAndPrint(
    "set_space_subscription",
    { username, subscribed: true },
    parseOutputFormat(options.output),
  );
}

async function cmdGraphsRemove(username: string, options: CommonOptions): Promise<void> {
  await callAndPrint(
    "set_space_subscription",
    { username, subscribed: false },
    parseOutputFormat(options.output),
  );
}

function addExamples(command: Command, examples: string): Command {
  return command.addHelpText("after", `\nExamples:\n${examples}`);
}

function buildProgram(): Command {
  const program = new Command();

  program
    .name("heyditto")
    .description("Save, search, fetch, and traverse Ditto memories from the shell.")
    .version(packageVersion, "-v, --version", "print the CLI version")
    .option("--no-auto-update", "disable background CLI updates for this invocation")
    .helpCommand("help [command]", "show help for a command")
    .enablePositionalOptions()
    .showHelpAfterError()
    .addHelpText(
      "after",
      `
Notes:
  Use 'heyditto' for this CLI. On macOS, /usr/bin/ditto is Apple's
  separate file-copy utility.

Environment:
  DITTO_API_KEY     Optional override, taking precedence over the saved key.
  DITTO_API_BASE    Optional API base URL. Defaults to https://api.heyditto.ai.
  DITTO_APP_BASE    Optional web app URL for browser pages. Defaults to https://app.heyditto.ai.
  DITTO_DEVELOPER_BASE  Optional developer console URL (endpoints). Defaults to https://developer.heyditto.ai.
  DITTO_SESSION_ID  Optional explicit MCP session id sent as X-Ditto-Session-Id (see 'session').
  DITTO_CONFIG_DIR  Optional config directory. Defaults to $XDG_CONFIG_HOME/heyditto/cli
                    or ~/.config/heyditto/cli.

Coding agents:
  heyditto claude / codex / grok launch the agent through one of your Ditto
  inference endpoints with a temporary key that is revoked when it exits, so
  every session becomes its own thread with full traces in the Ditto app.
  First run with no login? They open your browser to sign in (or create an
  account) and pick an endpoint — no setup needed:
    npx @heyditto/cli@latest claude
`,
    );

  addExamples(
    program
      .command("save")
      .description("save a memory")
      .summary("save a memory")
      .argument("[content...]", "memory content (or use --content-file)")
      .option("--content-file <path>", "read memory content from a UTF-8 file")
      .option("--source <source>", "memory source (default: [memory].default_source or \"cli\")")
      .option("--source-context <context>", "source context, such as a filename")
      .option(
        "--response <text>",
        "optional assistant side of the exchange; enables memory-network growth",
      )
      .option(
        "--vendor-id <id>",
        "caller-stable id for deduplication (e.g. session::turn-id)",
      )
      .addOption(
        new Option("--routing <mode>", "optional destination routing mode").choices([
          "auto",
          "manual",
        ]),
      )
      .option("--topic <topic>", "optional short project/topic routing hint")
      .option("--metadata <json>", "structured caller metadata as a JSON object (merged with [memory].metadata)")
      .option("--metadata-file <path>", "read structured caller metadata JSON object from a file")
      .option("--related <id>", "related memory id (repeatable)", collectOption)
      .option("--importance <1-10>", "how much this matters; 8 or more on a decision, constraint or standing_rule flags it to agents")
      .option("--kind <kind>", `what this is: ${MEMORY_KINDS.join(", ")}`)
      .option("--repo <owner/name>", "GitHub repository this is about (repeatable)", collectOption)
      .option("--agent <name>", "agent that wrote this (detected in Claude Code, Codex and Cursor)")
      .option("--no-hooks", "skip repository [memory.hooks] for this invocation")
      .addOption(spaceAliasOption())
      .addOption(outputOption())
      .action(cmdSave),
    `  heyditto save "Project X uses Bun + SolidJS"
  heyditto save "Keep the Report message button: Google Play requires it" --kind decision --importance 10 --repo acme/app
  heyditto save --content-file note.md --source document --metadata '{"kind":"spec","repo":"backend"}' --space work`,
  );

  addExamples(
    program
      .command("search")
      .description("search private memories, optionally public spaces")
      .summary("search private memories, optionally public spaces")
      .argument("<query...>", "one or more search queries")
      .option("--include-public", "include public DittoHub memories")
      .option("--filter-username <username>", "scope public results to a username")
      .option("--limit <number>", "maximum memories to return per query (default 5, max 50)")
      .option("--min-similarity <number>", "minimum semantic similarity threshold from 0 to 1")
      .option("--since <expression>", 'time lower bound, e.g. "last week", "30d", "2026-03"')
      .option("--until <expression>", 'time upper bound, e.g. "2026-04"')
      .option("--timezone <iana>", 'IANA timezone, e.g. "America/New_York"')
      .option("--filter <json>", "structured filter object as JSON")
      .option("--no-hooks", "skip repository [memory.hooks] for this invocation")
      .addOption(spaceAliasOption())
      .addOption(outputOption())
      .action(cmdSearch),
    `  heyditto search "typescript preferences"
  heyditto search "launch notes" --include-public --filter-username peyton`,
  );

  addExamples(
    program
      .command("aggregate")
      .alias("aggregate_memories")
      .description("count and group memories by source, time, subject or theme")
      .summary("count and group memories")
      .argument("<group-by>", 'dimension to group by: "source", "cluster", "subject", "week", "month", "year"')
      .option(
        "--metrics <metric>",
        "metric to compute (repeatable); e.g. count, sum",
      )
      .option("--limit <number>", "maximum groups to return (default 50, max 500)")
      .option("--since <expression>", 'time lower bound, e.g. "last week", "30d"')
      .option("--until <expression>", 'time upper bound')
      .option("--timezone <iana>", 'IANA timezone')
      .option("--filter <json>", "structured filter object as JSON")
      .addOption(spaceAliasOption())
      .addOption(legacyKgOption())
      .addOption(outputOption())
      .action(cmdAggregate),
    `  heyditto aggregate source --limit 20 --output json
  heyditto aggregate week --since "last month" --timezone America/New_York`,
  );

  program
    .command("fetch")
    .description("fetch memories by id")
    .summary("fetch memories by id")
    .argument("<id...>", "memory ids or public share ids")
    .addOption(memoryFormatOption())
    .addOption(spaceAliasOption())
    .addOption(outputOption())
    .action(cmdFetch);

  program
    .command("list")
    .description("list memories or public publishes")
    .summary("list memories or public publishes")
    .option("--username <username>", "list public DittoHub publishes for a username")
    .option("--limit <number>", "maximum number of results")
    .option("--offset <number>", "result offset")
    .option("--source <source>", "filter by memory source")
    .option("--archived", "list only archived memories")
    .option("--include-archived", "include archived memories")
    .option("--min-importance <1-10>", "only labeled memories at least this important, most important first")
    .option("--kind <kind>", `only this kind: ${MEMORY_KINDS.join(", ")}`)
    .option("--repo <owner/name>", "only memories tagged with this repository (repeatable)", collectOption)
    .option("--only-repos", "with --repo: leave out memories also tagged with another repository")
    .addOption(spaceAliasOption())
    .addOption(outputOption())
    .action(cmdList);

  program
    .command("my-memories")
    .alias("list_my_memories")
    .description("list only your saved memories")
    .summary("list only your saved memories")
    .option("--limit <number>", "maximum number of results")
    .option("--offset <number>", "result offset")
    .option("--source <source>", "filter by memory source")
    .option("--archived", "list only archived memories")
    .option("--include-archived", "include archived memories")
    .addOption(spaceAliasOption())
    .addOption(outputOption())
    .action(cmdMyMemories);

  program
    .command("update")
    .description("update a saved memory")
    .summary("update a saved memory")
    .argument("<id>", "memory id")
    .option("--content <text>", "replacement memory content")
    .option("--content-file <path>", "path to replacement memory content")
    .option("--title <title>", "memory title")
    .option("--importance <0-10>", "how much this matters, 1-10; 0 clears it")
    .option("--kind <kind>", `what this is: ${MEMORY_KINDS.join(", ")}`)
    .option("--repo <owner/name>", "replace the repositories this is about (repeatable)", collectOption)
    .option("--clear-repos", "remove every repository tag")
    .option("--agent <name>", "agent that wrote this")
    .option("--metadata <json>", "replacement caller JSON metadata object ({} clears)")
    .option("--metadata-file <path>", "read replacement caller JSON metadata object from a file")
    .option("--source-context <context>", "source context")
    .option("--edits-json <json>", "structured block edits as JSON")
    .option("--edits-file <path>", "path to structured block edits JSON")
    .option("--base-revision <number>", "base memory revision")
    .option("--no-hooks", "skip repository [memory.hooks] for this invocation")
    .addOption(spaceAliasOption())
    .addOption(outputOption())
    .addHelpText(
      "after",
      `
Examples:
  heyditto update <memory-id> --content-file revised.md --output json
  heyditto update <memory-id> --metadata '{"status":"verified"}' --output json
  heyditto update <memory-id> --edits-file edits.json --base-revision 3 --output json`,
    )
    .action(cmdUpdate);

  program
    .command("publish")
    .description("publish a memory to DittoHub")
    .summary("publish a memory to DittoHub")
    .argument("<id>", "memory id")
    .option("--title <title>", "public title")
    .option(
      "--privacy-mode <mode>",
      "privacy mode: scan_and_block, scan_and_warn, or scan_and_redact",
    )
    .addOption(
      new Option("--visibility <visibility>", "share visibility").choices([
        "public",
        "friends",
        "shared",
      ]),
    )
    .option(
      "--shared-with <username>",
      "share with specific Ditto username (repeatable; implies --visibility shared)",
      collectOption,
    )
    .addOption(outputOption())
    .action(cmdPublish);

  program
    .command("unpublish")
    .description("remove an existing public share")
    .summary("remove an existing public share")
    .argument("[id]", "memory id")
    .option("--memory-id <id>", "memory id")
    .option("--share-id <id>", "share id")
    .addOption(outputOption())
    .action(cmdUnpublish);

  program
    .command("delete")
    .alias("delete_memory")
    .description("permanently delete a saved memory")
    .summary("permanently delete a saved memory")
    .argument("<memory-id>", "memory id")
    .requiredOption("--confirm", "confirm permanent deletion")
    .addOption(spaceAliasOption())
    .addOption(legacyKgOption())
    .addOption(outputOption())
    .action(cmdDelete);

  program
    .command("archive")
    .alias("archive_memory")
    .description("archive memories: hide them from recall and search without deleting them")
    .summary("archive memories (reversible hide)")
    .argument("<memory-id...>", "memory ids (up to 20)")
    .addOption(spaceAliasOption())
    .addOption(legacyKgOption())
    .addOption(outputOption())
    .addHelpText(
      "after",
      `
Archived memories stay saved and can be read by id. Restore with 'heyditto unarchive'.
Find them with 'heyditto my-memories --archived'. To remove a memory for good, use 'heyditto delete'.

Examples:
  heyditto archive <memory-id> <memory-id>
  heyditto my-memories --archived --output json`,
    )
    .action((ids: string[], options: ArchiveOptions) => cmdSetArchived(true, ids, options));

  program
    .command("unarchive")
    .alias("unarchive_memory")
    .description("restore archived memories so recall and search use them again")
    .summary("restore archived memories")
    .argument("<memory-id...>", "memory ids (up to 20)")
    .addOption(spaceAliasOption())
    .addOption(legacyKgOption())
    .addOption(outputOption())
    .action((ids: string[], options: ArchiveOptions) => cmdSetArchived(false, ids, options));

  program
    .command("subjects")
    .description("search the subject graph")
    .summary("search the subject graph")
    .argument("<query...>", "subject search query")
    .option("--top-k <number>", "maximum number of subjects")
    .addOption(spaceAliasOption())
    .addOption(outputOption())
    .action(cmdSubjects);

  program
    .command("subject-edges")
    .alias("get_subject_edges")
    .description("list related subjects for a subject")
    .summary("list related subjects for a subject")
    .argument("<subject-id>", "subject id")
    .addOption(spaceAliasOption())
    .addOption(legacyKgOption())
    .option("--limit <number>", "maximum number of related subjects")
    .option("--min-weight <number>", "minimum edge weight from 0 to 1")
    .addOption(outputOption())
    .action(cmdSubjectEdges);

  program
    .command("memories")
    .description("fetch memory previews for subjects")
    .summary("fetch memory previews for subjects")
    .argument("<subject-id...>", "subject ids")
    .option("--query <query>", "optional search query")
    .addOption(spaceAliasOption())
    .addOption(outputOption())
    .action(cmdMemories);

  program
    .command("network")
    .description("traverse related memories")
    .summary("traverse related memories")
    .argument("<pair-id>", "memory pair id")
    .option("--limit <number>", "maximum number of related memories")
    .addOption(spaceAliasOption())
    .addOption(outputOption())
    .action(cmdNetwork);

  program
    .command("friends")
    .alias("list_friends")
    .description("list Ditto friends")
    .summary("list Ditto friends")
    .addOption(outputOption())
    .action(cmdFriends);

  program
    .command("knowledge-graphs")
    .alias("list_knowledge_graphs")
    .alias("list_spaces")
    .description("list readable spaces")
    .summary("list readable spaces")
    .addOption(outputOption())
    .action(cmdKnowledgeGraphs);

  program
    .command("graph-sharing")
    .alias("set_knowledge_graph_sharing")
    .alias("set_space_sharing")
    .description("configure whether others can subscribe to your space")
    .summary("configure space sharing")
    .option("--enable", "allow public subscriptions to your space")
    .option("--disable", "disable public subscriptions to your space")
    .option("--title <title>", "subscribable space title")
    .option("--description <description>", "subscribable space description")
    .addOption(outputOption())
    .action(cmdGraphSharing);

  const spaces = program
    .command("spaces")
    .alias("graphs")
    .description("create and manage Ditto spaces and subscriptions")
    .summary("create and manage spaces and subscriptions")
    .showHelpAfterError()
    .addHelpText(
      "after",
      `
Subscriptions cover other users' public spaces by @username. They do not modify
your own space or an app space.`,
    );

  addExamples(
    spaces
      .command("create")
      .description("create a Ditto space you own (standalone, sub-space, or app-owned)")
      .argument("<name...>", "space name")
      .option("--description <text>", "optional short description (max 1000 characters)")
      .option(
        "--parent <alias>",
        "parent space alias (e.g. acme/cases) to create a sub-space under; requires write/admin on parent",
      )
      .option(
        "--app <appId>",
        "create the space OWNED BY one of your apps (an app can own many spaces)",
      )
      .addOption(outputOption())
      .action(cmdSpacesCreate),
    `  heyditto spaces create "Trial Prep"
  heyditto spaces create "Case 42" --parent acme/cases --description "Trial prep notes"`,
  );

  spaces
    .command("list")
    .description("list public spaces you're subscribed to")
    .addOption(outputOption())
    .action(cmdGraphsList);

  spaces
    .command("available")
    .alias("list_spaces")
    .alias("list_knowledge_graphs")
    .description("list readable spaces")
    .addOption(outputOption())
    .action(cmdKnowledgeGraphs);

  spaces
    .command("add")
    .description("subscribe to a public space")
    .argument("<username>", "public space username, with or without @")
    .addOption(outputOption())
    .action(cmdGraphsAdd);

  spaces
    .command("remove")
    .description("unsubscribe from a public space")
    .argument("<username>", "public space username, with or without @")
    .addOption(outputOption())
    .action(cmdGraphsRemove);

  spaces
    .command("subscribers")
    .description("list who is subscribed to your space")
    .addOption(outputOption())
    .action(cmdGraphsSubscribers);

  spaces
    .command("sharing")
    .alias("set_space_sharing")
    .alias("set_knowledge_graph_sharing")
    .description("configure whether others can subscribe to your space")
    .option("--enable", "allow public subscriptions to your space")
    .option("--disable", "disable public subscriptions to your space")
    .option("--title <title>", "subscribable space title")
    .option("--description <description>", "subscribable space description")
    .addOption(outputOption())
    .action(cmdGraphSharing);

  const callToolChecked = (name: string, args: Record<string, unknown>, output: string | undefined) =>
    callAndPrint(name, args, parseOutputFormat(output), true);
  registerSpaceManagementCommands(spaces, addExamples, outputOption, callToolChecked);

  program
    .command("init")
    .description("initialize a claimable agent account")
    .argument("[workspace...]", "public workspaces to subscribe to")
    .addOption(new Option("--agent", "create a free, claimable agent account").hideHelp())
    .option("--name <name>", "agent name")
    .addOption(new Option("--agent-caller <name>", "agent name").hideHelp())
    .addOption(
      new Option("--subscribe <workspace>", "public workspaces to subscribe to")
        .argParser((value, previous: string[] | undefined) => [...(previous ?? []), value]),
    )
    .option("--json", "print machine-readable output")
    .addOption(hiddenOutputOption())
    .action(cmdInit);

  program
    .command("login")
    .description("sign in through your browser (device flow) or save an API key")
    .argument("[key]", "Ditto API key (omit to sign in through the browser)")
    .option("--paste", "open the key creation page and paste a key instead of the device flow")
    .option("--stdin", "read the API key from stdin")
    .option("--headless", "start device login in the background, print the sign-in URL and code, and exit immediately (default when stdin is not a TTY)")
    .option("--wait", "wait in the foreground for browser approval even without a TTY")
    .option("--no-open", "do not automatically open the sign-in URL in a local browser")
    .option("--json", "print machine-readable JSON output")
    .option("--keys", "also let this sign-in manage your provider keys ('heyditto keys')")
    .option("--permission <id>", "ask for a scope or group wildcard on the consent screen; repeatable (e.g. files:trash, files:*)", (v: string, prev: string[] = []) => [...prev, v])
    .option("--hotkey <wallet/hotkey>", "log in with a Bittensor hotkey from a btcli wallet (saves the wallet reference, never the key)")
    .option("--hotkey-file <path>", "log in with an unencrypted btcli hotkey file")
    .option("--hotkey-env", "log in with the hotkey in DITTO_HOTKEY_MNEMONIC or DITTO_HOTKEY_SEED (read again on every command)")
    .option("--wallet-path <dir>", "btcli wallets directory for --hotkey (default: BT_WALLET_PATH or ~/.bittensor/wallets)")
    .addOption(new Option("--crypto <scheme>", "key scheme for --hotkey-env").choices(["sr25519", "ed25519"]))
    .option("--bind", "bind the hotkey to its coldkey's Ditto account, without asking; the coldkey signs a one-time challenge (another coldkey than the on-chain owner needs --coldkey)")
    .option("--no-bind", "keep the hotkey as its own account, without asking")
    .option("--coldkey <ss58>", "with --bind: the coldkey to bind to, when Ditto cannot find it")
    .option("--coldkey-wallet <name>", "with --bind: sign the challenge here with this btcli wallet's coldkey file (password typed at the terminal, or DITTO_COLDKEY_PASSWORD; never saved)")
    .option("--coldkey-signature <hex>", "with --bind and --bind-challenge: the coldkey's signature over a challenge an earlier run printed (btcli wallet sign output)")
    .option("--bind-challenge <id>", "with --coldkey-signature: the challenge id that signature is for")
    .addOption(new Option("--coldkey-crypto <scheme>", "with --coldkey-signature: the coldkey's key scheme (default sr25519)").choices(["sr25519", "ed25519"]))
    .option("--accept-terms", "accept Ditto's terms without the I agree prompt (recorded as a flag acceptance)")
    .addOption(new Option("--services <url>", "services document URL for a hotkey login").hideHelp())
    .addOption(new Option("--receiver <ss58>", "publisher hotkey to sign for (hotkey login)").hideHelp())
    .addOption(new Option("--allow-untrusted-origin", "with --services: sign for an API host outside heyditto.ai that you run (saved with this login)").hideHelp())
    .option("--approve <code>", "approve a browser sign-in code (ABCD-EFGH) with the hotkey login you already have; asks at a terminal")
    .option("--yes", "with --approve: skip the confirmation")
    .option("--expires <duration>", "with --approve: how long that browser stays signed in (e.g. 24h, max 7d)")
    .addOption(hiddenOutputOption())
    .addHelpText("after", formatCLIPermissionHelp())
    .action(cmdLogin);

  installProfileHook(program);
  registerEndpointCommands(program, addExamples, outputOption);
  registerKeyCommands(program, addExamples, outputOption);
  registerProfileCommands(program, addExamples, outputOption);
  registerAppCommands(program, addExamples, outputOption);
  registerOrgCommands(program, addExamples, outputOption, orgOption,
    (name, args, output) => callAndPrint(name, args, parseOutputFormat(output), true));
  registerGarden(program, outputOption,
    (name, args, output, render) => callToolRendered(name, args, parseOutputFormat(output), render), withMcp);
  registerTodos(program, withMcp);
  registerReviewCommands(program, addExamples, outputOption, orgOption);
  registerMergeCommands(program, addExamples, outputOption, orgOption);
  registerComputerCommands(program, addExamples, outputOption);
  registerVMCommands(program, addExamples, outputOption, orgOption);
  registerSelfUpdateCommands(program, outputOption);
  registerHostCommands(program, addExamples);
  registerConversationCommands(program, addExamples);
  registerFileCommands(program, addExamples, withMcp);
  registerPartnerCommands(program, addExamples, withMcp);
  registerHarnessCommands(program, addExamples);
  registerRelayCommands(program);
  registerT3Commands(program);
  registerMcpConfigCommand(program);
  registerToolsCommands(program, addExamples, outputOption);
  registerMsgCommands(program, addExamples, outputOption);
  registerSubnetDiscordCommands(program, addExamples, withMcp);
  registerCodexAppCommand(program, addExamples);
  registerSessionCommands(program, addExamples);
  registerTeleportCommands(program, addExamples);
  registerForkCommand(program, addExamples);
  registerConfigCommands(program, addExamples, withMcp);
  registerMemoryCommands(program, addExamples, withMcp);
  registerWorkflowCommands(program, addExamples, outputOption,
    (name, args, output, render) => callToolRendered(name, args, parseOutputFormat(output), render));
  registerCodeCommands(program, addExamples, outputOption,
    (name, args, output, render) => callToolRendered(name, args, parseOutputFormat(output), render));
  registerGammaCommands(program, addExamples);
  registerAccountCommands(program, addExamples);
  registerLocalSlackCommands(program, addExamples, outputOption);
  registerSovereignCommands(program, addExamples, outputOption);

  addExamples(
    addChatOptions(program
      .command("chat")
      .description("send one prompt and print the answer (hotkey login: Ditto Router, billed to the hotkey's account; API-key login: your Main Agent)")
      .argument("<prompt...>", "the prompt"))
      .option("--agent <id>", "API-key login: agent to ask (default: main)")
      .addOption(outputOption())
      .action(async (parts: string[], options: ChatOptions) => {
        const prompt = parts.join(" ");
        const credential = await resolveCredential();
        if (credential.kind === "hotkey") {
          if (options.agent) throw new Error("--agent applies to an API-key login; a hotkey chat goes to Ditto Router");
          const hotkeyOutput = options.output === "json" ? "json" : options.output === undefined || options.output === "text" || options.output === "markdown" ? "text" : undefined;
          if (!hotkeyOutput) throw new Error("--output for a hotkey chat is text or json");
          const o = { ...options, output: hotkeyOutput };
          const limits = await checkChatOptions(prompt, o);
          const { storedHotkeyClient } = await import("./gamma/credential.js");
          const { runChat } = await import("./gamma/commands.js");
          await runChat(await storedHotkeyClient(credential.stored), prompt, o, limits);
          return;
        }
        if (credential.kind === "none") {
          throw new Error("not logged in. Run `heyditto login --hotkey <wallet>/<hotkey>` to chat with a Bittensor hotkey, or `heyditto login` to ask your Main Agent.");
        }
        if (options.model || options.session || options.newSession || options.stream === false || options.streamTimeout || options.idleTimeout) {
          throw new Error("--model, --session, --new-session, --no-stream and the timeouts apply to a hotkey login; with an API key, chat asks your Main Agent (see heyditto agents send)");
        }
        if (!prompt.trim()) throw new Error("the prompt is empty");
        const args: Record<string, unknown> = { message: prompt };
        if (options.agent) args.agent = options.agent;
        await callToolRendered<AgentMessageResult>("send_message_to_agent", args, parseOutputFormat(options.output), printAgentMessage);
      }),
    `  heyditto chat "what did I decide about the launch?"
  heyditto chat --new-session "start a fresh thread"      # hotkey login
  heyditto chat --model openai/gpt-6-luna --no-stream "hi"   # hotkey login`,
  );

  addExamples(
    program
      .command("feedback")
      .description("send a diagnostic report or feature request to the Ditto team")
      .argument("[report]", "report text (or use --file)")
      .requiredOption("--title <title>", "short report title")
      .option("--file <path>", "read report text from a UTF-8 file")
      .option("--tool <name>", "Ditto tool involved")
      .option("--error <message>", "error observed, with private data removed")
      .option("--expected <text>", "expected behavior")
      .option("--include-recent-traces", "include recent request diagnostics from this session")
      .addOption(outputOption())
      .action(async (report: string | undefined, options: {
        title: string; file?: string; tool?: string; error?: string; expected?: string;
        includeRecentTraces?: boolean; output?: string;
      }) => {
        if (report !== undefined && options.file !== undefined) {
          throw new Error("feedback: use report text or --file, not both");
        }
        if (report === undefined && options.file === undefined) {
          throw new Error("feedback: provide report text or --file");
        }
        if (!options.title.trim()) throw new Error("feedback: title cannot be empty");
        const text = options.file ? await readFile(options.file, "utf8") : report!;
        if (!text.trim()) throw new Error("feedback: report text cannot be empty");
        await callAndPrint("submit_feedback", {
          title: options.title.trim(), report: text,
          ...(options.tool ? { tool_name: options.tool } : {}),
          ...(options.error ? { error: options.error } : {}),
          ...(options.expected ? { expected: options.expected } : {}),
          include_recent_traces: options.includeRecentTraces === true,
        }, parseOutputFormat(options.output), true);
      }),
    `  heyditto feedback "The search tool timed out twice" --title "Search timeouts"
  heyditto feedback --file ./report.txt --title "Missing capability" --include-recent-traces`,
  );

  const agents = program
    .command("agents")
    .description("list and talk to your Ditto agents (connected chats and model endpoints are not agents)")
    .summary("list and message Ditto agents");
  addExamples(
    agents
      .command("list", { isDefault: true })
      .description("list Ditto agents: your Main Agent and the agents you created, or a space's")
      .addOption(spaceOption())
      .addOption(outputOption())
      .action(async (options: AgentChatOptions) => {
        await callToolRendered("list_agents", agentChatArgs(options), parseOutputFormat(options.output), printAgents);
      }),
    `  heyditto agents
  heyditto agents --space acme/research --output json`,
  );
  addExamples(
    agents
      .command("threads [agent]")
      .description("list one agent's threads (default: Main Agent)")
      .addOption(spaceOption())
      .addOption(outputOption())
      .action(async (agent: string | undefined, options: AgentChatOptions) => {
        await callToolRendered("list_agent_threads", agentChatArgs({ ...options, agent }), parseOutputFormat(options.output), printAgentThreads);
      }),
    `  heyditto agents threads agent-research`,
  );
  addExamples(
    agents
      .command("read [thread]")
      .description("read recent exchanges in an agent's thread, newest first (default: Main Agent)")
      .option("--agent <id>", "agent id from heyditto agents")
      .option("--limit <n>", "exchanges to return (default 10, max 20)")
      .option("--cursor <cursor>", "cursor printed by the previous page, to read further back")
      .addOption(spaceOption())
      .addOption(outputOption())
      .action(async (thread: string | undefined, options: AgentChatOptions & { limit?: string; cursor?: string }) => {
        const args = agentChatArgs({ ...options, thread });
        const limit = parseIntegerOption(options.limit, "--limit");
        if (limit !== undefined) args.limit = limit;
        if (options.cursor) args.cursor = options.cursor;
        await callToolRendered<AgentThreadResult>("get_agent_thread", args, parseOutputFormat(options.output), printAgentThread);
      }),
    `  heyditto agents read --limit 5
  heyditto agents read <thread-id> --agent agent-research`,
  );
  addExamples(
    agents
      .command("send <message...>")
      .description("ask a Ditto agent (default: Main Agent) and print its answer; it runs with the agent's instructions, memory and apps, and bills as a normal message")
      .option("--agent <id>", "agent id from heyditto agents (default: main)")
      .option("--thread <id>", "continue a specific thread of the agent")
      .addOption(spaceOption())
      .option("--wait <seconds>", "how long to wait for the answer (default 45, max 300; 0 returns at once)")
      .option("--client-message-id <id>", "idempotency key: re-sending the same id does not queue a second message")
      .option("--output-schema <json|file>", "ask for the answer as JSON matching this JSON Schema object, and print that JSON")
      .addOption(outputOption())
      .action(async (parts: string[], options: AgentChatOptions) => {
        const args = { ...agentChatArgs(options), message: parts.join(" ") };
        if (options.outputSchema !== undefined) Object.assign(args, { output_schema: await readOutputSchema(options.outputSchema) });
        if (options.clientMessageId) Object.assign(args, { client_message_id: options.clientMessageId });
        await callToolRendered<AgentMessageResult>("send_message_to_agent", args, parseOutputFormat(options.output), printAgentMessage);
      }),
    `  heyditto agents send "what should I work on today?"
  heyditto agents send --space acme/research --wait 300 "what changed this week?"
  heyditto agents send --agent agent-seo --output-schema seo.schema.json "keywords for our launch post?"`,
  );
  addExamples(
    agents
      .command("message <message-id>")
      .description("check a message sent with heyditto agents send, and print the answer once it is ready")
      .option("--wait <seconds>", "wait up to this many seconds (max 300) for the answer")
      .addOption(outputOption())
      .action(async (messageId: string, options: AgentChatOptions) => {
        const args: Record<string, unknown> = { message_id: messageId };
        const wait = parseAgentWait(options.wait);
        if (wait !== undefined) args.wait_seconds = wait;
        await callToolRendered<AgentMessageResult>("get_agent_message", args, parseOutputFormat(options.output), printAgentMessage);
      }),
    `  heyditto agents message 6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b --wait 300`,
  );
  addExamples(
    agents
      .command("move <agent>")
      .description("move a custom Ditto agent (and its threads, memories, files, and endpoints) to another writable space")
      .requiredOption("--to <space>", "destination space alias (from heyditto spaces available), raw kgId, or \"main\" for your personal space")
      .addOption(spaceOption())
      .addOption(new Option("--output <format>", "output format").choices(["text", "json"]).default("text"))
      .action(async (agent: string, options: AgentMoveOptions) => {
        await cmdAgentMove(agent, options, withMcp);
      }),
    `  heyditto agents move 1787925927699 --to omniaura/ditto/subnet
  heyditto agents move "SN118 Bot" --to omniaura/ditto/subnet
  heyditto agents move 1787925927699 --space omniaura/ditto/subnet --to main`,
  );
  for (const [verb, archived] of [["archive", true], ["restore", false]] as const) {
    addExamples(
      agents
        .command(`${verb} <agent...>`)
        .description(
          archived
            ? "archive Ditto agents: they leave heyditto agents and the app's agent list, and their conversations are kept (the Main Agent cannot be archived)"
            : "restore archived Ditto agents to heyditto agents and the app's agent list",
        )
        .addOption(spaceOption())
        // Only text and json: the result is a per-agent status list the CLI
        // builds itself, so there is no raw tool response or markdown to show.
        .addOption(new Option("--output <format>", "output format").choices(["text", "json"]).default("text"))
        .action(async (ids: string[], options: AgentChatOptions) => {
          const format = options.output === "json" ? "json" : "text";
          const results = await withMcp(async (call) => {
            const out: AgentStatusChange[] = [];
            // One call per agent: a refused or unknown id is reported and the rest still run.
            for (const id of ids) {
              const { isError, text } = await call("update_agent", { ...agentChatArgs(options), agent: id, archived });
              out.push(agentStatusChange(id, isError, text));
            }
            return out;
          });
          if (format === "text") printAgentStatusChanges(verb, results);
          else process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
          if (results.some((r) => !r.ok)) process.exit(1);
        }),
      archived
        ? `  heyditto agents archive agent-research agent-scratch
  heyditto agents archive --space acme/research agent-old --output json`
        : `  heyditto agents restore agent-research`,
    );
  }
  registerAgentManageCommands(agents, addExamples, spaceOption, outputOption, callToolChecked);

  const sessions = program
    .command("sessions")
    .description("list coding-agent sessions launched by this CLI")
    .summary("list coding-agent sessions")
    .option("--json", "print machine-readable output")
    .option("--all", "show every record, not just the latest 20")
    .action(cmdSessions);
  sessions
    .command("rm")
    .description("forget a local session record (threads and traces are kept)")
    .argument("<id>", "Ditto session id")
    .action(cmdSessionsRm);

  program
    .command("logout")
    .description("delete the saved login (API key or hotkey)")
    .option("--all-sessions", "first revoke every browser session made by login links and approved codes")
    .addOption(hiddenOutputOption())
    .action(cmdLogout);

  addProfileOption(program
    .command("status")
    .description("show CLI auth and endpoint status")
    .addOption(outputOption())
    .action(cmdStatus));

  addExamples(
    program
      .command("consent")
      .description("get Ditto's Terms of Service and AI processing accepted for this account (prints a link for its owner)")
      .option("--no-wait", "print the link and exit instead of waiting for it to be accepted")
      .option("--no-open", "do not open the link in a browser")
      .addOption(new Option("--output <format>", "output format").choices(["text", "json"]).default("text"))
      .action(cmdConsent),
    `  heyditto consent                 # show the link, open it, wait until it is accepted
  heyditto consent --no-wait --output json

Accepting is the account owner's decision: the link asks them to sign in and
accept. For an agent account, that is the person who claimed it. An agent
nobody has claimed yet is claimed first (the claim link from 'heyditto init').
Exit status: 0 accepted (or link printed with --no-wait), 2 the agent must be
claimed first, 1 error or the link expired.`,
  );

  program
    .command("config")
    .description("print MCP client configuration")
    .addOption(hiddenOutputOption())
    .addHelpText(
      "after",
      `
The native Ditto MCP server (/mcp) exposes memory, agents, spaces, workflows,
and all 9 Bittensor Subnet Discord Gateway tools (subnet_discord_*).`,
    )
    .action(cmdConfig);

  return program;
}

async function main(): Promise<void> {
  installNodeWarningFilter();
  const argv = [...process.argv];
  const args = argv.slice(2);
  if (
    (args[0] === "spaces" || args[0] === "graphs") &&
    (args.length === 1 || (args[1].startsWith("-") && args[1] !== "-h" && args[1] !== "--help"))
  ) {
    argv.splice(3, 0, "list");
  }
  await buildProgram().parseAsync(argv);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  const code = (error as { exitCode?: unknown } | null)?.exitCode;
  process.exitCode = typeof code === "number" && Number.isInteger(code) && code > 0 ? code : 1;
});
