import type { HandoffBinding, Principal } from "@agentrail/contracts";
import {
  authorizeSpawnInputs,
  canonical,
  digestOf,
  type HandoffAuthority,
  type HandoffScope,
  hashBytes,
  runIdFor,
  type SpawnInput,
} from "@agentrail/workflow";
import schema from "../../../../packs/pm/skills/pm/schemas/dev-input.v1.json" with { type: "json" };

export const pmDevWorkflow = "pm.dev-issue-to-pr@1";
export const pmDevInput: Readonly<SpawnInput> = Object.freeze({
  name: "pm_issue",
  ref: "publish.pm_issue",
  type: "pm/dev_input_v1",
  schemaDigest: digestOf(schema),
  sensitivity: "normal",
});

export interface PmDevPublication {
  scope: HandoffScope;
  input: Readonly<SpawnInput>;
  bytes: Uint8Array;
  hash: string;
  sourceHash: string;
}

export interface PmDevSpawn {
  scope: HandoffScope;
  dedupeKey: string;
  binding: HandoffBinding;
  trackerIssueId: string;
  dependsOnRunIds: string[];
}

export interface PmDevDispatcher {
  /** Validate, scan and persist the exact canonical binding in the scoped handoff catalog.
   * The proof must have the original issue-set classification and current caller/child grants. */
  publish(plan: PmDevPublication, signal: AbortSignal): Promise<HandoffAuthority>;

  /** Durably admit this exact plan once by dedupeKey, even on a lost response or concurrent
   * delivery. Hold children until prerequisite runs merge and enforce the handoff at every read. */
  spawnOnce(plan: PmDevSpawn, signal: AbortSignal): Promise<void>;
}

export function pmChildKey(parentRunId: string, issueSetHash: string, issueKey: string): string {
  return digestOf(["pm.child", parentRunId, issueSetHash, issueKey]);
}

export async function preparePmDevSpawn(
  dispatcher: PmDevDispatcher,
  input: {
    parentRunId: string;
    caller: Principal;
    issueSetHash: string;
    sourceClassification: HandoffBinding["classification"];
    specHash: string;
    issueKey: string;
    trackerIssueId: string;
    requirementIds: readonly string[];
    prerequisites: { issueKey: string; trackerIssueId: string }[];
  },
  signal: AbortSignal,
): Promise<PmDevSpawn | undefined> {
  const { parentRunId, issueSetHash, issueKey } = input;
  const dedupeKey = pmChildKey(parentRunId, issueSetHash, issueKey);
  const scope = {
    parentRunId,
    childRunId: runIdFor(dedupeKey),
    workflow: pmDevWorkflow,
    caller: input.caller,
  };
  // Only lineage and opaque identifiers enter the child input. Issue text stays on the tracker.
  const bytes = new TextEncoder().encode(
    canonical({
      version: 1,
      issue_set_hash: issueSetHash,
      spec_hash: input.specHash,
      issue_key: issueKey,
      tracker_issue_id: input.trackerIssueId,
      requirement_ids: input.requirementIds,
      blocked_by: input.prerequisites.map(({ trackerIssueId }) => trackerIssueId),
    }),
  );
  if (bytes.length > 16 * 1024) return;
  signal.throwIfAborted();
  const hash = hashBytes(bytes);
  const declaration = { ...pmDevInput, sensitivity: input.sourceClassification };
  const authority = await dispatcher.publish(
    { scope, input: declaration, bytes, hash, sourceHash: issueSetHash },
    signal,
  );
  const checked = authorizeSpawnInputs(authority, scope, [declaration], () => ({
    hash,
    type: pmDevInput.type,
    sizeBytes: bytes.length,
  }));
  const binding = checked.ok ? checked.value[0] : undefined;
  if (binding?.sourceHash !== issueSetHash || binding.classification !== input.sourceClassification)
    return;
  return {
    scope,
    dedupeKey,
    binding,
    trackerIssueId: input.trackerIssueId,
    dependsOnRunIds: input.prerequisites.map(({ issueKey }) =>
      runIdFor(pmChildKey(parentRunId, issueSetHash, issueKey)),
    ),
  };
}
