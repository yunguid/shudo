import { assert, assertEquals } from "./assertions.ts";
import {
  callClaudeStructured,
  CLAUDE_MODELS,
  ClaudeOutputError,
  ClaudeRefusalError,
  describeClaudeError,
  geminiClient,
  systemBlocks,
  webSearchTool,
} from "../_shared/claude.ts";

type Body = Record<string, unknown>;

function sse(chunks: unknown[]): Response {
  return new Response(
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function chunk(parts: unknown[], finishReason?: string, extra: Body = {}) {
  return {
    candidates: [{ content: { role: "model", parts }, finishReason, ...extra }],
    usageMetadata: {
      promptTokenCount: 100,
      cachedContentTokenCount: 40,
      candidatesTokenCount: 5,
      thoughtsTokenCount: 7,
    },
  };
}

function fake(responses: Array<() => Response>) {
  const requests: Body[] = [];
  const headers: Headers[] = [];
  const fetcher = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://vertexaisearch.cloud.google.com/")) {
      return Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: "https://www.chipotle.com/nutrition" },
        }),
      );
    }
    if (url.startsWith("https://storage.test/")) {
      return Promise.resolve(
        new Response(new Uint8Array([1, 2, 3]), {
          headers: { "content-type": "image/png" },
        }),
      );
    }
    assert(!url.includes("secret"), "the key never rides in a URL");
    requests.push(JSON.parse(String(init?.body)));
    headers.push(new Headers(init?.headers));
    return Promise.resolve(responses[requests.length - 1]());
  }) as typeof fetch;
  return { client: geminiClient("secret", fetcher), requests, headers };
}

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["kcal"],
  properties: { kcal: { type: "number" } },
};
const base = {
  workload: "meal_analysis",
  model: CLAUDE_MODELS.sonnet,
  effort: "medium" as const,
  system: systemBlocks([{ text: "Rules", cache: true }]),
  schema,
  schemaName: "submit_meal",
  timeoutMs: 5_000,
};

Deno.test("gemini: structured call with a photo streams JSON and prices tokens", async () => {
  const { client, requests, headers } = fake([() =>
    sse([
      chunk([{ text: '{"kcal"' }]),
      chunk([{ text: ":180}" }, { text: "", thoughtSignature: "s" }], "STOP"),
    ])]);
  const partials: string[] = [];
  const result = await callClaudeStructured({
    ...base,
    client,
    messages: [{
      role: "user",
      content: [
        { type: "text", text: "Lunch" },
        {
          type: "image",
          source: { type: "url", url: "https://storage.test/a.png" },
        },
      ],
    }],
    onPartialJSON: (partial) => {
      partials.push(partial);
      return Promise.resolve();
    },
  });
  assertEquals(result.output, { kcal: 180 });
  assertEquals(result.model, "gemini-4-neon");
  assertEquals(partials, ['{"kcal"', '{"kcal":180}']);
  assertEquals(result.usage.inputTokens, 60);
  assertEquals(result.usage.cacheReadTokens, 40);
  assertEquals(result.usage.outputTokens, 12);
  assertEquals(headers[0].get("x-goog-api-key"), "secret");
  const config = requests[0].generationConfig as Body;
  assertEquals(config.thinkingConfig, { thinkingLevel: "medium" });
  assertEquals(config.responseJsonSchema, schema);
  const contents = requests[0].contents as Array<{ parts: Body[] }>;
  assertEquals(contents[0].parts[1], {
    inlineData: { mimeType: "image/png", data: "AQID" },
  });
});

Deno.test("gemini: web search researches first and keeps real source pages", async () => {
  const { client, requests } = fake([
    () =>
      sse([
        chunk([{ toolCall: { args: { queries: ["chipotle", "guac"] } } }]),
        chunk([{ text: "Chicken is 180 kcal." }], "STOP", {
          groundingMetadata: {
            webSearchQueries: ["chipotle", "guac"],
            groundingChunks: [{
              web: { uri: "https://vertexaisearch.cloud.google.com/r/1" },
            }],
          },
        }),
      ]),
    () => sse([chunk([{ text: '{"kcal":180}' }], "STOP")]),
  ]);
  const phases: string[] = [];
  const result = await callClaudeStructured({
    ...base,
    client,
    messages: [{ role: "user", content: "Chipotle chicken" }],
    webSearch: { maxUses: 2 },
    onPhase: (phase) => {
      phases.push(phase);
      return Promise.resolve();
    },
  });
  assertEquals(result.output, { kcal: 180 });
  assertEquals(result.webSearchUsed, true);
  assertEquals(result.webSearchSources, [{
    url: "https://www.chipotle.com/nutrition",
  }]);
  assertEquals(result.usage.webSearches, 2);
  assertEquals(phases, [
    "web_search_started",
    "web_search_completed",
    "output_started",
  ]);
  assertEquals(requests[0].tools, [{ googleSearch: {} }]);
  assertEquals(requests[1].tools, undefined);
});

Deno.test("gemini: tool turns return with their thought signatures", async () => {
  const call = {
    functionCall: { name: "log_water", args: { ml: 500 }, id: "call_1" },
    thoughtSignature: "sig",
  };
  const { client, requests } = fake([
    () => sse([chunk([{ text: "On it." }, call]), chunk([], "STOP")]),
    () => sse([chunk([{ text: "Logged." }], "STOP")]),
  ]);
  const params = {
    model: CLAUDE_MODELS.sonnet,
    max_tokens: 1_000,
    tools: [
      { name: "log_water", input_schema: { type: "object" as const } },
      { name: "log_weight", input_schema: { type: "object" as const } },
      webSearchTool(3),
    ],
  };
  const first = await client.beta.messages.stream({
    ...params,
    messages: [
      { role: "user", content: "500 ml water" },
      { role: "system", content: "It is 9 am." },
    ],
  }).finalMessage();
  assertEquals(first.stop_reason, "tool_use");
  const use = first.content.find((block) => block.type === "tool_use");
  assert(use?.type === "tool_use");
  assertEquals(use.input, { ml: 500 });
  const second = await client.beta.messages.stream({
    ...params,
    messages: [
      { role: "user", content: "500 ml water" },
      { role: "assistant", content: first.content },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: use.id, content: "ok" }],
      },
    ],
  }).finalMessage();
  assertEquals(second.stop_reason, "end_turn");
  const contents = requests[1].contents as Array<{ parts: Body[] }>;
  assertEquals(contents[1].parts, [{ text: "On it." }, call]);
  assertEquals(contents[2].parts, [{
    functionResponse: {
      id: "call_1",
      name: "log_water",
      response: { result: "ok" },
    },
  }]);
  const opening = requests[0].contents as Array<{ role: string }>;
  assertEquals(opening.length, 1);
});

Deno.test("gemini: refusals, truncation and empty credit map to Shudo's errors", async () => {
  const run = async (response: () => Response) => {
    const { client } = fake([response, response]);
    try {
      await callClaudeStructured({
        ...base,
        client,
        messages: [{ role: "user", content: "x" }],
      });
    } catch (error) {
      return error;
    }
    throw new Error("expected a failure");
  };
  assert(
    await run(() => sse([chunk([], "SAFETY")])) instanceof ClaudeRefusalError,
  );
  assert(
    await run(() =>
      sse([{ promptFeedback: { blockReason: "SAFETY" } }])
    ) instanceof
      ClaudeRefusalError,
  );
  assert(
    await run(() => sse([chunk([{ text: "{" }], "MAX_TOKENS")])) instanceof
      ClaudeOutputError,
  );
  const failure = (status: number, message: string) => () =>
    new Response(JSON.stringify({ error: { message } }), { status });
  const limited = describeClaudeError(
    await run(failure(429, "Quota exceeded, check your plan and billing")),
    "meal",
  );
  assertEquals(limited.message, "meal is rate limited (429)");
  const broke = describeClaudeError(
    await run(failure(429, "Your prepayment credits are depleted.")),
    "meal",
  );
  assert(broke.message.includes("out of API credits"));
});
