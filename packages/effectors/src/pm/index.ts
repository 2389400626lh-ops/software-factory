import type { HandoffBinding, Principal } from "@agentrail/contracts";
import {
  digestOf,
  type Effector,
  type EffectRequest,
  type EffectResult,
  hashBytes,
} from "@agentrail/workflow";
import { type PmDevDispatcher, type PmDevSpawn, preparePmDevSpawn } from "./handoff.ts";

export {
  type PmDevDispatcher,
  type PmDevPublication,
  type PmDevSpawn,
  pmDevInput,
  pmDevWorkflow,
} from "./handoff.ts";

export const pmTrackerEffect = "pm.create_tracker_issues";
const digest = /^sha256:[a-f0-9]{64}$/;
const trackerId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export interface PmTrackerIssue {
  key: string;
  title: string;
  body: string;
  requirement_ids: string[];
  depends_on: string[];
}

export type PmVerifyIssueSet = (evidence: {
  specBytes: Uint8Array;
  specHash: string;
  issueSetBytes: Uint8Array;
  issueSetHash: string;
}) => { ok: true; value: { specHash: string; issues: PmTrackerIssue[] } } | { ok: false };

interface TrackerIssue {
  id: string;
}

export interface PmTracker {
  /** Find by the durable key, including closed issues. An uncertain lookup must reject. */
  findIssue(key: string, signal: AbortSignal): Promise<TrackerIssue | undefined>;
  /** Atomically create or return the issue for this key in the scoped tracker. Support concurrent
   * deliveries and lost replies. A search followed by an unkeyed POST cannot implement this port. */
  createIssueOnce(key: string, issue: PmTrackerIssue, signal: AbortSignal): Promise<TrackerIssue>;
  /** Upsert a dependency with durable uniqueness by key. */
  ensureDependency(
    key: string,
    issueId: string,
    prerequisiteId: string,
    signal: AbortSignal,
  ): Promise<void>;
}

export interface PmDispatch {
  runId: string;
  approvalId: string;
  /** Current authenticated quorum decisions with role membership and contributor exclusion
   * resolved under the submission fence. Actor IDs are canonical directory identities. */
  decisions: readonly {
    role: "product" | "engineering";
    actor: Principal;
    hash: string;
    active: boolean;
    independent: boolean;
  }[];
  sourceClassification: HandoffBinding["classification"];
  specHash: string;
  specBytes: Uint8Array;
  issueSetBytes: Uint8Array;
}

export interface PmTrackerBroker {
  /** Resolve artifacts from this run's retained slots and hold the authority fence across the
   * dispatch. Scope both ports to the run's tenant, tracker project and dev repository.
   * The tracker audience must be allowed to read the retained issue set. */
  withDispatch(
    request: EffectRequest,
    signal: AbortSignal,
    execute: (
      facts: PmDispatch,
      ports: { tracker: PmTracker; dev: PmDevDispatcher },
    ) => Promise<EffectResult>,
  ): Promise<EffectResult>;
}

const denied: EffectResult = {
  ok: false,
  error: { code: "pm_publish_refused", message: "PM issue-set publication was refused" },
  retryable: false,
};

function approved(facts: PmDispatch, request: EffectRequest, boundHash: string): boolean {
  if (facts.runId !== request.runId || facts.approvalId !== request.approval?.approvalId)
    return false;
  const requester = request.workItem.requester;
  const eligible = facts.decisions.filter(
    (decision) =>
      decision.active === true &&
      decision.independent === true &&
      decision.hash === boundHash &&
      decision.actor.kind === "user" &&
      decision.actor.id.trim() &&
      (requester.kind !== "user" || decision.actor.id !== requester.id),
  );
  return eligible.some(
    (product) =>
      product.role === "product" &&
      eligible.some(
        (engineering) =>
          engineering.role === "engineering" && engineering.actor.id !== product.actor.id,
      ),
  );
}

export function createPmTrackerEffector(
  broker: PmTrackerBroker,
  verifyIssueSet: PmVerifyIssueSet,
): Effector {
  return {
    name: pmTrackerEffect,
    requiresApproval: true,
    guarantee: "idempotent",
    async apply(request, signal) {
      const approval = request.approval;
      const binding = approval?.bindsTo[0];
      if (
        request.effect !== pmTrackerEffect ||
        request.workItem.domain !== "pm" ||
        !request.runId ||
        !request.idempotencyKey ||
        request.authority ||
        !approval?.approvalId ||
        approval.bindsTo.length !== 1 ||
        binding?.name !== "issue_set" ||
        !digest.test(binding.hash) ||
        request.artifactHash !== binding.hash ||
        signal.aborted
      )
        return denied;

      const issueSetHash = binding.hash;
      try {
        return await broker.withDispatch(request, signal, async (facts, { tracker, dev }) => {
          if (
            signal.aborted ||
            !approved(facts, request, issueSetHash) ||
            facts.issueSetBytes.length > 1024 * 1024 ||
            facts.specBytes.length > 1024 * 1024 ||
            hashBytes(facts.issueSetBytes) !== issueSetHash ||
            hashBytes(facts.specBytes) !== facts.specHash
          )
            return denied;
          const verified = verifyIssueSet({
            issueSetHash,
            issueSetBytes: facts.issueSetBytes,
            specHash: facts.specHash,
            specBytes: facts.specBytes,
          });
          if (!verified.ok || verified.value.specHash !== facts.specHash) return denied;
          const { issues, specHash } = verified.value;
          if (!issues.length || issues.length > 10) return denied;

          const created = new Map<string, { id: string; dedupeKey: string }>();
          const usedIds = new Set<string>();
          for (const issue of issues) {
            signal.throwIfAborted();
            const key = digestOf(["pm.issue", request.runId, issueSetHash, issue.key]);
            const existing = await tracker.findIssue(key, signal);
            signal.throwIfAborted();
            const record = existing ?? (await tracker.createIssueOnce(key, issue, signal));
            if (!trackerId.test(record.id) || usedIds.has(record.id)) return denied;
            created.set(issue.key, { id: record.id, dedupeKey: key });
            usedIds.add(record.id);
          }

          const plans: { issue: PmTrackerIssue; dedupeKey: string; plan: PmDevSpawn }[] = [];
          for (const issue of issues) {
            const trackerIssue = created.get(issue.key);
            if (!trackerIssue) return denied;
            const { id, dedupeKey } = trackerIssue;
            const prerequisites = [];
            for (const issueKey of issue.depends_on) {
              const prerequisiteId = created.get(issueKey)?.id;
              if (!prerequisiteId) return denied;
              signal.throwIfAborted();
              const key = digestOf([
                "pm.dependency",
                request.runId,
                issueSetHash,
                issue.key,
                issueKey,
              ]);
              await tracker.ensureDependency(key, id, prerequisiteId, signal);
              prerequisites.push({ issueKey, trackerIssueId: prerequisiteId });
            }
            const plan = await preparePmDevSpawn(
              dev,
              {
                parentRunId: request.runId,
                caller: request.workItem.requester,
                issueSetHash,
                sourceClassification: facts.sourceClassification,
                specHash,
                issueKey: issue.key,
                trackerIssueId: id,
                requirementIds: issue.requirement_ids,
                prerequisites,
              },
              signal,
            );
            if (!plan) return denied;
            plans.push({ issue, dedupeKey, plan });
          }

          for (const { plan } of plans) {
            signal.throwIfAborted();
            await dev.spawnOnce(plan, signal);
          }
          return {
            ok: true,
            result: {
              issueSetHash,
              trace: plans.map(({ issue, dedupeKey, plan }) => ({
                issueKey: issue.key,
                dedupeKey,
                trackerIssueId: plan.trackerIssueId,
                requirementIds: issue.requirement_ids,
                childRunId: plan.scope.childRunId,
              })),
            },
          };
        });
      } catch {
        return {
          ok: false,
          error: {
            code: "pm_publish_unavailable",
            message: "PM issue-set publication requires reconciliation",
          },
          retryable: true,
        };
      }
    },
  };
}
