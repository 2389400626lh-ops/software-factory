import type { HandoffBinding, Principal } from "@agentrail/contracts";
import {
  authorizeSpawnInputs,
  type HandoffAuthority,
  type HandoffScope,
  hashBytes,
  type SpawnInput,
} from "@agentrail/workflow";

/** SHA-256 of the canonical JSON schema in the installed pack. */
export const reproductionInput: Readonly<SpawnInput> = Object.freeze({
  name: "reproduction",
  ref: "sanitize.reproduction",
  type: "sre/reproduction_v1",
  schemaDigest: "sha256:577fe9b4dfc0fac99bb489af890cba83d40e2e6472401f88d621e44d47fdf09e",
  sensitivity: "restricted",
});

/** The catalog returns verified human decisions and scanner attestations. The journal gets
 * only the binding. The child's normal readSpawnInput path rechecks access and canonical bytes. */
export function buildDevHandoff(
  authority: HandoffAuthority,
  scope: HandoffScope,
  expectedSourceHash: string,
  derivative: Pick<HandoffBinding, "type" | "hash" | "sizeBytes">,
) {
  const checked = authorizeSpawnInputs(authority, scope, [reproductionInput], () => derivative);
  if (!checked.ok) return checked;
  const binding = checked.value[0];
  if (
    scope.workflow !== "web.issue-to-pr@1" ||
    !binding?.sanitizationApprovalId ||
    binding.sourceHash !== expectedSourceHash ||
    binding.classification !== "restricted"
  )
    return {
      ok: false as const,
      error: { code: "spawn_refused", message: "Missing authorized restricted derivative" },
    };
  return { ok: true as const, value: binding };
}

export interface ReleaseDecision {
  purpose: "declassify";
  childRunId: string;
  sourceHash: string;
  derivativeHash: string;
  outputHash: string;
  destination: string;
  actor: Principal;
  canReadSource: boolean;
}

/** Run at every output sink, including PR title/body publication. Supply a current decision
 * from the scoped authority. A restricted result requires a restricted destination. */
export function childOutputClassification(
  childRunId: string,
  binding: HandoffBinding,
  bytes: Uint8Array,
  destination: string,
  decision?: ReleaseDecision,
): HandoffBinding["classification"] {
  return decision?.purpose === "declassify" &&
    childRunId &&
    decision.childRunId === childRunId &&
    decision.actor.kind === "user" &&
    decision.actor.id &&
    decision.canReadSource === true &&
    decision.sourceHash === binding.sourceHash &&
    decision.derivativeHash === binding.hash &&
    destination &&
    decision.destination === destination &&
    decision.outputHash === hashBytes(bytes)
    ? "normal"
    : "restricted";
}

/** Check the actual sink audience immediately before publication. An unknown audience
 * is broader than the source ACL. This covers forge-visible metadata and file artifacts. */
export function authorizeChildOutput(
  childRunId: string,
  binding: HandoffBinding,
  bytes: Uint8Array,
  sink: { destination: string; audienceWithinSourceAcl: boolean },
  decision?: ReleaseDecision,
) {
  const classification = childOutputClassification(
    childRunId,
    binding,
    bytes,
    sink.destination,
    decision,
  );
  if (
    !childRunId ||
    !sink.destination ||
    (classification === "restricted" && sink.audienceWithinSourceAcl !== true)
  )
    return {
      ok: false as const,
      error: {
        code: "publication_refused",
        message: "Destination exceeds the output classification",
      },
    };
  return { ok: true as const, classification };
}
