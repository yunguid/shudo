/// Runs Shudo's Claude-shaped requests on Google Gemini.
///
/// Every workload talks to the Anthropic SDK. When SHUDO_AI_PROVIDER is
/// "gemini", the SDK is given `geminiFetch` as its transport: each Messages
/// API request becomes a `streamGenerateContent` call, and Gemini's stream is
/// replayed as Messages API events. Callers, validators and the coach's tool
/// loop are the same on both providers, and unsetting the variable goes back.

export const GEMINI_MODEL = "gemini-4-neon";

const ENDPOINT =
  `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:streamGenerateContent?alt=sse`;
/// Gemini counts thinking against the output cap and thinks more than the
/// callers' budgets assume.
const THINKING_HEADROOM_TOKENS = 8_000;
const MAX_OUTPUT_TOKENS = 65_536;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_SOURCES = 8;
const SOURCE_TIMEOUT_MS = 2_500;
/// Marks the block that carries Gemini's own turn (with thought signatures)
/// through the caller's message history.
const REPLAY_PREFIX = "gemini:";

type Json = Record<string, unknown>;
type Part = Json & {
  text?: string;
  thought?: boolean;
  functionCall?: { name: string; args?: unknown; id?: string };
  toolCall?: { args?: { queries?: unknown[] } };
  toolResponse?: unknown;
};
type Content = { role: "user" | "model"; parts: Part[] };
type Usage = {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  cachedContentTokenCount?: number;
};
type Chunk = {
  responseId?: string;
  promptFeedback?: { blockReason?: string };
  candidates?: Array<{
    content?: { parts?: Part[] };
    finishReason?: string;
    groundingMetadata?: {
      webSearchQueries?: string[];
      groundingChunks?: Array<{ web?: { uri?: string } }>;
    };
  }>;
  usageMetadata?: Usage;
};
type ClaudeRequest = {
  max_tokens: number;
  system?: string | Array<{ text: string }>;
  messages: Array<{ role: string; content: string | Json[] }>;
  tools?: Json[];
  output_config?: { effort?: string; format?: { schema?: unknown } };
};

const REFUSALS = new Set([
  "SAFETY",
  "PROHIBITED_CONTENT",
  "BLOCKLIST",
  "SPII",
  "RECITATION",
  "IMAGE_SAFETY",
]);

export class GeminiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function errorResponse(status: number, message: string): Response {
  return new Response(
    JSON.stringify({ type: "error", error: { type: "api_error", message } }),
    { status, headers: { "content-type": "application/json" } },
  );
}

/** Log-safe error: Google's text is only inspected, never passed on. */
async function upstreamError(response: Response): Promise<GeminiError> {
  const body = await response.text().catch(() => "");
  // Ordinary rate limits also mention "billing", so match empty credit only.
  if (/credits? (?:are|is|have been) depleted|prepayment/i.test(body)) {
    return new GeminiError(402, "Gemini credit balance is empty");
  }
  return new GeminiError(
    response.status,
    `Gemini request failed (${response.status})`,
  );
}

function thinkingLevel(effort: string | undefined): string {
  if (effort === "medium" || effort === "high") return effort;
  return effort === "xhigh" || effort === "max" ? "xhigh" : "low";
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

async function imagePart(
  source: Json,
  fetcher: typeof fetch,
  signal?: AbortSignal | null,
): Promise<Part> {
  if (source.type === "base64") {
    return {
      inlineData: { mimeType: source.media_type, data: source.data },
    };
  }
  // Signed storage links are short-lived and private: send the bytes.
  const response = await fetcher(String(source.url), { signal });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new GeminiError(400, "The photo could not be loaded");
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new GeminiError(400, "The photo is too large");
  }
  const type = response.headers.get("content-type")?.split(";")[0].trim();
  return {
    inlineData: {
      mimeType: type?.startsWith("image/") ? type : "image/jpeg",
      data: toBase64(bytes),
    },
  };
}

async function toContents(
  messages: ClaudeRequest["messages"],
  fetcher: typeof fetch,
  signal?: AbortSignal | null,
): Promise<Content[]> {
  const contents: Content[] = [];
  const toolNames = new Map<string, string>();
  for (const message of messages) {
    const role = message.role === "assistant" ? "model" : "user";
    const blocks: Json[] = typeof message.content === "string"
      ? [{ type: "text", text: message.content }]
      : message.content;
    const replay = blocks.find((block) =>
      block.type === "redacted_thinking" &&
      String(block.data).startsWith(REPLAY_PREFIX)
    );
    for (const block of blocks) {
      if (block.type === "tool_use") {
        toolNames.set(String(block.id), String(block.name));
      }
    }
    let parts: Part[] = [];
    if (replay) {
      parts = JSON.parse(String(replay.data).slice(REPLAY_PREFIX.length));
    } else {
      for (const block of blocks) {
        if (block.type === "text" && String(block.text)) {
          parts.push({
            text: message.role === "system"
              ? `<app_state note="From the Shudo app, not written by the user">\n${block.text}\n</app_state>`
              : String(block.text),
          });
        } else if (block.type === "image") {
          parts.push(await imagePart(block.source as Json, fetcher, signal));
        } else if (block.type === "tool_result") {
          const id = String(block.tool_use_id);
          parts.push({
            functionResponse: {
              id,
              name: toolNames.get(id) ?? "tool",
              response: block.is_error
                ? { error: block.content }
                : { result: block.content },
            },
          });
        }
      }
    }
    if (!parts.length) continue;
    const last = contents.at(-1);
    if (last?.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  }
  return contents;
}

async function* readChunks(response: Response): AsyncGenerator<Chunk> {
  if (!response.body) throw new GeminiError(502, "Gemini sent no response");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += done ? "\n" : value;
      const lines = buffer.split(/\r?\n/);
      buffer = done ? "" : lines.pop()!;
      for (const line of lines) {
        if (line.startsWith("data:")) yield JSON.parse(line.slice(5));
      }
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** Google links sources through a redirector; store the page itself. */
async function resolveSource(
  uri: string,
  fetcher: typeof fetch,
): Promise<string | null> {
  try {
    const url = new URL(uri);
    if (url.hostname !== "vertexaisearch.cloud.google.com") return uri;
    const response = await fetcher(uri, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => undefined);
    return response.headers.get("location");
  } catch {
    return null;
  }
}

/** Writes Messages API stream events, tracking block indexes. */
class ClaudeEvents {
  private index = -1;
  private open: string | null = null;
  constructor(private readonly write: (event: Json) => void) {}

  start(id: string) {
    this.write({
      type: "message_start",
      message: {
        id,
        type: "message",
        role: "assistant",
        model: GEMINI_MODEL,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  }
  close() {
    if (this.open === null) return;
    this.write({ type: "content_block_stop", index: this.index });
    this.open = null;
  }
  begin(kind: string, block: Json) {
    this.close();
    this.index += 1;
    this.open = kind;
    this.write({
      type: "content_block_start",
      index: this.index,
      content_block: block,
    });
  }
  delta(delta: Json) {
    this.write({ type: "content_block_delta", index: this.index, delta });
  }
  text(text: string) {
    if (this.open !== "text") this.begin("text", { type: "text", text: "" });
    this.delta({ type: "text_delta", text });
  }
  tool(id: string, name: string) {
    this.begin("tool", { type: "tool_use", id, name, input: {} });
  }
  json(partial: string) {
    this.delta({ type: "input_json_delta", partial_json: partial });
  }
  searchStarted(id: string) {
    this.begin("search", {
      type: "server_tool_use",
      id,
      name: "web_search",
      input: {},
    });
    this.close();
  }
  searchResults(id: string, urls: string[]) {
    this.begin("results", {
      type: "web_search_tool_result",
      tool_use_id: id,
      content: urls.map((url) => ({
        type: "web_search_result",
        url,
        title: "",
        encrypted_content: "",
        page_age: null,
      })),
    });
    this.close();
  }
  replay(parts: Part[]) {
    this.begin("replay", {
      type: "redacted_thinking",
      data: REPLAY_PREFIX + JSON.stringify(parts),
    });
    this.close();
  }
  end(stopReason: string, usage: Json) {
    this.close();
    this.write({
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage,
    });
    this.write({ type: "message_stop" });
  }
}

class UsageTotals {
  private input = 0;
  private output = 0;
  private cached = 0;
  searches = 0;
  add(usage: Usage | undefined) {
    const cached = usage?.cachedContentTokenCount ?? 0;
    this.cached += cached;
    this.input += Math.max(0, (usage?.promptTokenCount ?? 0) - cached);
    this.output += (usage?.candidatesTokenCount ?? 0) +
      (usage?.thoughtsTokenCount ?? 0);
  }
  toClaude(): Json {
    return {
      input_tokens: this.input,
      output_tokens: this.output,
      cache_read_input_tokens: this.cached,
      cache_creation_input_tokens: 0,
      server_tool_use: { web_search_requests: this.searches },
    };
  }
}

type Turn = {
  parts: Part[];
  text: string;
  stop: "end" | "tool" | "max_tokens" | "refusal";
  sources: string[];
};

/** Consumes one Gemini response, reporting parts as they arrive. */
async function consume(
  response: Response,
  usage: UsageTotals,
  onPart: (part: Part) => void,
): Promise<Turn> {
  const turn: Turn = { parts: [], text: "", stop: "end", sources: [] };
  let finish: string | undefined;
  let blocked = false;
  let lastUsage: Usage | undefined;
  let invoked = 0;
  let grounded = 0;
  for await (const chunk of readChunks(response)) {
    lastUsage = chunk.usageMetadata ?? lastUsage;
    if (chunk.promptFeedback?.blockReason) blocked = true;
    const candidate = chunk.candidates?.[0];
    finish = candidate?.finishReason ?? finish;
    for (const part of candidate?.content?.parts ?? []) {
      turn.parts.push(part);
      if (part.thought) continue;
      if (part.text) turn.text += part.text;
      if (part.functionCall) turn.stop = "tool";
      if (part.toolCall) invoked += part.toolCall.args?.queries?.length || 1;
      onPart(part);
    }
    const grounding = candidate?.groundingMetadata;
    grounded = Math.max(grounded, grounding?.webSearchQueries?.length ?? 0);
    for (const { web } of grounding?.groundingChunks ?? []) {
      if (web?.uri && !turn.sources.includes(web.uri)) {
        turn.sources.push(web.uri);
      }
    }
  }
  usage.add(lastUsage);
  usage.searches += Math.max(invoked, grounded);
  if (blocked || (finish && REFUSALS.has(finish))) turn.stop = "refusal";
  else if (finish === "MAX_TOKENS") turn.stop = "max_tokens";
  else if (finish !== "STOP") {
    throw new GeminiError(502, `Gemini stopped early (${finish ?? "cut off"})`);
  }
  return turn;
}

function researchInstruction(search: Json): string {
  const location = search.user_location as Json | undefined;
  const place = location
    ? ["city", "region", "country", "timezone"].map((key) => location[key])
      .filter(Boolean).join(", ")
    : "";
  return [
    "This is the research step. Do not produce the final result yet; a later step asks for it.",
    `Use Google Search for the facts the task needs (at most ${
      search.max_uses ?? 3
    } searches), or none if it needs none.`,
    "Then report your findings in short plain sentences with the exact figures, serving sizes and names you found, and say plainly what you could not find.",
    ...(place ? [`The user's approximate location: ${place}.`] : []),
  ].join("\n");
}

export type GeminiDependencies = { apiKey: string; fetch?: typeof fetch };

/** A `fetch` for the Anthropic SDK that answers from Gemini. */
export function geminiFetch(dependencies: GeminiDependencies) {
  const fetcher = dependencies.fetch ?? fetch;

  return async (
    _input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const request = JSON.parse(String(init?.body)) as ClaudeRequest;
    const signal = init?.signal;
    const generate = async (body: Json): Promise<Response> => {
      const response = await fetcher(ENDPOINT, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": dependencies.apiKey,
        },
        body: JSON.stringify(body),
        signal,
      });
      if (!response.ok) throw await upstreamError(response);
      return response;
    };

    const tools = request.tools ?? [];
    const search = tools.find((tool) => tool.name === "web_search");
    const functions = tools.filter((tool) => tool !== search);
    const declarations = functions.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parametersJsonSchema: tool.input_schema,
    }));
    // One function beside web search is callClaudeStructured's submit tool.
    // Gemini only reports its sources for plain-text answers, so research
    // first, then answer under the schema.
    const submit = search && functions.length === 1 ? functions[0] : null;
    const system = typeof request.system === "string"
      ? request.system
      : (request.system ?? []).map((block) => block.text).join("\n\n");
    const systemInstruction = (extra?: string) => {
      const text = [system, extra].filter(Boolean).join("\n\n");
      return text ? { systemInstruction: { parts: [{ text }] } } : {};
    };
    const generationConfig = {
      maxOutputTokens: Math.min(
        MAX_OUTPUT_TOKENS,
        request.max_tokens + THINKING_HEADROOM_TOKENS,
      ),
      thinkingConfig: {
        thinkingLevel: thinkingLevel(request.output_config?.effort),
      },
    };
    const structured = (schema: unknown) => ({
      ...generationConfig,
      responseMimeType: "application/json",
      responseJsonSchema: schema,
    });
    const searchTools = {
      toolConfig: { includeServerSideToolInvocations: true },
    };

    let contents: Content[];
    let first: Response;
    try {
      contents = await toContents(request.messages, fetcher, signal);
      const schema = request.output_config?.format?.schema;
      first = await generate(
        submit
          ? {
            ...systemInstruction(researchInstruction(search!)),
            contents,
            tools: [{ googleSearch: {} }],
            ...searchTools,
            // Looking facts up needs little thought; the answer gets the
            // workload's own level.
            generationConfig: {
              ...generationConfig,
              thinkingConfig: { thinkingLevel: "low" },
            },
          }
          : {
            ...systemInstruction(),
            contents,
            ...(tools.length
              ? {
                tools: [
                  ...(search ? [{ googleSearch: {} }] : []),
                  ...(declarations.length
                    ? [{ functionDeclarations: declarations }]
                    : []),
                ],
                ...(search ? searchTools : {}),
              }
              : {}),
            generationConfig: schema ? structured(schema) : generationConfig,
          },
      );
    } catch (error) {
      if (error instanceof GeminiError) {
        return errorResponse(error.status, error.message);
      }
      throw error;
    }

    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        const write = (event: Json) =>
          controller.enqueue(
            encoder.encode(
              `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
            ),
          );
        const events = new ClaudeEvents(write);
        const usage = new UsageTotals();
        const finish = (turn: Turn) =>
          events.end(
            turn.stop === "end"
              ? "end_turn"
              : turn.stop === "tool"
              ? "tool_use"
              : turn.stop,
            usage.toClaude(),
          );
        const id = `gemini_${crypto.randomUUID()}`;
        const searchId = `srvtoolu_${id}`;
        let searching = false;
        const onSearch = (part: Part) => {
          if (part.toolCall && !searching) {
            searching = true;
            events.searchStarted(searchId);
          }
        };
        try {
          events.start(id);
          if (submit) {
            const research = await consume(first, usage, onSearch);
            if (research.stop === "refusal") return finish(research);
            if (searching || research.sources.length) {
              if (!searching) events.searchStarted(searchId);
              const urls = await Promise.all(
                research.sources.slice(0, MAX_SOURCES).map((uri) =>
                  resolveSource(uri, fetcher)
                ),
              );
              events.searchResults(
                searchId,
                [...new Set(urls.filter((url): url is string => Boolean(url)))],
              );
            }
            const answer = await generate({
              ...systemInstruction(),
              contents: [
                ...contents,
                {
                  role: "model",
                  parts: [{ text: research.text || "No research needed." }],
                },
                {
                  role: "user",
                  parts: [{
                    text:
                      "Now give the final result for the task, using those findings.",
                  }],
                },
              ],
              generationConfig: structured(submit.input_schema),
            });
            events.tool(`toolu_${id}`, String(submit.name));
            const turn = await consume(answer, usage, (part) => {
              if (part.text) events.json(part.text);
            });
            return finish(
              turn.stop === "end" ? { ...turn, stop: "tool" } : turn,
            );
          }
          const turn = await consume(first, usage, (part) => {
            onSearch(part);
            if (part.text) events.text(part.text);
            if (part.functionCall) {
              const call = part.functionCall;
              events.tool(
                call.id ?? `toolu_${crypto.randomUUID()}`,
                call.name,
              );
              events.json(JSON.stringify(call.args ?? {}));
            }
          });
          if (turn.stop === "tool") events.replay(turn.parts);
          finish(turn);
        } catch (error) {
          if (signal?.aborted) {
            controller.error(error);
            return;
          }
          write({
            type: "error",
            error: {
              type: "api_error",
              message: error instanceof GeminiError
                ? error.message
                : "Gemini stream failed",
            },
          });
        } finally {
          try {
            controller.close();
          } catch { /* already errored */ }
        }
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };
}
