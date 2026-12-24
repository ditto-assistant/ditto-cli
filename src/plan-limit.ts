import { appBaseURL, resolveApiKey } from "./config.js";
import { readStoredAuth } from "./store.js";
import { terminalSafe } from "./terminal-text.js";

/**
 * A Ditto refusal only the account's owner can clear: a plan limit, spent
 * credits, a spending limit or a billing hold. Coding agents tend to retry
 * these or give up without telling anyone, so the CLI says once to stop and
 * where the owner pays.
 */
export interface PlanLimit {
  message: string;
  action: string;
  billingUrl?: string;
}

/** Refusals that ask for something other than payment, whatever their status. */
const NOT_BILLING_ACTIONS = new Set(["retry", "wait", "sign_in", "fix_input", "reconnect", "request_access", "contact_support"]);
/** Plan limits the API does not answer with a 402 or a billing action. */
const PLAN_LIMIT_CODES = new Set(["storage_limit_reached"]);
/** Plan limits that some MCP tools report as prose instead of a JSON error. */
const PLAN_LIMIT_PROSE =
  /^not enough credits: |^organization billing plan is required\b|^model "[^"]*" requires a higher plan tier\b|\bYou've reached your plan's (?:saved workflow limit|limit for active workflows)|\binsufficient Ditto token balance$/;

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function httpsURL(value: unknown): string | undefined {
  const text = str(value);
  if (!text) return undefined;
  try {
    const url = new URL(text);
    return url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads a plan limit out of an HTTP error body or an MCP tool error's text,
 * or undefined for any other failure. Credits held by work still running
 * (`wallet_funds_reserved`, action "wait") clear by themselves and are not one.
 */
export function parsePlanLimit(text: string, httpStatus?: number): PlanLimit | undefined {
  let top: Record<string, unknown> | undefined;
  try {
    top = record(JSON.parse(text));
  } catch {
    // Prose: an http.Error body, or one of the MCP refusals above.
    if (httpStatus !== undefined ? httpStatus !== 402 : !PLAN_LIMIT_PROSE.test(text)) return undefined;
    return { message: text.trim(), action: "" };
  }
  // The API and MCP tools send the error at the top level; the Router nests it.
  const error = top.error !== null && typeof top.error === "object" ? record(top.error) : top;
  const action = str(error.action) ?? str(top.action) ?? "";
  if (NOT_BILLING_ACTIONS.has(action)) return undefined;
  const status = httpStatus ?? error.status ?? top.status;
  if (status !== 402 && action !== "upgrade" && action !== "add_credits" && !PLAN_LIMIT_CODES.has(str(error.code) ?? "")) return undefined;
  return {
    message: str(error.message) ?? str(top.error) ?? "",
    action,
    billingUrl: httpsURL(record(error.params).billingUrl),
  };
}

/**
 * An accepted agent message or coding job can still fail on billing once it
 * runs. Its result then carries only the failure's code, so the action the
 * API pairs with that code is repeated here.
 */
const FAILURE_ACTIONS: Record<string, string> = {
  wallet_funds_exhausted: "add_credits",
  payment_required: "add_credits",
  insufficient_balance: "add_credits",
  resource_funds_exhausted: "upgrade",
  resource_subscription_required: "upgrade",
  resource_subscription_expired: "upgrade",
  resource_limit_reached: "upgrade",
  space_limit_reached: "upgrade",
  saved_workflow_limit_reached: "upgrade",
  active_workflow_limit_reached: "upgrade",
  resource_allowance_exhausted: "update_settings",
  resource_payment_hold: "update_settings",
  resource_spend_limit_reached: "update_settings",
};

/**
 * Advice for a tool result whose turn, job or coding-task target failed on
 * billing, or undefined. A target that could not start reports `launch_failed`
 * and keeps the billing refusal in its `error` text.
 */
export async function failedRunAdvice(result: unknown): Promise<string | undefined> {
  const out = record(result);
  if (out.status !== "failed" && out.status !== "partial") return undefined;
  const targets = Array.isArray(out.results) ? out.results.map(record).filter((r) => r.status === "failed") : [];
  const codes = [record(out.failure).code, record(out.error).code, ...targets.map((r) => r.errorCode)];
  const code = codes.map(str).find((c) => c !== undefined && Object.hasOwn(FAILURE_ACTIONS, c));
  const limit = code
    ? { message: "", action: FAILURE_ACTIONS[code] }
    : targets.map((r) => parsePlanLimit(str(r.error) ?? "")).find((l) => l !== undefined);
  return limit ? planLimitAdvice(limit, await savedClaimURL()) : undefined;
}

/** What to do about a plan limit. `claimURL` belongs to an agent account made by `heyditto init`. */
export function planLimitAdvice(limit: PlanLimit, claimURL?: string): string {
  const step =
    limit.action === "upgrade"
      ? "subscribe or upgrade"
      : limit.action === "add_credits"
        ? "add credits"
        : "review the plan, credits and spending limits";
  const billing = limit.billingUrl ?? `${appBaseURL()}/settings/usage`;
  return [
    "Stop retrying: this keeps failing until the account's owner acts.",
    `Tell them to ${step} at ${billing}`,
    ...(claimURL ? [`If nobody has claimed this agent account yet, they claim it first at ${claimURL}`] : []),
  ].join("\n");
}

/** The saved claim link, unless DITTO_API_KEY selects some other account. */
async function savedClaimURL(): Promise<string | undefined> {
  try {
    if ((await resolveApiKey()).source !== "config") return undefined;
    return httpsURL((await readStoredAuth())?.claimURL);
  } catch {
    return undefined;
  }
}

/** The advice for a failed API response as an error-message suffix, or "" when it is not a plan limit. */
export async function planLimitSuffix(body: string, status: number): Promise<string> {
  const limit = parsePlanLimit(body, status);
  return limit ? `\n${planLimitAdvice(limit, await savedClaimURL())}` : "";
}

/** An MCP tool error as the owner's message plus the advice, or undefined when it is not a plan limit. */
export async function describePlanLimit(text: string | undefined): Promise<string | undefined> {
  const limit = text ? parsePlanLimit(text) : undefined;
  if (!limit) return undefined;
  const message = terminalSafe(limit.message) || "This Ditto account reached a plan or spending limit.";
  return `${message}\n${planLimitAdvice(limit, await savedClaimURL())}`;
}
