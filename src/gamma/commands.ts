/**
 * `heyditto gamma …`: use Ditto Router's paid inference with a Bittensor
 * hotkey alone (Gamma Integration Standard V1.3 §4/§4a, SN118). No Ditto
 * login or API key is read or sent by these commands.
 *
 * The crypto modules load lazily so the rest of the CLI never pays for them.
 */
import { randomUUID } from "node:crypto";
import { Command, Option } from "commander";
import type { LoadedHotkey, HotkeyOptions } from "./hotkey.js";
import type { Discovery, SignedClient } from "./client.js";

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

export function registerGammaCommands(program: Command, addExamples: (cmd: Command, examples: string) => Command): void {
  const gamma = program
    .command("gamma")
    .description("use Ditto Router with only a Bittensor hotkey that spent SN118 gamma (btauth/1; no login or API key)");

  addExamples(gamma, `  heyditto gamma info                               # your hotkey, Ditto's publisher hotkey, how to fund it
  heyditto gamma balance
  heyditto gamma chat "Summarize btauth/1 in one line"
  heyditto gamma models --wallet my_wallet --hotkey ditto_pay

The hotkey is the account: spend gamma at Ditto's publisher hotkey with btcli
and the signing hotkey is credited in USD (1 gamma = 1 USD). Every request is
signed with btauth/1; no Ditto login, API key or account link is used.
Exit status: 0 ok, 3 the hotkey's balance is empty (HTTP 402), 1 other errors.`);

  addGammaOptions(gamma.command("info"))
    .description("print the hotkey, discovered publisher hotkey and URLs, and the btcli commands that fund it")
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
        "Fund this hotkey (btcli; 1 gamma = 1 USD, credited within about 10 finalized blocks):",
        ...(key?.btcliName ? [] : [`  btcli wallet new-hotkey --hotkey ${name}`]),
        fundingHelp(d, name),
        `  btcli gamma show --netuid ${d.netuid} --hotkey ${name}`,
        "",
        "Then: heyditto gamma balance, heyditto gamma chat \"…\".",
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

  addGammaOptions(gamma.command("chat"))
    .description("send one prompt to Ditto Router (btauth/1-signed POST /v1/chat/completions)")
    .argument("<prompt>", "the prompt")
    .option("--model <id>", "model id (default: the pricing document's default_model)")
    .option("--session <id>", `session the turn joins, so turns build one thread on the hotkey account (default: ${DEFAULT_GAMMA_SESSION})`)
    .option("--new-session", "start a fresh session and print its id")
    .option("--no-stream", "wait for the whole answer instead of streaming it")
    .option("--stream-timeout <seconds>", "cancel a streamed answer after this long in all (default 900, or DITTO_GAMMA_STREAM_TIMEOUT_MS)")
    .option("--idle-timeout <seconds>", "cancel a streamed answer that sends nothing for this long (default 120, or DITTO_GAMMA_STREAM_IDLE_MS)")
    .action(async (prompt: string, o: GammaOptions & { model?: string; session?: string; newSession?: boolean; stream?: boolean; streamTimeout?: string; idleTimeout?: string }) => {
      const { chat, defaultModel, parseTimerLimit, streamLimits } = await import("./client.js");
      const stream = o.stream !== false && !json(o);
      // Stream limits matter only when streaming: an invalid streaming setting
      // never breaks a --no-stream or --output json chat.
      let limits: ReturnType<typeof streamLimits> | undefined;
      if (stream) {
        limits = streamLimits();
        if (o.streamTimeout !== undefined) limits.totalMs = parseTimerLimit(o.streamTimeout, 1000, "--stream-timeout (seconds)");
        if (o.idleTimeout !== undefined) limits.idleMs = parseTimerLimit(o.idleTimeout, 1000, "--idle-timeout (seconds)");
      }
      if (o.session && o.newSession) throw new Error("use --session or --new-session, not both");
      if (!prompt.trim()) throw new Error("the prompt is empty");
      const { client } = await signedClient(o);
      const model = o.model ?? await defaultModel(client.discovery);
      if (!model) throw new Error("no --model given and the pricing document names no default_model");
      const session = o.newSession ? `heyditto-gamma-${randomUUID()}` : (o.session ?? DEFAULT_GAMMA_SESSION);
      if (o.newSession) process.stderr.write(`session: ${session} (continue it with --session ${session})\n`);
      let wrote = false;
      const result = await chat(client, {
        model, prompt, session, stream, limits,
        onDelta: stream ? (t) => { wrote = true; process.stdout.write(t); } : undefined,
      });
      if (json(o)) { print(result.raw ?? { model: result.model, content: result.text, session }); return; }
      if (!stream) process.stdout.write(result.text);
      if (!wrote || !result.text.endsWith("\n")) process.stdout.write("\n");
    });

  const memories = gamma.command("memories").description("the hotkey account's Ditto memories (Router MCP surface, btauth/1-signed)");
  addGammaOptions(memories.command("search"))
    .description("search the hotkey account's memories")
    .argument("<query>", "what to look for")
    .option("--limit <n>", "max memories")
    .action(async (query: string, o: GammaOptions & { limit?: string }) => {
      const { searchMemories } = await import("./client.js");
      const limit = o.limit === undefined ? undefined : Number(o.limit);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new Error("--limit must be a positive integer");
      const { client } = await signedClient(o);
      const result = await searchMemories(client, query, limit);
      if (json(o)) print(result.raw);
      else process.stdout.write(result.text ? `${result.text}\n` : "(no memories)\n");
    });
}
