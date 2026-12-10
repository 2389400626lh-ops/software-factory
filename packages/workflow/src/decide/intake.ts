import type { WorkItem } from "@agentrail/contracts";
import type { Json } from "@agentrail/core";
import { admitSpawnInputs } from "../spawn-inputs.ts";
import { foldRun, type RunView } from "../state.ts";
import { admitRun, admits, groupsField, holdFor, limitsOf } from "./budget.ts";
import { type Decision, type RunCommand, STALE_POLICY } from "./commands.ts";
import { type DecisionContext, emit, synthetic } from "./context.ts";
import { startRun } from "./spawn.ts";

/** Creates and admits a new run under the policy read in the submit transaction. */
export function submitRun(
  m: DecisionContext,
  view: RunView | null,
  body: Extract<RunCommand, { type: "submit" }>,
): Decision | undefined {
  const { config } = m;
  if (view !== null) return { facts: [] };
  // The policy the config was compiled under must still be the coordinator's (ADR-0019 §3).
  if (m.teamPolicy !== undefined) {
    const live = m.teamPolicy.version > 0 ? m.teamPolicy.digest : undefined;
    const pinned = config.teamPolicy?.digest;
    if (live !== pinned)
      return {
        refusal: {
          code: STALE_POLICY,
          message: `The run was compiled under ${config.teamPolicy ? `team policy v${config.teamPolicy.version}` : "no team policy"}, and the coordinator's is now ${m.teamPolicy.version > 0 ? `v${m.teamPolicy.version}` : "none"}: compile again and resubmit.`,
        },
      };
  }
  let handoffGroup: string | undefined;
  if (body.spawn?.inputs) {
    const admission = admitSpawnInputs(
      m.deps.handoffs,
      {
        caller: body.workItem.requester,
        parentRunId: body.spawn.parentRunId,
        childRunId: body.runId,
        workflow: `${config.pin.name}@${config.pin.version}`,
        ...(body.workItem.repo !== undefined && { targetRepo: body.workItem.repo }),
      },
      config.definition.spec.inputs,
      body.spawn.inputs,
    );
    if (!admission.ok) return { refusal: admission.error };
    const destination = admission.value.destination;
    if (destination) {
      if (
        destination.repo !== body.workItem.repo ||
        !m.directory?.owners(destination.repo).some((group) => group.id === destination.teamId)
      )
        return {
          refusal: {
            code: "spawn_refused",
            message: "The destination team does not own the handoff repository.",
          },
        };
      handoffGroup = destination.teamId;
    }
  }
  const workItem: WorkItem = { ...body.workItem, createdAt: m.iso };
  m.facts.push({
    type: "work_item.created",
    typeVersion: 1,
    payload: { workItem } as unknown as Json,
  });
  m.s = foldRun(null, synthetic(m, "work_item.created", { workItem })) as RunView;
  emit(m, "run.created", {
    runId: body.runId,
    workItemId: body.workItem.id,
    template: body.template,
    configDigest: body.configDigest,
    ...(config.retention && { retention: config.retention }),
    ...(body.params && Object.keys(body.params).length > 0 ? { params: body.params } : {}),
    ...(Object.keys(limitsOf(config)).length > 0 ? { limits: limitsOf(config) } : {}),
    initiator: body.initiator,
    ...(config.teamPolicy === undefined ? {} : { teamPolicy: config.teamPolicy }),
    // A spawned child: the run that planned it, and the tier it starts no lower than.
    ...(body.spawn === undefined ? {} : { parentRunId: body.spawn.parentRunId }),
    ...(body.spawn?.inputs && { inputs: body.spawn.inputs }),
    ...(body.spawn?.riskFloor === undefined ? {} : { riskFloor: body.spawn.riskFloor }),
    // The groups owning the repository now: the same groups admission checks.
    ...(handoffGroup === undefined ? groupsField(m) : { groups: [handoffGroup] }),
  });
  if (body.auditSample) emit(m, "autonomy.audit_sampled", body.auditSample);
  // The parent's tier is the child's from the start: its guards and reviews read it.
  if (body.spawn?.riskFloor !== undefined)
    emit(m, "run.risk_classified", {
      runId: body.runId,
      tier: body.spawn.riskFloor,
      rule: "default",
    });
  if (admits(m) && !admitRun(m, holdFor(m, body.estimateUsd))) return;
  startRun(m);
}
