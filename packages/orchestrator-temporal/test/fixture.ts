import { createPlacementRegistry } from "@agentrail/residency";
import { memoryStore } from "@agentrail/workflow";
import { createInProcessTemporalTransport, temporalVersions } from "../src/index.ts";

export const ids = {
  tenantId: "tenant-a",
  teamId: "team-a",
  runId: "run-a",
  cellId: "cell-a",
  workflowVersion: "workflow@1",
};
export const request = { ...ids, commandId: "start", coordinatorEpoch: 1 };
export const executionId = "sf:tenant-a:team-a:run-a";

export function fixture() {
  const placement = createPlacementRegistry();
  placement.set({
    tenantId: ids.tenantId,
    teamId: ids.teamId,
    cellId: ids.cellId,
    generation: 1,
    region: "eu",
    allowedRegions: ["eu"],
    status: "active",
    updatedAt: "2026-01-01",
  });
  const store = memoryStore();
  const workflowVersions = ["workflow@1", "workflow@2"];
  const transport = createInProcessTemporalTransport(
    ids.cellId,
    "eu",
    temporalVersions(workflowVersions),
  );
  return {
    placement,
    store,
    workflowVersions,
    cellId: ids.cellId,
    region: "eu",
    currentEpoch: () => 1,
    transport,
  };
}
