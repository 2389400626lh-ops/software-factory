# @agentrail/telemetry

Deterministic OpenTelemetry spans derived from the catalog event log, OTLP/HTTP JSON encoding, and a non-blocking batching exporter (Milestone 1b, P1-24). Zero third-party runtime dependencies; runs on Node 24 and Bun.

## Exports

- `spansFromEvents(events)`: folds catalog `EventEnvelope[]` (sorted by HLC for order independence) into `TelemetrySpan[]`:
  - One trace per run: `traceId = traceIdForRun(runId)` (32 lowercase hex chars from SHA-256).
  - Root span `run.<workflow>` with total run cost, token counts, risk tier, workflow pin, status, and `stage.skipped` events.
  - Child spans for each stage attempt (`stage.<id>`, with retries producing distinct attempt spans), gate pass (`gate.pass`), gate execution (`gate.<name>`, nested under its pass), effect (`effect.<name>`, kind `client`), and approval wait (`approval.wait`).
  - Span ids are derived deterministically from opening event ids (`spanIdForEvent(eventId, role)`), so replaying the same log yields the same spans and ids.
- `toOtlpJson(spans, resource?)`: encodes spans into an OTLP/HTTP JSON `ExportTraceServiceRequest` (`resourceSpans` → `scopeSpans` → `spans`), with hex ids, decimal nanosecond strings, integer `kind` and `status.code`, and typed `AnyValue` attributes.
- `createOtlpExporter({ endpoint?, headers?, resource?, fetch?, ... })`:
  - No-op (`enabled: false`, never calls `fetch`) when `endpoint` is omitted or blank.
  - Synchronous `enqueue(spans)` with a bounded queue (`maxQueueSize`), dropping and counting overflow spans rather than blocking.
  - Posts batches of up to `maxBatchSize`, retries retryable failures (network errors, 408, 429, 5xx) with exponential backoff, and drops + counts failed batches rather than throwing when the endpoint is down.
