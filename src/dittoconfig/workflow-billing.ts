import { DittoConfigError } from "./load.js";
import type { WorkflowBilling } from "./types.js";

type Table = Record<string, unknown>;
const providers = new Set(["openrouter", "openai", "anthropic", "gm", "chutes", "engy", "instant", "google-ai"]);
const alias = /^[a-z][a-z0-9_-]{0,62}$/;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function table(raw: unknown, file: string, field: string, keys?: string[]): Table {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw instanceof Date) throw new DittoConfigError("expected a table", file, field);
  if (keys && Object.keys(raw).some(k => !keys.includes(k))) throw new DittoConfigError("unexpected billing field", file, field);
  return raw as Table;
}

/** Only references cross the wire. Never read credentials or resolve a label locally. */
export function billingConfig(doc: Table, file: string, checkText: (file: string, field: string, value: string) => void) {
  const vault = new Map<string, { provider: string; key_name?: string; org_id?: string }>();
  for (const [id, value] of Object.entries(doc.vault === undefined ? {} : table(doc.vault, file, "vault"))) {
    if (!alias.test(id)) throw new DittoConfigError("invalid vault alias", file, "vault");
    const field = `vault.${id}`;
    const { provider, key_name, org_id } = table(value, file, field, ["provider", "key_name", "org_id"]);
    if (typeof provider !== "string" || !providers.has(provider)) throw new DittoConfigError("unsupported inference provider", file, field);
    if (key_name !== undefined) {
      if (typeof key_name !== "string" || key_name.trim() !== key_name || [...key_name].length > 64 || /[\x00-\x1f]/.test(key_name)) throw new DittoConfigError("expected a vault key label", file, field);
      checkText(file, field, key_name);
    }
    if (org_id !== undefined && (typeof org_id !== "string" || !uuid.test(org_id))) throw new DittoConfigError("expected an organization UUID", file, field);
    vault.set(id, { provider, ...(key_name !== undefined ? { key_name } : {}), ...(org_id !== undefined ? { org_id } : {}) });
  }
  function resolve(raw: unknown): WorkflowBilling {
    const { mode, weekly_limit_cents, vault: ref } = table(raw, file, "billing", ["mode", "weekly_limit_cents", "vault"]);
    if (typeof weekly_limit_cents !== "number" || !Number.isInteger(weekly_limit_cents) || weekly_limit_cents < 53 || weekly_limit_cents > 100000) {
      throw new DittoConfigError("expected 53-100000 whole cents including compute", file, "billing.weekly_limit_cents");
    }
    if (mode === "ditto_credits" && ref === undefined) return { mode, weekly_limit_cents };
    const selected = typeof ref === "string" && vault.get(ref);
    if (mode === "byok" && selected) return { mode, weekly_limit_cents, ...selected };
    throw new DittoConfigError("use ditto_credits without a vault or byok with a known vault alias", file, "billing");
  }
  const defaults = doc.workflow === undefined ? undefined : resolve(table(doc.workflow, file, "workflow", ["billing"]).billing);
  return (raw: unknown): WorkflowBilling => {
    if (table(raw, file, "billing").from !== undefined) {
      if (table(raw, file, "billing", ["from"]).from !== "config" || !defaults) throw new DittoConfigError("from requires config and [workflow.billing] in .ditto/config.toml", file, "billing");
      return defaults;
    }
    return resolve(raw);
  };
}
