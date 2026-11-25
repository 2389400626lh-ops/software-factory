/**
 * OpenTelemetry for `factory up --agents`: spans derived from the event log
 * (@agentrail/telemetry), exported over OTLP/HTTP JSON when an endpoint is configured.
 *
 * The endpoint is the standard `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` (a full `/v1/traces` URL),
 * else `OTEL_EXPORTER_OTLP_ENDPOINT` with `/v1/traces` appended. Without either, nothing is
 * exported and no request is made. A run's spans are exported once, when the run ends: span ids
 * are derived from event ids, so a run's trace is the same whenever it is built.
 */
import type { FactoryEvent } from "@agentrail/contracts";
import { createOtlpExporter, type OtlpExporter, spansFromEvents } from "@agentrail/telemetry";

export function otlpEndpoint(env: Record<string, string | undefined>): string | undefined {
  const traces = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim();
  if (traces) return traces;
  const base = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  return base ? `${base.replace(/\/+$/, "")}/v1/traces` : undefined;
}

export type RunTelemetry = {
  readonly enabled: boolean;
  /** Exports the spans of runs that ended since the last call (`ended` = run ids). */
  runsEnded(ended: readonly string[]): Promise<void>;
  exporter: OtlpExporter;
  close(): Promise<void>;
};

export function runTelemetry(options: {
  env: Record<string, string | undefined>;
  runEvents(runId: string): Promise<readonly FactoryEvent[]>;
  version: string;
  fetch?: typeof fetch;
  onWarning?(message: string): void;
}): RunTelemetry {
  const endpoint = otlpEndpoint(options.env);
  const exporter = createOtlpExporter({
    ...(endpoint ? { endpoint } : {}),
    resource: { "service.name": "agentrail-factory", "service.version": options.version },
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const exported = new Set<string>();
  let collecting = Promise.resolve();
  async function collect(ended: readonly string[]) {
    for (const runId of ended) {
      if (exported.has(runId)) continue;
      exported.add(runId);
      try {
        const events = await options.runEvents(runId);
        exporter.enqueue(spansFromEvents(events as never));
      } catch (error) {
        options.onWarning?.(
          `telemetry for run ${runId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    // shutdown owns the deadline for draining HTTP requests, including a flush already in flight.
    void exporter.flush();
  }
  return {
    enabled: exporter.enabled,
    exporter,
    runsEnded(ended) {
      if (exporter.enabled && ended.length) collecting = collecting.then(() => collect(ended));
      return collecting;
    },
    async close() {
      await collecting;
      await exporter.shutdown();
    },
  };
}
