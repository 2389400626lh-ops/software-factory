import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

// Structural ports keep the broker independent of the coordinator and its store driver.
type Authority = {
  scopeKey: string;
  epoch: number;
  transitionId: string;
  transitionSeq: number;
  teamSwitchGen: number;
  globalSwitchGen: number;
  policyDigest: string;
  mode: "approve" | "shadow" | "auto";
};
type Snapshot = Authority & { shadowPrediction: { wouldAutoApprove: boolean; vetoes: string[] } };
type Binding = { name: string; hash: string };
type Stage = { id: string; attempt: number; iteration?: number; branch?: string };

/** Built by the trusted outbox consumer from journaled effect + approval, never a worker claim. */
export type AutoEffect = {
  runId: string;
  stage: Stage;
  effect: string;
  idempotencyKey: string;
  effectEventId: string;
  approvalEventId: string;
  /** Name of the primary effect input as compiled. Other approval bindings must also match. */
  inputName: string;
  artifactHash: string;
  approvalId: string;
  approval: { approvalId: string; runId: string; bindsTo: Binding[]; authority?: Snapshot };
};
export type LiveAutoEffect = {
  fence: Authority;
  eligible: boolean;
  teamSwitchActive: boolean;
  globalSwitchActive: boolean;
  /** From the live trusted scope, run risk classification and resolved submission artifacts. */
  action: string;
  riskTier: "low" | "medium" | "high";
  scopeRiskTier: "low" | "medium" | "high";
  bindings: Binding[];
};
export type FencedEffect = {
  type: "effect.fenced";
  typeVersion: 1;
  bindsTo: Binding[];
  payload: {
    runId: string;
    stage: Stage;
    scopeKey: string;
    effect: string;
    artifactHash: string;
    approvalId: string;
    authority: Authority;
    reason: string;
    humanApprovalId: string;
    idempotencyKey: string;
  };
};
export type AutoEffectOutcome<T> =
  | FencedEffect
  | { type: "effect.submitted"; value: T }
  | { type: "human_required"; reason: "missing_authority_or_binding" };

/** settleOnce durably serializes outcomes per key, including disconnected refusals. It must
 * remain available independently of the authority connection, or throw and leave the job pending.
 * withAuthority must mediate actual acceptance inside the authority writer (no cached reads).
 * The transaction-bound accept function submits only the supplied hashes under the effect key.
 */
export function createAutonomyFence<T>(ports: {
  settleOnce: (
    key: string,
    work: () => Promise<AutoEffectOutcome<T>>,
  ) => Promise<AutoEffectOutcome<T>>;
  withAuthority: <R>(
    effect: AutoEffect,
    work: (live: LiveAutoEffect, accept: (bindings: Binding[]) => Promise<T>) => Promise<R>,
  ) => Promise<R>;
}) {
  return {
    submit(input: AutoEffect) {
      const effect = structuredClone(input);
      return ports.settleOnce(effect.idempotencyKey, async () => {
        const { approval, runId, stage, idempotencyKey } = effect;
        const primary = approval.bindsTo.find((b) => b.name === effect.inputName);
        const recorded = approval.authority;
        const validBindings =
          approval.bindsTo.every((b) => b.name && /^sha256:[0-9a-f]{64}$/.test(b.hash)) &&
          new Set(approval.bindsTo.map((b) => b.name)).size === approval.bindsTo.length;
        if (
          !primary ||
          !recorded ||
          !validBindings ||
          runId !== approval.runId ||
          effect.approvalId !== approval.approvalId
        )
          return { type: "human_required", reason: "missing_authority_or_binding" };
        const { shadowPrediction, ...authority } = recorded;
        const artifactHash = primary.hash;
        function fenced(reason: string): FencedEffect {
          const identity = JSON.stringify([
            runId,
            idempotencyKey,
            approval.approvalId,
            artifactHash,
          ]);
          return {
            type: "effect.fenced",
            typeVersion: 1,
            bindsTo: approval.bindsTo,
            payload: {
              runId,
              stage,
              idempotencyKey,
              scopeKey: authority.scopeKey,
              effect: effect.effect,
              artifactHash,
              approvalId: approval.approvalId,
              authority,
              reason,
              humanApprovalId: `human.${createHash("sha256").update(identity).digest("hex")}`,
            },
          };
        }
        if (effect.artifactHash !== artifactHash) return fenced("binding_changed");
        let attempted = false;
        try {
          return await ports.withAuthority(effect, async (live, accept) => {
            if (
              live.eligible !== true ||
              live.teamSwitchActive !== false ||
              live.globalSwitchActive !== false ||
              authority.mode !== "auto" ||
              !isDeepStrictEqual(authority, live.fence) ||
              shadowPrediction?.wouldAutoApprove !== true ||
              shadowPrediction.vetoes.length !== 0
            )
              return fenced("stale_authority");
            if (
              live.action !== effect.effect ||
              live.scopeRiskTier !== live.riskTier ||
              (live.riskTier !== "low" && live.riskTier !== "medium")
            )
              return fenced("ineligible_action");
            if (
              live.bindings.length !== approval.bindsTo.length ||
              !approval.bindsTo.every((b) =>
                live.bindings.some((other) => other.name === b.name && other.hash === b.hash),
              )
            )
              return fenced("binding_changed");
            attempted = true;
            return {
              type: "effect.submitted" as const,
              value: await accept(structuredClone(approval.bindsTo)),
            };
          });
        } catch (error) {
          // Losing the response after external acceptance is ambiguous. Never reopen approval for it.
          if (attempted) throw error;
          return fenced("authority_unavailable");
        }
      });
    },
  };
}

export { createAutonomyOutcomeJournal } from "./journal.ts";
