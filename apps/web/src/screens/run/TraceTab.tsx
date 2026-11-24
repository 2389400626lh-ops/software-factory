/** Trace: where time and money went (affectUI TraceWaterfall), and cost by step (CostWaterfall). */
import { type CostStep, CostWaterfall } from "@/components/ui/cost-waterfall";
import { TraceWaterfall } from "@/components/ui/trace-waterfall";
import type { RunDetail, TraceNode } from "@/model/types";

export function toCostSteps(node: TraceNode): CostStep {
  const step: CostStep = {
    id: node.id,
    name: node.name,
    kind: node.kind === "subagent" ? "agent" : node.kind,
    status: node.status,
  };
  if (node.model) step.model = node.model;
  if (node.detail && !node.model) step.detail = node.detail;
  if (node.tokensIn !== undefined) step.tokensIn = node.tokensIn;
  if (node.tokensOut !== undefined) step.tokensOut = node.tokensOut;
  if (node.cost !== undefined) step.cost = node.cost;
  if (node.end !== undefined) step.duration = node.end - node.start;
  if (node.error) step.error = node.error;
  if (node.children) step.children = node.children.map(toCostSteps);
  return step;
}

export function TraceTab({ run }: { run: RunDetail }) {
  if (!run.trace) return <p className="sf-muted">No trace recorded for this run yet.</p>;
  const steps = run.trace.children?.map(toCostSteps) ?? [];
  return (
    <div className="sf-stack">
      <TraceWaterfall root={run.trace} startedAt={run.startedAt} title="Trace" />
      <CostWaterfall steps={steps} task={run.title} title="Cost by step" maxHeight={420} />
    </div>
  );
}
