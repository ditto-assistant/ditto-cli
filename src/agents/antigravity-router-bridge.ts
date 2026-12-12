import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { clientHeaders } from "../config.js";
import { TOOL_SURFACE_HEADER, TOOL_SURFACE_MCP } from "./claude-mcp.js";
import { harnessHeaders } from "./harness-headers.js";
import { SESSION_HEADER } from "./types.js";

/**
 * Loopback Gemini-API-to-OpenAI-Chat-Completions bridge for Antigravity CLI
 * (`agy`) on Ditto Router.
 *
 * `agy` speaks Gemini's `/v1beta/models/<model>:streamGenerateContent?alt=sse`
 * (and `:generateContent`) when `modelProvider` is `"gemini"`, while Ditto
 * Router exposes OpenAI Chat Completions (`/v1/chat/completions`) for every
 * configured model (Claude, GPT, Gemini, Grok, aliases, endpoint defaults).
 *
 * Each Router launch starts an ephemeral loopback-only server (`127.0.0.1:0`)
 * gated by a per-launch random `bridgeKey` passed to `agy` as `GEMINI_API_KEY`.
 * The real Ditto endpoint key stays in this process and is forwarded only to
 * the configured Ditto Router base URL.
 */

const MAX_REQUEST_BYTES = 64 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 30 * 60_000;
const GEMINI_MODEL_PATH = /^\/v1(?:beta)?\/models\/(.+):(streamGenerateContent|generateContent)$/;

export const DRY_RUN_BRIDGE_URL = "http://127.0.0.1:<router-bridge>";

export interface AntigravityBridgeConfig {
  /** Ditto Router base URL ending in /v1 (e.g. https://api.heyditto.ai/v1). */
  baseUrl: string;
  /** Minted Ditto endpoint key; stays in-process and never reaches child env. */
  apiKey: string;
  /** Session ID sent as X-Ditto-Session-Id. */
  sessionId: string;
  /** Installed `agy` version for X-Ditto-Harness-Version, when readable. */
  harnessVersion?: string;
  /** Send X-Ditto-Tool-Surface: mcp when Ditto MCP servers are attached. */
  mcpAttached?: boolean;
  /** Fallback model id (endpoint slug) when a request omits one. */
  defaultModel?: string;
  /** Upstream request deadline in ms (default 30 minutes). */
  timeoutMs?: number;
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch;
}

export interface AntigravityRouterBridge {
  /** Loopback root URL (no `/v1`), passed as `GOOGLE_GEMINI_BASE_URL`. */
  baseUrl: string;
  /** Per-launch random secret passed as `GEMINI_API_KEY` and verified on each request. */
  bridgeKey: string;
  /** Closes the loopback server and aborts in-flight upstream requests. Never throws. */
  close(): Promise<void>;
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
  inlineData?: { mimeType?: string; data?: string };
  functionCall?: { id?: string; name?: string; args?: Record<string, unknown> };
  functionResponse?: { id?: string; name?: string; response?: unknown; parts?: GeminiPart[] };
}

interface GeminiContent {
  role?: string;
  parts?: GeminiPart[];
}

interface GeminiFunctionDeclaration {
  name?: string;
  description?: string;
  parametersJsonSchema?: Record<string, unknown>;
  parameters?: Record<string, unknown>;
}

export interface GeminiGenerateRequest {
  systemInstruction?: { parts?: GeminiPart[] };
  contents?: GeminiContent[];
  tools?: Array<{ functionDeclarations?: GeminiFunctionDeclaration[] }>;
  toolConfig?: {
    functionCallingConfig?: {
      mode?: string;
      allowedFunctionNames?: string[];
    };
  };
  generationConfig?: {
    maxOutputTokens?: number;
    temperature?: number;
    topP?: number;
    stopSequences?: string[];
    responseMimeType?: string;
  };
}

interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null | Array<Record<string, unknown>>;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

interface OpenAIUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
}

interface OpenAIToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAIChoice {
  index?: number;
  finish_reason?: string | null;
  delta?: {
    content?: string | null;
    reasoning?: string | null;
    reasoning_content?: string | null;
    tool_calls?: OpenAIToolCallDelta[];
  };
  message?: {
    content?: string | null;
    reasoning?: string | null;
    reasoning_content?: string | null;
    tool_calls?: Array<{
      id?: string;
      function?: { name?: string; arguments?: string };
    }>;
  };
}

interface OpenAIChunk {
  choices?: OpenAIChoice[];
  usage?: OpenAIUsage | null;
  error?: unknown;
}

const GEMINI_TYPES: Record<string, string> = {
  OBJECT: "object",
  STRING: "string",
  INTEGER: "integer",
  NUMBER: "number",
  BOOLEAN: "boolean",
  ARRAY: "array",
  NULL: "null",
};

/** Converts legacy uppercase Gemini Schema objects into standard JSON Schema. */
export function convertGeminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(convertGeminiSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (k === "$schema") continue;
    if (k === "type" && typeof v === "string") {
      out[k] = GEMINI_TYPES[v.toUpperCase()] ?? v.toLowerCase();
    } else if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
      const props: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        props[pk] = convertGeminiSchema(pv);
      }
      out[k] = props;
    } else if (k === "nullable" && v === true) {
      // Omit Gemini-only `nullable` key; JSON Schema type stays valid across providers.
      continue;
    } else {
      out[k] = convertGeminiSchema(v);
    }
  }
  return out;
}

function sanitizeJsonSchema(schema: unknown): Record<string, unknown> | undefined {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return undefined;
  const converted = convertGeminiSchema(schema);
  if (!converted || typeof converted !== "object" || Array.isArray(converted)) return undefined;
  return converted as Record<string, unknown>;
}

function serializeFunctionResponse(fr: NonNullable<GeminiPart["functionResponse"]>): string {
  const partsText = (fr.parts ?? [])
    .map((p) => (typeof p.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join("\n");
  let base: string;
  if (typeof fr.response === "string") {
    base = fr.response;
  } else if (fr.response !== undefined) {
    try {
      base = JSON.stringify(fr.response);
    } catch {
      base = String(fr.response);
    }
  } else {
    base = "{}";
  }
  return partsText ? `${base}\n${partsText}` : base;
}

/**
 * Translates a Gemini `generateContent` / `streamGenerateContent` request body
 * into an OpenAI `/v1/chat/completions` request body.
 */
export function geminiRequestToOpenAI(
  model: string,
  req: GeminiGenerateRequest,
  stream: boolean,
): Record<string, unknown> {
  const messages: OpenAIMessage[] = [];

  if (req.systemInstruction?.parts?.length) {
    const sysText = req.systemInstruction.parts
      .map((p) => (typeof p.text === "string" ? p.text : ""))
      .filter(Boolean)
      .join("\n\n");
    if (sysText) messages.push({ role: "system", content: sysText });
  }

  // Track ONLY the immediately-adjacent assistant turn's unconsumed tool calls.
  // Any intervening non-tool message clears this state so stale or orphaned
  // functionResponses degrade to user text instead of emitting non-adjacent
  // `role: "tool"` messages that Chat Completions rejects with HTTP 400.
  let activeToolIds = new Set<string>();
  let activeByName = new Map<string, string[]>();
  const clearActiveTools = () => {
    activeToolIds = new Set<string>();
    activeByName = new Map<string, string[]>();
  };
  let syntheticSeq = 1;

  for (const content of req.contents ?? []) {
    const parts = content.parts ?? [];
    if (!parts.length) continue;
    const role = content.role === "model" || content.role === "assistant" ? "assistant" : "user";

    const rawResponses: Array<NonNullable<GeminiPart["functionResponse"]>> = [];
    const textParts: string[] = [];
    const userBlocks: Array<Record<string, unknown>> = [];
    let hasMedia = false;
    const toolCalls: NonNullable<OpenAIMessage["tool_calls"]> = [];

    for (const part of parts) {
      // `agy` sends `functionResponse` parts inside `role: "model"` turns, so
      // extract tool results regardless of `content.role`.
      if (part.functionResponse) {
        rawResponses.push(part.functionResponse);
        continue;
      }

      if (part.functionCall) {
        const name = part.functionCall.name ?? "tool";
        const id = part.functionCall.id || `call_${syntheticSeq++}`;
        let argsStr = "{}";
        try {
          argsStr = JSON.stringify(part.functionCall.args ?? {});
        } catch {
          argsStr = "{}";
        }
        toolCalls.push({
          id,
          type: "function",
          function: { name, arguments: argsStr },
        });
        continue;
      }

      if (part.thought) {
        // Skip internal model thought text when replaying assistant turns to
        // OpenAI Chat Completions so reasoning is not turned into visible text.
        continue;
      }

      if (typeof part.text === "string") {
        textParts.push(part.text);
        userBlocks.push({ type: "text", text: part.text });
        continue;
      }

      if (part.inlineData?.data && part.inlineData.mimeType) {
        hasMedia = true;
        userBlocks.push({
          type: "image_url",
          image_url: { url: `data:${part.inlineData.mimeType};base64,${part.inlineData.data}` },
        });
      }
    }

    const matchResponses = (
      responses: Array<NonNullable<GeminiPart["functionResponse"]>>,
    ): { toolMessages: OpenAIMessage[]; unmatched: Array<NonNullable<GeminiPart["functionResponse"]>> } => {
      const toolMessages: OpenAIMessage[] = [];
      const unmatched: Array<NonNullable<GeminiPart["functionResponse"]>> = [];
      for (const fr of responses) {
        const name = fr.name ?? "tool";
        const queue = activeByName.get(name);
        const explicitId = fr.id;
        let matchedId: string | undefined;
        if (explicitId && activeToolIds.has(explicitId)) {
          matchedId = explicitId;
          activeToolIds.delete(explicitId);
          if (queue) {
            const idx = queue.indexOf(explicitId);
            if (idx !== -1) queue.splice(idx, 1);
          }
        } else if (!explicitId && queue?.length) {
          matchedId = queue.shift();
          if (matchedId) activeToolIds.delete(matchedId);
        }
        if (matchedId) {
          toolMessages.push({
            role: "tool",
            tool_call_id: matchedId,
            content: serializeFunctionResponse(fr),
          });
        } else {
          unmatched.push(fr);
        }
      }
      return { toolMessages, unmatched };
    };

    const formatOrphans = (responses: Array<NonNullable<GeminiPart["functionResponse"]>>): string[] =>
      responses.map((fr) => `[tool ${fr.name ?? "tool"} result]: ${serializeFunctionResponse(fr)}`);

    if (role === "assistant") {
      const joined = textParts.join("");
      // Pass 1: match responses to the preceding turn's active tool calls.
      const firstPass = matchResponses(rawResponses);
      messages.push(...firstPass.toolMessages);

      // Partition remaining responses: keep ones that can match a same-entry
      // functionCall for pass 2 (after emitting the assistant message); emit
      // truly orphaned responses before the new assistant turn so they never
      // sit between a new tool_call and the next turn's tool response.
      const sameEntryIds = new Set(toolCalls.map((tc) => tc.id));
      const sameEntryNames = new Set(toolCalls.map((tc) => tc.function.name));
      const forSameEntry: Array<NonNullable<GeminiPart["functionResponse"]>> = [];
      const preOrphans: Array<NonNullable<GeminiPart["functionResponse"]>> = [];
      for (const fr of firstPass.unmatched) {
        if ((fr.id && sameEntryIds.has(fr.id)) || (!fr.id && sameEntryNames.has(fr.name ?? "tool"))) {
          forSameEntry.push(fr);
        } else {
          preOrphans.push(fr);
        }
      }
      if (preOrphans.length) {
        messages.push({ role: "user", content: formatOrphans(preOrphans).join("\n") });
        clearActiveTools();
      }
      const assistantIndex = messages.length;
      if (joined || toolCalls.length) {
        messages.push({
          role: "assistant",
          content: joined || (toolCalls.length ? null : ""),
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        });
        clearActiveTools();
        for (const tc of toolCalls) {
          activeToolIds.add(tc.id);
          const q = activeByName.get(tc.function.name) ?? [];
          q.push(tc.id);
          activeByName.set(tc.function.name, q);
        }
      }
      // Pass 2: match responses against the calls emitted by this same entry.
      // Any leftover duplicate/unmatched response is inserted before this
      // entry's assistant message so still-pending sibling tool calls stay
      // adjacent to their later responses.
      if (forSameEntry.length) {
        const secondPass = matchResponses(forSameEntry);
        messages.push(...secondPass.toolMessages);
        if (secondPass.unmatched.length) {
          messages.splice(assistantIndex, 0, {
            role: "user",
            content: formatOrphans(secondPass.unmatched).join("\n"),
          });
        }
      }
    } else {
      // Tool responses must immediately follow the preceding assistant tool_calls
      // before any new user text message.
      const { toolMessages, unmatched } = matchResponses(rawResponses);
      const orphanedToolTexts = formatOrphans(unmatched);
      messages.push(...toolMessages);
      if (hasMedia && userBlocks.length) {
        const blocks = [
          ...orphanedToolTexts.map((text) => ({ type: "text", text })),
          ...userBlocks,
        ];
        messages.push({ role: "user", content: blocks });
        clearActiveTools();
      } else if (orphanedToolTexts.length || textParts.length) {
        messages.push({ role: "user", content: [...orphanedToolTexts, ...textParts].join("\n") });
        clearActiveTools();
      }
    }
  }

  const body: Record<string, unknown> = {
    model,
    messages,
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
  };

  const tools: Array<Record<string, unknown>> = [];
  for (const group of req.tools ?? []) {
    for (const decl of group.functionDeclarations ?? []) {
      if (!decl.name) continue;
      const parameters =
        sanitizeJsonSchema(decl.parametersJsonSchema) ??
        sanitizeJsonSchema(decl.parameters) ?? { type: "object", properties: {} };
      tools.push({
        type: "function",
        function: {
          name: decl.name,
          ...(decl.description ? { description: decl.description } : {}),
          parameters,
        },
      });
    }
  }
  if (tools.length) {
    body.tools = tools;
    const fc = req.toolConfig?.functionCallingConfig;
    const mode = fc?.mode?.toUpperCase();
    if (mode === "NONE") body.tool_choice = "none";
    else if (mode === "ANY") {
      if (fc?.allowedFunctionNames?.length === 1) {
        body.tool_choice = { type: "function", function: { name: fc.allowedFunctionNames[0] } };
      } else {
        body.tool_choice = "required";
      }
    } else if (mode === "AUTO") {
      body.tool_choice = "auto";
    }
  }

  const gen = req.generationConfig;
  if (gen) {
    if (typeof gen.maxOutputTokens === "number" && Number.isFinite(gen.maxOutputTokens) && gen.maxOutputTokens > 0) {
      body.max_tokens = Math.floor(gen.maxOutputTokens);
    }
    if (typeof gen.temperature === "number" && Number.isFinite(gen.temperature)) {
      body.temperature = gen.temperature;
    }
    if (typeof gen.topP === "number" && Number.isFinite(gen.topP)) {
      body.top_p = gen.topP;
    }
    if (Array.isArray(gen.stopSequences) && gen.stopSequences.length > 0) {
      body.stop = gen.stopSequences;
    }
    if (gen.responseMimeType === "application/json" && !tools.length) {
      body.response_format = { type: "json_object" };
    }
  }

  return body;
}

function mapFinishReason(reason: string | null | undefined): string | undefined {
  if (!reason) return undefined;
  switch (reason) {
    case "stop":
    case "tool_calls":
    case "function_call":
      return "STOP";
    case "length":
      return "MAX_TOKENS";
    case "content_filter":
      return "SAFETY";
    default:
      return "STOP";
  }
}

function mapUsage(usage: OpenAIUsage | null | undefined): Record<string, number> | undefined {
  if (!usage) return undefined;
  const promptTokenCount = usage.prompt_tokens ?? 0;
  const candidatesTokenCount = usage.completion_tokens ?? 0;
  const totalTokenCount = usage.total_tokens ?? promptTokenCount + candidatesTokenCount;
  const out: Record<string, number> = {
    promptTokenCount,
    candidatesTokenCount,
    totalTokenCount,
  };
  const cached = usage.prompt_tokens_details?.cached_tokens;
  if (typeof cached === "number" && cached > 0) out.cachedContentTokenCount = cached;
  const thoughts = usage.completion_tokens_details?.reasoning_tokens;
  if (typeof thoughts === "number" && thoughts > 0) out.thoughtsTokenCount = thoughts;
  return out;
}

function parseToolArgs(raw: string | undefined): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { _raw: raw };
  }
}

/** Translates a non-streaming OpenAI Chat Completions response into Gemini JSON. */
export function openAIResponseToGemini(data: OpenAIChunk): Record<string, unknown> {
  const choice = data.choices?.[0];
  const msg = choice?.message;
  const parts: Array<Record<string, unknown>> = [];
  const reasoning = msg?.reasoning_content ?? msg?.reasoning;
  if (typeof reasoning === "string" && reasoning) {
    parts.push({ thought: true, text: reasoning });
  }
  if (typeof msg?.content === "string" && msg.content) {
    parts.push({ text: msg.content });
  }
  for (let i = 0; i < (msg?.tool_calls?.length ?? 0); i++) {
    const tc = msg!.tool_calls![i];
    if (!tc.function?.name) continue;
    parts.push({
      functionCall: {
        id: tc.id || `call_${i + 1}`,
        name: tc.function.name,
        args: parseToolArgs(tc.function.arguments),
      },
    });
  }
  const finishReason = mapFinishReason(choice?.finish_reason) ?? "STOP";
  const usageMetadata = mapUsage(data.usage);
  return {
    candidates: [
      {
        content: { role: "model", parts },
        finishReason,
      },
    ],
    ...(usageMetadata ? { usageMetadata } : {}),
  };
}

/**
 * Stateful translator from OpenAI Chat Completions SSE chunks into Gemini
 * `GenerateContentResponse` objects. Buffers fragmented `delta.tool_calls`
 * arguments until `finish_reason` or stream completion so every emitted
 * `functionCall` has a complete parsed `args` object.
 */
export class OpenAIToGeminiStreamTranslator {
  private readonly pendingToolCalls = new Map<number, { id: string; name: string; args: string }>();
  private finishEmitted = false;
  private syntheticCallSeq = 1;

  push(chunk: OpenAIChunk): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    const choice = chunk.choices?.[0];
    const delta = choice?.delta;
    const usageMetadata = mapUsage(chunk.usage);

    const immediateParts: Array<Record<string, unknown>> = [];
    const reasoning = delta?.reasoning_content ?? delta?.reasoning;
    if (typeof reasoning === "string" && reasoning) {
      immediateParts.push({ thought: true, text: reasoning });
    }
    if (typeof delta?.content === "string" && delta.content) {
      immediateParts.push({ text: delta.content });
    }

    if (delta?.tool_calls?.length) {
      for (const tc of delta.tool_calls) {
        const idx = typeof tc.index === "number"
          ? tc.index
          : tc.id
            ? this.pendingToolCalls.size
            : Math.max(0, this.pendingToolCalls.size - 1);
        let entry = this.pendingToolCalls.get(idx);
        if (!entry) {
          entry = {
            id: tc.id || `call_${this.syntheticCallSeq++}`,
            name: tc.function?.name ?? "",
            args: "",
          };
          this.pendingToolCalls.set(idx, entry);
        } else {
          if (tc.id) entry.id = tc.id;
          if (tc.function?.name) entry.name += tc.function.name;
        }
        if (typeof tc.function?.arguments === "string") {
          entry.args += tc.function.arguments;
        }
      }
    }

    const finishReason = mapFinishReason(choice?.finish_reason);
    if (finishReason) {
      const callParts = this.drainToolCalls();
      const parts = [...immediateParts, ...callParts];
      this.finishEmitted = true;
      out.push({
        candidates: [
          {
            content: { role: "model", parts },
            finishReason,
          },
        ],
        ...(usageMetadata ? { usageMetadata } : {}),
      });
      return out;
    }

    if (immediateParts.length || usageMetadata) {
      const payload: Record<string, unknown> = {};
      if (immediateParts.length) {
        payload.candidates = [{ content: { role: "model", parts: immediateParts } }];
      }
      if (usageMetadata) payload.usageMetadata = usageMetadata;
      out.push(payload);
    }

    return out;
  }

  hasFinished(): boolean {
    return this.finishEmitted;
  }

  flush(): Array<Record<string, unknown>> {
    const callParts = this.drainToolCalls();
    if (!callParts.length && this.finishEmitted) return [];
    this.finishEmitted = true;
    return [
      {
        candidates: [
          {
            content: { role: "model", parts: callParts },
            finishReason: "STOP",
          },
        ],
      },
    ];
  }

  private drainToolCalls(): Array<Record<string, unknown>> {
    if (!this.pendingToolCalls.size) return [];
    const sorted = [...this.pendingToolCalls.entries()].sort(([a], [b]) => a - b);
    this.pendingToolCalls.clear();
    const parts: Array<Record<string, unknown>> = [];
    for (const [, tc] of sorted) {
      if (!tc.name) continue;
      parts.push({
        functionCall: {
          id: tc.id,
          name: tc.name,
          args: parseToolArgs(tc.args),
        },
      });
    }
    return parts;
  }
}

function geminiErrorStatus(httpStatus: number): string {
  switch (httpStatus) {
    case 400:
      return "INVALID_ARGUMENT";
    case 401:
      return "UNAUTHENTICATED";
    case 402:
    case 403:
      return "PERMISSION_DENIED";
    case 404:
      return "NOT_FOUND";
    case 413:
      return "INVALID_ARGUMENT";
    case 429:
      return "RESOURCE_EXHAUSTED";
    case 503:
      return "UNAVAILABLE";
    case 504:
      return "DEADLINE_EXCEEDED";
    default:
      return "INTERNAL";
  }
}

function writeGeminiError(res: http.ServerResponse, status: number, message: string): void {
  if (res.writableEnded) return;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      error: {
        code: status,
        message,
        status: geminiErrorStatus(status),
      },
    }),
  );
}

function writeSseError(res: http.ServerResponse, status: number, message: string): void {
  if (res.writableEnded) return;
  res.write(
    `data: ${JSON.stringify({
      error: {
        code: status,
        message,
        status: geminiErrorStatus(status),
      },
    })}\n\n`,
  );
}

function chunkErrorMessage(error: unknown): string {
  if (typeof error === "string" && error.trim()) return error.trim();
  if (error && typeof error === "object") {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === "string" && msg.trim()) return msg.trim();
  }
  return "Ditto Router stream error";
}

function extractErrorMessage(bodyText: string, status: number): string {
  try {
    const parsed = JSON.parse(bodyText) as { error?: { message?: unknown } | string; message?: unknown };
    if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error.trim();
    if (parsed.error && typeof parsed.error === "object" && typeof parsed.error.message === "string" && parsed.error.message.trim()) {
      return parsed.error.message.trim();
    }
    if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message.trim();
  } catch {
    // Fall back to trimmed plain text.
  }
  const trimmed = bodyText.trim();
  return trimmed ? trimmed.slice(0, 1000) : `Ditto Router returned HTTP ${status}`;
}

function constantTimeMatch(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    size += buf.length;
    if (size > MAX_REQUEST_BYTES) {
      throw Object.assign(new Error("request body exceeds maximum size"), { status: 413 });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseSseData(eventBlock: string): string | undefined {
  const lines = eventBlock.split(/\r?\n/);
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""));
    }
  }
  return dataLines.length ? dataLines.join("\n") : undefined;
}

/**
 * Starts the per-launch loopback Gemini-to-OpenAI bridge targeting Ditto Router.
 */
export async function startAntigravityRouterBridge(config: AntigravityBridgeConfig): Promise<AntigravityRouterBridge> {
  const bridgeKey = randomBytes(32).toString("hex");
  const fetchImpl = config.fetchImpl ?? fetch;
  const upstreamUrl = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const activeControllers = new Set<AbortController>();
  const baseHeaders: Record<string, string> = {
    Authorization: `Bearer ${config.apiKey}`,
    [SESSION_HEADER]: config.sessionId,
    ...Object.fromEntries(harnessHeaders("antigravity", config.harnessVersion)),
    ...(config.mcpAttached ? { [TOOL_SURFACE_HEADER]: TOOL_SURFACE_MCP } : {}),
    ...clientHeaders(),
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const headerKey = Array.isArray(req.headers["x-goog-api-key"])
      ? req.headers["x-goog-api-key"][0]
      : req.headers["x-goog-api-key"];
    const queryKey = url.searchParams.get("key") ?? undefined;
    if (!constantTimeMatch(headerKey ?? queryKey, bridgeKey)) {
      writeGeminiError(res, 401, "invalid or missing bridge API key");
      return;
    }

    if (req.method !== "POST") {
      writeGeminiError(res, 405, "only POST is supported");
      return;
    }

    const match = GEMINI_MODEL_PATH.exec(url.pathname);
    if (!match) {
      writeGeminiError(res, 404, `unsupported path: ${url.pathname}`);
      return;
    }

    let model: string;
    try {
      model = decodeURIComponent(match[1]).trim();
    } catch {
      writeGeminiError(res, 400, "invalid model path encoding");
      return;
    }
    if (!model) model = config.defaultModel ?? "";
    if (!model) {
      writeGeminiError(res, 400, "model is required");
      return;
    }

    const isStream = match[2] === "streamGenerateContent";
    const wantSse = isStream && (url.searchParams.get("alt") === "sse" || (req.headers.accept ?? "").includes("text/event-stream"));

    let parsedBody: GeminiGenerateRequest;
    try {
      const raw = await readBody(req);
      parsedBody = (raw ? JSON.parse(raw) : {}) as GeminiGenerateRequest;
    } catch (err) {
      const status = (err as { status?: number }).status ?? 400;
      writeGeminiError(res, status, err instanceof Error ? err.message : "invalid JSON body");
      return;
    }

    const openAIBody = geminiRequestToOpenAI(model, parsedBody, isStream);
    const controller = new AbortController();
    const timeoutSignal = AbortSignal.timeout(config.timeoutMs ?? UPSTREAM_TIMEOUT_MS);
    activeControllers.add(controller);
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on("close", onClose);

    try {
      const upstream = await fetchImpl(upstreamUrl, {
        method: "POST",
        headers: {
          ...baseHeaders,
          "Content-Type": "application/json",
          Accept: isStream ? "text/event-stream" : "application/json",
        },
        body: JSON.stringify(openAIBody),
        signal: AbortSignal.any([controller.signal, timeoutSignal]),
      });

      if (!upstream.ok) {
        const errText = await upstream.text().catch(() => "");
        writeGeminiError(res, upstream.status, extractErrorMessage(errText, upstream.status));
        return;
      }

      if (!isStream) {
        const data = (await upstream.json()) as OpenAIChunk;
        if (data.error) {
          writeGeminiError(res, 502, chunkErrorMessage(data.error));
          return;
        }
        const gemini = openAIResponseToGemini(data);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(gemini));
        return;
      }

      const contentType = upstream.headers.get("content-type") ?? "";
      if (!contentType.includes("text/event-stream") || !upstream.body) {
        const data = (await upstream.json()) as OpenAIChunk;
        if (data.error) {
          const message = chunkErrorMessage(data.error);
          if (wantSse) {
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            writeSseError(res, 502, message);
            res.end();
          } else {
            writeGeminiError(res, 502, message);
          }
          return;
        }
        const gemini = openAIResponseToGemini(data);
        if (wantSse) {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          res.write(`data: ${JSON.stringify(gemini)}\n\n`);
          res.end();
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify([gemini]));
        }
        return;
      }

      const translator = new OpenAIToGeminiStreamTranslator();
      const collected: Array<Record<string, unknown>> = [];
      if (wantSse) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      }

      const emit = (payloads: Array<Record<string, unknown>>) => {
        for (const payload of payloads) {
          if (wantSse) {
            if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
          } else {
            collected.push(payload);
          }
        }
      };

      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let sawDone = false;
      let abortedEarly = false;

      const handleData = (data: string): boolean => {
        if (data === "[DONE]") {
          sawDone = true;
          emit(translator.flush());
          return true;
        }
        let chunk: OpenAIChunk;
        try {
          chunk = JSON.parse(data) as OpenAIChunk;
        } catch {
          return false;
        }
        if (chunk.error) {
          sawDone = true;
          const message = chunkErrorMessage(chunk.error);
          if (!wantSse) writeGeminiError(res, 502, message);
          else writeSseError(res, 502, message);
          return true;
        }
        emit(translator.push(chunk));
        return false;
      };

      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const parts = buffer.split(/\r?\n\r?\n/);
          buffer = parts.pop() ?? "";
          for (const block of parts) {
            const data = parseSseData(block);
            if (!data) continue;
            if (handleData(data)) {
              abortedEarly = true;
              break;
            }
          }
          if (abortedEarly) {
            await reader.cancel().catch(() => {});
            controller.abort();
            break;
          }
        }
        const trailing = buffer + decoder.decode();
        if (!sawDone && trailing.trim()) {
          const data = parseSseData(trailing);
          if (data) handleData(data);
        }
        if (!sawDone && !translator.hasFinished()) {
          const msg = "Ditto Router stream ended unexpectedly";
          if (wantSse) writeSseError(res, 502, msg);
          else writeGeminiError(res, 502, msg);
        }
      } finally {
        reader.releaseLock();
      }

      if (wantSse) {
        if (!res.writableEnded) res.end();
      } else if (!res.writableEnded) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(collected));
      }
    } catch (err) {
      if (controller.signal.aborted) {
        if (!res.writableEnded) res.end();
        return;
      }
      const timedOut = timeoutSignal.aborted;
      const status = timedOut ? 504 : 502;
      const message = timedOut
        ? "Ditto Router request timed out"
        : err instanceof Error
          ? err.message
          : "Ditto Router bridge error";
      if (!res.headersSent) {
        writeGeminiError(res, status, message);
      } else {
        if (wantSse) writeSseError(res, status, message);
        if (!res.writableEnded) res.end();
      }
    } finally {
      res.off("close", onClose);
      activeControllers.delete(controller);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  let closed = false;

  return {
    baseUrl,
    bridgeKey,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      for (const controller of activeControllers) controller.abort();
      activeControllers.clear();
      try {
        server.closeAllConnections();
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      } catch {
        // Never throw from cleanup so key revocation always runs.
      }
    },
  };
}
