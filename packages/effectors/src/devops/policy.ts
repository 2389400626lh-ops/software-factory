import { createHash } from "node:crypto";
import type { EvidenceLink } from "@agentrail/contracts";
import {
  type SavedPlanArtifact,
  sameTarget,
  type TerraformTarget,
  validTarget,
} from "./artifact.ts";

export const planDigest = (bytes: Uint8Array | string) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
type Pin = { version: string; digest: string };
export type DependencyLocks = {
  providers: Record<string, Pin>;
  modules: Record<string, Pin & { source: string }>;
};
const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const pinned = (constraint: unknown, pin?: Pin) =>
  !!pin &&
  /^sha256:[a-f0-9]{64}$/.test(pin.digest) &&
  /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(pin.version) &&
  typeof constraint === "string" &&
  constraint.replace(/^=\s*/, "") === pin.version;

function pinnedModule(call: Record<string, unknown>, pin: Pin & { source: string }) {
  if (!pin.source || call.source !== pin.source) return false;
  if (pinned(call.version_constraint, pin)) return true;
  const commit = /^git::https:\/\/[^?#]+\?ref=([a-f0-9]{40}|[a-f0-9]{64})$/.exec(pin.source)?.[1];
  return (
    !!commit &&
    commit === pin.version &&
    /^sha256:[a-f0-9]{64}$/.test(pin.digest) &&
    call.version_constraint === undefined
  );
}

/** Inspect the configuration representation (including nested modules and unchanged
 * resources). The verifier resolves lock entries from installed dependency bytes. */
export function inspectPlanFloor(plan: unknown, locks: DependencyLocks): boolean {
  if (
    !record(plan) ||
    typeof plan.format_version !== "string" ||
    !/^1\.\d+$/.test(plan.format_version) ||
    !record(plan.configuration)
  )
    return false;
  if (!record(locks?.providers) || !record(locks.modules)) return false;
  const providers =
    plan.configuration.provider_config === undefined && Object.keys(locks.providers).length === 0
      ? {}
      : plan.configuration.provider_config;
  if (!record(providers)) return false;
  for (const provider of Object.values(providers)) {
    if (
      !record(provider) ||
      typeof provider.full_name !== "string" ||
      !pinned(provider.version_constraint, locks.providers[provider.full_name])
    )
      return false;
  }
  function inspectModule(mod: unknown, path: string[]): boolean {
    if (!record(mod)) return false;
    const resources = mod.resources === undefined ? [] : mod.resources;
    if (!Array.isArray(resources)) return false;
    for (const r of resources) {
      if (
        !record(r) ||
        !["managed", "data"].includes(String(r.mode)) ||
        typeof r.type !== "string" ||
        typeof r.provider_config_key !== "string" ||
        !Object.hasOwn(providers as object, r.provider_config_key) ||
        (r.mode === "data" && r.type === "external") ||
        (r.provisioners !== undefined &&
          !(Array.isArray(r.provisioners) && r.provisioners.length === 0))
      )
        return false;
    }
    const calls = mod.module_calls === undefined ? {} : mod.module_calls;
    if (!record(calls)) return false;
    for (const [name, call] of Object.entries(calls)) {
      const key = [...path, name],
        pin = locks.modules[key.join(".")];
      if (!record(call) || !pin || !pinnedModule(call, pin) || !inspectModule(call.module, key))
        return false;
    }
    return true;
  }
  return inspectModule(plan.configuration.root_module, []);
}

/** Trusted read-only, pinned verifier image. Each invocation gets private files at
 * fixed names, immutable inputs and the team-owned floor at /policy/devops. The
 * lock inventory verifies the actual provider/module contents against both locks. */
export type PlanTools = {
  locks: DependencyLocks;
  monthlyBudgetUsd: number;
  run(
    argv: readonly string[],
    files: Readonly<Record<string, string | Uint8Array>>,
  ): Promise<{ code: number; stdout: string }>;
};
const gateKinds = {
  "builtin.devops_opa": "opa",
  "builtin.devops_checkov": "checkov",
  "builtin.devops_infracost_budget": "infracost_budget",
} as const;
type GateName = (typeof gateKinds)[keyof typeof gateKinds];
const commands: Record<GateName, string[]> = {
  opa: ["conftest", "test", "evidence.json", "--policy", "/policy/devops", "--output", "json"],
  checkov: ["checkov", "--framework", "terraform_plan", "--file", "plan.json", "--output", "json"],
  infracost_budget: ["infracost", "breakdown", "--path", "plan.json", "--format", "json"],
};

function passes(name: GateName, stdout: string, budget: number) {
  const report = JSON.parse(stdout);
  if (name === "opa")
    return (
      Array.isArray(report) &&
      report.some(
        (r) => r.filename === "evidence.json" && r.namespace === "main" && r.successes > 0,
      ) &&
      report.every((r) => !r.failures?.length && !r.exceptions?.length)
    );
  if (name === "checkov")
    return (
      report.check_type === "terraform_plan" &&
      report.summary?.failed === 0 &&
      report.summary.parsing_errors === 0 &&
      Array.isArray(report.results?.failed_checks) &&
      report.results.failed_checks.length === 0
    );
  return (
    report.currency === "USD" &&
    typeof report.totalMonthlyCost === "string" &&
    /^\d+(\.\d+)?$/.test(report.totalMonthlyCost) &&
    Number.isFinite(budget) &&
    budget >= 0 &&
    Number(report.totalMonthlyCost) <= budget
  );
}

async function check(
  bytes: Uint8Array,
  tools: PlanTools,
  selected: GateName[],
  binding?: { binaryHash: string; jsonHash: string },
) {
  const failure = (gate: string) => ({ ok: false as const, gate });
  try {
    const binary = Uint8Array.from(bytes);
    const binaryHash = planDigest(binary);
    if (!binary.length || (binding && binaryHash !== binding.binaryHash))
      return failure("binary_hash_mismatch");
    const show = await tools.run(["terraform", "show", "-json", "saved.tfplan"], {
      "saved.tfplan": binary,
    });
    if (show.code !== 0) return failure("terraform");
    const jsonHash = planDigest(show.stdout);
    if (binding && jsonHash !== binding.jsonHash) return failure("json_hash_mismatch");
    const plan: unknown = JSON.parse(show.stdout);
    if (!inspectPlanFloor(plan, tools.locks)) return failure("opa");
    const files = {
      "plan.json": show.stdout,
      "evidence.json": JSON.stringify({ plan, locks: tools.locks }),
    };
    const gates = [];
    for (const name of selected) {
      const report = await tools.run(commands[name], files);
      if (report.code !== 0 || !passes(name, report.stdout, tools.monthlyBudgetUsd))
        return failure(name);
      gates.push({ name, binaryHash, jsonHash, reportHash: planDigest(report.stdout) });
    }
    return { ok: true as const, binaryHash, jsonHash, gates, plan };
  } catch {
    return failure("verifier");
  }
}

export async function verifySavedPlan(
  bytes: Uint8Array,
  tools: PlanTools,
  binding?: { binaryHash: string; jsonHash: string },
) {
  const result = await check(bytes, tools, Object.values(gateKinds), binding);
  if (!result.ok) return result;
  const { plan: _restrictedPlan, ...verified } = result;
  return verified;
}
export type TerraformPlanningOptions = {
  /** The read-only planning sandbox snapshots base, state, target and dependency
   * locks for this specific Terraform invocation and reads its private output file. */
  capture(argv: readonly string[]): Promise<{ binary: Uint8Array; target: TerraformTarget }>;
  tools: PlanTools;
  /** Site policy classifies IAM for the providers installed on the trusted runner. */
  touchesIam(derivedPlan: unknown): boolean;
};

export async function prepareTerraformPlan(options: TerraformPlanningOptions) {
  try {
    const saved = await options.capture(["terraform", "plan", "-input=false", "-out=saved.tfplan"]);
    if (!validTarget(saved.target)) return { ok: false as const, gate: "plan_target" };
    const binary = Uint8Array.from(saved.binary);
    const verified = await check(binary, options.tools, Object.values(gateKinds));
    if (!verified.ok) return verified;
    const { plan } = verified;
    if (!record(plan)) return { ok: false as const, gate: "terraform" };
    const changes = plan.resource_changes === undefined ? [] : plan.resource_changes;
    if (!Array.isArray(changes) || !changes.every((c) => Array.isArray(c.change?.actions)))
      return { ok: false as const, gate: "plan_changes" };
    const touchesIam = options.touchesIam(plan);
    if (typeof touchesIam !== "boolean") return { ok: false as const, gate: "iam_classification" };
    const artifact: SavedPlanArtifact = {
      account: saved.target.account,
      workspace: saved.target.workspace,
      base: saved.target.base,
      state: saved.target.state,
      provider_lock: saved.target.provider_lock,
      module_lock: saved.target.module_lock,
      binary_hash: verified.binaryHash,
      json_hash: verified.jsonHash,
      resources_deleted: changes.filter((c) => c.change.actions.includes("delete")).length,
      touches_iam: touchesIam,
    };
    const manifestBytes = new TextEncoder().encode(JSON.stringify(artifact));
    return {
      ok: true as const,
      binary,
      artifact,
      manifestBytes,
      planHash: planDigest(manifestBytes),
      gates: verified.gates,
    };
  } catch {
    return { ok: false as const, gate: "planning" };
  }
}

type Context = {
  gate: { spec: { kind: string } };
  signal: AbortSignal;
  evidence: {
    put(input: {
      kind: "report";
      label: string;
      mediaType: string;
      content: string;
    }): Promise<EvidenceLink>;
  };
};
export type SavedPlanGateInput = {
  targets?: { approved: TerraformTarget; current: TerraformTarget };
  binary: Uint8Array;
  binaryHash: string;
  jsonHash: string;
  tools: PlanTools;
};

/** Resolve through the current gate's scoped artifact reader and pinned verifier workspace.
 * The gate receipt contains content digests only. Terraform JSON may contain secrets. */
export function createDevOpsGateEvaluator<C extends Context>(
  resolve: (ctx: C) => Promise<SavedPlanGateInput | undefined>,
) {
  return {
    kinds: [...Object.keys(gateKinds), "builtin.devops_base_unchanged"] as `builtin.${string}`[],
    tier: "execution" as const,
    cache: "never" as const,
    async evaluate(ctx: C) {
      try {
        const name = gateKinds[ctx.gate.spec.kind as keyof typeof gateKinds];
        const input = await resolve(ctx);
        if (!input || ctx.signal.aborted)
          return { result: "error" as const, summary: "Missing saved-plan evidence" };
        if (ctx.gate.spec.kind === "builtin.devops_base_unchanged") {
          if (!input.targets || !sameTarget(input.targets.approved, input.targets.current))
            return { result: "fail" as const, summary: "Saved plan target has drifted" };
          return {
            result: "pass" as const,
            summary: `Target, locks and state match ${input.binaryHash} / ${input.jsonHash}`,
          };
        }
        if (!name) return { result: "error" as const, summary: "Unknown DevOps gate" };
        const result = await check(input.binary, input.tools, [name], input);
        if (!result.ok) return { result: "fail" as const, summary: result.gate };
        const link = await ctx.evidence.put({
          kind: "report",
          label: name,
          mediaType: "application/json",
          content: JSON.stringify(result.gates[0]),
        });
        return {
          result: "pass" as const,
          summary: `${name} passed for ${result.binaryHash}`,
          evidence: [link],
        };
      } catch {
        return { result: "error" as const, summary: "Saved-plan check unavailable" };
      }
    },
  };
}
