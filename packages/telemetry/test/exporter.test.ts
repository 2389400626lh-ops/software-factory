import { describe, expect, it, vi } from "vitest";
import {
  createOtlpExporter,
  type FetchLike,
  type OtlpExportTraceServiceRequest,
  type TelemetrySpan,
} from "../src/index.ts";

function makeSpan(n: number): TelemetrySpan {
  return {
    traceId: "a".repeat(32),
    spanId: String(n).padStart(16, "0"),
    name: `stage.s${n}`,
    kind: "internal",
    startTimeUnixNano: "1795338015000000000",
    endTimeUnixNano: "1795338025000000000",
    attributes: { "factory.stage.attempt": n },
    status: { code: "ok" },
  };
}

describe("createOtlpExporter", () => {
  it("is a no-op when no endpoint is configured", async () => {
    const fetchMock = vi.fn<FetchLike>();
    const exporter = createOtlpExporter({ fetch: fetchMock });

    expect(exporter.enabled).toBe(false);
    exporter.enqueue([makeSpan(1), makeSpan(2)]);
    await exporter.flush();
    await exporter.shutdown();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(exporter.stats()).toEqual({
      exported: 0,
      dropped: 0,
      batches: 0,
      retries: 0,
      failures: 0,
      queued: 0,
    });
  });

  it("is a no-op when endpoint is blank whitespace", async () => {
    const fetchMock = vi.fn<FetchLike>();
    const exporter = createOtlpExporter({ endpoint: "   ", fetch: fetchMock });
    expect(exporter.enabled).toBe(false);
    exporter.enqueue([makeSpan(1)]);
    await exporter.flush();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("batches spans, posts OTLP/HTTP JSON, and forwards custom headers", async () => {
    const posted: {
      url: string;
      headers: Record<string, string>;
      body: OtlpExportTraceServiceRequest;
    }[] = [];
    const fetchMock = vi.fn<FetchLike>(async (input, init) => {
      posted.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body)) as OtlpExportTraceServiceRequest,
      });
      return { ok: true, status: 200 };
    });

    const exporter = createOtlpExporter({
      endpoint: "http://127.0.0.1:4318/v1/traces",
      headers: { authorization: "Bearer test-token-otlp" },
      resource: { serviceName: "factory" },
      fetch: fetchMock,
      maxBatchSize: 2,
    });

    expect(exporter.enabled).toBe(true);
    exporter.enqueue([makeSpan(1), makeSpan(2), makeSpan(3), makeSpan(4), makeSpan(5)]);
    await exporter.flush();

    expect(posted).toHaveLength(3);
    expect(posted.map((p) => p.body.resourceSpans[0]?.scopeSpans[0]?.spans.length)).toEqual([
      2, 2, 1,
    ]);
    expect(posted[0]?.url).toBe("http://127.0.0.1:4318/v1/traces");
    expect(posted[0]?.headers).toEqual({
      "content-type": "application/json",
      authorization: "Bearer test-token-otlp",
    });
    expect(exporter.stats()).toEqual({
      exported: 5,
      dropped: 0,
      batches: 3,
      retries: 0,
      failures: 0,
      queued: 0,
    });
  });

  it("retries with exponential backoff on 5xx, 429, and network errors", async () => {
    let calls = 0;
    const delays: number[] = [];
    const fetchMock = vi.fn<FetchLike>(async () => {
      calls += 1;
      if (calls === 1) throw new Error("ECONNREFUSED");
      if (calls === 2) return { ok: false, status: 503 };
      if (calls === 3) return { ok: false, status: 429 };
      return { ok: true, status: 200 };
    });

    const exporter = createOtlpExporter({
      endpoint: "http://127.0.0.1:4318/v1/traces",
      fetch: fetchMock,
      maxRetries: 3,
      baseBackoffMs: 50,
      maxBackoffMs: 150,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    exporter.enqueue([makeSpan(1), makeSpan(2)]);
    await exporter.flush();

    expect(calls).toBe(4);
    expect(delays).toEqual([50, 100, 150]);
    expect(exporter.stats()).toEqual({
      exported: 2,
      dropped: 0,
      batches: 1,
      retries: 3,
      failures: 0,
      queued: 0,
    });
  });

  it("does not retry permanent 4xx errors and drops the batch immediately", async () => {
    const delays: number[] = [];
    const fetchMock = vi.fn<FetchLike>(async () => ({ ok: false, status: 400 }));

    const exporter = createOtlpExporter({
      endpoint: "http://127.0.0.1:4318/v1/traces",
      fetch: fetchMock,
      maxRetries: 3,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    exporter.enqueue([makeSpan(1), makeSpan(2)]);
    await exporter.flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(delays).toEqual([]);
    expect(exporter.stats()).toEqual({
      exported: 0,
      dropped: 2,
      batches: 0,
      retries: 0,
      failures: 1,
      queued: 0,
    });
  });

  it("drops and counts spans rather than blocking or throwing when the endpoint stays down", async () => {
    const delays: number[] = [];
    const fetchMock = vi.fn<FetchLike>(async () => {
      throw new Error("connection refused");
    });

    const exporter = createOtlpExporter({
      endpoint: "http://127.0.0.1:4318/v1/traces",
      fetch: fetchMock,
      maxBatchSize: 2,
      maxRetries: 2,
      baseBackoffMs: 25,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    exporter.enqueue([makeSpan(1), makeSpan(2), makeSpan(3)]);
    await exporter.flush();

    // 2 batches × (1 initial + 2 retries) = 6 attempts, 4 retries, 2 failures, 3 dropped
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(delays).toEqual([25, 50, 25, 50]);
    expect(exporter.stats()).toEqual({
      exported: 0,
      dropped: 3,
      batches: 0,
      retries: 4,
      failures: 2,
      queued: 0,
    });
  });

  it("drops overflow spans without blocking enqueue when the queue is full", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let callCount = 0;

    const fetchMock = vi.fn<FetchLike>(async () => {
      callCount += 1;
      if (callCount === 1) await firstGate;
      return { ok: true, status: 200 };
    });

    const exporter = createOtlpExporter({
      endpoint: "http://127.0.0.1:4318/v1/traces",
      fetch: fetchMock,
      maxBatchSize: 2,
      maxQueueSize: 3,
      maxRetries: 0,
    });

    // First 2 trigger an in-flight batch (spliced out of the queue immediately).
    exporter.enqueue([makeSpan(1), makeSpan(2)]);
    // While batch 1 is in flight, enqueue 5 more; only 3 fit in the queue, 2 are dropped immediately.
    exporter.enqueue([makeSpan(3), makeSpan(4), makeSpan(5), makeSpan(6), makeSpan(7)]);
    expect(exporter.stats().dropped).toBe(2);
    expect(exporter.stats().queued).toBe(3);

    releaseFirst();
    await exporter.shutdown();

    expect(exporter.stats()).toEqual({
      exported: 5,
      dropped: 2,
      batches: 3,
      retries: 0,
      failures: 0,
      queued: 0,
    });

    // Enqueuing after shutdown drops without calling fetch again.
    exporter.enqueue([makeSpan(8)]);
    expect(exporter.stats().dropped).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("interrupts in-flight retries and counts the full remaining queue at the shutdown deadline", async () => {
    const backingOff = Promise.withResolvers<void>();
    const exporter = createOtlpExporter({
      endpoint: "http://collector.test/v1/traces",
      maxBatchSize: 1,
      shutdownTimeoutMs: 25,
      fetch: async () => ({ ok: false, status: 503 }),
      sleep: () => {
        backingOff.resolve();
        return new Promise(() => {});
      },
    });
    exporter.enqueue([makeSpan(1), makeSpan(2), makeSpan(3)]);
    await backingOff.promise;
    await Promise.all([exporter.shutdown(), exporter.shutdown(), exporter.flush()]);
    expect(exporter.stats()).toEqual({
      exported: 0,
      dropped: 3,
      queued: 0,
      retries: 1,
      failures: 1,
      batches: 0,
    });
  });

  it("aborts timed-out requests and retries before dropping", async () => {
    let aborts = 0;
    const fetchMock = vi.fn<FetchLike>(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborts += 1;
            reject(new Error("aborted"));
          });
        }),
    );

    const exporter = createOtlpExporter({
      endpoint: "http://127.0.0.1:4318/v1/traces",
      fetch: fetchMock,
      timeoutMs: 15,
      maxRetries: 1,
      baseBackoffMs: 0,
      sleep: async () => {},
    });

    exporter.enqueue([makeSpan(1)]);
    await exporter.flush();

    expect(aborts).toBe(2);
    expect(exporter.stats()).toEqual({
      exported: 0,
      dropped: 1,
      batches: 0,
      retries: 1,
      failures: 1,
      queued: 0,
    });
  });
});
