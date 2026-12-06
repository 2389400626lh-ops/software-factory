import type { CacheAwareEvaluator, GateContext } from "@agentrail/gates";
import {
  pmIssueSetSchemaDigest,
  pmSpecSchemaDigest,
  validatePmIssueSet,
  validatePmSpec,
} from "./artifacts.ts";

export {
  type PmIssue,
  type PmIssueSet,
  type PmIssueSetEvidence,
  type PmSpec,
  pmIssueSetSchemaDigest,
  pmSpecSchemaDigest,
  validatePmIssueSet,
  validatePmSpec,
} from "./artifacts.ts";

function readSpec(ctx: GateContext, hash: string) {
  return ctx.artifacts?.read(
    { name: "spec", type: "pm/spec_v1", schemaDigest: pmSpecSchemaDigest, hash },
    ctx.signal,
  );
}

/** Resolve the current spec slot of the same run and evaluation pass from trusted state. */
export function createPmGateEvaluators(
  currentSpecHash: (ctx: GateContext) => string | undefined | Promise<string | undefined>,
): CacheAwareEvaluator[] {
  const unavailable = { result: "fail", summary: "Bound PM artifacts could not be read" } as const;
  return [
    {
      kinds: ["builtin.pm_spec"],
      tier: "external",
      cache: "never",
      async evaluate(ctx) {
        try {
          const hash = ctx.change.artifactHash;
          const bytes = await readSpec(ctx, hash);
          ctx.signal.throwIfAborted();
          const checked = validatePmSpec(bytes ?? null, hash);
          return checked.ok
            ? { result: "pass", summary: "Spec has resolved EARS requirements" }
            : { result: "fail", summary: checked.reason };
        } catch {
          return unavailable;
        }
      },
    },
    {
      kinds: ["builtin.pm_issue_set"],
      tier: "external",
      cache: "never",
      async evaluate(ctx) {
        try {
          const specHash = await currentSpecHash(ctx);
          if (!specHash) return unavailable;
          const issueSetHash = ctx.change.artifactHash;
          const [specBytes, issueSetBytes] = await Promise.all([
            readSpec(ctx, specHash),
            ctx.artifacts?.read(
              {
                name: "issue_set",
                type: "pm/issue_set_v1",
                schemaDigest: pmIssueSetSchemaDigest,
                hash: issueSetHash,
              },
              ctx.signal,
            ),
          ]);
          ctx.signal.throwIfAborted();
          const checked = validatePmIssueSet({
            specHash,
            issueSetHash,
            specBytes: specBytes ?? null,
            issueSetBytes: issueSetBytes ?? null,
          });
          return checked.ok
            ? { result: "pass", summary: "All requirements trace to an acyclic issue set" }
            : { result: "fail", summary: checked.reason };
        } catch {
          return unavailable;
        }
      },
    },
  ];
}
