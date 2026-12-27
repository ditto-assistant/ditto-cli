import { readFile } from "node:fs/promises";
import path from "node:path";
import { Command, Option } from "commander";
import {
  type AppProvisioning,
  appProvisioning,
  createAppAdminKey,
  listAppAdminKeys,
  revokeAppAdminKey,
  type AppAccess,
  type AppClientType,
  type AppEndpoint,
  type AppPatch,
  type AppShare,
  type AppVisibility,
  type DeveloperApp,
  EXTERNAL_SHARE_CODE,
  apiBase,
  apiErrorCode,
  attachAppEndpoint,
  createApp,
  detachAppEndpoint,
  findApp,
  getConsentProfile,
  getEndpoint,
  listAppEndpoints,
  listAppShares,
  listApps,
  listReceipts,
  revokeAppShare,
  rotateAppSecret,
  setAppEndpointBilling,
  shareApp,
  updateApp,
  uploadAppIcon,
  verifyCallbackOrigin,
} from "./api.js";
import { type KeysCreateOptions, confirmTyped, isJSON, printTable, shorthandsOf } from "./commands.js";
import { terminalSafe } from "./terminal-text.js";
import { STORE_IDS, VERCEL_TARGETS, deliver, selectStore } from "./secret-stores/index.js";

/**
 * Developer apps from the shell — everything the developer console does for
 * "Sign in with Ditto" and app-owned Router endpoints, so an agent can set an
 * app up end to end without a browser:
 *
 *   heyditto apps create "DittoBench"
 *   heyditto apps origins verify dittobench-3f9a https://dittobench.ai  (then --confirm)
 *   heyditto apps consent set dittobench-3f9a credits:spend "Pays for the inference your miner uses."
 *   heyditto apps secret rotate dittobench-3f9a --gh-secret DITTO_OIDC_CLIENT_SECRET --repo ditto-assistant/ditto-subnet
 *   heyditto apps oidc dittobench-3f9a --output env
 *   heyditto apps endpoints attach dittobench-3f9a screener --billing user
 *   heyditto apps access set acme-tool --visibility internal --trusted
 *   heyditto apps share acme-tool pat@partner.com --external
 *
 * The client secret follows the same rule as endpoint keys: it is forwarded
 * straight into a secret store over the store CLI's stdin and never printed.
 */

const ADVERTISED_SCOPES = [
  "openid",
  "email",
  "profile",
  "org",
  "operator",
  "credits:spend",
  "memory:read",
  "memory:write",
  "memory:delete",
  "memory:publish",
  "offline_access",
  "mcp:read",
  "mcp:write",
] as const;

interface ScopeOptions {
  output?: string;
  company?: string;
}

function writeJSON(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function appRow(app: DeveloperApp): string[] {
  return [app.appID, app.name, app.enabled ? (app.archived ? "archived" : "enabled") : "disabled", app.createdAt.slice(0, 10)];
}

/** OIDC/OAuth values a relying app needs; none of them are secret. */
export function oidcConfig(app: DeveloperApp, base = apiBase()): Record<string, string> {
  return {
    DITTO_OIDC_ISSUER: base,
    DITTO_OIDC_CLIENT_ID: app.appID,
    DITTO_OIDC_AUTHORIZATION_ENDPOINT: `${base}/authorize`,
    DITTO_OIDC_TOKEN_ENDPOINT: `${base}/token`,
    DITTO_OIDC_USERINFO_ENDPOINT: `${base}/userinfo`,
    DITTO_OIDC_JWKS_URI: `${base}/.well-known/jwks.json`,
    DITTO_OIDC_DISCOVERY: `${base}/.well-known/openid-configuration`,
    DITTO_INFERENCE_BASE_URL: "",
  };
}

/** Renders {KEY: value} as KEY=value lines (values quoted only when needed). */
export function envLines(values: Record<string, string>): string {
  return Object.entries(values)
    .filter(([, v]) => v !== "")
    .map(([k, v]) => `${k}=${/[\s#"'\\]/.test(v) ? JSON.stringify(v) : v}`)
    .join("\n");
}

function requireEnabledScope(scope: string): string {
  const s = scope.trim();
  if (!(ADVERTISED_SCOPES as readonly string[]).includes(s)) {
    throw new Error(`unknown scope "${scope}". Known scopes: ${ADVERTISED_SCOPES.join(", ")}`);
  }
  return s;
}

/**
 * Forwards a secret (the app secret) into the selected store exactly like an
 * endpoint key: stdin to the platform CLI, never argv, never stdout.
 */
type PreparedStore = { store: ReturnType<typeof selectStore>["store"]; secretName: string; target: ReturnType<ReturnType<typeof selectStore>["store"]["resolveTarget"]> };

/** Select the store, preflight its CLI and resolve the target — nothing is minted yet. */
function prepareSecretStore(options: KeysCreateOptions, defaultName: string): PreparedStore {
  const { store, name: secretName } = selectStore({ ...options, secret: options.secret ?? defaultName, shorthands: shorthandsOf(options) });
  store.preflight();
  const target = store.resolveTarget(options);
  return { store, secretName, target };
}

/** Forward a secret into a prepared store over stdin; never argv, never stdout. */
function deliverPrepared(prepared: PreparedStore, plaintext: string, what: string): { secretName: string; describe: string } {
  const { store, secretName, target } = prepared;
  deliver(store, secretName, store.deliveries(secretName, target), plaintext);
  process.stderr.write(`Stored ${what} as ${secretName} in ${target.describe}.\n`);
  return { secretName, describe: target.describe };
}

function hasStoreFlag(options: KeysCreateOptions): boolean {
  return Boolean(options.store || options.secret || Object.values(shorthandsOf(options)).some(Boolean));
}

function addStoreOptions(command: Command, defaultSecret: string): Command {
  return command
    .addOption(new Option("--store <destination>", `where the secret goes (default secret name ${defaultSecret})`).choices([...STORE_IDS]))
    .option("--secret <NAME>", "name of the secret, variable, item or path to store (with --store)")
    .option("--gh-secret <NAME>", "shorthand for --store github --secret NAME")
    .option("--gitlab-var <NAME>", "shorthand for --store gitlab --secret NAME")
    .option("--aws-secret <NAME>", "shorthand for --store aws --secret NAME")
    .option("--gcp-secret <NAME>", "shorthand for --store gcloud --secret NAME")
    .option("--az-secret <NAME>", "shorthand for --store azure --secret NAME")
    .option("--op-item <TITLE>", "shorthand for --store 1password --secret TITLE")
    .option("--vault-secret <PATH>", "shorthand for --store vault --secret PATH")
    .option("--doppler-secret <NAME>", "shorthand for --store doppler --secret NAME")
    .option("--cf-secret <NAME>", "shorthand for --store cloudflare --secret NAME")
    .option("--vercel-env <NAME>", "shorthand for --store vercel --secret NAME")
    .option("--k8s-secret <NAME>", "shorthand for --store kubernetes --secret NAME")
    .option("--fly-secret <NAME>", "shorthand for --store fly --secret NAME")
    .option("--repo <owner/repo>", "github: repository for the secret (default: the repo of the current directory)")
    .option("--env <environment>", "github: deployment environment; gitlab: variable environment scope")
    .option("--org <org>", "github: organization secret; gitlab: group variable")
    .option("--region <region>", "aws: region")
    .option("--project <project>", "gitlab, gcloud, doppler: project")
    .option("--key-vault <name>", "azure: Key Vault the secret goes into")
    .option("--op-vault <name>", "1password: vault for the item")
    .option("--mount <mount>", "vault: kv mount")
    .option("--field <field>", "vault: field at the path")
    .option("--doppler-config <config>", "doppler: config within the project")
    .option("--worker <name>", "cloudflare: Worker name")
    .addOption(new Option("--vercel-target <target>", "vercel: environment").choices([...VERCEL_TARGETS]))
    .option("--namespace <namespace>", "kubernetes: namespace")
    .option("--k8s-key <key>", "kubernetes: key within the secret")
    .option("--app <app>", "fly: app name");
}

// ---------------------------------------------------------------------------

async function cmdAppsProvisioning(ref: string, options: ScopeOptions & { yes?: boolean }, policy?: AppProvisioning): Promise<void> {
  const { appID } = await findApp(ref, options.company);
  if (policy) {
    const cost = policy.sponsorMemory ? "The app owner pays for provisioned memory usage." : "Memory sponsorship will be disabled.";
    await confirmTyped({
      action: `update customer provisioning for ${appID}`, expected: appID, label: "the app id", yes: options.yes,
      preview: `${cost} Customer memory links will be ${policy.allowMemoryLinks ? "enabled" : "disabled"}.`,
    });
  }
  const current = await appProvisioning(appID, policy);
  if (policy && (current.sponsorMemory !== policy.sponsorMemory || current.allowMemoryLinks !== policy.allowMemoryLinks)) {
    throw new Error("The saved provisioning settings differ from the request. Check apps provisioning show before retrying.");
  }
  if (isJSON(options)) return writeJSON({ appID, ...current });
  process.stdout.write(`${appID}\n  Sponsor memory: ${current.sponsorMemory ? "on" : "off"}\n  Allow memory links: ${current.allowMemoryLinks ? "on" : "off"}\n`);
}

async function cmdAdminKeysList(ref: string, options: ScopeOptions): Promise<void> {
  const { appID } = await findApp(ref, options.company);
  const keys = await listAppAdminKeys(appID);
  if (isJSON(options)) return writeJSON({ appID, keys });
  if (!keys.length) {
    process.stdout.write(`No admin keys for ${appID}.\n`);
    return;
  }
  printTable(["ID", "NAME", "STATUS", "SCOPES"], keys.map(k => [String(k.id), terminalSafe(k.name), k.revoked ? "revoked" : "active", terminalSafe(k.scopes.join(", "))]));
}

async function cmdAdminKeysCreate(ref: string, options: KeysCreateOptions & ScopeOptions & { name: string; scopes: string }): Promise<void> {
  const name = options.name.trim();
  const scopes = [...new Set(options.scopes.split(",").map(s => s.trim()))];
  if (!name) throw new Error("Provide a non-empty --name for the key.");
  if (scopes.some(s => !/^admin:[a-z-]+(?::[a-z-]+)*$/.test(s))) {
    throw new Error("Provide explicit comma-separated admin scopes such as admin:users:write. Wildcards are not accepted.");
  }
  const prepared = prepareSecretStore(options, "DITTO_ADMIN_KEY");
  const { appID } = await findApp(ref, options.company);
  await confirmTyped({
    action: `mint an admin key for ${appID}`, expected: appID, label: "the app id", yes: options.yes,
    preview: `Grant ${scopes.join(", ")}. Store ${prepared.secretName} in ${prepared.target.describe}.`,
  });
  const issued = await createAppAdminKey(appID, name, scopes);
  const { id } = issued;
  let secretStored;
  try {
    if (typeof issued.key !== "string" || !issued.key.trim()) throw new Error("Missing key.");
    secretStored = deliverPrepared(prepared, issued.key, "the admin key");
  } catch {
    // A store CLI can echo its input to stderr. Never propagate that failure.
    try {
      await revokeAppAdminKey(appID, id);
    } catch {
      const company = options.company ? ` --company ${options.company}` : "";
      throw new Error(`Could not store or confirm revocation of admin key ${id}. Run heyditto apps admin-keys revoke ${appID} ${id}${company} immediately.`);
    }
    throw new Error(`Could not store the admin key. Revoked key ${id} on ${appID}.`);
  }
  if (isJSON(options)) return writeJSON({ appID, id, name, scopes, secretStored });
  process.stdout.write(`Created admin key ${id} for ${appID}.\n`);
}

async function cmdAdminKeysRevoke(ref: string, keyID: string, options: ScopeOptions & { yes?: boolean }): Promise<void> {
  const id = Number(keyID);
  if (!/^[1-9]\d*$/.test(keyID) || !Number.isSafeInteger(id)) throw new Error("Provide a positive numeric admin key id.");
  const { appID } = await findApp(ref, options.company);
  await confirmTyped({ action: `revoke admin key ${id} on ${appID}`, expected: keyID, label: "the key id", yes: options.yes });
  await revokeAppAdminKey(appID, id);
  if (isJSON(options)) return writeJSON({ appID, id, revoked: true });
  process.stdout.write(`Revoked admin key ${id} on ${appID}.\n`);
}

export async function cmdAppsList(options: ScopeOptions): Promise<void> {
  const apps = await listApps(options.company);
  if (isJSON(options)) return writeJSON({ apps });
  if (apps.length === 0) {
    process.stdout.write("No apps yet. Create one: heyditto apps create \"My App\"\n");
    return;
  }
  printTable(["APP ID", "NAME", "STATE", "CREATED"], apps.map(appRow));
}

export async function cmdAppsCreate(name: string, options: KeysCreateOptions & ScopeOptions): Promise<void> {
  // Everything that can fail cheaply happens before the app exists: the
  // platform CLI is present and signed in and its target resolves. Otherwise
  // a typo in --repo would create the app and lose its only secret.
  const prepared = hasStoreFlag(options) ? prepareSecretStore(options, "DITTO_OIDC_CLIENT_SECRET") : undefined;
  const app = await createApp(name.trim(), options.company);
  const { appSecret, ...safe } = app;
  let stored: { secretName: string; describe: string } | undefined;
  if (appSecret && prepared) {
    try {
      stored = deliverPrepared(prepared, appSecret, "the app secret");
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `${reason}\nApp ${app.appID} was created but its secret could NOT be stored and is not recoverable. Rotate it into a store: heyditto apps secret rotate ${app.appID} --gh-secret ${prepared.secretName} --repo <owner/repo>`,
      );
    }
  }
  if (isJSON(options)) return writeJSON({ app: safe, secretStored: stored ?? null, oidc: oidcConfig(app) });
  process.stdout.write(`Created app ${app.appID} ("${app.name}").\n`);
  process.stdout.write(`${envLines(oidcConfig(app))}\n`);
  if (appSecret && !stored) {
    process.stderr.write(
      "The app secret was minted but NOT shown. Store it somewhere your server can read it:\n" +
        `  heyditto apps secret rotate ${app.appID} --gh-secret DITTO_OIDC_CLIENT_SECRET --repo <owner/repo>\n` +
        "(rotating mints a fresh secret and forwards it straight into the store).\n",
    );
  }
}

export async function cmdAppsShow(ref: string, options: ScopeOptions): Promise<void> {
  const app = await findApp(ref, options.company);
  const [{ endpoints, baseUrl, onBehalfOfHeader }, profile] = await Promise.all([
    listAppEndpoints(app.appID),
    getConsentProfile(app.appID).catch(() => undefined),
  ]);
  if (isJSON(options)) return writeJSON({ app, endpoints, baseUrl, onBehalfOfHeader, consentProfile: profile ?? null, oidc: oidcConfig(app) });
  process.stdout.write(`${app.name} (${app.appID}) — ${app.enabled ? "enabled" : "disabled"}${app.archived ? ", archived" : ""}\n`);
  if (app.metadata?.description) process.stdout.write(`  ${app.metadata.description}\n`);
  if (app.access) {
    process.stdout.write(`  who can sign in: ${app.access.visibility}${app.access.trusted ? " (trusted: members skip consent)" : ""}, ${app.access.clientType} client — heyditto apps access ${app.appID}\n`);
  }
  if (profile?.iconUrl) process.stdout.write(`  icon: ${profile.iconUrl}\n`);
  const origins = profile?.callbackOrigins ?? [];
  process.stdout.write(`  verified callback origins: ${origins.length ? origins.join(", ") : "(none — run: heyditto apps origins verify)"}\n`);
  const rationale = app.consentRationale ?? profile?.rationale ?? {};
  process.stdout.write(`  consent rationale: ${Object.keys(rationale).length ? "" : "(none)"}\n`);
  for (const [scope, why] of Object.entries(rationale)) process.stdout.write(`    ${scope}: ${why}\n`);
  process.stdout.write(`  endpoints (${endpoints.length}):${endpoints.length ? "" : " (none — run: heyditto apps endpoints attach)"}\n`);
  for (const e of endpoints) process.stdout.write(`    ${e.slug}  ${e.model}  billing=${e.appBilling}  ${baseUrl}\n`);
  if (endpoints.length) process.stdout.write(`  server-to-server: send ${onBehalfOfHeader}: <ditto uid> with an owner-minted key on the endpoint\n`);
}

export async function cmdAppsUpdate(
  ref: string,
  options: ScopeOptions & { name?: string; description?: string; landingUrl?: string; appUrl?: string; enable?: boolean; disable?: boolean; archive?: boolean; restore?: boolean },
): Promise<void> {
  const app = await findApp(ref, options.company);
  const patch: AppPatch = {};
  if (options.name !== undefined) patch.name = options.name;
  if (options.description !== undefined) patch.description = options.description;
  if (options.landingUrl !== undefined) patch.landingURL = options.landingUrl;
  if (options.appUrl !== undefined) patch.appURL = options.appUrl;
  if (options.enable) patch.enabled = true;
  if (options.disable) patch.enabled = false;
  if (options.archive) patch.archived = true;
  if (options.restore) patch.archived = false;
  if (Object.keys(patch).length === 0) throw new Error("nothing to change; pass --name, --description, --landing-url, --app-url, --enable, --disable, --archive or --restore");
  const updated = await updateApp(app.appID, patch);
  if (isJSON(options)) return writeJSON({ app: updated });
  process.stdout.write(`Updated ${updated.appID}.\n`);
}

// ----- access: who may sign in, and how the app authenticates -----

const VISIBILITIES: readonly AppVisibility[] = ["internal", "shared", "public"];
const CLIENT_TYPES: readonly AppClientType[] = ["server", "public"];
const VISIBILITY_RANK: Record<AppVisibility, number> = { internal: 0, shared: 1, public: 2 };

function accessOf(app: DeveloperApp): AppAccess {
  return app.access ?? { visibility: "public", clientType: "server", trusted: false };
}

export function visibilityHint(visibility: AppVisibility): string {
  switch (visibility) {
    case "internal":
      return "only members of the owning organization can sign in";
    case "shared":
      return "members, plus the people and organizations it is shared with";
    case "public":
      return "anyone with a Ditto account can sign in";
  }
}

function shareLabel(share: AppShare): string {
  return share.subjectType === "company" ? share.companyName || share.subjectId : share.email || share.subjectId;
}

export async function cmdAppsAccessShow(ref: string, options: ScopeOptions): Promise<void> {
  const app = await findApp(ref, options.company);
  const access = accessOf(app);
  const shares = access.visibility === "public" ? undefined : await listAppShares(app.appID);
  if (isJSON(options)) return writeJSON({ appID: app.appID, access, shares: shares ?? null });
  process.stdout.write(`${app.name} (${app.appID})\n`);
  process.stdout.write(`  who can sign in: ${access.visibility} — ${visibilityHint(access.visibility)}\n`);
  process.stdout.write(`  client type:     ${access.clientType === "server" ? "server (sends the app secret to /token)" : "public (PKCE only, never sends a secret)"}\n`);
  process.stdout.write(`  trusted:         ${access.trusted ? "yes — members skip the consent screen; external people never do" : "no"}\n`);
  if (!shares) return;
  if (shares.shares.length === 0) {
    process.stdout.write("  shared with:     nobody\n");
    return;
  }
  if (access.visibility === "internal") {
    process.stdout.write("  shared with (paused while the app is internal — make it shared to let them in):\n");
  } else {
    process.stdout.write(`  shared with${shares.externalCount ? ` (${shares.externalCount} outside the organization)` : ""}:\n`);
  }
  printTable(
    ["WHO", "KIND", "EXTERNAL", "SINCE"],
    shares.shares.map((s) => [shareLabel(s), s.subjectType === "company" ? "organization" : "person", s.external ? "yes" : "", s.createdAt.slice(0, 10)]),
  );
}

export async function cmdAppsAccessSet(
  ref: string,
  options: ScopeOptions & { visibility?: string; clientType?: string; trusted?: boolean; yes?: boolean },
): Promise<void> {
  const app = await findApp(ref, options.company);
  const current = accessOf(app);
  const patch: AppPatch = {};
  if (options.visibility !== undefined) {
    const v = options.visibility as AppVisibility;
    if (!VISIBILITIES.includes(v)) throw new Error(`--visibility must be one of ${VISIBILITIES.join(", ")}`);
    if (v !== current.visibility) patch.visibility = v;
  }
  if (options.clientType !== undefined) {
    const c = options.clientType as AppClientType;
    if (!CLIENT_TYPES.includes(c)) throw new Error(`--client-type must be one of ${CLIENT_TYPES.join(", ")}`);
    if (c !== current.clientType) patch.clientType = c;
  }
  if (options.trusted !== undefined && options.trusted !== current.trusted) patch.trusted = options.trusted;
  if (Object.keys(patch).length === 0) {
    if (options.visibility === undefined && options.clientType === undefined && options.trusted === undefined) {
      throw new Error("nothing to change; pass --visibility, --client-type, --trusted or --no-trusted");
    }
    if (isJSON(options)) return writeJSON({ appID: app.appID, access: current, changed: false });
    process.stdout.write(`${app.appID} already has that access.\n`);
    return;
  }

  // Narrowing the audience signs people out, going public widens it to
  // everyone, and switching client type breaks sign-in until the app's
  // token requests change: each is confirmed by typing the app id.
  const warnings: string[] = [];
  if (patch.visibility && VISIBILITY_RANK[patch.visibility] < VISIBILITY_RANK[current.visibility]) {
    warnings.push(`Making it ${patch.visibility} signs out everyone it no longer covers (${visibilityHint(patch.visibility)}).`);
  }
  if (patch.visibility === "public") warnings.push("Making it public lets anyone with a Ditto account sign in. Shares are kept for later.");
  if (patch.clientType === "public") warnings.push("A public client must stop sending the app secret to /token, or sign-in fails.");
  if (patch.clientType === "server") warnings.push("A server client must send the app secret with every token request from now on.");
  if (warnings.length) {
    await confirmTyped({ action: "change access", expected: app.appID, label: "the app id", yes: options.yes, preview: warnings.join("\n") });
  }
  const updated = await updateApp(app.appID, patch);
  if (isJSON(options)) return writeJSON({ appID: updated.appID, access: updated.access ?? null, changed: true });
  const next = accessOf(updated);
  process.stdout.write(`Updated ${updated.appID}: ${next.visibility}, ${next.clientType} client${next.trusted ? ", trusted" : ""}.\n`);
}

/** "pat@x.com" shares with a person; "@acme" or "acme" with an organization. */
export function shareTarget(who: string): { email: string } | { companySlug: string } {
  const value = who.trim();
  if (value.length < 2) throw new Error("pass an email address or an organization handle like @acme");
  return value.includes("@") && !value.startsWith("@") ? { email: value } : { companySlug: value.replace(/^@/, "") };
}

export async function cmdAppsShare(ref: string, who: string, options: ScopeOptions & { external?: boolean }): Promise<void> {
  const app = await findApp(ref, options.company);
  const target = shareTarget(who);
  let result;
  try {
    result = await shareApp(app.appID, target, Boolean(options.external));
  } catch (err) {
    if (apiErrorCode(err) === EXTERNAL_SHARE_CODE) {
      throw new Error(
        `${who} is outside the organization that owns ${app.appID}. They would sign in with their own Ditto account and always see the consent screen.\n` +
          `Re-run with --external to share it anyway: heyditto apps share ${app.appID} ${who} --external`,
      );
    }
    throw err;
  }
  if (isJSON(options)) return writeJSON({ appID: app.appID, shares: result });
  const becameShared = accessOf(app).visibility === "internal" && result.visibility === "shared";
  process.stdout.write(`Shared ${app.appID} with ${who}.${becameShared ? " The app is now shared." : ""}\n`);
  if (result.visibility === "internal") process.stdout.write("The app is internal, so this share is paused until you make it shared.\n");
}

export async function cmdAppsUnshare(ref: string, who: string, options: ScopeOptions & { yes?: boolean }): Promise<void> {
  const app = await findApp(ref, options.company);
  const wanted = who.trim().replace(/^@/, "").toLowerCase();
  const { shares } = await listAppShares(app.appID);
  const matches = shares.filter(
    (s) => s.subjectId.toLowerCase() === wanted || (s.email ?? "").toLowerCase() === wanted || (s.companyName ?? "").toLowerCase() === wanted,
  );
  if (matches.length === 0) {
    const known = shares.map(shareLabel).join(", ") || "(nobody)";
    throw new Error(`${app.appID} is not shared with "${who}". Shared with: ${known}`);
  }
  if (matches.length > 1) throw new Error(`"${who}" matches several shares; pass the subject id (${matches.map((s) => s.subjectId).join(", ")})`);
  const share = matches[0];
  await confirmTyped({
    action: "remove the share",
    expected: app.appID,
    label: "the app id",
    yes: options.yes,
    preview: `${shareLabel(share)} is signed out of ${app.name} now and can no longer sign in${share.external ? "." : " unless they are a member of the owning organization."}`,
  });
  await revokeAppShare(app.appID, share.subjectType, share.subjectId);
  if (isJSON(options)) return writeJSON({ appID: app.appID, removed: share });
  process.stdout.write(`Removed the share for ${shareLabel(share)}.\n`);
}

export async function cmdAppsConsentShow(ref: string, options: ScopeOptions): Promise<void> {
  const app = await findApp(ref, options.company);
  const profile = await getConsentProfile(app.appID);
  if (isJSON(options)) return writeJSON({ consentProfile: profile });
  process.stdout.write(`Consent screen for ${profile.name} (${profile.appID})\n`);
  if (profile.iconUrl) process.stdout.write(`  icon: ${profile.iconUrl}\n`);
  if (profile.ownerName) process.stdout.write(`  by: ${profile.ownerName}\n`);
  const entries = Object.entries(profile.rationale);
  process.stdout.write(`  rationale:${entries.length ? "" : " (none — the default scope wording is shown)"}\n`);
  for (const [scope, why] of entries) process.stdout.write(`    ${scope}: ${why}\n`);
}

export async function cmdAppsConsentSet(ref: string, scope: string, why: string | undefined, options: ScopeOptions & { clear?: boolean }): Promise<void> {
  const app = await findApp(ref, options.company);
  const key = requireEnabledScope(scope);
  const current = { ...(app.consentRationale ?? {}) };
  if (options.clear) delete current[key];
  else {
    const text = (why ?? "").trim();
    if (!text) throw new Error("pass the reason text, or --clear to remove it");
    current[key] = text;
  }
  const updated = await updateApp(app.appID, { consentRationale: current });
  if (isJSON(options)) return writeJSON({ consentRationale: updated.consentRationale ?? current });
  process.stdout.write(options.clear ? `Cleared the ${key} rationale on ${app.appID}.\n` : `Set the ${key} rationale on ${app.appID}.\n`);
}

const ICON_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".svg": "image/svg+xml" };

export async function cmdAppsIconSet(ref: string, file: string, options: ScopeOptions): Promise<void> {
  const app = await findApp(ref, options.company);
  const contentType = ICON_TYPES[path.extname(file).toLowerCase()];
  if (!contentType) throw new Error(`unsupported icon type "${path.extname(file)}"; use png, jpg, webp or svg`);
  const data = await readFile(file);
  const out = await uploadAppIcon(app.appID, contentType, data.toString("base64"));
  const url = out.iconURL ?? out.iconUrl ?? "";
  if (isJSON(options)) return writeJSON({ appID: app.appID, iconURL: url });
  process.stdout.write(`Icon uploaded for ${app.appID}${url ? `: ${url}` : ""}\n`);
}

export async function cmdAppsOriginsVerify(ref: string, origin: string, options: ScopeOptions & { confirm?: boolean }): Promise<void> {
  const app = await findApp(ref, options.company);
  const out = await verifyCallbackOrigin(app.appID, origin, Boolean(options.confirm));
  if (isJSON(options)) return writeJSON(out);
  if (out.verified) {
    process.stdout.write(`Verified ${out.origin}. Callback origins: ${(out.callbackOrigins ?? []).join(", ")}\n`);
    return;
  }
  process.stdout.write(
    `Challenge for ${out.origin}:\n` +
      `  Serve this token as the plain-text body of ${out.wellKnown}\n` +
      `  token: ${out.token}\n` +
      `Then run: heyditto apps origins verify ${app.appID} ${out.origin} --confirm\n`,
  );
}

export async function cmdAppsSecretRotate(ref: string, options: KeysCreateOptions & ScopeOptions): Promise<void> {
  const app = await findApp(ref, options.company);
  if (!hasStoreFlag(options)) {
    throw new Error(
      "choose where the new secret goes (it is never printed): e.g. --gh-secret DITTO_OIDC_CLIENT_SECRET --repo owner/repo, --gcp-secret NAME, --op-item TITLE …",
    );
  }
  const { store, name: secretName } = selectStore({ ...options, secret: options.secret ?? "DITTO_OIDC_CLIENT_SECRET", shorthands: shorthandsOf(options) });
  store.preflight();
  const target = store.resolveTarget(options);
  await confirmTyped({
    action: `rotate the app secret of ${app.appID} (the current secret stops working) and store it in ${store.label}`,
    expected: secretName,
    label: `the ${store.nameLabel.toLowerCase()}`,
    yes: options.yes,
    preview: `Will mint a new app secret for ${app.appID} and store ${secretName} in ${target.describe}. Your server must switch to it right away.`,
  });
  const rotated = await rotateAppSecret(app.appID);
  const { appSecret, ...safe } = rotated;
  try {
    deliver(store, secretName, store.deliveries(secretName, target), appSecret ?? "");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    // The backend already replaced the secret; the plaintext is gone with this
    // process. Never print it as a fallback — say what happened and how to recover.
    throw new Error(
      `${reason}\nThe app secret of ${app.appID} was rotated but could NOT be stored; the previous secret no longer works and the new one is not recoverable. Re-run: heyditto apps secret rotate ${app.appID} --gh-secret ${secretName} --repo <owner/repo>`,
    );
  }
  if (isJSON(options)) return writeJSON({ ...safe, appID: app.appID, secretStored: { secretName, describe: target.describe } });
  process.stdout.write(`Rotated the app secret of ${app.appID} and stored ${secretName} in ${target.describe}.\n`);
}

export async function cmdAppsOidc(ref: string, options: ScopeOptions & { callback?: string }): Promise<void> {
  const app = await findApp(ref, options.company);
  const [{ baseUrl }, profile] = await Promise.all([listAppEndpoints(app.appID), getConsentProfile(app.appID).catch(() => undefined)]);
  const values = oidcConfig(app);
  values.DITTO_INFERENCE_BASE_URL = baseUrl;
  if (options.callback) values.DITTO_OIDC_REDIRECT_URI = options.callback;
  const origins = profile?.callbackOrigins ?? [];
  if (options.output === "json") return writeJSON({ oidc: values, callbackOrigins: origins, scopes: ["openid", "email", "profile"], spendingScope: "credits:spend" });
  process.stdout.write(`${envLines(values)}\n`);
  process.stderr.write(
    `# redirect_uri must be on a verified callback origin (${origins.length ? origins.join(", ") : "none yet — heyditto apps origins verify"}).\n` +
      `# client_secret: heyditto apps secret rotate ${app.appID} --gh-secret DITTO_OIDC_CLIENT_SECRET …\n` +
      `# request scope "openid email profile" for sign-in, add "credits:spend" to let users pay for the app's inference.\n`,
  );
}

function endpointRow(e: AppEndpoint): string[] {
  return [e.slug, e.model, e.appBilling, e.status ?? "", e.id];
}

export async function cmdAppsEndpointsList(ref: string, options: ScopeOptions): Promise<void> {
  const app = await findApp(ref, options.company);
  const { endpoints, baseUrl, onBehalfOfHeader } = await listAppEndpoints(app.appID);
  if (isJSON(options)) return writeJSON({ appID: app.appID, endpoints, baseUrl, onBehalfOfHeader });
  if (endpoints.length === 0) {
    process.stdout.write(`No endpoints attached to ${app.appID}. Attach one: heyditto apps endpoints attach ${app.appID} <endpoint> --billing user|sponsor\n`);
    return;
  }
  printTable(["SLUG", "MODEL", "BILLING", "STATUS", "ID"], endpoints.map(endpointRow));
  process.stdout.write(`Base URL ${baseUrl}; server-to-server calls send ${onBehalfOfHeader}: <ditto uid>.\n`);
}

function parseBilling(raw: string | undefined): "user" | "sponsor" {
  const v = (raw ?? "user").trim();
  if (v === "user" || v === "sponsor") return v;
  throw new Error(`--billing must be user (the consenting user pays) or sponsor (the endpoint owner pays), got "${raw}"`);
}

export async function cmdAppsEndpointsAttach(ref: string, endpointRef: string, options: ScopeOptions & { billing?: string }): Promise<void> {
  const app = await findApp(ref, options.company);
  const { endpoint } = await getEndpoint(endpointRef);
  const attached = await attachAppEndpoint(app.appID, endpoint.id, parseBilling(options.billing));
  if (isJSON(options)) return writeJSON({ appID: app.appID, endpoint: attached });
  process.stdout.write(`Attached ${attached.slug} to ${app.appID} (billing=${attached.appBilling}).\n`);
}

export async function cmdAppsEndpointsBilling(ref: string, endpointRef: string, billing: string, options: ScopeOptions): Promise<void> {
  const app = await findApp(ref, options.company);
  const { endpoint } = await getEndpoint(endpointRef);
  const updated = await setAppEndpointBilling(app.appID, endpoint.id, parseBilling(billing));
  if (isJSON(options)) return writeJSON({ appID: app.appID, endpoint: updated });
  process.stdout.write(`${updated.slug} now bills the ${updated.appBilling === "user" ? "consenting user" : "sponsor"}.\n`);
}

export async function cmdAppsEndpointsDetach(ref: string, endpointRef: string, options: ScopeOptions & { yes?: boolean }): Promise<void> {
  const app = await findApp(ref, options.company);
  const { endpoint } = await getEndpoint(endpointRef);
  // App users lose this endpoint the moment it is detached; make it deliberate.
  await confirmTyped({
    action: `detach ${endpoint.slug} from ${app.appID} (its app users lose access immediately)`,
    expected: endpoint.slug,
    label: "the endpoint slug",
    yes: options.yes,
    preview: `Will detach ${endpoint.slug} from ${app.appID}. The endpoint and its keys are kept; app users can no longer call it.`,
  });
  await detachAppEndpoint(app.appID, endpoint.id);
  if (isJSON(options)) return writeJSON({ appID: app.appID, detached: endpoint.id });
  process.stdout.write(`Detached ${endpoint.slug} from ${app.appID}.\n`);
}

export async function cmdReceipts(options: { output?: string; leg?: string; app?: string; days?: string; limit?: string }): Promise<void> {
  const days = options.days ? Number(options.days) : undefined;
  const limit = options.limit ? Number(options.limit) : undefined;
  if (days !== undefined && (!Number.isInteger(days) || days <= 0)) throw new Error("--days must be a positive integer");
  const out = await listReceipts({ leg: options.leg, app: options.app, days, limit });
  if (isJSON(options)) return writeJSON(out);
  const usd = (tokens: number) => `$${(tokens / 1e9).toFixed(4)}`;
  if (out.summary.length) {
    printTable(
      ["LEG", "APP", "CALLS", "DITTO COST"],
      out.summary.map((s) => [s.leg, s.appName || s.appID || "ditto", String(s.calls), s.leg === "ditto" ? usd(s.dittoTokens) : "—"]),
    );
    process.stdout.write("\n");
  }
  if (out.receipts.length === 0) {
    process.stdout.write("No receipts in this window.\n");
    return;
  }
  const fmtDuration = (sec: number) => {
    const s = Math.max(0, Math.round(sec));
    if (s < 60) return `${s}s`;
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
    return r > 0 ? `${m}m ${r}s` : `${m}m`;
  };
  const fmtWhat = (r: (typeof out.receipts)[number]) => {
    const base = r.model || r.serviceName || r.provider || "—";
    const parts: string[] = [];
    if (r.vcpu && r.memoryGiB) {
      parts.push(`${r.machineSize ? `${r.machineSize} ` : ""}${r.vcpu}vCPU/${r.memoryGiB}GiB`);
    } else if (r.machineSize) {
      parts.push(r.machineSize);
    }
    if (r.durationSeconds && r.durationSeconds > 0) parts.push(fmtDuration(r.durationSeconds));
    if (r.hourlyRateMicroUsd && r.hourlyRateMicroUsd > 0) parts.push(`$${(r.hourlyRateMicroUsd / 1e6).toFixed(3)}/hr`);
    return parts.length > 0 ? `${base} (${parts.join(", ")})` : base;
  };
  printTable(
    ["WHEN", "WHAT", "LEG", "APP", "COST"],
    out.receipts.map((r) => [r.timestamp.slice(0, 16).replace("T", " "), fmtWhat(r), r.leg, r.appID ? `${r.appID}${r.billing === "sponsor" ? " (sponsored)" : ""}` : "", r.leg === "ditto" ? usd(r.dittoTokens) : "—"]),
  );
}

export function registerAppCommands(program: Command, addExamples: (command: Command, examples: string) => Command, outputOption: () => Option): void {
  const apps = program.command("apps").description("developer apps, provisioning, admin keys, Sign in with Ditto and Router endpoints");
  const companyOption = () => new Option("--company <id>", "developer company (organization) the app belongs to; default: your developer company");

  const scoped = (cmd: Command) => cmd.argument("<app>", "app id, slug or unique name").addOption(companyOption()).addOption(outputOption());
  const provisioning = apps.command("provisioning").description("owner settings for app-managed customer memory");
  scoped(provisioning.command("show").description("show sponsorship and customer memory link settings")).action((ref, options) => cmdAppsProvisioning(ref, options));
  scoped(provisioning.command("set").description("set both owner controls (requires billing:spend)"))
    .addOption(new Option("--sponsor-memory <state>", "charge the owning account for provisioned memory").choices(["on", "off"]).makeOptionMandatory())
    .addOption(new Option("--allow-memory-links <state>", "allow Open in Ditto links").choices(["on", "off"]).makeOptionMandatory())
    .option("--yes", "confirm the billing and access settings")
    .action((ref, options) => cmdAppsProvisioning(ref, options, {
      sponsorMemory: options.sponsorMemory === "on", allowMemoryLinks: options.allowMemoryLinks === "on",
    }));

  const adminKeys = apps.command("admin-keys").description("scoped server keys for the Admin API");
  scoped(adminKeys.command("list").description("list key IDs, scopes and revocation status")).action(cmdAdminKeysList);
  addStoreOptions(scoped(adminKeys.command("create").description("mint a scoped key directly into a secret store"))
    .requiredOption("--name <label>", "key name for later inspection and revocation")
    .requiredOption("--scopes <scopes>", "comma-separated grants, e.g. admin:users:write,admin:agents:write")
    .option("--yes", "confirm creation and secret delivery"), "DITTO_ADMIN_KEY").action(cmdAdminKeysCreate);
  scoped(adminKeys.command("revoke").description("revoke one key by numeric id"))
    .argument("<key-id>").option("--yes", "confirm revocation").action(cmdAdminKeysRevoke);

  addExamples(
    apps.command("list", { isDefault: true }).description("list your developer apps").addOption(companyOption()).addOption(outputOption()).action(cmdAppsList),
    `  heyditto apps list
  heyditto apps list --company 5f1c… --output json`,
  );
  addExamples(
    addStoreOptions(
      apps
        .command("create")
        .description("create an app; forward its client secret straight into a secret store (never printed)")
        .argument("<name>", "display name shown on the consent screen")
        .addOption(companyOption())
        .option("--yes", "skip confirmations")
        .addOption(outputOption()),
      "DITTO_OIDC_CLIENT_SECRET",
    ).action(cmdAppsCreate),
    `  heyditto apps create "DittoBench" --gh-secret DITTO_OIDC_CLIENT_SECRET --repo ditto-assistant/ditto-subnet
  heyditto apps create "DittoBench" --output json     # secret minted but not shown; rotate it into a store later`,
  );
  apps.command("show").description("one app: state, callback origins, consent rationale, attached endpoints").argument("<app>", "app id, slug or name").addOption(companyOption()).addOption(outputOption()).action(cmdAppsShow);
  apps
    .command("update")
    .description("rename, describe, enable/disable or archive an app")
    .argument("<app>", "app id, slug or name")
    .option("--name <name>")
    .option("--description <text>")
    .option("--landing-url <url>")
    .option("--app-url <url>")
    .option("--enable")
    .option("--disable")
    .option("--archive")
    .option("--restore")
    .addOption(companyOption())
    .addOption(outputOption())
    .action(cmdAppsUpdate);

  const access = apps.command("access").description("who may sign in (internal, shared or public), trust, and client type");
  addExamples(
    access.command("show", { isDefault: true }).description("visibility, client type, trust and the share list").argument("<app>", "app id, slug or name").addOption(companyOption()).addOption(outputOption()).action(cmdAppsAccessShow),
    `  heyditto apps access acme-tool
  heyditto apps access show acme-tool --output json`,
  );
  addExamples(
    access
      .command("set")
      .description("change who may sign in, whether members skip consent, or how the app authenticates")
      .argument("<app>", "app id, slug or name")
      .addOption(new Option("--visibility <visibility>", "internal | shared | public").choices([...VISIBILITIES]))
      .addOption(new Option("--client-type <type>", "server (sends the app secret) | public (PKCE only)").choices([...CLIENT_TYPES]))
      .option("--trusted", "members of the owning organization skip the consent screen")
      .option("--no-trusted", "everyone sees the consent screen")
      .option("--yes", "skip the confirmation for changes that sign people out or break sign-in")
      .addOption(companyOption())
      .addOption(outputOption())
      .action(cmdAppsAccessSet),
    `  heyditto apps access set acme-tool --visibility internal --trusted
  heyditto apps access set acme-tool --client-type public --yes`,
  );
  addExamples(
    apps
      .command("share")
      .description("let a person (email) or an organization (@handle) sign in; makes an internal app shared")
      .argument("<app>", "app id, slug or name")
      .argument("<who>", "email address or @organization-handle")
      .option("--external", "confirm sharing with someone outside the owning organization")
      .addOption(companyOption())
      .addOption(outputOption())
      .action(cmdAppsShare),
    `  heyditto apps share acme-tool sam@acme.com
  heyditto apps share acme-tool pat@partner.com --external
  heyditto apps share acme-tool @partner --external`,
  );
  apps
    .command("unshare")
    .description("remove a share; that person or organization is signed out now")
    .argument("<app>", "app id, slug or name")
    .argument("<who>", "email, organization name or subject id")
    .option("--yes", "skip the confirmation")
    .addOption(companyOption())
    .addOption(outputOption())
    .action(cmdAppsUnshare);

  const consent = apps.command("consent").description("what the consent screen says about this app");
  consent.command("show").description("the public consent profile (name, icon, rationale per scope)").argument("<app>").addOption(companyOption()).addOption(outputOption()).action(cmdAppsConsentShow);
  addExamples(
    consent
      .command("set")
      .description("set (or --clear) the app's own reason for one requested scope")
      .argument("<app>")
      .argument("<scope>", `one of ${ADVERTISED_SCOPES.join(", ")}`)
      .argument("[why]", "the reason shown under the permission (≤ 280 chars)")
      .option("--clear", "remove the reason for this scope")
      .addOption(companyOption())
      .addOption(outputOption())
      .action(cmdAppsConsentSet),
    `  heyditto apps consent set dittobench credits:spend "Pays for the inference your miner uses during screening."
  heyditto apps consent set dittobench openid "Links your miner hotkeys to your Ditto account."
  heyditto apps consent set dittobench email --clear`,
  );

  apps.command("icon").description("app icon").command("set").description("upload the icon shown on the consent screen (png, jpg, webp, svg)").argument("<app>").argument("<file>").addOption(companyOption()).addOption(outputOption()).action(cmdAppsIconSet);

  const origins = apps.command("origins").description("verified callback origins (allowed OAuth redirect origins)");
  addExamples(
    origins
      .command("verify")
      .description("request a challenge for an https origin, then --confirm once it is served")
      .argument("<app>")
      .argument("<origin>", "https origin, e.g. https://dittobench.ai")
      .option("--confirm", "verify a previously requested challenge")
      .addOption(companyOption())
      .addOption(outputOption())
      .action(cmdAppsOriginsVerify),
    `  heyditto apps origins verify dittobench https://dittobench.ai            # prints the token to serve
  heyditto apps origins verify dittobench https://dittobench.ai --confirm  # checks /.well-known/ditto-callback-challenge`,
  );

  const secret = apps.command("secret").description("the app's client secret (signs consent callbacks; OIDC client_secret)");
  addExamples(
    addStoreOptions(secret.command("rotate").description("mint a new secret and store it straight into a secret store (never printed)").argument("<app>").addOption(companyOption()).option("--yes", "skip the confirmation prompt").addOption(outputOption()), "DITTO_OIDC_CLIENT_SECRET").action(cmdAppsSecretRotate),
    `  heyditto apps secret rotate dittobench --gh-secret DITTO_OIDC_CLIENT_SECRET --repo ditto-assistant/ditto-subnet
  heyditto apps secret rotate dittobench --gcp-secret dittobench-oidc-client-secret --project ditto-platform
  heyditto apps secret rotate dittobench --op-item "DittoBench OIDC" --op-vault Engineering`,
  );

  addExamples(
    apps
      .command("oidc")
      .description("the non-secret OIDC configuration a relying app needs (issuer, endpoints, client_id) as env lines or JSON")
      .argument("<app>")
      .option("--callback <url>", "include the redirect URI your app uses")
      .addOption(companyOption())
      .addOption(outputOption())
      .action(cmdAppsOidc),
    `  heyditto apps oidc dittobench --callback https://dittobench.ai/auth/ditto/callback >> .env
  heyditto apps oidc dittobench --output json`,
  );

  const endpoints = apps.command("endpoints").description("Router endpoints this app owns (its users get inference, never keys)");
  endpoints.command("list", { isDefault: true }).argument("<app>").addOption(companyOption()).addOption(outputOption()).action(cmdAppsEndpointsList);
  addExamples(
    endpoints
      .command("attach")
      .description("attach one of your endpoints to the app and choose who pays")
      .argument("<app>")
      .argument("<endpoint>", "endpoint slug or id")
      .addOption(new Option("--billing <who>", "user = the consenting user's credits (needs their credits:spend grant); sponsor = the endpoint owner").choices(["user", "sponsor"]).default("user"))
      .addOption(companyOption())
      .addOption(outputOption())
      .action(cmdAppsEndpointsAttach),
    `  heyditto apps endpoints attach dittobench screener --billing sponsor
  heyditto apps endpoints attach dittobench competition --billing user
  heyditto endpoints keys create competition --gh-secret DITTO_ROUTER_KEY --repo ditto-assistant/ditto-subnet   # the app's server key`,
  );
  endpoints.command("billing").description("change who pays on an attached endpoint").argument("<app>").argument("<endpoint>").argument("<who>", "user | sponsor").addOption(companyOption()).addOption(outputOption()).action(cmdAppsEndpointsBilling);
  endpoints
    .command("detach")
    .description("detach an endpoint from the app (its app users lose access immediately; asks you to type the slug)")
    .argument("<app>")
    .argument("<endpoint>")
    .option("--yes", "skip the confirmation")
    .addOption(companyOption())
    .addOption(outputOption())
    .action(cmdAppsEndpointsDetach);

  addExamples(
    program
      .command("receipts")
      .description("your receipts by billing leg (ditto | byok | covered) and by the app that spent them")
      .addOption(new Option("--leg <leg>", "billing leg").choices(["ditto", "byok", "covered"]))
      .option("--app <app_id>", "only this app's spend (use - for Ditto's own surfaces)")
      .option("--days <n>", "window in days (default 30)")
      .option("--limit <n>", "max receipts (default 50)")
      .addOption(outputOption())
      .action(cmdReceipts),
    `  heyditto receipts
  heyditto receipts --leg byok --days 7
  heyditto receipts --app dittobench --output json`,
  );
}
