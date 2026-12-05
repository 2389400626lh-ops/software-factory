import { createHmac } from "node:crypto";
import type { AutonomyAuditSampledPayload, Sha256, WorkItem } from "@agentrail/contracts";
import { canonical, digestOf } from "./canonical.ts";
import type { CompiledWorkflow } from "./compile.ts";

export type AuditAdmission = {
  auditKeyId: string;
  key: Uint8Array;
  /** Trusted lineage and the highest required rate across the run's eligible scopes. */
  resolve(
    item: Omit<WorkItem, "createdAt">,
    workflow: CompiledWorkflow,
  ):
    | {
        tenantId: string;
        teamId: string;
        workItemLineage: string;
        scopeKey: Sha256;
        rate: number;
      }
    | undefined;
};

export type AuditLineages = Record<string, AutonomyAuditSampledPayload>;

function selected(draw: string, rate: number) {
  if (!(rate > 0 && rate <= 1)) throw new RangeError("invalid audit rate");
  const [mantissa, exp] = String(rate).split("e");
  const [whole, fraction = ""] = (mantissa as string).split(".");
  const threshold =
    (BigInt(whole + fraction) << 64n) / 10n ** BigInt(fraction.length - Number(exp ?? 0));
  return BigInt("0x" + draw) < threshold;
}

/** The writer reconciles concurrent admissions against the first durable draw. */
export function retainAuditDraw(
  candidate: AutonomyAuditSampledPayload,
  prior?: AutonomyAuditSampledPayload,
): AutonomyAuditSampledPayload {
  const draw = prior?.draw ?? candidate.draw;
  const rate = Math.max(candidate.rate, prior?.rate ?? 0);
  return {
    ...candidate,
    draw,
    rate,
    keyId: prior?.keyId ?? candidate.keyId,
    samplerVersion: prior?.samplerVersion ?? candidate.samplerVersion,
    sampledForAudit: !!prior?.sampledForAudit || selected(draw, rate),
  };
}

export function admissionSample(
  options: AuditAdmission,
  runId: string,
  item: Omit<WorkItem, "createdAt">,
  workflow: CompiledWorkflow,
  prior: AuditLineages,
) {
  const scope = options.resolve(item, workflow);
  if (!scope) return undefined;
  if (
    !options.key.length ||
    !options.auditKeyId ||
    !scope.tenantId ||
    !scope.teamId ||
    !scope.workItemLineage
  )
    throw new RangeError("missing audit sampler identity");
  const tuple = [1, scope.tenantId, scope.teamId, scope.workItemLineage];
  const lineageId = digestOf(tuple);
  const existing = prior[lineageId];
  const draw =
    existing?.draw ??
    createHmac("sha256", options.key).update(canonical(tuple)).digest("hex").slice(0, 16);
  return retainAuditDraw(
    {
      runId,
      lineageId,
      scopeKey: scope.scopeKey,
      samplerVersion: 1,
      draw,
      keyId: options.auditKeyId,
      rate: Math.max(scope.rate, workflow.definition.spec.autonomy?.audit_sample ?? 0),
      sampledForAudit: false,
    },
    existing,
  );
}
