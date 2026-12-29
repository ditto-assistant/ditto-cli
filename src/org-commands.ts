import type { Command, Option } from "commander";
import {
  type Company,
  type CompanyMember,
  createMCPConnection,
  deleteMCPConnection,
  type EndpointTool,
  type InferenceEndpoint,
  listCompanies,
  listCompanyMembers,
  listEndpoints,
  setCompanyMemberRole,
  listEndpointTools,
  listMCPConnections,
  listToolApprovals,
  type MCPConnection,
  rejectToolApproval,
  resolveCompany,
  startMCPOAuth,
  completeMCPOAuthPaste,
  apiBase,
  type MCPOAuthStart,
  type ToolApproval,
  updateMCPConnection,
} from "./api.js";
import { createInterface } from "node:readline/promises";
import { openInBrowser } from "./browser.js";
import { approvalsURL } from "./config.js";
import { startLoopbackRelay } from "./oauth-loopback.js";
import { cmdMCPRefresh } from "./mcp-refresh-command.js";
import { addProfileOption } from "./profiles.js";
import { readStoredAuth, updateStoredAuth } from "./store.js";
import { resolveMcpEndpoint } from "./tools-commands.js";

/**
 * Organizations, tool servers and approvals.
 *
 * The CLI had no organization concept at all: identity was "whoever the API key
 * belongs to". That is fine until the thing being managed belongs to a team.
 * An organization's MCP connections and its endpoints' held calls are the
 * organization's, and what your role lets you do with them is the server's
 * decision.
 *
 * So the CLI never re-implements that decision. It resolves the scope, sends
 * it, and renders whatever comes back — including the refusals. A member who
 * tries to remove an organization's connection gets the server's 403 and its
 * wording, not a client-side guess that might disagree with it.
 */

interface ScopeOptions {
  org?: string;
  output?: string;
}

function isJSON(options: { output?: string }): boolean {
  return options.output === "json" || options.output === "raw";
}

function pad(value: string, width: number): string {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

function printTable(header: string[], rows: string[][]): void {
  if (rows.length === 0) return;
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (r: string[]) =>
    r.map((c, i) => (i === r.length - 1 ? c : pad(c ?? "", widths[i] ?? 0))).join("  ");
  process.stdout.write(`${line(header)}\n`);
  for (const r of rows) process.stdout.write(`${line(r)}\n`);
}

function writeJSON(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Which organization a command acts on: `--org`, else the one `orgs use`
 * remembered, else none (the caller's personal scope).
 *
 * Returning undefined rather than throwing is deliberate — most of these
 * commands have a meaningful personal answer, and the ones that do not say so
 * themselves with a message naming the flag.
 */
/**
 * Reads one header value from stdin.
 *
 * Exists so a bearer token never has to appear in argv: `--header "Name: -"`
 * takes the value from the pipe. Trailing newline is stripped because
 * `printf %s` and `echo` differ there and a token with a stray \n fails
 * server-side in a way that looks like a bad credential rather than a bad pipe.
 */
async function readHeaderValueFromStdin(headerName: string): Promise<string> {
  if (process.stdin.isTTY) {
    throw new Error(
      `--header "${headerName}: -" reads the value from stdin; pipe it in, e.g. printf %s "$TOKEN" | heyditto ...`,
    );
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const value = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  if (value === "") {
    throw new Error(`--header "${headerName}: -" got an empty value on stdin`);
  }
  return value;
}

async function resolveScope(options: ScopeOptions): Promise<Company | undefined> {
  const wanted = options.org?.trim() || (await readStoredAuth())?.defaultCompany;
  if (!wanted) return undefined;
  return resolveCompany(wanted);
}

async function requireOrg(options: ScopeOptions): Promise<Company> {
  const company = await resolveScope(options);
  if (company) return company;
  const companies = await listCompanies();
  if (companies.length === 1) return companies[0]!;
  const header =
    companies.length > 1
      ? `this command acts on an organization, and you belong to several (${companies.map((c) => c.slug).join(", ")}).`
      : "this command acts on an organization, and you are not a member of any organization.";
  throw new Error(
    `${header}\n\n` +
      "  Pass: --org <slug>\n" +
      "  Or:   heyditto orgs use <slug>   (remember it)\n" +
      "  See:  heyditto orgs             (the ones you belong to)\n\n" +
      "Looking for connected-app MCP tools on your endpoint (Google Drive, Gmail, Jira, etc.)?\n" +
      "  Run:  heyditto tools\n",
  );
}

// ---------------------------------------------------------------------------
// orgs
// ---------------------------------------------------------------------------

export async function cmdOrgs(options: ScopeOptions): Promise<void> {
  const companies = await listCompanies();
  const current = (await readStoredAuth())?.defaultCompany;
  if (isJSON(options)) {
    writeJSON({ companies, defaultCompany: current ?? null });
    return;
  }
  if (companies.length === 0) {
    process.stdout.write("You are not a member of any organization.\n");
    return;
  }
  printTable(
    ["", "SLUG", "NAME", "YOUR ROLE"],
    companies.map((c) => [c.slug === current ? "*" : " ", c.slug, c.name, c.role]),
  );
  if (!current) {
    process.stderr.write("\nSet one with `heyditto orgs use <slug>` to skip --org.\n");
  }
}

export async function cmdOrgUse(slug: string, options: ScopeOptions): Promise<void> {
  const company = await resolveCompany(slug);
  await updateStoredAuth({ defaultCompany: company.slug });
  if (isJSON(options)) {
    writeJSON(company);
    return;
  }
  process.stderr.write(`Default organization set to ${company.slug} (${company.role}).\n`);
}

export async function cmdOrgClear(options: ScopeOptions): Promise<void> {
  await updateStoredAuth({ defaultCompany: undefined });
  if (isJSON(options)) {
    writeJSON({ defaultCompany: null });
    return;
  }
  process.stderr.write("Cleared the default organization.\n");
}

export async function cmdOrgMembers(options: ScopeOptions): Promise<void> {
  const company = await requireOrg(options);
  const members = await listCompanyMembers(company.id);
  if (isJSON(options)) {
    writeJSON({ company: company.slug, members, possiblyTruncated: members.length >= 2000 });
    return;
  }
  printTable(
    ["ID", "HANDLE", "EMAIL", "ROLE", "STATUS"],
    members.map((m) => [m.id, m.handle ?? "", m.email ?? "", m.role, m.status]),
  );
  if (members.length >= 2000) {
    process.stderr.write("Directory may be truncated at 2000 members.\n");
  }
}

async function resolveOrgMember(company: Company, member: string): Promise<CompanyMember> {
  const needle = member.trim().replace(/^@/, "").toLowerCase();
  if (!needle) throw new Error("provide a membership id, user id, email or @handle");
  const members = await listCompanyMembers(company.id);
  if (members.length >= 2000) {
    throw new Error("directory may be truncated at 2000 members; cannot safely resolve a member");
  }
  const matches = members.filter((m) =>
    [m.id, m.userUid, m.email, m.handle].some((v) => v?.toLowerCase() === needle),
  );
  if (matches.length !== 1) {
    throw new Error(matches.length
      ? "ambiguous member; use the exact membership id"
      : "member not found in the visible directory; use orgs members to check the organization");
  }
  return matches[0]!;
}

type OrgToolCaller = (name: string, args: Record<string, unknown>, output?: string) => Promise<void>;

export async function cmdOrgAllowance(
  member: string | undefined,
  options: ScopeOptions,
  callTool: OrgToolCaller,
): Promise<void> {
  const company = await requireOrg(options);
  const args: Record<string, unknown> = { org: company.id };
  if (member !== undefined) args.member_uid = (await resolveOrgMember(company, member)).userUid;
  await callTool("get_org_member_allowance", args, options.output);
}

export async function cmdOrgMemberRole(
  member: string,
  role: string,
  options: ScopeOptions & { expectedRole?: string; dryRun?: boolean },
): Promise<void> {
  if (!["owner", "admin", "member", "viewer"].includes(role)) {
    throw new Error("role must be owner, admin, member or viewer");
  }
  const company = await requireOrg(options);
  const target = await resolveOrgMember(company, member);
  if (options.expectedRole && options.expectedRole !== target.role) {
    throw new Error(`expected role ${options.expectedRole}, found ${target.role}; inspect the membership before retrying`);
  }
  if (options.dryRun) {
    if (isJSON(options)) {
      writeJSON({ company: company.slug, member: target, newRole: role, dryRun: true });
    } else {
      process.stdout.write(`Would change ${member} in ${company.slug}: ${target.role} -> ${role}.\n`);
    }
    return;
  }
  const updated = await setCompanyMemberRole(company.id, target.id, role);
  if (isJSON(options)) {
    writeJSON({ company: company.slug, previousRole: target.role, member: updated });
  } else {
    process.stdout.write(`Changed ${member} in ${company.slug}: ${target.role} -> ${updated.role}.\n`);
  }
}

// ---------------------------------------------------------------------------
// mcp servers
// ---------------------------------------------------------------------------

/** The connection's live state, in the words that tell you what to do about it. */
function connectionStatus(connection: MCPConnection): string {
  if (!connection.enabled) return "paused";
  if (connection.config.authType !== "oauth") return "ready";
  switch (connection.oauthStatus) {
    case "connected":
      return "connected";
    case "expired":
      return "needs reconnect";
    default:
      return "not connected";
  }
}

function findConnection(list: MCPConnection[], wanted: string): MCPConnection {
  const needle = wanted.trim().toLowerCase();
  const match = list.find(
    (c) =>
      c.id.toLowerCase() === needle ||
      c.name.toLowerCase() === needle ||
      c.prefix.toLowerCase() === needle,
  );
  if (match) return match;
  const known = list.map((c) => c.name).join(", ");
  throw new Error(
    `no connection called "${wanted}".` + (known ? ` Available: ${known}` : " There are none yet."),
  );
}

export async function cmdMCPList(options: ScopeOptions): Promise<void> {
  const company = await requireOrg(options);
  const { servers, canManage } = await listMCPConnections(company.id);
  if (isJSON(options)) {
    writeJSON({ company: company.slug, canManage, servers });
    return;
  }
  if (servers.length === 0) {
    process.stdout.write(
      `${company.slug} has no tool servers connected.\n` +
        (canManage ? "Add one with `heyditto mcp add <name> <url>`.\n" : ""),
    );
    return;
  }
  printTable(
    ["NAME", "PREFIX", "STATUS", "TRANSPORT", "URL"],
    servers.map((s) => [
      s.name,
      `${s.prefix}__`,
      connectionStatus(s),
      s.transport,
      s.config.url,
    ]),
  );
  if (!canManage) {
    process.stderr.write("\nRead-only: an owner or admin can change these.\n");
  }
}

export async function cmdMCPAdd(
  name: string,
  url: string,
  options: ScopeOptions & {
    transport?: string;
    auth?: string;
    header?: string[];
    description?: string;
  },
): Promise<void> {
  const company = await requireOrg(options);
  const headers: Record<string, string> = {};
  for (const raw of options.header ?? []) {
    const index = raw.indexOf(":");
    if (index <= 0) throw new Error(`--header must be "Name: value", got "${raw}"`);
    const headerName = raw.slice(0, index).trim();
    const headerValue = raw.slice(index + 1).trim();
    // A bare `--header "Authorization: Bearer ..."` leaves the credential in
    // shell history and in the process table, where any local user can read it
    // off `ps`. A value of "-" reads it from stdin instead, which keeps it out
    // of both. The header NAME still comes from the flag; the name is not the
    // secret.
    headers[headerName] =
      headerValue === "-" ? await readHeaderValueFromStdin(headerName) : headerValue;
  }
  const authType = options.auth ?? (Object.keys(headers).length > 0 ? "headers" : "oauth");
  if (authType === "headers" && Object.keys(headers).length === 0) {
    throw new Error("--auth headers needs at least one --header \"Name: value\"");
  }
  const connection = await createMCPConnection(company.id, {
    name,
    description: options.description,
    transport: options.transport ?? "streamable_http",
    config: { url, authType, headers: authType === "headers" ? headers : undefined },
  });
  if (isJSON(options)) {
    writeJSON(connection);
    return;
  }
  process.stderr.write(`Connected ${connection.name} to ${company.slug}.\n`);
  process.stderr.write(`Its tools are named ${connection.prefix}__<tool>.\n`);
  if (connection.config.authType === "oauth") {
    process.stderr.write(
      `\nIt is not signed in yet. Run: heyditto mcp connect ${connection.name} --org ${company.slug}\n`,
    );
  }
}

export async function cmdMCPConnect(
  server: string,
  options: ScopeOptions & { noBrowser?: boolean; browser?: boolean },
): Promise<void> {
  // Commander maps --no-browser to `browser: false`.
  const noBrowser = options.noBrowser === true || options.browser === false;
  const company = await requireOrg(options);
  const { servers } = await listMCPConnections(company.id);
  const connection = findConnection(servers, server);
  // Offer a loopback port only when the browser opens on this machine: some
  // authorization servers accept only loopback redirects, and Ditto's backend
  // decides (per connector, in Backroom) whether this flow uses one.
  const interactive = !isJSON(options) && !noBrowser;
  const relay = interactive ? await startLoopbackRelay(apiBase()).catch(() => undefined) : undefined;
  let start: MCPOAuthStart;
  try {
    start = await startMCPOAuth(connection.id, { loopbackPort: relay?.port, companyId: company.id });
  } catch (err) {
    relay?.close();
    throw err;
  }
  if (start.redirectMode !== "loopback") relay?.close();
  const url = start.authorizationUrl;
  if (!url) {
    relay?.close();
    throw new Error("the server did not return an authorization URL");
  }
  if (start.redirectMode === "loopback" && relay) {
    const state = authorizationState(url);
    if (!state) {
      relay.close();
      throw new Error("the server's authorization URL has no state; run the connect command again");
    }
    relay.expectState(state);
  }
  if (isJSON(options)) {
    writeJSON({
      authorizationUrl: url,
      redirectMode: start.redirectMode,
      redirectUri: start.redirectUri,
      // A paste flow finishes with the address the browser lands on.
      ...(start.redirectMode === "paste"
        ? { next: `heyditto mcp complete '<address the browser landed on>' --org ${company.slug}` }
        : {}),
    });
    return;
  }
  process.stderr.write(`Open this to sign in to ${connection.name}:\n\n  ${url}\n\n`);
  if (!noBrowser) openInBrowser(url);
  if (start.redirectMode === "loopback" && relay) {
    process.stderr.write("Waiting for you to approve in the browser (up to 10 minutes)...\n");
    const outcome = await relay.done;
    if (outcome === "relayed") {
      process.stderr.write(`Finished in the browser. Check it with: heyditto mcp list --org ${company.slug}\n`);
    } else {
      process.stderr.write(`Stopped waiting. Run: heyditto mcp connect ${connection.name} --org ${company.slug}\n`);
    }
    return;
  }
  if (start.redirectMode === "paste") {
    await finishPastedMCPOAuth(company.id);
    process.stderr.write(`Check it with: heyditto mcp list --org ${company.slug}\n`);
    return;
  }
  // Deliberately not polling. The authorization completes in a browser that may
  // not be on this machine, and a CLI that sits there spinning is worse than
  // one that tells you how to check.
  process.stderr.write(
    `When you have finished, check it with: heyditto mcp list --org ${company.slug}\n`,
  );
}

/** The `state` an authorization URL carries, or "" when it has none. */
function authorizationState(authorizationUrl: string): string {
  try {
    return new URL(authorizationUrl).searchParams.get("state") ?? "";
  } catch {
    return "";
  }
}

/**
 * Finishes a paste-mode sign-in non-interactively (for scripts and --json):
 * `heyditto mcp complete '<address>' --org <slug>`.
 */
export async function cmdMCPComplete(address: string, options: ScopeOptions): Promise<void> {
  const company = await requireOrg(options);
  const pasted = address.trim();
  if (!pasted) throw new Error("give the address your browser landed on after approving");
  const result = await completeMCPOAuthPaste(pasted, { companyId: company.id });
  if (isJSON(options)) {
    writeJSON(result);
    if (!result.success) process.exitCode = 1;
    return;
  }
  if (!result.success) throw new Error(result.message || "the sign-in could not be finished");
  process.stderr.write(`Connected. Check it with: heyditto mcp list --org ${company.slug}\n`);
}

/**
 * The browser lands on http://127.0.0.1:<port>/callback, which cannot load on
 * that machine. The person pastes that address here and Ditto finishes.
 */
async function finishPastedMCPOAuth(companyId: string): Promise<void> {
  process.stderr.write(
    "After you approve, your browser will show a page that can't load. Copy that page's address and paste it here.\n",
  );
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  let pasted: string;
  // Input that ends before an address arrives (EOF) closes the interface;
  // depending on the Node version the question then rejects with an
  // AbortError or never settles. Either way it is an empty answer.
  const inputEnded = new Promise<string>((resolve) => rl.once("close", () => resolve("")));
  try {
    pasted = (await Promise.race([rl.question("Address: "), inputEnded])).trim();
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      pasted = "";
    } else {
      throw err;
    }
  } finally {
    rl.close();
  }
  if (!pasted) {
    throw new Error(
      "no address pasted; run the connect command again, or finish with: heyditto mcp complete '<address>'",
    );
  }
  const result = await completeMCPOAuthPaste(pasted, { companyId });
  if (!result.success) throw new Error(result.message || "the sign-in could not be finished");
  process.stderr.write("Connected.\n");
}

export async function cmdMCPRemove(server: string, options: ScopeOptions): Promise<void> {
  const company = await requireOrg(options);
  const { servers } = await listMCPConnections(company.id);
  const connection = findConnection(servers, server);
  await deleteMCPConnection(company.id, connection.id);
  if (isJSON(options)) {
    writeJSON({ removed: connection.id });
    return;
  }
  process.stderr.write(
    `Removed ${connection.name} from ${company.slug}. ` +
      "Endpoints that selected its tools keep the selection and stop being able to call them.\n",
  );
}

export async function cmdMCPEnable(
  server: string,
  options: ScopeOptions & { enable: boolean },
): Promise<void> {
  const company = await requireOrg(options);
  const { servers } = await listMCPConnections(company.id);
  const connection = findConnection(servers, server);
  const updated = await updateMCPConnection(company.id, connection.id, {
    enabled: options.enable,
  });
  if (isJSON(options)) {
    writeJSON(updated);
    return;
  }
  process.stderr.write(`${updated.name} is now ${updated.enabled ? "enabled" : "paused"}.\n`);
}

// ---------------------------------------------------------------------------
// mcp tools
// ---------------------------------------------------------------------------

function toolFlags(tool: EndpointTool, selected: Set<string>): string {
  const flags: string[] = [];
  if (selected.has(tool.name)) flags.push("selected");
  if (tool.requiresApproval) flags.push("needs approval");
  if (tool.enabled === false) flags.push("unavailable");
  return flags.join(", ");
}

async function resolveEndpointForTools(
  endpointRef: string | undefined,
  options: ScopeOptions,
): Promise<InferenceEndpoint> {
  const ref = endpointRef?.trim();
  if (!ref) {
    if (options.org?.trim()) {
      const company = await resolveCompany(options.org);
      const { endpoints } = await listEndpoints();
      const scoped = endpoints.filter((e) => e.companyId === company.id);
      if (scoped.length === 1) return scoped[0]!;
      const available = scoped.map((e) => e.slug).join(", ");
      throw new Error(
        scoped.length === 0
          ? `organization "${company.slug}" has no inference endpoints.`
          : `organization "${company.slug}" has several endpoints (${available}); pass an endpoint slug or id.`,
      );
    }
    return (await resolveMcpEndpoint()).endpoint;
  }

  const { endpoints } = await listEndpoints();
  let pool = endpoints;
  let scopeLabel = "";
  if (options.org?.trim()) {
    const company = await resolveCompany(options.org);
    pool = endpoints.filter((e) => e.companyId === company.id);
    scopeLabel = ` in organization "${company.slug}"`;
  }

  // Exact UUID / id match is always unambiguous.
  const exactId = pool.find((e) => e.id === ref);
  if (exactId) return exactId;

  const lower = ref.toLowerCase();
  const findMatches = (list: InferenceEndpoint[]): InferenceEndpoint[] => {
    const exactSlug = list.filter((e) => e.slug === ref);
    if (exactSlug.length > 0) return exactSlug;
    const ciSlugOrId = list.filter(
      (e) => e.slug.toLowerCase() === lower || e.id.toLowerCase() === lower,
    );
    if (ciSlugOrId.length > 0) return ciSlugOrId;
    return list.filter((e) => (e.name ?? "").trim().toLowerCase() === lower);
  };

  let matches = findMatches(pool);
  if (matches.length > 1 && !options.org?.trim()) {
    const defaultCompany = await resolveScope(options);
    if (defaultCompany) {
      const narrowed = matches.filter((e) => e.companyId === defaultCompany.id);
      if (narrowed.length === 1) matches = narrowed;
    }
  }
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    const choices = matches.map((e) => `${e.slug} (${e.id})`).join(", ");
    throw new Error(
      `endpoint "${ref}" is ambiguous (${choices}); pass --org <slug> or the endpoint id.`,
    );
  }

  const available = pool.map((e) => e.slug).join(", ");
  throw new Error(
    `no endpoint named "${ref}"${scopeLabel}. Available: ${available || "(none — create one with `heyditto endpoints create`)"}`,
  );
}

export async function cmdMCPTools(
  endpoint: string | undefined,
  options: ScopeOptions & { all?: boolean },
): Promise<void> {
  const resolved = await resolveEndpointForTools(endpoint, options);
  const catalog = await listEndpointTools(resolved.id);
  if (isJSON(options)) {
    writeJSON(catalog);
    return;
  }
  const selected = new Set(catalog.selected);
  const tools = options.all ? catalog.tools : catalog.tools.filter((t) => selected.has(t.name));
  if (tools.length === 0) {
    process.stdout.write(
      options.all
        ? "This endpoint can reach no tools.\n"
        : "This endpoint has no tools selected. Pass --all to see what it could reach.\n",
    );
    return;
  }
  printTable(
    ["TOOL", "FROM", "FLAGS"],
    tools.map((t) => [t.name, t.group ?? "", toolFlags(t, selected)]),
  );
  process.stderr.write(
    `\nApprovals: ${catalog.toolApprovalMode}` +
      (catalog.autoApproveTools.length > 0
        ? ` (running without asking: ${catalog.autoApproveTools.join(", ")})`
        : "") +
      "\n",
  );
}

// ---------------------------------------------------------------------------
// approvals
// ---------------------------------------------------------------------------

function approvalLabel(approval: ToolApproval): string {
  return approval.toolTitle || approval.toolName;
}

function tierSourceNote(source: string | undefined): string {
  switch (source) {
    case "annotations":
      return "server-declared";
    case "catalog":
      return "Ditto tool";
    default:
      return "name heuristic";
  }
}

export async function cmdApprovals(
  options: ScopeOptions & { endpoint?: string },
): Promise<void> {
  const company = await resolveScope(options);
  const { approvals, canDecide } = await listToolApprovals({
    companyId: company?.id,
    endpointId: options.endpoint,
  });
  if (isJSON(options)) {
    writeJSON({ approvals, canDecide });
    return;
  }
  if (approvals.length === 0) {
    process.stdout.write("Nothing waiting.\n");
    return;
  }
  printTable(
    ["ID", "TOOL", "WHY", "REQUEST", "CALL"],
    approvals.map((a) => [
      a.id,
      approvalLabel(a),
      tierSourceNote(a.tierSource),
      a.requestId,
      a.summary || a.toolName,
    ]),
  );
  // The single most important thing to say here, because it is the reading
  // people reach for and it is wrong.
  process.stderr.write(
    "\nNone of these has run. Allowing one runs that tool on its own — it does not\n" +
      "resume the run that parked it, which has already finished.\n",
  );
  if (!canDecide) {
    // Reading this queue is wider than deciding it. Say so here rather than
    // letting the next command answer 404.
    process.stderr.write(
      "\nYou can see these but not decide them — that needs the owner or admin role\n" +
        "in the organization that owns this endpoint.\n",
    );
    return;
  }
  process.stderr.write(
    `\nApprove in your browser:\n  ${approvalsURL()}\n\n` +
      "Or deny from the shell:\n" +
      "  heyditto approvals deny <id>\n" +
      "  heyditto approvals deny --request <request-id>   (everything one script held)\n",
  );
}

async function rejectIDs(
  ids: string[],
  options: ScopeOptions,
): Promise<ToolApproval[]> {
  const decided: ToolApproval[] = [];
  for (const id of ids) {
    decided.push(await rejectToolApproval(id));
  }
  if (isJSON(options)) writeJSON({ approvals: decided });
  return decided;
}

async function resolveIDs(
  id: string | undefined,
  options: ScopeOptions & { request?: string; endpoint?: string },
): Promise<string[]> {
  if (id) return [id];
  if (!options.request) {
    throw new Error("pass an approval id, or --request <request-id> to decide a whole request");
  }
  const company = await resolveScope(options);
  const { approvals } = await listToolApprovals({
    companyId: company?.id,
    endpointId: options.endpoint,
  });
  const group = approvals.filter((a) => a.requestId === options.request);
  if (group.length === 0) throw new Error(`no pending approvals for request "${options.request}"`);
  return group.sort((a, b) => a.seq - b.seq).map((a) => a.id);
}

export async function cmdApprovalAllow(
  id: string | undefined,
  options: ScopeOptions & { request?: string; endpoint?: string },
): Promise<void> {
  const queueURL = approvalsURL();
  const trimmedID = id?.trim();
  let links: Array<{ id: string; url: string }> = [];
  if (trimmedID) {
    links = [{ id: trimmedID, url: approvalsURL(trimmedID) }];
  } else if (options.request) {
    const ids = await resolveIDs(undefined, options);
    links = ids.map((item) => ({ id: item, url: approvalsURL(item) }));
  }

  const primaryURL = links.length === 1 ? links[0]!.url : queueURL;
  const message = "Tool approvals are confirmed in a signed-in browser session.";
  if (isJSON(options)) {
    writeJSON({
      error: "browser_approval_required",
      message,
      url: primaryURL,
      approvals: links,
    });
    process.exitCode = 1;
    return;
  }

  process.stderr.write(`${message}\n\nOpen in your browser to review and approve:\n`);
  if (links.length === 1) {
    process.stderr.write(`  ${links[0]!.url}\n\nTo deny from the shell instead:\n  heyditto approvals deny ${links[0]!.id}\n`);
  } else if (links.length > 1) {
    for (const link of links) {
      process.stderr.write(`  ${link.id}: ${link.url}\n`);
    }
    process.stderr.write(
      `\nOr open the full queue:\n  ${queueURL}\n\n` +
        `To deny this request from the shell instead:\n  heyditto approvals deny --request ${options.request}\n`,
    );
  } else {
    process.stderr.write(`  ${queueURL}\n`);
  }
  process.exitCode = 1;
}

export async function cmdApprovalDeny(
  id: string | undefined,
  options: ScopeOptions & { request?: string; endpoint?: string },
): Promise<void> {
  const ids = await resolveIDs(id, options);
  const decided = await rejectIDs(ids, options);
  if (isJSON(options)) return;
  for (const approval of decided) {
    process.stderr.write(`${approvalLabel(approval)} was not run.\n`);
  }
}

// ---------------------------------------------------------------------------
// registration
// ---------------------------------------------------------------------------

export function registerOrgCommands(
  program: Command,
  addExamples: (c: Command, ex: string) => Command,
  outputOption: () => Option,
  orgOption: () => Option,
  callTool: OrgToolCaller,
): void {
  const orgs = program
    .command("orgs")
    .description("organizations you belong to, and which one commands act on")
    .summary("organizations");
  addExamples(
    orgs
      .command("list", { isDefault: true })
      .description("list your organizations (* = the one commands use by default)")
      .addOption(outputOption())
      .action(cmdOrgs),
    `  heyditto orgs
  heyditto orgs --output json`,
  );
  orgs
    .command("use")
    .description("act on this organization when --org is omitted")
    .argument("<org>", "organization slug or id")
    .addOption(outputOption())
    .action(cmdOrgUse);
  orgs
    .command("clear")
    .description("forget the default organization")
    .addOption(outputOption())
    .action(cmdOrgClear);

  orgs.command("members").description("list an organization's member directory")
    .addOption(orgOption()).addOption(outputOption()).action(cmdOrgMembers);
  orgs.command("allowance").description("inspect your spending allowance, or another member's as an org manager")
    .argument("[member]", "exact membership id, user id, email or @handle; omit for yourself")
    .addOption(orgOption()).addOption(outputOption())
    .action((member: string | undefined, options: ScopeOptions) => cmdOrgAllowance(member, options, callTool));
  orgs.command("set-role").description("change one member's role (server enforces manager and last-owner protections)")
    .argument("<member>", "exact membership id, user id, email or @handle")
    .argument("<role>", "owner, admin, member or viewer")
    .option("--expected-role <role>", "refuse if the observed role differs (client preflight)")
    .option("--dry-run", "show the proposed change without writing")
    .addOption(orgOption()).addOption(outputOption()).action(cmdOrgMemberRole);

  const mcp = program
    .command("mcp")
    .description("tool servers (MCP) an organization owns")
    .summary("organization tool servers")
    .showHelpAfterError()
    .addHelpText(
      "after",
      `
A connection belongs to the organization, not to you: managers administer it
and the organization's endpoints execute its tools. Personal connections live
in the Ditto app under Settings -> Agent tools.

To discover, inspect, or call connected-app MCP tools from the shell
(Google Drive, Gmail, Google Docs, Jira, Backroom, etc.), use \`heyditto tools\`:
  heyditto tools                        list connected MCP servers on your endpoint
  heyditto tools list [server]          list tools on a server (or across all)
  heyditto tools describe <srv> <tool>  inspect a tool's parameters and JSON schema
  heyditto tools call <srv> <tool> ...  invoke a tool directly (supports --download)

Anything a server marks as destructive is held for an owner or admin instead of
running. See \`heyditto approvals\`.`,
    );
  addExamples(
    mcp
      .command("list", { isDefault: true })
      .description("list the organization's tool servers")
      .addOption(orgOption())
      .addOption(outputOption())
      .action(cmdMCPList),
    `  heyditto mcp --org acme
  heyditto orgs use acme && heyditto mcp`,
  );
  addExamples(
    mcp
      .command("add")
      .description("connect a tool server to the organization")
      .argument("<name>", "what the team will call it")
      .argument("<url>", "the server's MCP endpoint (https)")
      .option("--transport <transport>", "streamable_http (default) or sse")
      .option("--auth <type>", "oauth (default) or headers")
      .option(
        "--header <header...>",
        'for --auth headers: "Name: value", or "Name: -" to read the value from stdin',
      )
      .option("--description <text>", "why the team has this connected")
      .addOption(orgOption())
      .addOption(outputOption())
      .action(cmdMCPAdd),
    `  heyditto mcp add Linear https://mcp.linear.app/mcp --org acme
  # "-" reads the secret from stdin, keeping it out of shell history and out of
  # the process table. Prefer it for anything bearer-shaped.
  printf %s "$TOKEN" | heyditto mcp add Internal https://tools.internal/mcp --auth headers --header "Authorization: -"`,
  );
  addExamples(
    mcp
      .command("connect")
      .description("sign in to an OAuth tool server (prints and opens the URL)")
      .argument("<server>", "connection name, prefix or id")
      .option("--no-browser", "print the URL without opening it")
      .addOption(orgOption())
      .addOption(outputOption())
      .action(cmdMCPConnect),
    `  heyditto mcp connect Linear --org acme
  heyditto mcp connect Linear --no-browser`,
  );
  addExamples(
    mcp
      .command("complete")
      .description("finish a sign-in that asked you to paste the address your browser landed on")
      .argument("<address>", "the http://127.0.0.1:.../callback?... address from the browser")
      .addOption(orgOption())
      .addOption(outputOption())
      .action(cmdMCPComplete),
    `  heyditto mcp complete 'http://127.0.0.1:53682/callback?code=...&state=...' --org acme`,
  );
  mcp
    .command("remove")
    .description("remove a tool server from the organization")
    .argument("<server>", "connection name, prefix or id")
    .addOption(orgOption())
    .addOption(outputOption())
    .action(cmdMCPRemove);
  mcp
    .command("enable")
    .description("let the organization's endpoints use this connection again")
    .argument("<server>", "connection name, prefix or id")
    .addOption(orgOption())
    .addOption(outputOption())
    .action((server: string, options: ScopeOptions) =>
      cmdMCPEnable(server, { ...options, enable: true }),
    );
  mcp
    .command("disable")
    .description("stop the organization's endpoints using this connection")
    .argument("<server>", "connection name, prefix or id")
    .addOption(orgOption())
    .addOption(outputOption())
    .action((server: string, options: ScopeOptions) =>
      cmdMCPEnable(server, { ...options, enable: false }),
    );
  addExamples(
    mcp
      .command("refresh")
      .description("re-query tools/list on one or all custom MCP servers (personal or organization)")
      .argument("[server]", "custom MCP server name, prefix, or id (omit with --all)")
      .option("--all", "refresh all enabled custom MCP servers in scope")
      .option("--personal", "limit to your personal custom MCP servers")
      .option("--json", "print machine-readable JSON output")
      .addOption(orgOption())
      .addOption(outputOption())
      .action(cmdMCPRefresh),
    `  heyditto mcp refresh linear
  heyditto mcp refresh Linear --org acme
  heyditto mcp refresh --all --personal --json`,
  );
  addExamples(
    addProfileOption(
      mcp
        .command("tools")
        .description("what one endpoint can call, resolved from the endpoint")
        .argument("[endpoint]", "endpoint slug, name, or id (default: active endpoint)")
        .option("--all", "include tools the endpoint could reach but has not selected")
        .addOption(orgOption())
        .addOption(outputOption())
        .action(cmdMCPTools),
    ),
    `  heyditto mcp tools my-endpoint
  heyditto mcp tools 0f1e2d3c-... --all --output json`,
  );

  const approvals = program
    .command("approvals")
    .description("tool calls held for a human")
    .summary("tool approvals")
    .showHelpAfterError()
    .addHelpText(
      "after",
      `
Nothing in this queue has run. A tool that can change or delete something was
called through an endpoint and held; the caller was told the call was queued and
carried on without it.

Allowing one runs that tool on its own. It does NOT resume the run that parked
it — that request has already finished, and on a Code Mode endpoint so has the
sandboxed script that made the call.`,
    );
  addExamples(
    approvals
      .command("list", { isDefault: true })
      .description("list held calls")
      .option("--endpoint <id>", "only this endpoint's")
      .addOption(orgOption())
      .addOption(outputOption())
      .action(cmdApprovals),
    `  heyditto approvals
  heyditto approvals --org acme
  heyditto approvals --endpoint 0f1e2d3c-... --output json`,
  );
  addExamples(
    approvals
      .command("allow")
      .description("show the browser link to review and approve a held call")
      .argument("[id]", "approval id")
      .option("--request <id>", "show links for every call one request held")
      .option("--endpoint <id>", "scope --request to one endpoint")
      .addOption(orgOption())
      .addOption(outputOption())
      .action(cmdApprovalAllow),
    `  heyditto approvals allow 6f0c...
  heyditto approvals allow --request req-1 --org acme`,
  );
  approvals
    .command("deny")
    .description("refuse a held call; the tool never runs")
    .argument("[id]", "approval id")
    .option("--request <id>", "deny every call one request held")
    .option("--endpoint <id>", "scope --request to one endpoint")
    .addOption(orgOption())
    .addOption(outputOption())
    .action(cmdApprovalDeny);
}
