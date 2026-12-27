import {
  type Company,
  listCompanies,
  listMCPConnections,
  listPersonalMCPConnections,
  type MCPConnection,
  type MCPToolRefreshResult,
  type PersonalMCPConnection,
  refreshCompanyMCPConnection,
  refreshPersonalMCPConnection,
  resolveCompany,
} from "./api.js";

export interface MCPRefreshOptions {
  org?: string;
  output?: string;
  all?: boolean;
  personal?: boolean;
  json?: boolean;
}

interface RefreshTarget {
  id: string;
  name: string;
  prefix: string;
  enabled: boolean;
  scope: "personal" | "organization";
  company?: Company;
}

function isJSONOutput(options: MCPRefreshOptions): boolean {
  return Boolean(options.json) || options.output === "json" || options.output === "raw";
}

function writeJSON(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function normalizeMcpServerToken(value: string): string {
  return value.trim().toLowerCase().replace(/^ditto[-_]/, "").replace(/[-_\s]+/g, "");
}

function selectRefreshTargets(targets: RefreshTarget[], wanted?: string): RefreshTarget[] {
  const trimmed = wanted?.trim() ?? "";
  if (!trimmed) {
    return targets.filter((t) => t.enabled);
  }
  const lower = trimmed.toLowerCase();
  const norm = normalizeMcpServerToken(trimmed);

  const exact = targets.filter(
    (t) =>
      t.id === trimmed ||
      t.id.toLowerCase() === lower ||
      t.name.toLowerCase() === lower ||
      t.prefix.toLowerCase() === lower,
  );
  const matched =
    exact.length > 0
      ? exact
      : targets.filter(
          (t) =>
            norm.length > 0 &&
            (normalizeMcpServerToken(t.prefix) === norm || normalizeMcpServerToken(t.name) === norm),
        );

  if (matched.length === 0) {
    const known = targets
      .map((t) => (t.company ? `${t.name} (org:${t.company.slug})` : `${t.name} (personal)`))
      .join(", ");
    throw new Error(
      `no custom MCP server called "${trimmed}".` +
        (known ? ` Available: ${known}` : " No custom MCP servers are configured in this scope."),
    );
  }
  if (matched.length > 1) {
    const choices = matched
      .map((t) =>
        t.company
          ? `${t.name} (--org ${t.company.slug}, id=${t.id})`
          : `${t.name} (--personal, id=${t.id})`,
      )
      .join(", ");
    throw new Error(
      `multiple custom MCP servers matched "${trimmed}": ${choices}. Narrow with --personal, --org <slug>, or the exact server id.`,
    );
  }
  return matched;
}

function formatRefreshDiffLine(res: MCPToolRefreshResult, companySlug?: string): string {
  const scopeLabel =
    res.scope === "organization" ? `org:${companySlug ?? res.companyId ?? "org"}` : "personal";
  const added = res.added?.length ?? 0;
  const updated = res.updated?.length ?? 0;
  const removed = res.removed?.length ?? 0;
  const changed = added > 0 || updated > 0 || removed > 0;
  const diffSummary = changed
    ? `+${added} added, ~${updated} updated, -${removed} removed`
    : "no changes";
  return `Refreshed ${res.serverName} (${scopeLabel}): ${res.total} tools (${diffSummary})`;
}

function writeRefreshToolLists(res: MCPToolRefreshResult): void {
  const sections: Array<[string, string[]]> = [
    ["added", res.added ?? []],
    ["updated", res.updated ?? []],
    ["removed", res.removed ?? []],
  ];
  for (const [label, names] of sections) {
    if (names.length === 0) continue;
    const shown = names.slice(0, 25);
    const suffix = names.length > shown.length ? `, ... (+${names.length - shown.length} more)` : "";
    process.stdout.write(`  ${label}: ${shown.join(", ")}${suffix}\n`);
  }
}

async function loadRefreshCandidates(
  options: MCPRefreshOptions,
  batchAll: boolean,
): Promise<RefreshTarget[]> {
  if (options.personal && options.org) {
    throw new Error("cannot combine --personal and --org; pick one scope or omit both to search all");
  }

  const targets: RefreshTarget[] = [];
  const toPersonalTarget = (s: PersonalMCPConnection): RefreshTarget => ({
    id: s.id,
    name: s.name,
    prefix: s.prefix,
    enabled: s.enabled,
    scope: "personal",
  });
  const toOrgTarget =
    (company: Company) =>
    (s: MCPConnection): RefreshTarget => ({
      id: s.id,
      name: s.name,
      prefix: s.prefix,
      enabled: s.enabled,
      scope: "organization",
      company,
    });

  if (options.personal) {
    const personal = await listPersonalMCPConnections();
    targets.push(...personal.map(toPersonalTarget));
    return targets;
  }

  if (options.org) {
    const company = await resolveCompany(options.org);
    const { servers } = await listMCPConnections(company.id);
    targets.push(...servers.map(toOrgTarget(company)));
    return targets;
  }

  // Unscoped: include personal custom MCP servers plus organizations.
  // For --all, restrict orgs to those the caller manages (owner/admin) so a
  // batch refresh does not deliberately fire 403s on read-only orgs. For a
  // named server, include all listed organizations so the backend's own 403
  // authorization response is surfaced rather than a misleading "not found".
  const personal = await listPersonalMCPConnections();
  targets.push(...personal.map(toPersonalTarget));

  const companies = await listCompanies();
  const orgs = batchAll
    ? companies.filter((c) => c.role === "owner" || c.role === "admin")
    : companies;
  for (const company of orgs) {
    const { servers } = await listMCPConnections(company.id);
    targets.push(...servers.map(toOrgTarget(company)));
  }
  return targets;
}

export async function cmdMCPRefresh(
  server: string | undefined,
  options: MCPRefreshOptions = {},
): Promise<void> {
  const jsonOutput = isJSONOutput(options);
  const trimmedServer = server?.trim() ?? "";
  if (trimmedServer && options.all) {
    throw new Error("cannot combine a server name with --all; pass either <server> or --all");
  }
  if (!trimmedServer && !options.all) {
    throw new Error(
      "provide a custom MCP server name, prefix, or id — or pass --all to refresh all enabled custom MCP servers",
    );
  }

  const candidates = await loadRefreshCandidates(options, Boolean(options.all));
  const selected = selectRefreshTargets(candidates, options.all ? undefined : trimmedServer);

  if (selected.length === 0) {
    if (jsonOutput) {
      writeJSON({ servers: [], refreshedCount: 0, failedCount: 0 });
    } else {
      process.stdout.write("No enabled custom MCP servers found to refresh.\n");
    }
    return;
  }

  // Single explicit server: propagate errors directly so exit codes and stderr match sibling commands.
  if (!options.all && selected.length === 1) {
    const target = selected[0]!;
    const result =
      target.scope === "organization" && target.company
        ? await refreshCompanyMCPConnection(target.company.id, target.id)
        : await refreshPersonalMCPConnection(target.id);
    if (jsonOutput) {
      writeJSON(result);
      return;
    }
    process.stdout.write(`${formatRefreshDiffLine(result, target.company?.slug)}\n`);
    writeRefreshToolLists(result);
    return;
  }

  type BatchItem =
    | (MCPToolRefreshResult & { status: "refreshed" })
    | {
        serverId: string;
        serverName: string;
        prefix: string;
        scope: "personal" | "organization";
        companyId?: string;
        status: "error";
        error: string;
        added: string[];
        updated: string[];
        removed: string[];
        total: number;
      };

  const results: BatchItem[] = [];
  let refreshedCount = 0;
  let failedCount = 0;

  for (const target of selected) {
    try {
      const res =
        target.scope === "organization" && target.company
          ? await refreshCompanyMCPConnection(target.company.id, target.id)
          : await refreshPersonalMCPConnection(target.id);
      results.push({ ...res, status: "refreshed" });
      refreshedCount += 1;
      if (!jsonOutput) {
        process.stdout.write(`${formatRefreshDiffLine(res, target.company?.slug)}\n`);
        writeRefreshToolLists(res);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.push({
        serverId: target.id,
        serverName: target.name,
        prefix: target.prefix,
        scope: target.scope,
        ...(target.company ? { companyId: target.company.id } : {}),
        status: "error",
        error: message,
        added: [],
        updated: [],
        removed: [],
        total: 0,
      });
      failedCount += 1;
      if (!jsonOutput) {
        const scopeLabel = target.company ? `org:${target.company.slug}` : "personal";
        process.stderr.write(`Failed to refresh ${target.name} (${scopeLabel}): ${message}\n`);
      }
    }
  }

  if (jsonOutput) {
    writeJSON({ servers: results, refreshedCount, failedCount });
  }
  if (failedCount > 0) {
    throw new Error(`${failedCount} of ${selected.length} MCP server refresh(es) failed`);
  }
}
