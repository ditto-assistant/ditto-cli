/**
 * `heyditto gamma …`: use Ditto Router's paid inference with a Bittensor
 * hotkey alone (Gamma Integration Standard V1.3 §4/§4a, SN118). No Ditto
 * login or API key is read or sent by these commands.
 *
 * The crypto modules load lazily so the rest of the CLI never pays for them.
 */
import { randomUUID } from "node:crypto";
import { Command, Option } from "commander";
import { shellQuoteIfNeeded } from "../terminal-text.js";
import type { LoadedHotkey, HotkeyOptions } from "./hotkey.js";
import type { Discovery, SignedClient, StreamLimits } from "./client.js";
import type { GammaFundOptions } from "./fund.js";

interface GammaOptions extends HotkeyOptions {
  services?: string;
  netuid?: string;
  receiver?: string;
  allowUntrustedOrigin?: boolean;
  output?: string;
}

/** The session every `gamma chat` turn joins unless told otherwise. */
export const DEFAULT_GAMMA_SESSION = "heyditto-gamma-cli";

function addGammaOptions(cmd: Command): Command {
  return cmd
    .option("--wallet <name>", "btcli wallet name (default: BT_WALLET_NAME or default)")
    .option("--hotkey <name>", "btcli hotkey name (default: BT_WALLET_HOTKEY or default); read-only commands also take an SS58")
    .option("--wallet-path <dir>", "btcli wallets directory (default: BT_WALLET_PATH or ~/.bittensor/wallets)")
    .option("--hotkey-file <path>", "an unencrypted btcli hotkey file")
    .option("--hotkey-uri <uri>", "a dev secret URI such as //Alice (visible to other local processes; prefer DITTO_HOTKEY_MNEMONIC)")
    .addOption(new Option("--crypto <scheme>", "key scheme for --hotkey-uri, DITTO_HOTKEY_MNEMONIC and DITTO_HOTKEY_SEED").choices(["sr25519", "ed25519"]))
    .option("--services <url>", "services document URL (default: DITTO_GAMMA_SERVICES_URL or the SN118 set_service URL)")
    .option("--netuid <n>", "subnet of the publisher hotkey", "118")
    .option("--receiver <ss58>", "sign for this publisher hotkey (must be listed in the services document)")
    .option("--allow-untrusted-origin", "sign requests for an API host outside heyditto.ai (also DITTO_GAMMA_ALLOW_UNTRUSTED_ORIGIN=1); only for a host you run")
    .addOption(new Option("--output <format>", "output format").choices(["text", "json"]).default("text"));
}

function netuidOf(raw: string | undefined): number {
  const n = Number(raw ?? "118");
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error("--netuid must be an integer subnet id");
  return n;
}

async function discovery(o: GammaOptions): Promise<Discovery> {
  const { discover } = await import("./client.js");
  return discover({ servicesUrl: o.services, netuid: netuidOf(o.netuid), receiver: o.receiver, allowUntrustedOrigin: o.allowUntrustedOrigin });
}

function hotkeyName(key: LoadedHotkey | undefined): string {
  return key?.btcliName?.hotkey ?? "HOTKEY_NAME";
}

async function signedClient(o: GammaOptions): Promise<{ client: SignedClient; key: LoadedHotkey }> {
  const { loadHotkey } = await import("./hotkey.js");
  const key = await loadHotkey(o, true);
  const d = await discovery(o);
  return { client: { discovery: d, signer: key.signer!, hotkeyName: hotkeyName(key) }, key };
}

const json = (o: GammaOptions) => o.output === "json";
const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

export interface ChatCommandOptions {
  model?: string;
  session?: string;
  newSession?: boolean;
  stream?: boolean;
  streamTimeout?: string;
  idleTimeout?: string;
  output?: string;
}

/** The chat options shared by `heyditto chat` (hotkey login) and the deprecated `gamma chat`. */
export function addChatOptions(cmd: Command): Command {
  return cmd
    .option("--model <id>", "model id (default: the pricing document's default_model)")
    .option("--session <id>", `session the turn joins, so turns build one thread on the hotkey account (default: ${DEFAULT_GAMMA_SESSION})`)
    .option("--new-session", "start a fresh session and print its id")
    .option("--no-stream", "wait for the whole answer instead of streaming it")
    .option("--stream-timeout <seconds>", "cancel a streamed answer after this long in all (default 900, or DITTO_GAMMA_STREAM_TIMEOUT_MS)")
    .option("--idle-timeout <seconds>", "cancel a streamed answer that sends nothing for this long (default 120, or DITTO_GAMMA_STREAM_IDLE_MS)");
}

/**
 * Checks done before any key is loaded or request made; returns the stream
 * limits (undefined when not streaming). Stream limits matter only when
 * streaming: an invalid streaming setting never breaks a --no-stream or
 * --output json chat.
 */
export async function checkChatOptions(prompt: string, o: ChatCommandOptions): Promise<StreamLimits | undefined> {
  const { parseTimerLimit, streamLimits } = await import("./client.js");
  let limits: StreamLimits | undefined;
  if (o.stream !== false && o.output !== "json") {
    limits = streamLimits();
    if (o.streamTimeout !== undefined) limits.totalMs = parseTimerLimit(o.streamTimeout, 1000, "--stream-timeout (seconds)");
    if (o.idleTimeout !== undefined) limits.idleMs = parseTimerLimit(o.idleTimeout, 1000, "--idle-timeout (seconds)");
  }
  if (o.session && o.newSession) throw new Error("use --session or --new-session, not both");
  if (!prompt.trim()) throw new Error("the prompt is empty");
  return limits;
}

/** One btauth/1-signed chat turn, streamed to stdout unless --no-stream or --output json. */
export async function runChat(client: SignedClient, prompt: string, o: ChatCommandOptions, limits: StreamLimits | undefined): Promise<void> {
  const { chat, defaultModel } = await import("./client.js");
  const asJSON = o.output === "json";
  const stream = limits !== undefined;
  const model = o.model ?? await defaultModel(client.discovery);
  if (!model) throw new Error("no --model given and the pricing document names no default_model");
  const session = o.newSession ? `heyditto-gamma-${randomUUID()}` : (o.session ?? DEFAULT_GAMMA_SESSION);
  if (o.newSession) process.stderr.write(`session: ${session} (continue it with --session ${session})\n`);
  let wrote = false;
  const result = await chat(client, {
    model, prompt, session, stream, limits,
    onDelta: stream ? (t) => { wrote = true; process.stdout.write(t); } : undefined,
  });
  if (result.memoryNote) process.stderr.write(`${result.memoryNote}\n`);
  if (asJSON) { print(result.raw ?? { model: result.model, content: result.text, session }); return; }
  if (!stream) process.stdout.write(result.text);
  if (!wrote || !result.text.endsWith("\n")) process.stdout.write("\n");
}

export function registerGammaCommands(program: Command, addExamples: (cmd: Command, examples: string) => Command): void {
  const gamma = program
    .command("gamma")
    .description("use Ditto Router with only a Bittensor hotkey that spent SN118 gamma (btauth/1; no login or API key)");

  addExamples(gamma, `  heyditto gamma fund 2 --wallet my_wallet --hotkey ditto_pay  # mint if needed, spend at Ditto, wait for credit, log in
  heyditto gamma fund 2 --wallet my_wallet --hotkey ditto_pay --dry-run
  heyditto gamma info                                          # your hotkey, Ditto's publisher hotkey, how to fund it
  heyditto gamma balance
  heyditto gamma models --wallet my_wallet --hotkey ditto_pay
  heyditto login --hotkey my_wallet/ditto_pay                  # then: heyditto chat, claude, codex, search, fetch

The hotkey is the account: fund it in one step with \`heyditto gamma fund\` (or
spend gamma at Ditto's publisher hotkey with btcli) and the signing hotkey is
credited in USD (1 gamma = 1 USD). Every request is signed with btauth/1; no
Ditto login, API key or account link is used.
Exit status: 0 ok, 3 the hotkey's balance is empty (HTTP 402), 1 other errors.`);

  addExamples(
    addGammaOptions(gamma.command("fund"))
      .description("mint SN118 gamma if needed, spend it at Ditto, wait for credit, and save the hotkey login")
      .argument("<amount-gamma>", "amount of gamma to spend at Ditto in USD (1 gamma = 1 USD; minimum 0.1 when minting)")
      .option("--network <endpoint>", "Bittensor network (finney, test, local) or wss:///ws:// endpoint (default: BT_SUBTENSOR_CHAIN_ENDPOINT or finney)")
      .option("--coldkey-wallet <name>", "btcli wallet whose coldkey signs mint_gamma (default: --wallet)")
      .option("--rate-tolerance <fraction>", "max fall of minted gamma below the quote, as a fraction (default: 0.05 = 5%)")
      .option("--wait-timeout <seconds>", "max seconds to wait for Ditto to credit the finalized spend (default: 240)")
      .option("-y, --yes", "skip the confirmation prompt")
      .option("--force", "submit even if a recent unreconciled mint or spend exists for this hotkey")
      .option("--dry-run", "quote and print the funding plan without submitting transactions or saving login")
      .option("--bind", "bind the hotkey to its coldkey's Ditto account on login (default: keep hotkey separate)")
      .addOption(new Option("--no-bind", "keep the hotkey separate on login (default)").hideHelp())
      .option("--accept-terms", "accept Ditto's terms without the I agree prompt during login")
      .action(async (amount: string, o: GammaFundOptions) => {
        const { cmdGammaFund } = await import("./fund.js");
        await cmdGammaFund(amount, o);
      }),
    `  heyditto gamma fund 2 --wallet demo --hotkey ditto
  heyditto gamma fund 2 --wallet demo --hotkey ditto --dry-run
  heyditto gamma fund 5 --wallet demo --hotkey ditto --yes --accept-terms
  heyditto gamma fund 2 --wallet demo --hotkey ditto --output json

Checks the hotkey's on-chain gamma deposit on netuid 118 first and skips
minting if it already holds enough spendable gamma. Encrypted btcli coldkeys
($NACL) are decrypted in memory using a hidden terminal prompt or
DITTO_COLDKEY_PASSWORD (requires Node.js 24.7+; never saved or printed).
Saves the hotkey login with --no-bind by default; pass --bind to bind it.
Exit status: 0 ok, 2 logged in but terms not accepted, 3 bind needs signature, 1 other errors.`,
  );

  addGammaOptions(gamma.command("info"))
    .description("print the hotkey, discovered publisher hotkey and URLs, and how to fund it")
    .action(async (o: GammaOptions) => {
      const { loadHotkey } = await import("./hotkey.js");
      const { fundingHelp } = await import("./client.js");
      let key: LoadedHotkey | undefined;
      let keyError: string | undefined;
      try { key = await loadHotkey(o, false); } catch (error) { keyError = error instanceof Error ? error.message : String(error); }
      const d = await discovery(o);
      if (json(o)) {
        print({ hotkey: key?.address ?? null, crypto: key?.scheme ?? null, hotkeySource: key?.source ?? null, hotkeyError: keyError ?? null, ...d });
        return;
      }
      const name = hotkeyName(key);
      const fundWallet = key?.btcliName?.wallet !== undefined ? shellQuoteIfNeeded(key.btcliName.wallet) : "<wallet>";
      const fundHotkey = key?.btcliName?.hotkey !== undefined ? shellQuoteIfNeeded(key.btcliName.hotkey) : name;
      const fundCmd = `heyditto gamma fund 2${d.netuid === 118 ? "" : ` --netuid ${d.netuid}`} --wallet ${fundWallet} --hotkey ${fundHotkey}`;
      const lines = [
        key ? `Hotkey:            ${key.address} (${key.scheme}, from ${key.source})` : `Hotkey:            not loaded (${keyError})`,
        `Publisher hotkey:  ${d.receiver} (netuid ${d.netuid}; requests are signed for it)`,
        ...(d.publishers.length > 1 ? [`All publishers:    ${d.publishers.join(", ")}`] : []),
        `API base:          ${d.apiBase}`,
        `Balance:           ${d.balanceUrl}?hotkey=<ss58>`,
        `OpenAPI:           ${d.openapiUrl}`,
        `Pricing:           ${d.pricingUrl ?? "(not listed)"}`,
        `Services document: ${d.servicesUrl}`,
        "",
        "Fund this hotkey (1 gamma = 1 USD, credited within about 10 finalized blocks):",
        ...(key?.btcliName ? [] : [`  btcli wallet new-hotkey --hotkey ${name}`]),
        `  ${fundCmd}`,
        "Or manually with btcli:",
        fundingHelp(d, fundHotkey),
        `  btcli gamma show --netuid ${d.netuid} --hotkey ${fundHotkey}`,
        "",
        "Then: heyditto claude, heyditto chat \"…\", or heyditto gamma balance.",
        key ? `Ditto Desktop uses the same btcli hotkey file; it should show ${key.address}.` : "Ditto Desktop uses the same btcli hotkey file, so both share one account.",
      ];
      process.stdout.write(`${lines.join("\n")}\n`);
    });

  addGammaOptions(gamma.command("balance"))
    .description("print the hotkey's Ditto balance in USD (public; no signature needed)")
    .action(async (o: GammaOptions) => {
      const { loadHotkey } = await import("./hotkey.js");
      const { fetchBalance } = await import("./client.js");
      const key = await loadHotkey(o, false);
      const d = await discovery(o);
      const b = await fetchBalance(d, key.address);
      if (json(o)) { print(b); return; }
      process.stdout.write([
        `hotkey         ${b.hotkey}`,
        `credited_usd   ${b.credited_usd}`,
        `used_usd       ${b.used_usd}`,
        `remaining_usd  ${b.remaining_usd}`,
      ].join("\n") + "\n");
    });

  addGammaOptions(gamma.command("models"))
    .description("list the models this hotkey can call (btauth/1-signed GET /v1/models)")
    .action(async (o: GammaOptions) => {
      const { listModels } = await import("./client.js");
      const { client } = await signedClient(o);
      const models = await listModels(client);
      if (json(o)) print(models.raw);
      else process.stdout.write(models.ids.length ? `${models.ids.join("\n")}\n` : "(no models)\n");
    });

  addChatOptions(addGammaOptions(gamma.command("chat", { hidden: true })))
    .description("deprecated: use `heyditto chat` after `heyditto login --hotkey`")
    .argument("<prompt>", "the prompt")
    .action(async (prompt: string, o: GammaOptions & ChatCommandOptions) => {
      process.stderr.write("note: `heyditto gamma chat` is deprecated and will be removed; log in once with `heyditto login --hotkey <wallet>/<hotkey>`, then use `heyditto chat`.\n");
      const limits = await checkChatOptions(prompt, o);
      const { client } = await signedClient(o);
      await runChat(client, prompt, o, limits);
    });

  const memories = gamma.command("memories", { hidden: true }).description("deprecated: use `heyditto search` after `heyditto login --hotkey`");
  addGammaOptions(memories.command("search"))
    .description("deprecated: use `heyditto search` after `heyditto login --hotkey`")
    .argument("<query>", "what to look for")
    .option("--limit <n>", "max memories")
    .action(async (query: string, o: GammaOptions & { limit?: string }) => {
      process.stderr.write("note: `heyditto gamma memories search` is deprecated and will be removed; log in once with `heyditto login --hotkey <wallet>/<hotkey>`, then use `heyditto search`.\n");
      const { searchMemories } = await import("./client.js");
      const limit = o.limit === undefined ? undefined : Number(o.limit);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new Error("--limit must be a positive integer");
      const { client } = await signedClient(o);
      const result = await searchMemories(client, query, limit);
      if (json(o)) print(result.raw);
      else process.stdout.write(result.text ? `${result.text}\n` : "(no memories)\n");
    });
}
