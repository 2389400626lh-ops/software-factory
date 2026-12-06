import { temporalVersions } from "../src/replay.ts";

/** A v2 workflow deployed alongside the original v1 implementation for replay. */
export const workflowVersions = new Map(temporalVersions(["workflow@1"]));
workflowVersions.set("workflow@2", (entry) => {
  if (
    entry.type === "completed" &&
    entry.outcome === "succeeded" &&
    entry.detail?.review !== "approved"
  )
    throw new Error("v2 requires a recorded review");
});
