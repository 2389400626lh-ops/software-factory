import type { GateRef, Principal, Stage } from "@agentrail/contracts";
import {
  type CompiledFactory,
  type CompiledWorkflow,
  configDigestOf,
  digestOf,
  type Effector,
  type EffectResult,
  LIVE_GATE_KINDS,
} from "@agentrail/workflow";
import type { BotIdentity } from "./up-github.ts";
import { LOCAL_REPO, type openLocalGit } from "./up-local-git.ts";

export const LOCAL_BOT: BotIdentity = {
  login: "factory-local[bot]",
  principal: { kind: "bot", id: "factory-local[bot]", displayName: "Local Factory" },
  git: { name: "Local Factory", email: "factory@localhost" },
};

export function localFactory(factory: CompiledFactory, owner: Principal): CompiledFactory {
  function offline(w: CompiledWorkflow): CompiledWorkflow {
    const definition = structuredClone(w.definition);
    const approvals = structuredClone(w.approvals);
    const isOffline = (name: GateRef) => !LIVE_GATE_KINDS.includes(w.gates[name]?.kind ?? "");
    function offlineStage(stage: Stage) {
      if (stage.kind === "verify_live") stage.when = "false";
      else if (stage.kind === "agent" || stage.kind === "gate" || stage.kind === "fanout") {
        if (stage.gates) stage.gates = stage.gates.filter(isOffline);
        if (stage.kind === "gate" && stage.gates.length === 0) stage.when = "false";
        if (stage.kind === "fanout") {
          if (stage.integrate?.gates)
            stage.integrate.gates = stage.integrate.gates.filter(isOffline);
        }
      } else if (stage.kind === "effect" && stage.preconditions)
        stage.preconditions = stage.preconditions.filter(isOffline);
      else if (stage.kind === "loop") stage.body.forEach(offlineStage);
    }
    definition.spec.stages.forEach(offlineStage);
    // Only the local owner can review through this server. The stock CODEOWNERS policies
    // otherwise point to forge identities, or may exclude the owner as the requester.
    if (w.pin.name === "dev.issue-to-pr" || w.source.extends?.startsWith("dev.issue-to-pr@")) {
      for (const name of ["review", "review_high"]) {
        const policy = approvals[name];
        if (policy?.approvers?.resolver !== "codeowners" || policy.quorum) continue;
        policy.approvers = { static: [`user:${owner.id}`] };
        policy.exclude = ["agent", "last_pusher"];
        policy.count = 1;
        if (definition.spec.approvals?.[name]) definition.spec.approvals[name] = policy;
      }
    }
    // The local workflow always waits for a human to approve a change.
    if (definition.spec.autonomy) definition.spec.autonomy.mode = "approve";
    const { configDigest: _digest, ...config } = {
      ...w,
      approvals,
      definition,
      pin: { ...w.pin, digest: digestOf(definition) },
    };
    return { ...config, configDigest: configDigestOf(config) };
  }
  const workflows = factory.workflows.map(offline);
  return {
    ...factory,
    workflows,
    intake: factory.intake.filter((item) => !item.type.startsWith("github.")),
    get(name, version) {
      const match = factory.get(name, version);
      return (
        match &&
        workflows.find(
          (workflow) =>
            workflow.pin.name === match.pin.name && workflow.pin.version === match.pin.version,
        )
      );
    },
  };
}

export function wireLocalEffectors(local: Awaited<ReturnType<typeof openLocalGit>>) {
  const error = (code: string, message: string): EffectResult => ({
    ok: false,
    error: { code, message },
    retryable: false,
  });
  const effectors: Effector[] = ["open_pull_request", "mark_ready", "merge_pull_request"].map(
    (name) => {
      const publish = name === "merge_pull_request";
      return {
        name: `github.${name}`,
        requiresApproval: publish,
        guarantee: "idempotent",
        async apply(request, signal) {
          const change = request.change;
          if (
            change?.git.repo !== LOCAL_REPO ||
            !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(change.git.headSha)
          )
            return error(
              "invalid_local_change",
              "the effect needs a commit in this local checkout",
            );
          const { headSha, baseSha } = change.git;
          const result = { headSha, baseSha, ref: change.git.ref, local: true };
          if (!publish) return { ok: true, result };
          if (
            !request.approval?.bindsTo.some(
              (binding) => binding.hash === change.hash && binding.name === change.name,
            )
          )
            return error(
              "approval_required",
              "publish requires an approval of the exact local change",
            );
          try {
            const branch = await local.publish(request.runId, headSha, signal);
            return { ok: true, result: { ...result, branch } };
          } catch {
            return error(
              "local_publish_failed",
              `could not create factory/approved/${request.runId} at ${headSha}`,
            );
          }
        },
      };
    },
  );
  return { effectors, checks: undefined, setBaseUrl: () => {} };
}
