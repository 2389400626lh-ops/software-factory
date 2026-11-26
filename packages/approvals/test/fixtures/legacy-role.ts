// Synthetic Phase 1 policy using the fallback chain described in ADR-0015.
import type { ApprovalPolicySpec } from "@agentrail/contracts";

export const legacyRolePolicy: ApprovalPolicySpec = {
  binds_to: ["change"],
  approvers: { resolver: "codeowners", fallback: "role:approver" },
};
