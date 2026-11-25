import { describe, expect, it } from "vitest";
import { TELEMETRY_SCOPE, type TelemetrySpan, toOtlpJson } from "../src/index.ts";

describe("toOtlpJson", () => {
  const rootSpan: TelemetrySpan = {
    traceId: "a".repeat(32),
    spanId: "1".repeat(16),
    name: "run.dev.issue-to-pr",
    kind: "internal",
    startTimeUnixNano: "1795338015000000000",
    endTimeUnixNano: "1795352567000000000",
    attributes: {
      "factory.run.id": "r_8f2c",
      "factory.workflow.version": 7,
      "factory.run.cost_usd": 2.1,
      "factory.gate.cached": false,
      "factory.tags": ["bug", "billing"],
    },
    status: { code: "ok" },
    events: [
      {
        name: "stage.skipped",
        timeUnixNano: "1795338082000000000",
        attributes: { "factory.stage.id": "plan" },
      },
    ],
  };

  const childSpan: TelemetrySpan = {
    traceId: "a".repeat(32),
    spanId: "2".repeat(16),
    parentSpanId: "1".repeat(16),
    name: "effect.github.merge_pull_request",
    kind: "client",
    startTimeUnixNano: "1795348958000000000",
    endTimeUnixNano: "1795348966000000000",
    attributes: { "factory.effect.name": "github.merge_pull_request" },
    status: { code: "error", message: "409 conflict" },
  };

  it("returns empty resourceSpans for an empty span list", () => {
    expect(toOtlpJson([], { serviceName: "factory" })).toEqual({ resourceSpans: [] });
  });

  it("encodes spans, resource, scope, attributes, events, and status per OTLP/HTTP JSON spec", () => {
    const payload = toOtlpJson([rootSpan, childSpan], {
      serviceName: "software-factory",
      serviceVersion: "0.1.0",
      attributes: { "deployment.environment": "local" },
    });

    expect(payload.resourceSpans).toHaveLength(1);
    const rs = payload.resourceSpans[0];
    expect(rs?.resource.attributes).toEqual([
      { key: "deployment.environment", value: { stringValue: "local" } },
      { key: "service.name", value: { stringValue: "software-factory" } },
      { key: "service.version", value: { stringValue: "0.1.0" } },
    ]);

    expect(rs?.scopeSpans).toHaveLength(1);
    expect(rs?.scopeSpans[0]?.scope).toEqual(TELEMETRY_SCOPE);

    const encoded = rs?.scopeSpans[0]?.spans ?? [];
    expect(encoded).toHaveLength(2);

    const encodedRoot = encoded[0];
    expect(encodedRoot).toEqual({
      traceId: "a".repeat(32),
      spanId: "1".repeat(16),
      name: "run.dev.issue-to-pr",
      kind: 1,
      startTimeUnixNano: "1795338015000000000",
      endTimeUnixNano: "1795352567000000000",
      attributes: [
        { key: "factory.gate.cached", value: { boolValue: false } },
        { key: "factory.run.cost_usd", value: { doubleValue: 2.1 } },
        { key: "factory.run.id", value: { stringValue: "r_8f2c" } },
        {
          key: "factory.tags",
          value: { arrayValue: { values: [{ stringValue: "bug" }, { stringValue: "billing" }] } },
        },
        { key: "factory.workflow.version", value: { intValue: "7" } },
      ],
      events: [
        {
          timeUnixNano: "1795338082000000000",
          name: "stage.skipped",
          attributes: [{ key: "factory.stage.id", value: { stringValue: "plan" } }],
        },
      ],
      status: { code: 1 },
    });
    expect("parentSpanId" in (encodedRoot ?? {})).toBe(false);

    const encodedChild = encoded[1];
    expect(encodedChild).toEqual({
      traceId: "a".repeat(32),
      spanId: "2".repeat(16),
      parentSpanId: "1".repeat(16),
      name: "effect.github.merge_pull_request",
      kind: 3,
      startTimeUnixNano: "1795348958000000000",
      endTimeUnixNano: "1795348966000000000",
      attributes: [
        { key: "factory.effect.name", value: { stringValue: "github.merge_pull_request" } },
      ],
      status: { code: 2, message: "409 conflict" },
    });

    // Must round-trip cleanly through JSON.stringify/parse.
    expect(JSON.parse(JSON.stringify(payload))).toEqual(payload);
  });

  it("also accepts a flat resource attribute map", () => {
    const payload = toOtlpJson([childSpan], {
      "service.name": "factory-cli",
      "host.arch": "arm64",
    });
    expect(payload.resourceSpans[0]?.resource.attributes).toEqual([
      { key: "host.arch", value: { stringValue: "arm64" } },
      { key: "service.name", value: { stringValue: "factory-cli" } },
    ]);
  });
});
