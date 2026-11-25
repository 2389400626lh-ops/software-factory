/**
 * Data types for OpenTelemetry-compatible spans, OTLP/HTTP JSON encoding, and the OTLP exporter.
 */

export type SpanKind = "internal" | "server" | "client" | "producer" | "consumer";

export type SpanStatusCode = "unset" | "ok" | "error";

export type AttributeScalar = string | number | boolean;
export type AttributeValue =
  | AttributeScalar
  | readonly string[]
  | readonly number[]
  | readonly boolean[];

export type SpanAttributes = Readonly<Record<string, AttributeValue>>;

export type SpanEvent = {
  readonly name: string;
  /** Epoch nanoseconds as a decimal string. */
  readonly timeUnixNano: string;
  readonly attributes?: SpanAttributes;
};

export type TelemetrySpan = {
  /** 32-character lowercase hex W3C trace id (16 bytes), derived from the run id. */
  readonly traceId: string;
  /** 16-character lowercase hex W3C span id (8 bytes), derived from the event id. */
  readonly spanId: string;
  /** 16-character lowercase hex parent span id; omitted on root spans. */
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind: SpanKind;
  /** Epoch nanoseconds as a decimal string. */
  readonly startTimeUnixNano: string;
  /** Epoch nanoseconds as a decimal string (`>= startTimeUnixNano`). */
  readonly endTimeUnixNano: string;
  readonly attributes: SpanAttributes;
  readonly status: {
    readonly code: SpanStatusCode;
    readonly message?: string;
  };
  readonly events?: readonly SpanEvent[];
};

export type TelemetryResourceObject = {
  readonly serviceName?: string;
  readonly serviceVersion?: string;
  readonly attributes?: SpanAttributes;
};

/** Resource metadata accepted by `toOtlpJson` and `createOtlpExporter`. */
export type TelemetryResource = TelemetryResourceObject | SpanAttributes;

// ─── OTLP/HTTP JSON wire types (opentelemetry/proto/trace/v1 + collector/trace/v1) ───────────

export type OtlpAnyValue =
  | { readonly stringValue: string }
  | { readonly boolValue: boolean }
  | { readonly intValue: string }
  | { readonly doubleValue: number }
  | { readonly arrayValue: { readonly values: readonly OtlpAnyValue[] } };

export type OtlpKeyValue = {
  readonly key: string;
  readonly value: OtlpAnyValue;
};

export type OtlpSpanEvent = {
  readonly timeUnixNano: string;
  readonly name: string;
  readonly attributes?: readonly OtlpKeyValue[];
};

export type OtlpStatus = {
  /** 0 = UNSET, 1 = OK, 2 = ERROR */
  readonly code: 0 | 1 | 2;
  readonly message?: string;
};

export type OtlpSpan = {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  /** 1 = INTERNAL, 2 = SERVER, 3 = CLIENT, 4 = PRODUCER, 5 = CONSUMER */
  readonly kind: 1 | 2 | 3 | 4 | 5;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly attributes: readonly OtlpKeyValue[];
  readonly events?: readonly OtlpSpanEvent[];
  readonly status: OtlpStatus;
};

export type OtlpScopeSpans = {
  readonly scope: {
    readonly name: string;
    readonly version: string;
  };
  readonly spans: readonly OtlpSpan[];
};

export type OtlpResourceSpans = {
  readonly resource: {
    readonly attributes: readonly OtlpKeyValue[];
  };
  readonly scopeSpans: readonly OtlpScopeSpans[];
};

/** OTLP/HTTP JSON `ExportTraceServiceRequest` body for `POST /v1/traces`. */
export type OtlpExportTraceServiceRequest = {
  readonly resourceSpans: readonly OtlpResourceSpans[];
};

// ─── Exporter types ───────────────────────────────────────────────────────────────────────────

export type FetchResponseLike = {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText?: string;
};

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<FetchResponseLike>;

export type OtlpExporterOptions = {
  /** OTLP/HTTP traces URL (e.g. `http://127.0.0.1:4318/v1/traces`). Empty/omitted: no-op. */
  readonly endpoint?: string;
  /** Extra HTTP headers (e.g. authorization). Never logged. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Resource attributes included in every exported batch. */
  readonly resource?: TelemetryResource;
  /** Injected `fetch` implementation; defaults to `globalThis.fetch`. */
  readonly fetch?: FetchLike;
  /** Maximum spans sent per HTTP POST. Default 100. */
  readonly maxBatchSize?: number;
  /** Maximum queued spans before excess spans are dropped. Default 2048. */
  readonly maxQueueSize?: number;
  /** Retry attempts after the first try on retryable failures (network, 408, 429, 5xx). Default 3. */
  readonly maxRetries?: number;
  /** Initial backoff delay in milliseconds (doubles each retry). Default 100. */
  readonly baseBackoffMs?: number;
  /** Maximum backoff delay in milliseconds. Default 5000. */
  readonly maxBackoffMs?: number;
  /** Per-request timeout in milliseconds. Default 10000. */
  readonly timeoutMs?: number;
  /** Overall shutdown drain budget in milliseconds. Default 3000. */
  readonly shutdownTimeoutMs?: number;
  /** Optional periodic flush interval in milliseconds. Disabled (0) by default. */
  readonly flushIntervalMs?: number;
  /** Injected sleep function for deterministic backoff testing. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

export type ExporterStats = {
  readonly exported: number;
  readonly dropped: number;
  readonly batches: number;
  readonly retries: number;
  readonly failures: number;
  readonly queued: number;
};

export interface OtlpExporter {
  readonly enabled: boolean;
  /** Enqueues spans without blocking or throwing. No-op when `enabled` is false. */
  enqueue(spans: readonly TelemetrySpan[]): void;
  /** Flushes queued spans in batches; drops and counts failed batches rather than throwing. */
  flush(): Promise<void>;
  /** Drains until the shutdown deadline, then aborts and counts unsent spans as dropped. */
  shutdown(): Promise<void>;
  /** Snapshot of exporter counters. */
  stats(): ExporterStats;
}
