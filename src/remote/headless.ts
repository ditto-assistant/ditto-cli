import { type ChildProcess, spawn } from "node:child_process";
import { planClaude } from "../agents/claude.js";
import { planCodex } from "../agents/codex.js";
import { resolveInvocation } from "../agents/executable.js";
import { planGemini } from "../agents/gemini.js";
import { planGrok } from "../agents/grok.js";
import { type Harness, type PlanInput, childEnv } from "../agents/types.js";
import { withHookArgs } from "./hooks.js";
import type { PromptKind } from "./protocol.js";

/**
 * Headless Remote Control: no terminal UI. Each delivered turn runs one
 * harness invocation (`claude -p --resume …` / `codex exec resume --last …` /
 * `grok -p …` / `gemini -p …`) with the same endpoint, key and session id as
 * an interactive launch, so the conversation lands in the same Ditto thread
 * and can be picked up again from a TUI later.
 */

export interface HeadlessTurnInput {
  harness: Harness;
  /** Everything but prompt/resume, which this module fills in per turn. */
  base: Omit<PlanInput, "prompt" | "resumeId" | "resumeLast" | "passthrough">;
  prompt: string;
  /** Claude/Gemini: the session id to resume (after the first turn). Codex/Gemini: resume the last thread. */
  resumeId?: string;
  resumeLast?: boolean;
  /** grok: the launch GROK_HOME the plan's env points at. */
  grokHome?: string;
  /**
   * grok: the grok session already exists on disk, so this turn must RESUME
   * it rather than pin it again with -s (grok refuses a -s id it has seen).
   */
  grokResume?: boolean;
  /** gemini: per-launch system settings file carrying Ditto MCP servers. */
  geminiSettingsPath?: string;
  /** gemini: called when the stream-json `init` event reports the native session id. */
  onSessionId?: (sessionId: string) => void;
  cwd: string;
  /** Extra args (e.g. Codex `-c notify=…`, Claude `--settings …`). */
  extraArgs?: string[];
  onProgress?: (line: string) => void;
}

export interface HeadlessTurn {
  /** Absent when the turn runs in another app's process (T3 Code). */
  child?: ChildProcess;
  exit: Promise<number | null>;
  readonly response?: string;
  /** Why the turn failed, when the runner knows. */
  readonly error?: string;
  interrupt(): void;
}

/** A question a headless turn is blocked on, answered from the app. */
export interface HeadlessPrompt {
  kind: PromptKind;
  text: string;
  options?: Array<{ id: string; label: string }>;
  /** Receives an option id, or free text when there are no options. */
  answer: (value: string) => void;
}

/** One line of progress from Claude's stream-json output, or undefined when the event is not worth showing. */
export function summarizeClaudeEvent(line: string): string | undefined {
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const type = ev.type;
  if (type === "assistant") {
    const message = ev.message as { content?: Array<{ type: string; text?: string; name?: string }> } | undefined;
    for (const part of message?.content ?? []) {
      if (part.type === "tool_use") return `tool ${part.name ?? "?"}`;
      if (part.type === "text" && part.text) return part.text.replace(/\s+/g, " ").slice(0, 100);
    }
    return undefined;
  }
  if (type === "result") {
    const result = typeof ev.result === "string" ? ev.result : "";
    return `done${ev.is_error ? " (error)" : ""}${result ? `: ${result.replace(/\s+/g, " ").slice(0, 100)}` : ""}`;
  }
  return undefined;
}

/** Extracts the native Gemini CLI session id from a stream-json `init` event. */
export function extractGeminiSessionId(line: string): string | undefined {
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (ev.type === "init" && typeof ev.session_id === "string" && ev.session_id.trim()) {
    return ev.session_id.trim();
  }
  return undefined;
}

/** One line of progress from Gemini CLI's stream-json (or plain text) output, or undefined when not worth showing. */
export function summarizeGeminiEvent(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  if (!trimmed.startsWith("{")) return trimmed.slice(0, 120);
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const type = ev.type;
  if (type === "message") {
    if (ev.role !== "assistant" || typeof ev.content !== "string") return undefined;
    const text = ev.content.replace(/\s+/g, " ").trim();
    return text ? text.slice(0, 100) : undefined;
  }
  if (type === "tool_use") {
    const name = typeof ev.tool_name === "string" && ev.tool_name ? ev.tool_name : "?";
    return `tool ${name}`;
  }
  if (type === "tool_result") {
    if (ev.status !== "error") return undefined;
    const output = typeof ev.output === "string" ? ev.output.replace(/\s+/g, " ").trim() : "";
    return `tool error${output ? `: ${output.slice(0, 100)}` : ""}`;
  }
  if (type === "error") {
    const message = typeof ev.message === "string" ? ev.message.replace(/\s+/g, " ").trim() : "";
    return message ? `error: ${message.slice(0, 100)}` : "error";
  }
  if (type === "result") {
    const isErr = ev.status === "error";
    const errObj = ev.error as { message?: unknown } | undefined;
    const errMsg = typeof errObj?.message === "string" ? errObj.message.replace(/\s+/g, " ").trim() : "";
    return `done${isErr ? ` (error${errMsg ? `: ${errMsg.slice(0, 100)}` : ""})` : ""}`;
  }
  return undefined;
}

export function startHeadlessTurn(input: HeadlessTurnInput): HeadlessTurn {
  const planInput: PlanInput = {
    ...input.base,
    prompt: input.prompt,
    resumeId: input.resumeId,
    resumeLast: input.resumeLast,
    passthrough:
      input.harness === "claude" ? ["--output-format", "stream-json", "--verbose"]
      : input.harness === "gemini" ? ["--output-format", "stream-json"]
      : input.harness === "codex" ? ["--json"]
      : [],
  };
  const plan =
    input.harness === "claude" ? planClaude(planInput)
    : input.harness === "grok" ? planGrok(planInput, input.grokHome ?? "", input.grokResume)
    : input.harness === "gemini" ? planGemini(planInput, input.geminiSettingsPath)
    : planCodex(planInput);
  const args = withHookArgs(input.harness, plan.args, input.extraArgs ?? []);
  const env = childEnv(plan, input.base.env);
  const target = resolveInvocation(plan.command, args, env);
  const child = spawn(target.command, target.args, {
    cwd: input.cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Only final assistant output belongs on the receipt. Never forward progress,
  // tool payloads, stderr, or the raw event stream to the waiting workflow.
  let response = "";
  let stdoutBuf = "";
  const handleStdoutLine = (raw: string) => {
    const line = raw.trim();
    if (!line) return;
    if (input.harness === "grok") {
      // Grok -p writes the answer as plain text.
      response = (response ? response + "\n" + raw : raw).slice(0, 65536);
    } else {
      try {
        const event = JSON.parse(line);
        if (input.harness === "claude" && event?.type === "result" && !event.is_error && typeof event.result === "string") {
          response = event.result.slice(0, 65536);
        } else if (input.harness === "codex" && event?.type === "item.completed" && event.item?.type === "agent_message" && typeof event.item.text === "string") {
          response = event.item.text.slice(0, 65536);
        } else if (input.harness === "gemini" && event?.type === "message" && event.role === "assistant" && typeof event.content === "string") {
          response = ((event.delta ? response : "") + event.content).slice(0, 65536);
        }
      } catch { /* ignore non-protocol output */ }
    }
    if (input.harness === "codex") return;
    if (input.harness === "gemini") {
      const sid = extractGeminiSessionId(line);
      if (sid) input.onSessionId?.(sid);
    }
    const summary =
      input.harness === "claude" ? summarizeClaudeEvent(line)
      : input.harness === "gemini" ? summarizeGeminiEvent(line)
      : line.slice(0, 120);
    if (summary) input.onProgress?.(summary);
  };
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdoutBuf += chunk;
    let nl = stdoutBuf.indexOf("\n");
    while (nl !== -1) {
      handleStdoutLine(stdoutBuf.slice(0, nl));
      stdoutBuf = stdoutBuf.slice(nl + 1);
      nl = stdoutBuf.indexOf("\n");
    }
  });
  child.stdout?.on("end", () => {
    if (stdoutBuf.trim()) handleStdoutLine(stdoutBuf);
    stdoutBuf = "";
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    const line = chunk.trim().split("\n").pop();
    if (line) input.onProgress?.(line.slice(0, 160));
  });
  const exit = new Promise<number | null>((resolve) => {
    child.on("error", () => resolve(null));
    child.on("close", (code, signal) => resolve(code ?? (signal ? 130 : null)));
  });
  return { child, exit, get response() { return response; }, interrupt: () => child.kill("SIGINT") };
}
