import type { TeamPolicySpec } from "@agentrail/contracts";
import { digestOf, type TeamPolicyView } from "../src/index.ts";

/** A team policy as the coordinator would hold it at `version` (ADR-0019, P2-40a tests). */
export const policyView = (spec: TeamPolicySpec, version = 4): TeamPolicyView => {
  const policy = { apiVersion: "factory/v1beta1" as const, kind: "TeamPolicy" as const, spec };
  return { version, digest: digestOf(policy), policy };
};
