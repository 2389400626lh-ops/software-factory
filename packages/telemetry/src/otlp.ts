/**
 * OTLP/HTTP JSON encoder (`ExportTraceServiceRequest`) per the OpenTelemetry OTLP JSON Protobuf
 * specification.
 *
 * Key wire details:
 * - `traceId`, `spanId`, `parentSpanId` are lowercase hex strings (32 / 16 chars).
 * - `startTimeUnixNano`, `endTimeUnixNano`, `timeUnixNano`, and `intValue` are decimal strings
 *   (ProtoJSON 64-bit integer representation).
 * - `kind` and `status.code` are serialized as their OTLP enum integers.
 */

import type {
  AttributeScalar,
  AttributeValue,
  OtlpAnyValue,
  OtlpExportTraceServiceRequest,
  OtlpKeyValue,
  OtlpSpan,
  OtlpSpanEvent,
  SpanAttributes,
  SpanKind,
  SpanStatusCode,
  TelemetryResource,
  TelemetrySpan,
} from "./types.ts";

export const TELEMETRY_SCOPE = Object.freeze({
  name: "@agentrail/telemetry",
  version: "0.1.0",
});

const SPAN_KIND_CODE: Readonly<Record<SpanKind, OtlpSpan["kind"]>> = {
  internal: 1,
  server: 2,
  client: 3,
  producer: 4,
  consumer: 5,
};

const STATUS_CODE: Readonly<Record<SpanStatusCode, 0 | 1 | 2>> = {
  unset: 0,
  ok: 1,
  error: 2,
};

function encodeScalar(value: AttributeScalar): OtlpAnyValue | undefined {
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    if (Number.isInteger(value) && Number.isSafeInteger(value)) {
      return { intValue: String(value) };
    }
    return { doubleValue: value };
  }
  return undefined;
}

function encodeAnyValue(value: AttributeValue): OtlpAnyValue | undefined {
  if (Array.isArray(value)) {
    const encoded: OtlpAnyValue[] = [];
    for (const item of value) {
      const v = encodeScalar(item);
      if (v !== undefined) encoded.push(v);
    }
    return { arrayValue: { values: encoded } };
  }
  return encodeScalar(value as AttributeScalar);
}

function encodeAttributes(attrs: SpanAttributes | undefined): OtlpKeyValue[] {
  if (!attrs) return [];
  const keys = Object.keys(attrs).sort();
  const out: OtlpKeyValue[] = [];
  for (const key of keys) {
    const raw = attrs[key];
    if (raw === undefined) continue;
    const value = encodeAnyValue(raw);
    if (value !== undefined) {
      out.push({ key, value });
    }
  }
  return out;
}

function isAttributeValue(value: unknown): value is AttributeValue {
  if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(
      (item) => typeof item === "string" || typeof item === "boolean" || typeof item === "number",
    );
  }
  return false;
}

function normalizeResource(
  resource: TelemetryResource | undefined,
): Record<string, AttributeValue> {
  if (!resource) return {};
  const merged: Record<string, AttributeValue> = {};
  const record = resource as Record<string, unknown>;

  if (typeof record.serviceName === "string" && record.serviceName !== "") {
    merged["service.name"] = record.serviceName;
  }
  if (typeof record.serviceVersion === "string" && record.serviceVersion !== "") {
    merged["service.version"] = record.serviceVersion;
  }
  if (
    record.attributes &&
    typeof record.attributes === "object" &&
    !Array.isArray(record.attributes)
  ) {
    for (const [key, val] of Object.entries(record.attributes as Record<string, unknown>)) {
      if (isAttributeValue(val)) merged[key] = val;
    }
  }
  for (const [key, val] of Object.entries(record)) {
    if (key === "serviceName" || key === "serviceVersion" || key === "attributes") continue;
    if (isAttributeValue(val)) merged[key] = val;
  }
  return merged;
}

function encodeSpan(span: TelemetrySpan): OtlpSpan {
  const events: OtlpSpanEvent[] | undefined =
    span.events && span.events.length > 0
      ? span.events.map((ev) => ({
          timeUnixNano: ev.timeUnixNano,
          name: ev.name,
          ...(ev.attributes ? { attributes: encodeAttributes(ev.attributes) } : {}),
        }))
      : undefined;

  return {
    traceId: span.traceId,
    spanId: span.spanId,
    ...(span.parentSpanId === undefined ? {} : { parentSpanId: span.parentSpanId }),
    name: span.name,
    kind: SPAN_KIND_CODE[span.kind],
    startTimeUnixNano: span.startTimeUnixNano,
    endTimeUnixNano: span.endTimeUnixNano,
    attributes: encodeAttributes(span.attributes),
    ...(events === undefined ? {} : { events }),
    status: {
      code: STATUS_CODE[span.status.code],
      ...(span.status.message !== undefined && span.status.message !== ""
        ? { message: span.status.message }
        : {}),
    },
  };
}

/** Encodes `spans` and `resource` into an OTLP/HTTP JSON `ExportTraceServiceRequest`. */
export function toOtlpJson(
  spans: readonly TelemetrySpan[],
  resource?: TelemetryResource,
): OtlpExportTraceServiceRequest {
  if (spans.length === 0) {
    return { resourceSpans: [] };
  }
  return {
    resourceSpans: [
      {
        resource: {
          attributes: encodeAttributes(normalizeResource(resource)),
        },
        scopeSpans: [
          {
            scope: { ...TELEMETRY_SCOPE },
            spans: spans.map(encodeSpan),
          },
        ],
      },
    ],
  };
}
