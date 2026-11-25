/**
 * Non-blocking, batching OTLP/HTTP JSON span exporter with exponential backoff and drop counting.
 *
 * - When `endpoint` is omitted or blank, every method is a no-op and `fetch` is never called.
 * - `enqueue(spans)` is synchronous, bounded by `maxQueueSize`, drops excess spans rather than
 *   blocking, and triggers a background flush whenever the queue reaches `maxBatchSize`.
 * - Retryable failures (network errors, timeouts, HTTP 408 / 429 / 5xx) retry with exponential
 *   backoff up to `maxRetries`; permanent failures (other 4xx) or exhausted retries drop the batch
 *   and increment `stats().dropped` and `stats().failures` without throwing.
 */

import { toOtlpJson } from "./otlp.ts";
import type {
  ExporterStats,
  FetchLike,
  OtlpExporter,
  OtlpExporterOptions,
  TelemetrySpan,
} from "./types.ts";

const DEFAULT_MAX_BATCH_SIZE = 100;
const DEFAULT_MAX_QUEUE_SIZE = 2048;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_BACKOFF_MS = 100;
const DEFAULT_MAX_BACKOFF_MS = 5000;
const DEFAULT_TIMEOUT_MS = 10_000;

function positiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) return fallback;
  return Math.floor(value);
}

function nonNegInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

/** Stop waiting even if an injected transport or sleep ignores its signal. */
async function untilAbort<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  const interrupted = Promise.withResolvers<undefined>();
  const abort = () => interrupted.resolve(undefined);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([start(), interrupted.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export function createOtlpExporter(options: OtlpExporterOptions = {}): OtlpExporter {
  const rawEndpoint = options.endpoint?.trim();
  if (!rawEndpoint) {
    return {
      enabled: false,
      enqueue() {
        // No-op when no endpoint is configured.
      },
      async flush() {},
      async shutdown() {},
      stats(): ExporterStats {
        return { exported: 0, dropped: 0, batches: 0, retries: 0, failures: 0, queued: 0 };
      },
    };
  }
  const endpoint: string = rawEndpoint;

  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const sleepImpl = options.sleep ?? defaultSleep;
  const maxBatchSize = positiveInt(options.maxBatchSize, DEFAULT_MAX_BATCH_SIZE);
  const maxQueueSize = Math.max(
    maxBatchSize,
    positiveInt(options.maxQueueSize, DEFAULT_MAX_QUEUE_SIZE),
  );
  const maxRetries = nonNegInt(options.maxRetries, DEFAULT_MAX_RETRIES);
  const baseBackoffMs = nonNegInt(options.baseBackoffMs, DEFAULT_BASE_BACKOFF_MS);
  const maxBackoffMs = Math.max(
    baseBackoffMs,
    nonNegInt(options.maxBackoffMs, DEFAULT_MAX_BACKOFF_MS),
  );
  const timeoutMs = positiveInt(options.timeoutMs, DEFAULT_TIMEOUT_MS);
  const resource = options.resource;
  const baseHeaders: Record<string, string> = {
    "content-type": "application/json",
    ...(options.headers ?? {}),
  };

  const queue: TelemetrySpan[] = [];
  let exported = 0;
  let dropped = 0;
  let batches = 0;
  let retries = 0;
  let failures = 0;
  const shutdownTimeoutMs = positiveInt(options.shutdownTimeoutMs, 3000);
  const deadline = new AbortController();
  let closing: Promise<void> | undefined;
  let closed = false;
  let draining: Promise<void> | null = null;

  const timer =
    options.flushIntervalMs !== undefined &&
    Number.isFinite(options.flushIntervalMs) &&
    options.flushIntervalMs > 0
      ? setInterval(() => {
          if (queue.length > 0) void triggerDrain();
        }, Math.floor(options.flushIntervalMs))
      : undefined;
  if (timer && typeof timer.unref === "function") {
    timer.unref();
  }

  async function postOnce(body: string): Promise<{ ok: boolean; retryable: boolean }> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const signal = AbortSignal.any([controller.signal, deadline.signal]);
      const response = await untilAbort(signal, () =>
        fetchImpl(endpoint, {
          method: "POST",
          headers: baseHeaders,
          body,
          signal,
        }),
      );
      if (!response) return { ok: false, retryable: true };
      if (response.ok) return { ok: true, retryable: false };
      return { ok: false, retryable: isRetryableStatus(response.status) };
    } catch {
      return { ok: false, retryable: true };
    } finally {
      clearTimeout(timeout);
    }
  }

  async function sendBatch(batch: readonly TelemetrySpan[]): Promise<void> {
    const body = JSON.stringify(toOtlpJson(batch, resource));
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const result = await postOnce(body);
      if (result.ok) {
        exported += batch.length;
        batches += 1;
        return;
      }
      if (deadline.signal.aborted || !result.retryable || attempt === maxRetries) break;
      retries += 1;
      const delayMs = Math.min(maxBackoffMs, baseBackoffMs * 2 ** attempt);
      await untilAbort(deadline.signal, () => sleepImpl(delayMs, deadline.signal));
      if (deadline.signal.aborted) break;
    }
    failures += 1;
    dropped += batch.length;
  }

  async function runDrain(): Promise<void> {
    while (queue.length > 0) {
      const batch = queue.splice(0, maxBatchSize);
      await sendBatch(batch);
    }
  }

  function triggerDrain(): Promise<void> {
    if (!draining) {
      draining = runDrain().finally(() => {
        draining = null;
      });
    }
    return draining;
  }

  async function flush() {
    while (queue.length > 0 || draining !== null) await triggerDrain();
  }

  return {
    enabled: true,

    enqueue(spans: readonly TelemetrySpan[]): void {
      if (spans.length === 0) return;
      if (closed) {
        dropped += spans.length;
        return;
      }
      const available = Math.max(0, maxQueueSize - queue.length);
      if (available < spans.length) {
        dropped += spans.length - available;
      }
      const toAdd = available === spans.length ? spans : spans.slice(0, available);
      for (const span of toAdd) {
        queue.push(span);
      }
      if (queue.length >= maxBatchSize) {
        void triggerDrain();
      }
    },

    flush,

    shutdown(): Promise<void> {
      if (closing) return closing;
      closed = true;
      clearInterval(timer);
      const timeout = setTimeout(() => {
        dropped += queue.length;
        queue.length = 0;
        deadline.abort();
      }, shutdownTimeoutMs);
      closing = flush().finally(() => clearTimeout(timeout));
      return closing;
    },

    stats(): ExporterStats {
      return {
        exported,
        dropped,
        batches,
        retries,
        failures,
        queued: queue.length,
      };
    },
  };
}
