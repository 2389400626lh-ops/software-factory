import {
  type CacheAwareEvaluator,
  digestOfSync,
  type GateContext,
  type GateOutcome,
} from "@agentrail/gates";
import {
  type AgentrailAccess,
  type CustomerApi,
  customerApi,
  pollingBudgetMs,
  SimulationError,
} from "./client.ts";
import { readLaunch, saveLaunch } from "./launch-record.ts";
import { resolveSimulation } from "./resolve.ts";
import * as schema from "./schemas.ts";
import { summarize } from "./verdict.ts";

export type { AgentrailAccess } from "./client.ts";
export { SIMULATION_KIND, simulationPlan } from "./schemas.ts";

type Target = Awaited<ReturnType<typeof resolveSimulation>>;
async function launch(api: CustomerApi, target: Target, key: string) {
  const { scenarioId, agentModelId } = target;
  const batch = await api.request(
    "executions",
    schema.launch,
    { scenarioIds: [scenarioId], agentModelIds: [agentModelId] },
    key,
  );
  const row = batch.executions[0];
  if (
    batch.skipped.length ||
    batch.executions.length !== 1 ||
    !row ||
    row.scenarioId !== scenarioId ||
    row.agentModelId !== agentModelId
  )
    throw new SimulationError("Agentrail did not launch the selected scenario and model.");
  return row.id;
}

type Run = schema.LaunchRecord & {
  pendingId?: string;
  attempt?: number | null;
  costUsd?: number;
  billed?: number;
};
async function observe(
  api: CustomerApi,
  run: Run,
  id: string,
  alternate: boolean,
): Promise<GateOutcome> {
  const { target } = run;
  for (;;) {
    const row = await api.request(`executions/${id}`, schema.execution);
    if (
      row.id !== id ||
      row.scenarioId !== target.scenarioId ||
      row.workflowId !== target.workflowId
    )
      throw new SimulationError(
        "Agentrail execution did not match the requested workflow and scenario.",
      );
    const cost = Number(row.usage.costUsd);
    if (row.usage.costUsd && Number.isFinite(cost) && cost >= 0) run.costUsd = cost;
    run.attempt = row.currentAttempt;
    if (row.status === "waiting" || row.status === "running") {
      await api.wait();
      continue;
    }
    const attempt = row.currentAttempt;
    if (row.status !== "finished" || !attempt) {
      const outcome: GateOutcome =
        row.status === "couldnt_start" || row.status === "failed"
          ? { result: "error", summary: "The simulation could not run to completion." }
          : { result: "inconclusive", summary: "The simulation ended without a finished attempt." };
      return outcome;
    }
    for (;;) {
      const v: schema.Verdict = await api.request(
        `executions/${id}/result?attempt=${attempt}`,
        schema.verdict,
      );
      if (v.attempt !== attempt)
        throw new SimulationError("Agentrail returned a verdict for another attempt.");
      if (
        (v.state === "judging" || v.state === "not_judged") &&
        (v.judgingStatus === null || v.judgingStatus === "queued" || v.judgingStatus === "judging")
      ) {
        await api.wait();
        continue;
      }
      return summarize(v, alternate);
    }
  }
}

async function report(ctx: GateContext, run: Run, outcome: GateOutcome): Promise<GateOutcome> {
  const { attempt, costUsd } = run;
  const id = run.id ?? run.pendingId;
  // Gate engine sums the two automatic attempts. Keep total spend in the metrics
  // and only bill any increment since the first observation.
  const delta = costUsd === undefined ? undefined : Math.max(0, costUsd - (run.billed ?? 0));
  const result: GateOutcome = {
    ...outcome,
    metrics: {
      ...(attempt && { attempt }),
      ...(costUsd !== undefined && { cost_usd: costUsd }),
      launch_unconfirmed: run.id ? 0 : 1,
    },
    ...(delta !== undefined && { costUsd: delta }),
  };
  if (costUsd !== undefined) run.billed = Math.max(run.billed ?? 0, costUsd);
  if (ctx.signal.aborted) return result;
  const url = id ? executionUrl(id, attempt ?? null) : undefined;
  const detail = [
    id && `Execution ${id}`,
    attempt && `Attempt ${attempt}`,
    costUsd !== undefined && `Cost $${costUsd}`,
  ]
    .filter(Boolean)
    .join("\n");
  if (detail) result.detail = detail;
  try {
    const evidence = await ctx.evidence.put({
      kind: "report",
      mediaType: "application/json",
      label: url ?? "Agentrail launch",
      content: JSON.stringify({
        target: "deployed",
        artifactHash: ctx.change.artifactHash,
        passId: run.passId,
        launchKey: run.key,
        ...run.target,
        executionId: id,
        attempt,
        ...outcome,
        costUsd,
      }),
    });
    return { ...result, evidence: [{ ...evidence, ...(url && { url, label: url }) }] };
  } catch {
    return {
      ...result,
      summary: `${result.summary} Factory could not store the Agentrail report.`,
    };
  }
}

export type AgentrailRecovery = {
  origin?: string;
  executionId?: string;
  /** A hard timeout can hide a launch, or happen before one was even prepared. */
  timedOut: string[];
};

function launchKey(ctx: GateContext, passId: string) {
  return digestOfSync({
    passId,
    artifact: ctx.change.artifactHash,
    gate: ctx.gate.name,
    definition: ctx.gate.definitionDigest,
  }).replace(/^sha256:/, "");
}

/** Instantiate once per Factory pass. An engine retry resumes the same paid execution. */
export function createAgentrailEvaluator(
  access: AgentrailAccess,
  passId: string,
  resume?: ReadonlyMap<string, AgentrailRecovery>,
): CacheAwareEvaluator {
  const runs = new Map<string, Run>();
  return {
    kinds: [schema.SIMULATION_KIND],
    tier: "external",
    cache: "never",
    async evaluate(ctx) {
      const spec = ctx.gate.spec;
      const parsed = schema.simulationPlan(
        "with" in spec ? spec.with : undefined,
        spec.enforcement,
      );
      if (!parsed.ok) return { result: "error", summary: parsed.error };
      if (!access.apiKey?.trim())
        return {
          result: "error",
          summary: "Set AGENTRAIL_API_KEY on the Factory coordinator to run simulations.",
        };
      const recovery = resume?.get(ctx.gate.name);
      const launchPass = recovery?.origin ?? passId;
      const key = launchKey(ctx, launchPass);
      const deadline = AbortSignal.timeout(pollingBudgetMs(ctx.gate.timeoutMs));
      const api = customerApi(access, AbortSignal.any([ctx.signal, deadline]));
      let run = runs.get(key);
      let outcome: GateOutcome;
      try {
        if (!run && access.launchDir) {
          run = await readLaunch(access.launchDir, key);
          for (const prior of recovery?.timedOut ?? []) {
            if (run) break;
            run = await readLaunch(access.launchDir, launchKey(ctx, prior));
          }
        }
        if (recovery?.executionId && !run?.id) {
          if (!run)
            throw new SimulationError(
              "Cannot resume the linked execution without its saved Agentrail request.",
            );
          run.pendingId = recovery.executionId;
        }
        if (!run) {
          const target = await resolveSimulation(api, parsed.plan);
          const intent = { key, passId: launchPass, target, id: null };
          run = access.launchDir ? await saveLaunch(access.launchDir, intent) : intent;
        }
        runs.set(key, run);
        if (!run.id) {
          // Retry a failed ID write from memory without issuing another paid request.
          run.pendingId ??= await launch(api, run.target, run.key);
          if (access.launchDir) {
            const { key, passId, target, pendingId } = run;
            await saveLaunch(access.launchDir, { key, passId, target, id: pendingId });
          }
          run.id = run.pendingId;
          delete run.pendingId;
        }
        const verdict = await observe(api, run, run.id, parsed.plan.allow_alternate_route === true);
        outcome = { ...verdict, summary: `Agentrail · deployed product · ${verdict.summary}` };
      } catch (error) {
        const summary = deadline.aborted
          ? "Agentrail did not finish before the gate deadline."
          : error instanceof SimulationError
            ? error.message
            : "Unable to retrieve the Agentrail simulation. Check connectivity.";
        outcome = { result: deadline.aborted ? "inconclusive" : "error", summary };
      }
      return run ? report(ctx, run, outcome) : outcome;
    },
  };
}

function executionUrl(id: string, attempt: number | null) {
  return `https://app.agentrail.co/executions/${id}${attempt ? `?attempt=${attempt}` : ""}`;
}
