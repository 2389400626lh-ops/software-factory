import {
  type ActionRefusal,
  type ApprovalAsk,
  type ApprovalView,
  buildMobileWebHandoffUrl,
  type RunDetailResponse,
} from "@agentrail/contracts";

type ReviewScope = {
  serverOrigin: string;
  deviceSessionId: string;
  workspaceId?: string;
};

export interface DiffViewTracker {
  markViewed(approvalId: string, artifactHash: string): void;
  hasViewed(approvalId: string, artifactHash: string): boolean;
  syncApproval(scope: ReviewScope, approval: ApprovalView): void;
  clear(): void;
}

export function createDiffViewTracker(): DiffViewTracker {
  const viewed = new Map<string, Set<string>>();
  const revisions = new Map<string, string>();
  let scopeKey: string | undefined;

  function clear() {
    viewed.clear();
    revisions.clear();
  }

  return {
    markViewed(approvalId, artifactHash) {
      const hashes = viewed.get(approvalId) ?? new Set<string>();
      hashes.add(artifactHash);
      viewed.set(approvalId, hashes);
    },
    hasViewed: (approvalId, artifactHash) => viewed.get(approvalId)?.has(artifactHash) ?? false,
    syncApproval({ serverOrigin, deviceSessionId, workspaceId }, { approvalId, bindsTo }) {
      const nextScope = JSON.stringify([serverOrigin, deviceSessionId, workspaceId]);
      if (scopeKey !== undefined && scopeKey !== nextScope) clear();
      scopeKey = nextScope;

      const revision = JSON.stringify(
        bindsTo.map(({ name, hash }) => JSON.stringify([name, hash])).sort(),
      );
      const previous = revisions.get(approvalId);
      if (previous !== undefined && previous !== revision) viewed.delete(approvalId);
      revisions.set(approvalId, revision);
    },
    clear,
  };
}

export interface MobileApprovalInput extends ReviewScope {
  run: Pick<RunDetailResponse["run"], "id" | "riskTier">;
  ask: ApprovalAsk;
  approval: ApprovalView;
  diffViews: DiffViewTracker;
  /** The latest refusal for this decision, if the server rejected the submitted binding. */
  refusal?: ActionRefusal;
}

export interface MobileApprovalState {
  mode: "approve_ready" | "require_diff" | "web_only" | "not_eligible" | "stale";
  canApprove: boolean;
  canReject: boolean;
  canRequestChanges: boolean;
  reason: string;
  webHandoffUrl?: string;
}

const noDecisions = { canApprove: false, canReject: false, canRequestChanges: false };

export function evaluateMobileApproval(input: MobileApprovalInput): MobileApprovalState {
  const { ask, approval, run, diffViews, refusal, serverOrigin, workspaceId } = input;
  const { approvalId, bindsTo, viewer } = approval;
  diffViews.syncApproval(input, approval);

  const askedHashes = ask.approving.map(({ hash }) => hash).sort();
  const boundHashes = bindsTo.map(({ hash }) => hash).sort();
  if (
    refusal === "stale_binding" ||
    viewer.refusal === "stale_binding" ||
    approval.status === "invalidated" ||
    ask.approvalId !== approvalId ||
    askedHashes.length !== boundHashes.length ||
    boundHashes.some((hash, i) => hash !== askedHashes[i])
  ) {
    diffViews.clear();
    return {
      mode: "stale",
      ...noDecisions,
      reason: "The artifact changed. Reload the approval and review the current diff.",
    };
  }

  if (
    run.riskTier === undefined ||
    run.riskTier === "high" ||
    !ask.friction.channels.includes("mobile_push")
  ) {
    const webHandoffUrl = buildMobileWebHandoffUrl(serverOrigin, {
      runId: run.id,
      ...(workspaceId === undefined ? {} : { workspaceId }),
    });
    const reason =
      run.riskTier === undefined
        ? "Run risk is unclassified. Open the run in the web app to decide."
        : run.riskTier === "high"
          ? "High-risk reviews require the web app."
          : "This approval policy excludes mobile push decisions. Open the run in the web app.";
    return {
      mode: "web_only",
      ...noDecisions,
      reason,
      ...(webHandoffUrl === undefined ? {} : { webHandoffUrl }),
    };
  }

  if (approval.status !== "open" || !viewer.canDecide || ask.viewerApproved) {
    return {
      mode: "not_eligible",
      ...noDecisions,
      reason:
        viewer.refusal === "separation_of_duties"
          ? "Separation of duties prevents you from deciding this approval."
          : "The server does not currently allow you to decide this approval.",
    };
  }

  const offered = approval.rules?.decisions;
  const approvalOffered = offered?.includes("approve") ?? true;
  const canReject = offered?.includes("reject") ?? true;
  const canRequestChanges = offered?.includes("request_changes") ?? true;
  const requiresDiff =
    approvalOffered &&
    ask.friction.viewArtifact &&
    (bindsTo.length === 0 || bindsTo.some(({ hash }) => !diffViews.hasViewed(approvalId, hash)));

  return {
    mode: requiresDiff ? "require_diff" : approvalOffered ? "approve_ready" : "not_eligible",
    canApprove: approvalOffered && !requiresDiff,
    canReject,
    canRequestChanges,
    reason: requiresDiff
      ? "Open the diff for each current artifact before approving."
      : approvalOffered
        ? "The approval is ready for your decision."
        : "This approval policy does not offer Approve.",
  };
}
