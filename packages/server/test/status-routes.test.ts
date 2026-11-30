import { describe, expect, it, vi } from "vitest";
import { createApp, memorySource } from "../src/index.ts";
import { evaluateSlos, type SloObservation } from "../src/status-routes.ts";

const now = Date.parse("2026-11-29T00:00:00.000Z");
const at = now - 61_000;
const success = {
  component: "controlPlane",
  at,
  validAuthenticated: true,
  outcome: "success",
} as const;
const observations: SloObservation[] = [
  success,
  { ...success, outcome: "timeout" },
  { ...success, validAuthenticated: false, outcome: "failure" },
  { ...success, at: now - 30 * 86_400_000 - 1 },
  { component: "workerClaim", at, eligible: true, capacity: "free", leasedAt: at + 5_000 },
  { component: "workerClaim", at, eligible: true, capacity: "dependency_outage" },
  { component: "workerClaim", at, eligible: true, capacity: "full" },
  {
    component: "relayDelivery",
    at,
    accepted: true,
    coordinator: "healthy",
    deliveredAt: at + 60_000,
  },
  { component: "relayDelivery", at, accepted: true, coordinator: "healthy" },
  { component: "relayDelivery", at: now - 100, accepted: true, coordinator: "healthy" },
  { component: "relayDelivery", at, accepted: true, coordinator: "customer_offline" },
];

describe("hosted status", () => {
  it("uses rolling windows, reports exclusions and includes dependency outages", () => {
    expect(evaluateSlos(observations, now)).toMatchObject({
      controlPlane: {
        denominator: 2,
        successful: 1,
        status: "unknown",
        exclusions: { invalidOrUnauthenticated: 1 },
        errorBudget: null,
      },
      workerClaim: {
        denominator: 2,
        successful: 1,
        exclusions: { noCapacity: 1 },
        status: "unknown",
      },
      relayDelivery: {
        denominator: 2,
        successful: 1,
        exclusions: { pending: 1, customerOffline: 1 },
        status: "unknown",
      },
    });
    const metrics = evaluateSlos(observations, now, {
      controlPlane: 2,
      workerClaim: 2,
      relayDelivery: 2,
    });
    expect(metrics.controlPlane).toMatchObject({
      status: "degraded",
      errorBudget: { allowedFailures: 0, remainingFailures: -1 },
    });
    expect(
      evaluateSlos(
        Array.from({ length: 1_000 }, () => success),
        now,
      ).controlPlane,
    ).toMatchObject({
      status: "operational",
      errorBudget: { allowedFailures: 1, remainingFailures: 1 },
    });
  });

  it("exposes only fixed public fields and authenticates before loading operator data", async () => {
    const incident = {
      incidentId: "tenant-private",
      payload: "private impact",
      keyId: "status-key",
      signature: "test-signature",
    };
    const readOperator = vi.fn(async () => ({
      queueDepths: { privateTeam: 10 },
      incidents: [incident],
    }));
    let reads = 0;
    const { app } = createApp({
      port: () => 3000,
      version: "test",
      me: { kind: "user", id: "owner" },
      source: memorySource(),
      status: {
        readStatus: async () => {
          reads++;
          return {
            region: "test-region",
            observedAt: now,
            observations,
            outages: ["relayDelivery"],
            tenantId: "private",
          };
        },
        readOperator,
        authorizeOperator: async (request) =>
          request.headers.get("authorization") === "Bearer test-operator",
      },
    });
    const publicResponse = await app.request("/status", { headers: { host: "localhost:3000" } });
    await app.request("/status", { headers: { host: "localhost:3000" } });
    expect(reads).toBe(1);
    expect(await publicResponse.json()).toEqual({
      region: "test-region",
      observedAt: new Date(now).toISOString(),
      components: { controlPlane: "unknown", workerClaim: "unknown", relayDelivery: "outage" },
    });
    expect(
      (await app.request("/api/v0/operator/status", { headers: { host: "localhost:3000" } }))
        .status,
    ).toBe(401);
    expect(readOperator).not.toHaveBeenCalled();
    const response = await app.request("/api/v0/operator/status", {
      headers: { host: "localhost:3000", authorization: "Bearer test-operator" },
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      queueDepths: { privateTeam: 10 },
      incidents: [incident],
      slos: { workerClaim: { denominator: 2 } },
    });
  });
});
