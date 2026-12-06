import type { Principal } from "@agentrail/contracts";
import {
  digestOf,
  type Effector,
  type EffectRequest,
  type EffectResult,
  hashBytes,
} from "@agentrail/workflow";

export interface DesignPublicationPin {
  figma: { file: string; branch: string; revision: string };
  storybook: { repo: string; pr: number; head_sha: string };
  baseline_digest: string;
  renderer_pin_hash: string;
}

export interface DesignApproval {
  id: string;
  hash: string;
  /** Current, authenticated hard-mandatory gate passes for the exact revision artifact. */
  verifiedRevisionHash: string;
  actor: Principal;
  active: boolean;
  designer: boolean;
  independent: boolean;
  channel: string;
}

export interface DesignPublicationIntent {
  key: string;
  runId: string;
  approvalId: string;
  revisionHash: string;
  pin: DesignPublicationPin;
}

export interface DesignLiveState {
  figma_revision: string;
  storybook_head_sha: string;
  baseline_digest: string;
  /** Compare trusted revision history or generations since review, including moves back. */
  changedSinceReview: boolean;
}

type PublishedDesign = { publicationId: string };
type Submission = ({ status: "published" } & PublishedDesign) | { status: "drifted" | "refused" };

export interface DesignPublicationAdapter {
  /** Read a durable receipt first. Unknown or still-pending outcomes must throw so a retry
   * can reconcile again. An absent receipt means it is safe to attempt conditional submission. */
  reconcile(key: string, signal: AbortSignal): Promise<PublishedDesign | undefined>;
  /** Read the scoped revision artifact and validate against the workflow's pinned schema. */
  readRevision(
    hash: string,
    request: EffectRequest,
    signal: AbortSignal,
  ): Promise<Uint8Array | undefined>;
  /** Look up the live human decision, team membership, independence and exact gate evidence. */
  approval(
    intent: DesignPublicationIntent,
    signal: AbortSignal,
  ): Promise<DesignApproval | undefined>;
  /** Observe the live values for the exact file/branch, repository/PR and baseline scope. */
  observe(intent: DesignPublicationIntent, signal: AbortSignal): Promise<DesignLiveState>;
  /** Serialize by key across workers, recheck approval and all observed revisions at the actual
   * submission boundary, and publish only the pinned revisions. Return drifted on a precondition
   * mismatch. An adapter that cannot enforce conditional submission must refuse. A lost reply
   * may throw after acceptance, but reconciliation must recover the same receipt. */
  publishIfCurrent(intent: DesignPublicationIntent, signal: AbortSignal): Promise<Submission>;
  /** Idempotently and durably revoke this exact approval, scoped by run and revision hash. */
  invalidateApproval(intent: DesignPublicationIntent, signal: AbortSignal): Promise<void>;
}

const name = "design.publish";
const isDigest = (value: unknown): value is string =>
  typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);

function readPin(bytes: Uint8Array): DesignPublicationPin | undefined {
  try {
    const { figma, storybook, baseline_digest, renderer_pin_hash } = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    ) as Partial<DesignPublicationPin>;
    if (
      typeof figma?.file !== "string" ||
      !figma.file.trim() ||
      typeof figma.branch !== "string" ||
      !figma.branch.trim() ||
      typeof figma.revision !== "string" ||
      !figma.revision.trim() ||
      typeof storybook?.repo !== "string" ||
      !/^[\w.-]+\/[\w.-]+$/.test(storybook.repo) ||
      !Number.isSafeInteger(storybook.pr) ||
      storybook.pr < 1 ||
      typeof storybook.head_sha !== "string" ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(storybook.head_sha) ||
      !isDigest(baseline_digest) ||
      !isDigest(renderer_pin_hash)
    )
      return undefined;
    return {
      figma: { file: figma.file, branch: figma.branch, revision: figma.revision },
      storybook: { repo: storybook.repo, pr: storybook.pr, head_sha: storybook.head_sha },
      baseline_digest,
      renderer_pin_hash,
    };
  } catch {
    return undefined;
  }
}

function fail(code: string, message: string, retryable = false): EffectResult {
  return { ok: false, error: { code, message }, retryable };
}

export function createDesignPublicationEffector(adapter: DesignPublicationAdapter): Effector {
  const refused = fail(
    "design_publication_refused",
    "Design publication requires an active designer approval for the verified revision",
  );
  const invalidated = fail(
    "design_approval_invalidated",
    "The Figma revision, Storybook head or visual baseline changed after designer review",
  );
  return {
    name,
    requiresApproval: true,
    guarantee: "idempotent",
    async apply(request, signal) {
      const approval = request.approval;
      const binding = approval?.bindsTo[0];
      if (
        request.effect !== name ||
        request.authority ||
        signal.aborted ||
        !request.runId ||
        !request.idempotencyKey ||
        !approval?.approvalId ||
        approval.bindsTo.length !== 1 ||
        binding?.name !== "revision" ||
        !isDigest(binding.hash) ||
        request.artifactHash !== binding.hash
      )
        return refused;

      const revisionHash = binding.hash;
      const approvalId = approval.approvalId;
      const key = digestOf([name, request.runId, request.idempotencyKey, approvalId, revisionHash]);
      const success = ({ publicationId }: PublishedDesign): EffectResult => ({
        ok: true,
        result: { publicationId, revisionHash },
      });
      try {
        const prior = await adapter.reconcile(key, signal);
        if (prior) return success(prior);

        const bytes = await adapter.readRevision(revisionHash, request, signal);
        const pin = bytes && hashBytes(bytes) === revisionHash ? readPin(bytes) : undefined;
        if (!pin) return refused;
        const intent = { key, runId: request.runId, approvalId, revisionHash, pin };
        const decision = await adapter.approval(intent, signal);
        if (
          !decision ||
          decision.id !== approvalId ||
          decision.hash !== revisionHash ||
          decision.verifiedRevisionHash !== revisionHash ||
          decision.active !== true ||
          decision.designer !== true ||
          decision.independent !== true ||
          decision.channel !== "web" ||
          decision.actor.kind !== "user" ||
          !decision.actor.id ||
          (request.workItem.requester.kind === "user" &&
            decision.actor.id === request.workItem.requester.id)
        )
          return refused;

        const live = await adapter.observe(intent, signal);
        const invalidate = async () => {
          await adapter.invalidateApproval(intent, signal);
          return invalidated;
        };
        if (
          live.changedSinceReview !== false ||
          live.figma_revision !== pin.figma.revision ||
          live.storybook_head_sha !== pin.storybook.head_sha ||
          live.baseline_digest !== pin.baseline_digest
        )
          return await invalidate();
        signal.throwIfAborted();

        const result = await adapter.publishIfCurrent(intent, signal);
        if (result.status === "drifted") return await invalidate();
        return result.status === "published" ? success(result) : refused;
      } catch {
        return fail("design_outcome_unknown", "Design publication requires reconciliation", true);
      }
    },
  };
}
