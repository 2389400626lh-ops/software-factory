import { agentLoader, defaultHarnessModel } from "@agentrail/agent-stage";
import { approvalPolicies } from "@agentrail/approvals";
import {
  assumptionForStageKind,
  budgetPolicy,
  lookupPrice,
  type PriceTable,
  priceTokens,
} from "@agentrail/budgets";
import type {
  AgentStageBody,
  BenchmarkSuite,
  BenchmarkVariant,
  GateResultRecordedPayload,
  RunDetailResponse,
  Stage,
  StageInstance,
} from "@agentrail/contracts";
import type { BenchmarkExecutor } from "@agentrail/evals";
import {
  type CompiledWorkflow,
  compileFactory,
  type Result,
  readFactoryDir,
  simulate,
  type TeamPolicyView,
} from "@agentrail/workflow";

function configureAgent<T extends AgentStageBody>(stage: T, variant: BenchmarkVariant): T {
  const result = { ...stage };
  if (variant.model !== undefined) {
    delete result.router;
    result.model = variant.model;
  }
  if (variant.router !== undefined) {
    delete result.model;
    result.router = variant.router;
  }
  if (variant.agent !== undefined) result.agent = variant.agent;
  if (variant.harness !== undefined) result.harness = variant.harness;
  if (variant.profile !== undefined) result.profile = variant.profile;
  if (variant.runner !== undefined) result.runner = variant.runner;
  return result;
}

function configureStage(stage: Stage, variant: BenchmarkVariant): Stage {
  switch (stage.kind) {
    case "agent":
      return configureAgent(stage, variant);
    case "fanout":
      return { ...stage, stage: configureAgent(stage.stage, variant) };
    case "loop":
      return { ...stage, body: stage.body.map((child) => configureStage(child, variant)) };
    case "gate":
    case "verify_live":
      return variant.runner === undefined ? stage : { ...stage, runner: variant.runner };
    default:
      return stage;
  }
}

const stageKey = (stage: StageInstance) =>
  JSON.stringify([stage.id, stage.attempt, stage.branch, stage.iteration]);

function recordedGates(events: RunDetailResponse["events"]) {
  type Pass = Map<string, GateResultRecordedPayload>;
  const byStage = new Map<string, Pass[]>();
  const byPass = new Map<string, Pass>();
  for (const event of events) {
    if (event.type === "gate.pass_started") {
      const key = stageKey(event.payload.stage);
      const passes = byStage.get(key) ?? [];
      const pass: Pass = new Map();
      passes.push(pass);
      byStage.set(key, passes);
      byPass.set(event.payload.passId, pass);
    } else if (event.type === "gate.result_recorded") {
      byPass.get(event.payload.passId)?.set(event.payload.gate, event.payload);
    }
  }
  return byStage;
}

const invalid = (message: string) => ({
  ok: false as const,
  error: { code: "benchmark_input", message },
});

/** Pin the variant configurations and recorded source data once per suite execution. */
export async function prepareBenchmarkExecutor(input: {
  factoryRoot?: string;
  suite: BenchmarkSuite;
  loadRun: (id: string) => Promise<RunDetailResponse | undefined>;
  prices?: PriceTable;
  teamPolicy?: TeamPolicyView;
}): Promise<Result<BenchmarkExecutor>> {
  const { factoryRoot, suite, loadRun, prices = {}, teamPolicy } = input;
  if (!factoryRoot) return invalid("workflow simulation requires a .factory directory");
  let docs: ReturnType<typeof readFactoryDir>;
  try {
    docs = readFactoryDir(factoryRoot);
  } catch {
    return invalid("cannot read the .factory directory for benchmark simulation");
  }
  if (!docs.ok) return invalid(`${docs.error[0]?.file}: ${docs.error[0]?.message}`);
  const loadAgent = agentLoader(factoryRoot);
  const [name, version] = suite.spec.workflow.split("@");
  if (!name) return invalid("the suite has no workflow name");
  const base = await compileFactory(docs.value, { loadAgent });
  const describe = (problem: { file: string; path: string; message: string } | undefined) =>
    problem ? `${problem.file}${problem.path}: ${problem.message}` : "unknown compile error";
  if (!base.ok) return invalid(describe(base.error[0]));
  const selected = base.value.get(name, version === undefined ? undefined : Number(version));
  if (!selected) return invalid(`benchmark workflow not found: ${suite.spec.workflow}`);

  const variants = new Map<BenchmarkVariant, CompiledWorkflow>();
  for (const variant of suite.spec.variants) {
    const compiled = await compileFactory(docs.value, {
      loadAgent,
      ...(teamPolicy ? { teamPolicy, harnessModel: defaultHarnessModel } : {}),
      configureWorkflow: (workflow) =>
        workflow.metadata.name === name && workflow.metadata.version === selected.pin.version
          ? {
              ...workflow,
              spec: {
                ...workflow.spec,
                stages: workflow.spec.stages.map((stage) => configureStage(stage, variant)),
              },
            }
          : workflow,
    });
    if (!compiled.ok) return invalid(`variant ${variant.id}: ${describe(compiled.error[0])}`);
    const workflow = compiled.value.get(name, selected.pin.version);
    if (!workflow) return invalid(`benchmark workflow not found: ${suite.spec.workflow}`);
    variants.set(variant, workflow);
  }

  const sources = new Map<string, RunDetailResponse>();
  for (const benchCase of suite.spec.cases ?? []) {
    const id = benchCase.source_run_id;
    if (!id || sources.has(id)) continue;
    const source = await loadRun(id);
    if (!source?.workItem) {
      return invalid(`source run ${id} has no available work item for case ${benchCase.id}`);
    }
    sources.set(id, source);
  }

  const execute: BenchmarkExecutor = async ({ variant, benchCase }) => {
    const workflow = variants.get(variant);
    if (!workflow) throw new Error(`Benchmark variant ${variant.id} was not prepared`);
    const source = benchCase.source_run_id ? sources.get(benchCase.source_run_id) : undefined;
    const workItem = source?.workItem;
    const body = workItem?.body ?? benchCase.success_criteria;
    const repo = benchCase.repo ?? workItem?.repo;
    const risk = benchCase.risk_tier ?? workItem?.riskTier;
    const gates = recordedGates(source?.events ?? []);
    const recordedBase = source?.events.find(
      (event) => event.type === "gate.result_recorded" && event.payload.baseSha,
    );
    const baseSha =
      benchCase.base_sha ??
      (recordedBase?.type === "gate.result_recorded" ? recordedBase.payload.baseSha : undefined);
    const assumedGates = new Set<string>();
    const replayedGates = new Set<string>();
    let inputTokens = 0;
    let outputTokens = 0;
    let unpricedAttempts = 0;
    let costUsd = 0;
    const assumption = assumptionForStageKind("agent");
    const started = performance.now();
    const result = await simulate(
      workflow,
      {
        title: workItem?.title ?? benchCase.title,
        ...(body === undefined ? {} : { body }),
        ...(repo === undefined ? {} : { repo }),
        ...(baseSha === undefined ? {} : { baseSha }),
        ...(workItem ? { requester: workItem.requester, source: workItem.source } : {}),
        ...(workItem?.labels ? { labels: workItem.labels } : {}),
        ...(workItem?.params ? { params: workItem.params } : {}),
      },
      {
        policies: approvalPolicies(),
        budget: budgetPolicy(),
        ...(teamPolicy ? { teamPolicy } : {}),
        triage: {
          ...(risk ? { risk } : {}),
          ...(workItem?.class ? { class: workItem.class } : {}),
        },
        estimateUsage: (request) => {
          const model = request.model ?? defaultHarnessModel(request.harness);
          const { price } = lookupPrice(prices, model);
          if (!price) unpricedAttempts++;
          const cost = priceTokens(assumption, price);
          costUsd += cost;
          inputTokens += assumption.inputTokens;
          outputTokens += assumption.outputTokens;
          return {
            costUsd: cost,
            inputTokens: assumption.inputTokens,
            outputTokens: assumption.outputTokens,
            activeMs: assumption.minutes * 60_000,
          };
        },
        replayGate: (stage, pass, gate, digest) => {
          const observed = gates.get(stageKey(stage))?.[pass]?.get(gate);
          if (
            observed?.definitionDigest === digest &&
            (!observed.baseSha || observed.baseSha === baseSha) &&
            (!workItem?.repo || workItem.repo === repo)
          ) {
            replayedGates.add(`${stageKey(stage)}:${gate}`);
            return observed;
          }
          assumedGates.add(gate);
          return undefined;
        },
      },
    );
    const latencyMs = performance.now() - started;
    if (!result.replayMatches)
      throw new Error("Benchmark simulation failed its event replay check");
    const gateResults = new Map<string, "pass" | "fail">();
    for (const event of result.events) {
      if (event.type !== "gate.result_recorded") continue;
      const { gate, result, stage } = event.payload;
      if (!replayedGates.has(`${stageKey(stage)}:${gate}`)) assumedGates.add(gate);
      if (result === "pass" || result === "fail") gateResults.set(gate, result);
      else gateResults.delete(gate);
    }
    return {
      gateResults: Object.fromEntries(gateResults),
      costUsd,
      latencyMs,
      simulation: {
        configDigest: workflow.configDigest,
        status: result.status,
        ...(result.reason === undefined ? {} : { reason: result.reason }),
        path: result.path,
        inputTokens,
        outputTokens,
        unpricedAttempts,
        assumedGates: [...assumedGates].sort(),
      },
    };
  };
  return { ok: true, value: execute };
}
