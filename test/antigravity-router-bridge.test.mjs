import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import {
  OpenAIToGeminiStreamTranslator,
  convertGeminiSchema,
  geminiRequestToOpenAI,
  openAIResponseToGemini,
  startAntigravityRouterBridge,
} from "../dist/agents/antigravity-router-bridge.js";

test("convertGeminiSchema lowercases Gemini types, strips $schema and nullable", () => {
  const out = convertGeminiSchema({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "OBJECT",
    properties: {
      path: { type: "STRING", nullable: true },
      count: { type: "INTEGER" },
      tags: { type: "ARRAY", items: { type: "STRING" } },
    },
    required: ["path"],
  });
  assert.deepEqual(out, {
    type: "object",
    properties: {
      path: { type: "string" },
      count: { type: "integer" },
      tags: { type: "array", items: { type: "string" } },
    },
    required: ["path"],
  });
});

test("geminiRequestToOpenAI translates systemInstruction, multi-turn agy role:model functionResponse, images, tools, and generationConfig", () => {
  const out = geminiRequestToOpenAI(
    "anthropic/claude-opus-5.5",
    {
      systemInstruction: { parts: [{ text: "Be concise." }, { text: "Use tools." }] },
      contents: [
        {
          role: "user",
          parts: [
            { text: "Inspect this screenshot." },
            { inlineData: { mimeType: "image/png", data: "aGVsbG8=" } },
          ],
        },
        {
          role: "model",
          parts: [
            { thought: true, text: "Hidden chain of thought." },
            { functionCall: { id: "call_abc", name: "read_file", args: { Path: "/tmp/a.txt" } } },
          ],
        },
        // `agy` sends `functionResponse` under `role: "model"`.
        {
          role: "model",
          parts: [
            { functionResponse: { id: "call_abc", name: "read_file", response: { output: "file contents" } } },
          ],
        },
        // Synthetic id pairing when id is absent, plus user follow-up after tool response.
        {
          role: "model",
          parts: [{ functionCall: { name: "ping", args: {} } }],
        },
        {
          role: "user",
          parts: [
            { functionResponse: { name: "ping", response: { ok: true } } },
            { text: "Thanks!" },
          ],
        },
      ],
      tools: [
        {
          functionDeclarations: [
            {
              name: "read_file",
              description: "Read a file",
              parametersJsonSchema: {
                $schema: "https://json-schema.org/draft/2020-12/schema",
                type: "object",
                properties: { Path: { type: "string" } },
                required: ["Path"],
              },
            },
            {
              name: "ping",
              parameters: { type: "OBJECT", properties: {} },
            },
          ],
        },
      ],
      toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["read_file"] } },
      generationConfig: {
        maxOutputTokens: 2048,
        temperature: 0.2,
        topP: 0.9,
        stopSequences: ["END"],
      },
    },
    true,
  );

  assert.equal(out.model, "anthropic/claude-opus-5.5");
  assert.equal(out.stream, true);
  assert.deepEqual(out.stream_options, { include_usage: true });
  assert.equal(out.max_tokens, 2048);
  assert.equal(out.temperature, 0.2);
  assert.equal(out.top_p, 0.9);
  assert.deepEqual(out.stop, ["END"]);
  assert.deepEqual(out.tool_choice, { type: "function", function: { name: "read_file" } });

  assert.deepEqual(out.messages, [
    { role: "system", content: "Be concise.\n\nUse tools." },
    {
      role: "user",
      content: [
        { type: "text", text: "Inspect this screenshot." },
        { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } },
      ],
    },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_abc", type: "function", function: { name: "read_file", arguments: "{\"Path\":\"/tmp/a.txt\"}" } }],
    },
    { role: "tool", tool_call_id: "call_abc", content: "{\"output\":\"file contents\"}" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "ping", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: "call_1", content: "{\"ok\":true}" },
    { role: "user", content: "Thanks!" },
  ]);

  assert.deepEqual(out.tools, [
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Read a file",
        parameters: { type: "object", properties: { Path: { type: "string" } }, required: ["Path"] },
      },
    },
    {
      type: "function",
      function: {
        name: "ping",
        parameters: { type: "object", properties: {} },
      },
    },
  ]);

  // Orphaned functionResponse (no preceding functionCall) degrades to user text rather than an invalid role: "tool".
  const orphan = geminiRequestToOpenAI(
    "alpha",
    {
      contents: [
        { role: "model", parts: [{ functionResponse: { id: "missing_call", name: "read_file", response: { output: "stale" } } }] },
      ],
    },
    false,
  );
  assert.deepEqual(orphan.messages, [
    { role: "user", content: "[tool read_file result]: {\"output\":\"stale\"}" },
  ]);

  // Stale functionResponse with a previously seen call ID after an intervening user message must NOT become a non-adjacent role: "tool".
  const stale = geminiRequestToOpenAI(
    "alpha",
    {
      contents: [
        { role: "model", parts: [{ functionCall: { id: "call_old", name: "read_file", args: { Path: "a.txt" } } }] },
        { role: "user", parts: [{ text: "never mind" }] },
        { role: "model", parts: [{ functionResponse: { id: "call_old", name: "read_file", response: { output: "late" } } }] },
      ],
    },
    false,
  );
  assert.deepEqual(stale.messages, [
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_old", type: "function", function: { name: "read_file", arguments: "{\"Path\":\"a.txt\"}" } }],
    },
    { role: "user", content: "never mind" },
    { role: "user", content: "[tool read_file result]: {\"output\":\"late\"}" },
  ]);
  assert.equal(stale.messages.some((m) => m.role === "tool"), false);

  // Mixed role: "model" entry with response to prior call plus new assistant text/call must emit tool response before new assistant message.
  const mixed = geminiRequestToOpenAI(
    "alpha",
    {
      contents: [
        { role: "model", parts: [{ functionCall: { id: "call_prev", name: "read_file", args: { Path: "a.txt" } } }] },
        {
          role: "model",
          parts: [
            { functionResponse: { id: "call_prev", name: "read_file", response: { output: "ok" } } },
            { text: "Next step:" },
            { functionCall: { id: "call_next", name: "ping", args: {} } },
          ],
        },
        { role: "model", parts: [{ functionResponse: { id: "call_next", name: "ping", response: { pong: true } } }] },
      ],
    },
    false,
  );
  assert.deepEqual(mixed.messages, [
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_prev", type: "function", function: { name: "read_file", arguments: "{\"Path\":\"a.txt\"}" } }],
    },
    { role: "tool", tool_call_id: "call_prev", content: "{\"output\":\"ok\"}" },
    {
      role: "assistant",
      content: "Next step:",
      tool_calls: [{ id: "call_next", type: "function", function: { name: "ping", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: "call_next", content: "{\"pong\":true}" },
  ]);

  // Same-entry role: "model" containing a functionCall AND its own functionResponse pairs them after the assistant message.
  const sameEntry = geminiRequestToOpenAI(
    "alpha",
    {
      contents: [
        {
          role: "model",
          parts: [
            { functionCall: { id: "call_same", name: "ping", args: {} } },
            { functionResponse: { id: "call_same", name: "ping", response: { ok: 1 } } },
          ],
        },
      ],
    },
    false,
  );
  assert.deepEqual(sameEntry.messages, [
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_same", type: "function", function: { name: "ping", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: "call_same", content: "{\"ok\":1}" },
  ]);

  // Duplicate same-entry response for one call must not clear the pending sibling call.
  const dupSibling = geminiRequestToOpenAI(
    "alpha",
    {
      contents: [
        {
          role: "model",
          parts: [
            { functionCall: { id: "call_a", name: "ping", args: {} } },
            { functionCall: { id: "call_b", name: "read_file", args: { Path: "b.txt" } } },
            { functionResponse: { id: "call_a", name: "ping", response: { ok: 1 } } },
            { functionResponse: { id: "call_a", name: "ping", response: { ok: 2 } } },
          ],
        },
        { role: "model", parts: [{ functionResponse: { id: "call_b", name: "read_file", response: { output: "b" } } }] },
      ],
    },
    false,
  );
  assert.deepEqual(dupSibling.messages, [
    { role: "user", content: "[tool ping result]: {\"ok\":2}" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "call_a", type: "function", function: { name: "ping", arguments: "{}" } },
        { id: "call_b", type: "function", function: { name: "read_file", arguments: "{\"Path\":\"b.txt\"}" } },
      ],
    },
    { role: "tool", tool_call_id: "call_a", content: "{\"ok\":1}" },
    { role: "tool", tool_call_id: "call_b", content: "{\"output\":\"b\"}" },
  ]);
});

test("OpenAIToGeminiStreamTranslator streams thoughts, text, fragmented parallel tool calls, and trailing usage", () => {
  const tr = new OpenAIToGeminiStreamTranslator();
  assert.deepEqual(tr.push({ choices: [{ delta: { reasoning_content: "Thinking..." } }] }), [
    { candidates: [{ content: { role: "model", parts: [{ thought: true, text: "Thinking..." }] } }] },
  ]);
  assert.deepEqual(tr.push({ choices: [{ delta: { content: "Checking " } }] }), [
    { candidates: [{ content: { role: "model", parts: [{ text: "Checking " }] } }] },
  ]);
  assert.deepEqual(
    tr.push({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: "call_1", function: { name: "read_file", arguments: "{\"Path\":" } },
              { index: 1, id: "call_2", function: { name: "ping", arguments: "" } },
            ],
          },
        },
      ],
    }),
    [],
  );
  assert.deepEqual(
    tr.push({
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, function: { arguments: "\"a.ts\"}" } }],
          },
          finish_reason: "tool_calls",
        },
      ],
    }),
    [
      {
        candidates: [
          {
            content: {
              role: "model",
              parts: [
                { functionCall: { id: "call_1", name: "read_file", args: { Path: "a.ts" } } },
                { functionCall: { id: "call_2", name: "ping", args: {} } },
              ],
            },
            finishReason: "STOP",
          },
        ],
      },
    ],
  );
  assert.deepEqual(
    tr.push({
      choices: [],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 40,
        total_tokens: 140,
        prompt_tokens_details: { cached_tokens: 50 },
        completion_tokens_details: { reasoning_tokens: 12 },
      },
    }),
    [
      {
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: 40,
          totalTokenCount: 140,
          cachedContentTokenCount: 50,
          thoughtsTokenCount: 12,
        },
      },
    ],
  );
  assert.deepEqual(tr.flush(), [], "does not emit duplicate STOP after finish_reason");
});

test("openAIResponseToGemini maps non-streaming text, reasoning, tool_calls, finishReason, and usage", () => {
  const res = openAIResponseToGemini({
    choices: [
      {
        finish_reason: "length",
        message: {
          reasoning: "step 1",
          content: "answer",
          tool_calls: [{ id: "c1", function: { name: "foo", arguments: "{\"x\":1}" } }],
        },
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
  assert.deepEqual(res, {
    candidates: [
      {
        content: {
          role: "model",
          parts: [
            { thought: true, text: "step 1" },
            { text: "answer" },
            { functionCall: { id: "c1", name: "foo", args: { x: 1 } } },
          ],
        },
        finishReason: "MAX_TOKENS",
      },
    ],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
  });
});

test("startAntigravityRouterBridge enforces bridgeKey, forwards Ditto headers, translates SSE/JSON/errors, and supports any model id", async () => {
  const upstreamCalls = [];
  let mode = "sse";
  const upstream = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      upstreamCalls.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(body) });
      if (mode === "error402") {
        res.writeHead(402, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "insufficient credits" } }));
        return;
      }
      if (mode === "sseError") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ error: { message: "upstream stream failed" } })}\n\n`);
        res.end();
        return;
      }
      if (mode === "json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ finish_reason: "stop", message: { content: "NON_STREAM_OK" } }],
            usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "HELLO_" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ROUTER" }, finish_reason: "stop" }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamBase = `http://127.0.0.1:${upstream.address().port}/v1`;

  const bridge = await startAntigravityRouterBridge({
    baseUrl: upstreamBase,
    apiKey: "ditto-real-endpoint-key",
    sessionId: "sess-bridge-1",
    harnessVersion: "1.5.29",
    mcpAttached: true,
    defaultModel: "alpha",
  });

  try {
    assert.ok(bridge.baseUrl.startsWith("http://127.0.0.1:"));
    assert.notEqual(bridge.bridgeKey, "ditto-real-endpoint-key");

    // 1. Unauthorized requests fail closed before touching upstream.
    const unauth = await fetch(`${bridge.baseUrl}/v1beta/models/alpha:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": "wrong-key" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    assert.equal(unauth.status, 401);
    assert.equal(upstreamCalls.length, 0);

    // 2. Streaming request with model containing `/` and `:` (e.g. OpenRouter free suffix).
    const sseRes = await fetch(
      `${bridge.baseUrl}/v1beta/models/google/gemini-2.5-flash:free:streamGenerateContent?alt=sse`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": bridge.bridgeKey },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
      },
    );
    assert.equal(sseRes.status, 200);
    const sseText = await sseRes.text();
    const events = sseText
      .trim()
      .split("\n\n")
      .map((block) => JSON.parse(block.replace(/^data: /, "")));
    assert.equal(events[0].candidates[0].content.parts[0].text, "HELLO_");
    assert.equal(events[1].candidates[0].content.parts[0].text, "ROUTER");
    assert.equal(events[1].candidates[0].finishReason, "STOP");
    assert.equal(events[2].usageMetadata.totalTokenCount, 24);

    assert.equal(upstreamCalls.length, 1);
    assert.equal(upstreamCalls[0].url, "/v1/chat/completions");
    assert.equal(upstreamCalls[0].headers.authorization, "Bearer ditto-real-endpoint-key");
    assert.equal(upstreamCalls[0].headers["x-ditto-session-id"], "sess-bridge-1");
    assert.equal(upstreamCalls[0].headers["x-ditto-harness"], "antigravity");
    assert.equal(upstreamCalls[0].headers["x-ditto-harness-version"], "1.5.29");
    assert.equal(upstreamCalls[0].headers["x-ditto-tool-surface"], "mcp");
    assert.equal(upstreamCalls[0].body.model, "google/gemini-2.5-flash:free");
    assert.ok(!JSON.stringify(upstreamCalls[0]).includes(bridge.bridgeKey));

    // 3. Non-streaming :generateContent.
    mode = "json";
    const jsonRes = await fetch(`${bridge.baseUrl}/v1beta/models/anthropic/claude-opus-5.5:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": bridge.bridgeKey },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    assert.equal(jsonRes.status, 200);
    const jsonPayload = await jsonRes.json();
    assert.equal(jsonPayload.candidates[0].content.parts[0].text, "NON_STREAM_OK");
    assert.equal(upstreamCalls[1].body.model, "anthropic/claude-opus-5.5");
    assert.equal(upstreamCalls[1].body.stream, false);

    // 4. Upstream HTTP error maps to Gemini error status + message.
    mode = "error402";
    const errRes = await fetch(`${bridge.baseUrl}/v1beta/models/alpha:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": bridge.bridgeKey },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    assert.equal(errRes.status, 402);
    assert.deepEqual(await errRes.json(), {
      error: { code: 402, message: "insufficient credits", status: "PERMISSION_DENIED" },
    });

    // 5. Mid-stream SSE error surfaces error object and does not emit bogus STOP.
    mode = "sseError";
    const sseErrRes = await fetch(`${bridge.baseUrl}/v1beta/models/alpha:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": bridge.bridgeKey },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    const sseErrText = await sseErrRes.text();
    assert.match(sseErrText, /upstream stream failed/);
    assert.doesNotMatch(sseErrText, /finishReason/);
  } finally {
    await bridge.close();
    await bridge.close(); // idempotent and non-throwing
    upstream.closeAllConnections();
    upstream.close();
  }
});

test("startAntigravityRouterBridge reports mid-stream read errors, handles messageless SSE errors, and aborts upstream on early stop", async () => {
  let scenario = "readThrow";
  let abortCount = 0;

  const fakeFetch = async (_url, init) => {
    init?.signal?.addEventListener("abort", () => {
      abortCount += 1;
    });

    if (scenario === "readThrow") {
      let step = 0;
      const body = new ReadableStream({
        pull(ctrl) {
          step += 1;
          if (step === 1) {
            // Buffer a partial tool call before the stream errors; it must NOT flush as a successful STOP turn.
            ctrl.enqueue(
              new TextEncoder().encode(
                `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "run_command", arguments: "{\"CommandLine\":\"ls" } }] } }] })}\n\n`,
              ),
            );
            return;
          }
          ctrl.error(new Error("upstream socket reset"));
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }

    if (scenario === "messagelessErrorOpenStream") {
      // Sends an error object without `message` and intentionally leaves the stream open until aborted.
      const body = new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ error: { code: "overloaded" } })}\n\n`));
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }

    if (scenario === "json200Error") {
      return new Response(JSON.stringify({ error: { message: "provider rejected request" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (scenario === "truncatedEof") {
      const body = new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "partial" } }] })}\n\n`));
          ctrl.close();
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }

    // "doneOpenStream": emits [DONE] and leaves the stream open until aborted.
    const body = new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] })}\n\n`));
        ctrl.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };

  const bridge = await startAntigravityRouterBridge({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "ditto-key",
    sessionId: "sess-stream-err",
    fetchImpl: fakeFetch,
  });

  try {
    // 1. Mid-stream read throw emits SSE error event and does not flush buffered tool call as STOP.
    scenario = "readThrow";
    const r1 = await fetch(`${bridge.baseUrl}/v1beta/models/alpha:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": bridge.bridgeKey },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    const t1 = await r1.text();
    assert.match(t1, /upstream socket reset/);
    assert.doesNotMatch(t1, /functionCall/);
    assert.doesNotMatch(t1, /finishReason/);

    // 2. Messageless SSE error emits fallback error, no STOP, and aborts the open upstream fetch.
    scenario = "messagelessErrorOpenStream";
    abortCount = 0;
    const r2 = await fetch(`${bridge.baseUrl}/v1beta/models/alpha:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": bridge.bridgeKey },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    const t2 = await r2.text();
    assert.match(t2, /Ditto Router stream error/);
    assert.doesNotMatch(t2, /finishReason/);
    assert.equal(abortCount, 1, "upstream fetch must be aborted on in-stream error");

    // 3. [DONE] on a keep-open upstream stream still completes and aborts the upstream fetch.
    scenario = "doneOpenStream";
    abortCount = 0;
    const r3 = await fetch(`${bridge.baseUrl}/v1beta/models/alpha:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": bridge.bridgeKey },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    const t3 = await r3.text();
    assert.match(t3, /"text":"OK"/);
    assert.equal(abortCount, 1, "upstream fetch must be aborted on [DONE]");

    // 4. HTTP 200 JSON response with `error` surfaces error on both :generateContent and :streamGenerateContent fallback.
    scenario = "json200Error";
    const r4a = await fetch(`${bridge.baseUrl}/v1beta/models/alpha:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": bridge.bridgeKey },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    assert.equal(r4a.status, 502);
    assert.match(await r4a.text(), /provider rejected request/);

    const r4b = await fetch(`${bridge.baseUrl}/v1beta/models/alpha:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": bridge.bridgeKey },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    const t4b = await r4b.text();
    assert.match(t4b, /provider rejected request/);
    assert.doesNotMatch(t4b, /finishReason/);

    // 5. Truncated SSE stream (EOF without finish_reason or [DONE]) emits error, never STOP.
    scenario = "truncatedEof";
    const r5 = await fetch(`${bridge.baseUrl}/v1beta/models/alpha:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": bridge.bridgeKey },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    const t5 = await r5.text();
    assert.match(t5, /"text":"partial"/);
    assert.match(t5, /Ditto Router stream ended unexpectedly/);
    assert.doesNotMatch(t5, /finishReason/);
  } finally {
    await bridge.close();
  }
});

test("startAntigravityRouterBridge bounds stalled upstream requests with a deadline timeout", async () => {
  const hangingFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(init.signal.reason ?? new Error("aborted"));
      });
    });

  const bridge = await startAntigravityRouterBridge({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "ditto-key",
    sessionId: "sess-timeout",
    timeoutMs: 40,
    fetchImpl: hangingFetch,
  });

  try {
    const res = await fetch(`${bridge.baseUrl}/v1beta/models/alpha:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": bridge.bridgeKey },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    assert.equal(res.status, 504);
    assert.deepEqual(await res.json(), {
      error: { code: 504, message: "Ditto Router request timed out", status: "DEADLINE_EXCEEDED" },
    });
  } finally {
    await bridge.close();
  }
});
