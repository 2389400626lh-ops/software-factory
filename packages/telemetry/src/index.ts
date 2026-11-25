export { createOtlpExporter } from "./exporter.ts";
export { spanIdForEvent, traceIdForRun } from "./ids.ts";
export { TELEMETRY_SCOPE, toOtlpJson } from "./otlp.ts";
export { spansFromEvents } from "./spans.ts";
export type {
  AttributeScalar,
  AttributeValue,
  ExporterStats,
  FetchLike,
  FetchResponseLike,
  OtlpAnyValue,
  OtlpExporter,
  OtlpExporterOptions,
  OtlpExportTraceServiceRequest,
  OtlpKeyValue,
  OtlpResourceSpans,
  OtlpScopeSpans,
  OtlpSpan,
  OtlpSpanEvent,
  OtlpStatus,
  SpanAttributes,
  SpanEvent,
  SpanKind,
  SpanStatusCode,
  TelemetryResource,
  TelemetryResourceObject,
  TelemetrySpan,
} from "./types.ts";
