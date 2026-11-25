/**
 * Resolves the workflow an intake source names into what one verification runs: its single
 * `gate` stage, that stage's gates as `ResolvedGate[]` and the runner the verifier uses.
 *
 * - The workflow is `name` or `name@version`; without a version the highest one wins (the same
 *   rule as `factory validate`'s `extends:`).
 * - A verify workflow has exactly one stage, of kind `gate`.
 * - A gate name resolves to the workflow's inline `spec.gates.<name>` first, then to
 *   `.factory/gates/<name>.yaml`.
 * - Each gate gets its definition digest and timeout from @agentrail/gates (`resolveGate`).
 * - The runner is the stage's `runner`, else the workflow's `defaults.runner`, else
 *   factory.yaml's `defaults.runner` (validate's order).
 */
import type { GateSpec } from "@agentrail/contracts";
import { digestOf, type ResolvedGate, resolveGate } from "@agentrail/gates";
import type { FactoryConfig, LoadedWorkflow } from "./config.ts";

export type VerifyPlan = {
  workflow: { name: string; version: number; digest: string };
  /** Digest of everything the plan was built from: the workflow, its gates and its runner. */
  configDigest: string;
  stageId: string;
  gates: ResolvedGate[];
  /** The runner name for execution-tier gates that don't name their own. */
  runner?: string;
};

export type ResolveResult = { ok: true; plan: VerifyPlan } | { ok: false; error: string };

const REF = /^([a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?)(?:@([1-9][0-9]*))?$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function findWorkflow(config: FactoryConfig, ref: string): LoadedWorkflow | string {
  const m = REF.exec(ref);
  if (!m) return `workflow reference ${JSON.stringify(ref)} is not name or name@version`;
  const [, name, version] = m;
  const matches = config.workflows
    .filter((w) => w.name === name && (version === undefined || w.version === Number(version)))
    .sort((a, b) => b.version - a.version);
  const found = matches[0];
  if (!found) return `workflow ${ref} is not in .factory/workflows at the base revision`;
  if (!found.complete)
    return `workflow ${found.name}@${found.version} extends a template that isn't available, so its gates can't be resolved`;
  return found;
}

export async function resolveVerifyPlan(
  config: FactoryConfig,
  ref: string,
  options: { defaultTimeoutMs?: number } = {},
): Promise<ResolveResult> {
  const workflow = findWorkflow(config, ref);
  if (typeof workflow === "string") return { ok: false, error: workflow };
  const label = `${workflow.name}@${workflow.version}`;
  const stages = Array.isArray(workflow.spec.stages) ? workflow.spec.stages : [];
  const stage = stages[0];
  if (stages.length !== 1 || !isRecord(stage) || stage.kind !== "gate")
    return {
      ok: false,
      error: `${label} is not a verify workflow: it needs exactly one stage, of kind gate`,
    };
  if (stage.when !== undefined)
    return { ok: false, error: `${label}: a verify stage can't have a \`when\`` };
  const stageId = typeof stage.id === "string" ? stage.id : "verify";
  const names = Array.isArray(stage.gates) ? stage.gates : [];
  const inline = isRecord(workflow.spec.gates) ? workflow.spec.gates : {};

  const gates: ResolvedGate[] = [];
  for (const name of names) {
    if (typeof name !== "string")
      return { ok: false, error: `${label}: a gate name isn't a string` };
    const spec = (isRecord(inline[name]) ? inline[name] : config.gates[name]) as
      | GateSpec
      | undefined;
    if (!spec)
      return {
        ok: false,
        error: `${label}: gate ${name} is neither in the workflow's gates nor in .factory/gates`,
      };
    const resolved = await resolveGate(name, spec, options);
    if (!resolved.ok)
      return { ok: false, error: `${label}: gate ${name}: ${resolved.error.message}` };
    gates.push(resolved.gate);
  }

  const pick = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
  const runner =
    pick(stage.runner) ??
    (isRecord(workflow.spec.defaults) ? pick(workflow.spec.defaults.runner) : undefined) ??
    pick(config.factory.defaults?.runner);
  const runnerNames = new Set(
    [runner, ...gates.map((g) => g.spec.runner)].filter((n): n is string => n !== undefined),
  );
  for (const name of runnerNames)
    if (!config.runners[name])
      return { ok: false, error: `${label}: runner ${name} is not in .factory/runners` };

  const digest = await digestOf(workflow.spec);
  const configDigest = await digestOf({
    workflow: { name: workflow.name, version: workflow.version, digest },
    gates: gates.map((g) => ({ name: g.name, digest: g.definitionDigest })),
    runners: Object.fromEntries([...runnerNames].sort().map((n) => [n, config.runners[n]])),
  });
  return {
    ok: true,
    plan: {
      workflow: { name: workflow.name, version: workflow.version, digest },
      configDigest,
      stageId,
      gates,
      ...(runner === undefined ? {} : { runner }),
    },
  };
}
