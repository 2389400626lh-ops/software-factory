import type { Provider, Usage } from "./types.ts";

export const ZERO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cacheTokens: 0 };

export function totalTokens(u: Usage): number {
  return u.inputTokens + u.outputTokens + u.cacheTokens;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

/**
 * Reads a `usage` object from a response body or an SSE event. Returns undefined when the
 * value carries none. Field names follow the vendors' docs:
 * - Anthropic: `usage.{input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens}`,
 *   in `message_start.message.usage` and `message_delta.usage` (cumulative) when streaming.
 * - OpenAI chat completions: `usage.{prompt_tokens, completion_tokens}`.
 * - OpenAI responses: `usage.{input_tokens, output_tokens}` inside `response.completed`.
 */
export function extractUsage(_provider: Provider, value: unknown): Usage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const obj = value as Record<string, unknown>;
  const candidate =
    pickObject(obj.usage) ??
    pickObject((obj.message as Record<string, unknown> | undefined)?.usage) ??
    pickObject((obj.response as Record<string, unknown> | undefined)?.usage);
  if (!candidate) return undefined;
  const cacheReadTokens = num(candidate.cache_read_input_tokens);
  const cacheWriteTokens = num(candidate.cache_creation_input_tokens);
  return {
    inputTokens: num(candidate.input_tokens) || num(candidate.prompt_tokens),
    outputTokens: num(candidate.output_tokens) || num(candidate.completion_tokens),
    cacheTokens: cacheWriteTokens + cacheReadTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
  };
}

function pickObject(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined;
}

/** Vendors report cumulative counts, so the largest value seen for each field is the total. */
export function mergeUsage(a: Usage, b: Usage): Usage {
  const cacheReadTokens = Math.max(a.cacheReadTokens ?? 0, b.cacheReadTokens ?? 0);
  const cacheWriteTokens = Math.max(a.cacheWriteTokens ?? 0, b.cacheWriteTokens ?? 0);
  return {
    inputTokens: Math.max(a.inputTokens, b.inputTokens),
    outputTokens: Math.max(a.outputTokens, b.outputTokens),
    cacheTokens: Math.max(a.cacheTokens, b.cacheTokens),
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
  };
}

/** Watches SSE bytes as they pass and keeps the running usage. It never changes the bytes. */
export class SseUsageTracker {
  usage: Usage = ZERO_USAGE;
  /**
   * True once the provider's closing usage report has passed: Anthropic's `message_delta`
   * (`message_start` only carries the input count and a placeholder for output), or any usage
   * object from OpenAI, which reports once at the end. Until then `usage` is a lower bound.
   */
  final = false;
  #provider: Provider;
  #decoder = new TextDecoder();
  #buffer = "";

  constructor(provider: Provider) {
    this.#provider = provider;
  }

  push(chunk: Uint8Array): void {
    this.#buffer += this.#decoder.decode(chunk, { stream: true });
    let idx = this.#buffer.indexOf("\n");
    while (idx !== -1) {
      const line = this.#buffer.slice(0, idx).replace(/\r$/, "");
      this.#buffer = this.#buffer.slice(idx + 1);
      this.#line(line);
      idx = this.#buffer.indexOf("\n");
    }
  }

  #line(line: string): void {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (data === "" || data === "[DONE]") return;
    try {
      const event: unknown = JSON.parse(data);
      const u = extractUsage(this.#provider, event);
      if (!u) return;
      this.usage = mergeUsage(this.usage, u);
      const type = (event as { type?: unknown }).type;
      if (this.#provider !== "anthropic" || type === "message_delta") this.final = true;
    } catch {
      // Not JSON: ignore. The bytes still reach the client unchanged.
    }
  }
}
