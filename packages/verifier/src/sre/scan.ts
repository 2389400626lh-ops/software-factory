import { createHash } from "node:crypto";
import type { CacheAwareEvaluator, GateContext, VerifierWorkspace } from "@agentrail/gates";
import { GITLEAKS_VERSION } from "../gitleaks.ts";
import { secretScanEvaluator } from "../secret-scan.ts";

export interface HandoffScanner {
  /** Open a fresh scan-only workspace configured for builtin.secret_scan. */
  open(ctx: GateContext): Promise<VerifierWorkspace>;
  /** Store the passing scan against this retained artifact in the scoped catalog, returning
   * the evidence digest read by HandoffAuthority.inspect. */
  record(
    ctx: GateContext,
    proof: { hash: string; result: "pass"; scannerVersion: string },
  ): Promise<string>;
}

export function handoffSecretScanEvaluator(
  schemaDigest: string,
  scanner: HandoffScanner,
): CacheAwareEvaluator {
  const fail = { result: "fail", summary: "Missing passing derivative secret scan" } as const;
  return {
    kinds: ["builtin.sre_handoff_secret_scan"],
    tier: "external",
    cache: "never",
    async evaluate(ctx) {
      try {
        const hash = ctx.change.artifactHash;
        const read = await ctx.artifacts?.read(
          { name: "reproduction", type: "sre/reproduction_v1", schemaDigest, hash },
          ctx.signal,
        );
        if (!read?.length || read.length > 16384) return fail;
        const bytes = Uint8Array.from(read);
        if (hash !== `sha256:${createHash("sha256").update(bytes).digest("hex")}`) return fail;
        const path = "reproduction.json";
        const workspace = await scanner.open(ctx);
        try {
          const outcome = await secretScanEvaluator.evaluate({
            ...ctx,
            workspace,
            gate: {
              ...ctx.gate,
              spec: { kind: "builtin.secret_scan", enforcement: "hard_mandatory" },
            },
            change: {
              ...ctx.change,
              files: [{ path, status: "added", added: 1, removed: 0, binary: false }],
            },
            reader: {
              patch: async () => "",
              readFile: async (rev, file) => (rev === "head" && file === path ? bytes : null),
            },
          });
          if (outcome.result !== "pass") return fail;
        } finally {
          await workspace.dispose();
        }
        ctx.signal.throwIfAborted();
        const evidenceHash = await scanner.record(ctx, {
          hash,
          result: "pass",
          scannerVersion: GITLEAKS_VERSION,
        });
        return /^sha256:[a-f0-9]{64}$/.test(evidenceHash)
          ? { result: "pass", summary: "Derivative passed secret scan" }
          : fail;
      } catch {
        return fail;
      }
    },
  };
}
