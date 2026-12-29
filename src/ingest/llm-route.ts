/**
 * Workers AI first route for public session-summary generation.
 * Order: Workers AI models, then OpenRouter :free models, then Anthropic.
 * CLOUDFLARE_API_TOKEN, OPENROUTER_API_KEY, and ANTHROPIC_API_KEY are never logged.
 */

export const WORKERS_AI_MODELS = [
  "@cf/openai/gpt-oss-20b",
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
] as const;

export const OPENROUTER_FREE_MODELS = [
  "meta-llama/llama-3.3-70b-instruct:free",
  "qwen/qwen-2.5-72b-instruct:free",
] as const;

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

export type RouteResult = {
  text: string;
  model: string;
  provider: "workers-ai" | "openrouter" | "anthropic";
};

export type HttpPost = (
  url: string,
  init: { headers: Record<string, string>; body: string; timeoutMs?: number },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

const DEFAULT_TIMEOUT_MS = 30_000;

export function stripJsonFences(text: string): string {
  return text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}

export function parseJsonObject(text: string): Record<string, unknown> {
  const parsed = JSON.parse(stripJsonFences(text));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("model output is not a JSON object");
  }
  return parsed as Record<string, unknown>;
}

export function extractModelText(payload: unknown): string {
  if (typeof payload === "string") return payload;
  if (!payload || typeof payload !== "object") return "";
  const root = payload as Record<string, unknown>;
  const result = (root.result ?? root) as Record<string, unknown> | string;
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";

  const choices = result.choices;
  if (Array.isArray(choices) && choices[0] && typeof choices[0] === "object") {
    const message = (choices[0] as Record<string, unknown>).message;
    if (message && typeof message === "object") {
      const content = (message as Record<string, unknown>).content;
      if (typeof content === "string") return content;
    }
  }
  if (typeof result.response === "string") return result.response;
  if (typeof result.output_text === "string") return result.output_text;

  const anthropicContent = root.content;
  if (Array.isArray(anthropicContent) && anthropicContent[0] && typeof anthropicContent[0] === "object") {
    const text = (anthropicContent[0] as Record<string, unknown>).text;
    if (typeof text === "string") return text;
  }
  return "";
}

function redact(message: string): string {
  let out = message;
  for (const secret of [
    process.env.CLOUDFLARE_API_TOKEN,
    process.env.OPENROUTER_API_KEY,
    process.env.ANTHROPIC_API_KEY,
  ]) {
    if (secret) out = out.split(secret).join("[redacted]");
  }
  return out;
}

async function defaultHttpPost(
  url: string,
  init: { headers: Record<string, string>; body: string; timeoutMs?: number },
): Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: init.headers,
      body: init.body,
      signal: controller.signal,
    });
    return {
      ok: response.ok,
      status: response.status,
      json: () => response.json(),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function postJson(
  httpPost: HttpPost,
  url: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<unknown> {
  const response = await httpPost(url, {
    headers,
    body: JSON.stringify(body),
    timeoutMs: DEFAULT_TIMEOUT_MS,
  });
  if (!response.ok) {
    throw new Error(`LLM HTTP ${response.status}`);
  }
  const data = await response.json();
  if (data && typeof data === "object" && (data as Record<string, unknown>).success === false) {
    throw new Error("Workers AI request failed");
  }
  return data;
}

async function callWorkersAi(
  model: string,
  messages: ChatMessage[],
  jsonObject: boolean,
  httpPost: HttpPost,
): Promise<string> {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !token) throw new Error("Workers AI is not configured");
  const body: Record<string, unknown> = {
    messages,
    temperature: 0.1,
    max_tokens: 500,
  };
  if (jsonObject) body.response_format = { type: "json_object" };
  const data = await postJson(
    httpPost,
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`,
    {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body,
  );
  const text = extractModelText(data);
  if (!text.trim()) throw new Error(`empty Workers AI response from ${model}`);
  return text;
}

async function callOpenRouter(
  model: string,
  messages: ChatMessage[],
  jsonObject: boolean,
  httpPost: HttpPost,
): Promise<string> {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error("OpenRouter is not configured");
  const body: Record<string, unknown> = {
    model,
    messages,
    temperature: 0.1,
    max_tokens: 500,
  };
  if (jsonObject) body.response_format = { type: "json_object" };
  const data = await postJson(
    httpPost,
    "https://openrouter.ai/api/v1/chat/completions",
    {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body,
  );
  const text = extractModelText(data);
  if (!text.trim()) throw new Error(`empty OpenRouter response from ${model}`);
  return text;
}

async function callAnthropic(
  model: string,
  prompt: string,
  httpPost: HttpPost,
): Promise<string> {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error("Anthropic is not configured");
  const data = await postJson(
    httpPost,
    "https://api.anthropic.com/v1/messages",
    {
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    {
      model,
      max_tokens: 500,
      messages: [{ role: "user", content: prompt }],
    },
  );
  const text = extractModelText(data);
  if (!text.trim()) throw new Error("empty Anthropic response");
  return text;
}

async function attempt(
  label: string,
  caller: () => Promise<string>,
  jsonObject: boolean,
): Promise<string | null> {
  const tries = jsonObject ? 2 : 1;
  let lastError: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      const text = await caller();
      if (jsonObject) parseJsonObject(text);
      return text;
    } catch (err) {
      lastError = err;
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[llm-route] ${label} attempt ${i + 1} failed: ${redact(message)}`);
    }
  }
  if (lastError) {
    const message = lastError instanceof Error ? lastError.message : String(lastError);
    console.warn(`[llm-route] ${label} exhausted: ${redact(message)}`);
  }
  return null;
}

export function anySummaryProviderConfigured(): boolean {
  return Boolean(
    (process.env.CLOUDFLARE_API_TOKEN && process.env.CLOUDFLARE_ACCOUNT_ID) ||
      process.env.OPENROUTER_API_KEY ||
      process.env.ANTHROPIC_API_KEY,
  );
}

export async function completeSummaryJson(
  prompt: string,
  opts: { anthropicModel?: string; httpPost?: HttpPost } = {},
): Promise<RouteResult> {
  const httpPost = opts.httpPost ?? defaultHttpPost;
  const messages: ChatMessage[] = [{ role: "user", content: prompt }];
  const jsonObject = true;

  if (process.env.CLOUDFLARE_API_TOKEN && process.env.CLOUDFLARE_ACCOUNT_ID) {
    for (const model of WORKERS_AI_MODELS) {
      const text = await attempt(model, () => callWorkersAi(model, messages, jsonObject, httpPost), jsonObject);
      if (text) return { text, model, provider: "workers-ai" };
    }
  }

  if (process.env.OPENROUTER_API_KEY) {
    for (const model of OPENROUTER_FREE_MODELS) {
      const text = await attempt(
        model,
        () => callOpenRouter(model, messages, jsonObject, httpPost),
        jsonObject,
      );
      if (text) return { text, model, provider: "openrouter" };
    }
  }

  const anthropicModel = opts.anthropicModel ?? "claude-haiku-3-5-20241022";
  if (process.env.ANTHROPIC_API_KEY) {
    const text = await attempt(
      anthropicModel,
      () => callAnthropic(anthropicModel, prompt, httpPost),
      jsonObject,
    );
    if (text) return { text, model: anthropicModel, provider: "anthropic" };
  }

  throw new Error("all LLM routes failed");
}
