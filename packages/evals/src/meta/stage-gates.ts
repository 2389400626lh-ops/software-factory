import { canonical, requestDigest } from "@agentrail/core";
import type { CacheAwareEvaluator, GateContext } from "@agentrail/gates";
import { mineMetaFindings } from "./mine.ts";
import { sealMetaReplay } from "./promotion.ts";

type MiningInputs = Parameters<typeof mineMetaFindings>;
type ReplayInputs = Parameters<typeof sealMetaReplay>;

/** Register for the deterministic mine and evaluate stages. The coordinator
 * publishes the returned hash as the stage's declared output in the same pass. */
export function createMetaStageEvaluator(sources: {
  mining(ctx: GateContext): Promise<MiningInputs>;
  replay(ctx: GateContext): Promise<ReplayInputs>;
}): CacheAwareEvaluator {
  return {
    kinds: ["builtin.ledger_mine", "builtin.replay_eval"],
    tier: "static",
    cache: "never",
    async evaluate(ctx) {
      const fail = {
        result: "fail" as const,
        summary: "No qualifying findings or sealed confirmation",
      };
      try {
        let name: string;
        let report: unknown;
        switch (ctx.gate.spec.kind) {
          case "builtin.ledger_mine": {
            const mined = mineMetaFindings(...(await sources.mining(ctx)));
            if (!mined.findings.length) return fail;
            name = "findings";
            report = mined;
            break;
          }
          case "builtin.replay_eval": {
            const inputs = await sources.replay(ctx);
            if (inputs[0].diff !== ctx.change.artifactHash) return fail;
            const sealed = await sealMetaReplay(...inputs);
            if (!sealed) return fail;
            name = "eval_report";
            report = sealed.report;
            break;
          }
          default:
            return fail;
        }
        if (ctx.signal.aborted) return fail;
        const link = await ctx.evidence.put({
          kind: "report",
          label: name,
          mediaType: "application/json",
          content: canonical(report),
        });
        if (link.hash !== requestDigest(report)) return fail;
        return { result: "pass", summary: `Verified ${name}`, evidence: [link] };
      } catch {
        return fail;
      }
    },
  };
}
