/**
 * `heyditto harnesses`: what this machine can run, for people and for the
 * cloud (host protocol v1.2 inventory, docs/remote-session-start.md).
 *
 * Read-only and quick: binaries on PATH, `--version`, local sign-in state
 * (files the CLIs keep, or `claude auth status`), the selected heyditto
 * profile, Ditto sign-in and the local CLIProxy's catalog. Nothing is minted,
 * written or sent anywhere, and no credential appears in the output.
 */

import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { packageVersion, resolveApiKey } from "../config.js";
import { selectedProfile } from "../profiles.js";
import type { HarnessInventory, HarnessName, HostInventory, InferenceRoute } from "../remote/protocol.js";
import { INVENTORY_HARNESSES, STARTABLE_HARNESSES, supportedRoutes } from "../remote/start.js";
import { isAntigravityCliProxyModel, resolveCliProxy } from "./cliproxy.js";
import { offerFleet, type FleetGrant } from "../remote/fleet.js";
import { resolveInvocation, whichSync } from "./executable.js";
import { readHarnessVersion } from "./harness-headers.js";
import { probeT3, type T3Status } from "../t3/client.js";

const LABELS: Record<HarnessName, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  grok: "Grok",
  gemini: "Gemini CLI",
  cursor: "Cursor",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  pi: "Pi",
  t3code: "T3 Code",
};

const BINARIES: Record<HarnessName, string> = {
  "claude-code": "claude",
  codex: "codex",
  grok: "grok",
  gemini: "gemini",
  cursor: "cursor-agent",
  opencode: "opencode",
  antigravity: "agy",
  pi: "pi",
  t3code: "t3",
};

/** Which CLIProxy model ids each harness can use (matches the launch planners). */
const CLIPROXY_MODELS: Partial<Record<HarnessName, (id: string) => boolean>> = {
  "claude-code": (id) => /^claude-/i.test(id),
  codex: (id) => /^(?:gpt-|o\d|codex)/i.test(id),
  antigravity: isAntigravityCliProxyModel,
};

/** Model aliases the harness itself accepts on its own sign-in. */
const NATIVE_MODELS: Partial<Record<HarnessName, string[]>> = {
  "claude-code": ["sonnet", "opus", "haiku"],
  codex: ["gpt-5.4", "gpt-5.3-codex", "gpt-5.2-codex"],
  grok: ["grok-4.5", "grok-4"],
  gemini: ["auto", "pro", "flash", "gemini-2.5-pro", "gemini-2.5-flash"],
};

export interface InventoryDeps {
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Absolute path of a harness binary on PATH, or undefined. */
  which?: (command: string, env: NodeJS.ProcessEnv) => string | undefined;
  version?: (command: string, env: NodeJS.ProcessEnv) => Promise<string | undefined>;
  /** Claude Code sign-in: true/false, or undefined when it cannot tell. */
  claudeSignedIn?: (command: string, env: NodeJS.ProcessEnv) => Promise<boolean | undefined>;
  cliproxy?: () => Promise<{ models: string[]; baseUrl?: string }>;
  profile?: () => Promise<{ name: string; inference: "router" | "cliproxy"; endpoint?: string }>;
  dittoSignedIn?: () => Promise<boolean>;
  /** Whether T3 Code is running here; reads its public descriptor only. */
  t3?: () => Promise<T3Status>;
  now?: () => Date;
}

export interface InventoryOptions {
  fleet?: FleetGrant;
  projects?: string[];
  source?: "cli" | "desktop";
}

function claudeAuthStatus(command: string, env: NodeJS.ProcessEnv): Promise<boolean | undefined> {
  return new Promise((resolve) => {
    try {
      const target = resolveInvocation(command, ["auth", "status"], env);
      execFile(target.command, target.args, { env, encoding: "utf8", timeout: 5000, windowsHide: true }, (err, stdout) => {
        try {
          const parsed = JSON.parse(stdout) as { loggedIn?: unknown };
          return resolve(typeof parsed.loggedIn === "boolean" ? parsed.loggedIn : undefined);
        } catch {
          return resolve(err ? undefined : undefined);
        }
      });
    } catch {
      resolve(undefined);
    }
  });
}

/** Whether a parsed credential value holds anything: null, "", {} and [] do not. */
function holdsValue(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return false;
  if (typeof value === "object") return Object.values(value).some(holdsValue);
  return true;
}

/**
 * Sign-in state of one credential file. Signing out can leave the file behind
 * with nothing in it (Grok writes `{}`), so existing is not enough. Only
 * whether it holds a value is read; null when it cannot be read or parsed.
 */
function credentialFileSignIn(file: string): boolean | null {
  try {
    const raw = readFileSync(file, "utf8").trim();
    return raw ? holdsValue(JSON.parse(raw)) : false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? false : null;
  }
}

/** Sign-in state from the files each CLI keeps (or non-secret env presence); null when it cannot tell. */
function fileSignIn(id: HarnessName, env: NodeJS.ProcessEnv, home: string): boolean | null {
  if (id === "gemini" && Boolean(env.GEMINI_API_KEY?.trim())) return true;
  if (id === "grok" && Boolean(env.XAI_API_KEY?.trim())) return true;
  const xdgData = env.XDG_DATA_HOME || path.join(home, ".local", "share");
  const files: Partial<Record<HarnessName, string[]>> = {
    codex: [path.join(env.CODEX_HOME || path.join(home, ".codex"), "auth.json")],
    grok: [path.join(env.GROK_HOME || path.join(home, ".grok"), "auth.json")],
    gemini: [path.join(env.GEMINI_CLI_HOME || home, ".gemini", "oauth_creds.json")],
    opencode: [path.join(xdgData, "opencode", "auth.json")],
    pi: [path.join(env.PI_CODING_AGENT_DIR || path.join(home, ".pi", "agent"), "auth.json")],
  };
  const candidates = files[id];
  if (!candidates) return null;
  const states = candidates.map(credentialFileSignIn);
  return states.includes(true) ? true : states.includes(null) ? null : false;
}

function project(dir: string): HostInventory["projects"][number] | undefined {
  try {
    const resolved = realpathSync(dir);
    if (!statSync(resolved).isDirectory()) return undefined;
    return { name: path.basename(resolved), path: resolved, git: existsSync(path.join(resolved, ".git")) };
  } catch {
    return undefined;
  }
}

/** Projects by unique name: a second folder with the same name gets its parent prefixed. */
export function inventoryProjects(dirs: string[]): HostInventory["projects"] {
  const out: HostInventory["projects"] = [];
  for (const dir of dirs) {
    const p = project(dir);
    if (!p || out.some((existing) => existing.path === p.path)) continue;
    // Prefix parent folders until the name is unique; the full path last.
    let name = p.name;
    let parent = path.dirname(p.path);
    while (out.some((existing) => existing.name === name)) {
      const next = path.dirname(parent);
      const component = path.basename(parent);
      if (!component || next === parent) {
        name = p.path;
        break;
      }
      name = `${component}/${name}`;
      parent = next;
    }
    p.name = name;
    out.push(p);
  }
  return out;
}

/** T3 Code signs its agents in itself, so sign-in is unknown here; it must be running to take a session. */
function t3Inventory(t3: T3Status): HarnessInventory {
  const ready = t3.running && t3.compatible;
  return {
    id: "t3code",
    name: LABELS.t3code,
    installed: t3.installed,
    ...(t3.version ? { version: t3.version } : {}),
    signedIn: t3.installed ? null : false,
    startable: ready,
    inference: ready ? ["native"] : [],
    models: {},
    ...(t3.detail ? { detail: t3.detail } : {}),
  };
}

export async function collectInventory(options: InventoryOptions = {}, deps: InventoryDeps = {}): Promise<HostInventory> {
  const env = deps.env ?? process.env;
  const home = deps.home ?? os.homedir();
  const which = deps.which ?? whichSync;
  const version = deps.version ?? ((command, e) => readHarnessVersion(command, e));
  const claudeSignedIn = deps.claudeSignedIn ?? claudeAuthStatus;

  const [profile, signedIn, proxy] = await Promise.all([
    (deps.profile ?? (async () => {
      const selected = await selectedProfile();
      return {
        name: selected.name,
        inference: selected.profile.inference ?? "cliproxy",
        endpoint: selected.profile.endpoint?.trim() || undefined,
      };
    }))().catch(() => undefined),
    (deps.dittoSignedIn ?? (async () => Boolean((await resolveApiKey()).key)))().catch(() => false),
    (deps.cliproxy ?? (() => resolveCliProxy(true, env)))().then(
      (p) => ({ ok: true as const, models: p.models, baseUrl: p.baseUrl }),
      (err: unknown) => ({ ok: false as const, detail: err instanceof Error ? err.message : String(err) }),
    ),
  ]);

  const harnesses = await Promise.all(
    INVENTORY_HARNESSES.map(async (id): Promise<HarnessInventory> => {
      if (id === "t3code") return t3Inventory(await (deps.t3 ?? (() => probeT3(env, home, which)))());
      const binary = which(BINARIES[id], env);
      const installed = Boolean(binary);
      const [ver, signIn] = installed
        ? await Promise.all([
            version(binary as string, env),
            id === "claude-code" ? claudeSignedIn(binary as string, env) : Promise.resolve(undefined),
          ])
        : [undefined, undefined];
      const signedIn = !installed ? false : id === "claude-code" ? (signIn ?? null) : fileSignIn(id, env, home);
      // Router and CLIProxy supply the model calls themselves; only the
      // harness's own sign-in route needs the harness to be signed in.
      const routes = supportedRoutes(id).filter((route) =>
        route === "cliproxy" ? proxy.ok : route === "native" ? signedIn !== false : true,
      );
      const models: Partial<Record<InferenceRoute, string[]>> = {};
      const matcher = CLIPROXY_MODELS[id];
      if (proxy.ok && matcher && routes.includes("cliproxy")) models.cliproxy = proxy.models.filter(matcher).slice(0, 100);
      if (NATIVE_MODELS[id] && routes.includes("native")) models.native = NATIVE_MODELS[id];
      const startable = installed && STARTABLE_HARNESSES.includes(id) && routes.length > 0;
      return {
        id,
        name: LABELS[id],
        installed,
        ...(ver ? { version: ver } : {}),
        signedIn,
        startable,
        inference: routes,
        models,
        ...(installed ? {} : { detail: `${BINARIES[id]} is not on PATH` }),
        ...(installed && !STARTABLE_HARNESSES.includes(id) ? { detail: "heyditto cannot start it headless yet" } : {}),
      };
    }),
  );
  // Router routes need a Ditto sign-in, whatever the harness.
  if (!signedIn) for (const h of harnesses) h.inference = h.inference.filter((route) => route !== "router");
  for (const h of harnesses) h.startable = h.startable && h.inference.length > 0;

  const inventory: HostInventory = {
    version: 1,
    collectedAt: (deps.now ?? (() => new Date()))().toISOString(),
    heyditto: { version: packageVersion, source: options.source ?? (env.DITTO_HEYDITTO_SOURCE === "desktop" ? "desktop" : "cli") },
    profile: profile?.name ?? null,
    defaultInference: profile?.inference ?? "cliproxy",
    router: { available: signedIn, ...(profile?.endpoint ? { endpoint: profile.endpoint } : {}) },
    cliproxy: proxy.ok
      ? { state: "ready", available: true, models: proxy.models.slice(0, 200) }
      : { state: "unavailable", available: false, models: [], detail: proxy.detail },
    projects: inventoryProjects(options.projects ?? []),
    harnesses,
  };
  if (options.fleet && proxy.ok && proxy.baseUrl) {
    inventory.fleet = await offerFleet(inventory, options.fleet, proxy.baseUrl);
  }
  return inventory;
}

/** Plain-text table for `heyditto harnesses`. */
export function formatInventory(inventory: HostInventory): string {
  const lines = [
    `heyditto ${inventory.heyditto.version} · profile ${inventory.profile ?? "(none)"} · default route ${inventory.defaultInference}`,
    `Ditto Router: ${inventory.router.available ? `signed in${inventory.router.endpoint ? ` (${inventory.router.endpoint})` : ""}` : "not signed in (heyditto login)"}`,
    `CLIProxy: ${inventory.cliproxy.available ? `ready, ${inventory.cliproxy.models.length} models` : `unavailable${inventory.cliproxy.detail ? ` (${inventory.cliproxy.detail})` : ""}`}`,
    "",
  ];
  const width = Math.max(...inventory.harnesses.map((h) => h.name.length));
  for (const h of inventory.harnesses) {
    const state = !h.installed ? "not installed" : h.signedIn === false ? "not signed in" : h.signedIn === null ? "installed" : "signed in";
    const routes = h.inference.length ? h.inference.join(", ") : "—";
    lines.push(`${h.name.padEnd(width)}  ${state.padEnd(13)}  ${h.version ? `v${h.version}`.padEnd(12) : "".padEnd(12)}  routes: ${routes}${h.startable ? "" : h.installed ? "  (not remotely startable)" : ""}`);
  }
  if (inventory.projects.length) {
    lines.push("", "Projects:");
    for (const p of inventory.projects) lines.push(`  ${p.name}  ${p.path}${p.git ? "" : "  (not a git repository)"}`);
  }
  return lines.join("\n");
}
