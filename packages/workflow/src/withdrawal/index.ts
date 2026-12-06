import {
  type SetAutonomySwitchRequest,
  type SwitchTarget,
  validateRef,
} from "@agentrail/contracts";
import type { AutonomyOperator, advanceGeneration, GenerationSwitch } from "@agentrail/server";
import type { StoreTransaction } from "@agentrail/store";
import type { EffectSubmissionFence } from "../contract.ts";
import { type ModelId, modelKey } from "./catalog.ts";

export { type ModelId, withdrawalCatalog } from "./catalog.ts";

type Scope = Extract<SwitchTarget, { kind: "workflow" }>;
type Command = Omit<SetAutonomySwitchRequest, "enabled"> & { model: ModelId };
type Run = {
  scope: Scope;
  models: ModelId[];
  state: "active" | "pending" | "cancelled" | "finished";
  withdrawal?: string;
};
type Tx = StoreTransaction;
const key = (...parts: unknown[]) => JSON.stringify(["model-withdrawal/v1", ...parts]);
const scopeId = (t: SwitchTarget) =>
  t.kind === "global" ? ["global"] : [t.tenantId, t.teamId, t.workflow];
const targets = (s: Scope): SwitchTarget[] => [{ kind: "global" }, s];
const scopeModel = (t: SwitchTarget, m: ModelId) => [scopeId(t), modelKey(m)];
const runKey = (id: string) => key("run", id);
const pending = key("pending");

async function read<T>(tx: Tx, k: string): Promise<T | undefined> {
  const value = await tx.get("authority", k);
  return value === undefined ? undefined : JSON.parse(value);
}
function write(tx: Tx, k: string, value: unknown) {
  return tx.put("authority", k, JSON.stringify(value));
}
async function updateIndex(tx: Tx, k: string, ids: readonly string[], add: boolean) {
  const members = new Set(await read<string[]>(tx, k));
  for (const id of ids) {
    if (add) members.add(id);
    else members.delete(id);
  }
  await write(tx, k, [...members]);
}
function activeKeys(run: Run) {
  return run.models.flatMap((m) =>
    targets(run.scope).map((t) => key("active", ...scopeModel(t, m))),
  );
}
const denied = (error: string) => ({ ok: false as const, error });

/** All tx arguments must belong to the coordinator writer, including the operation being fenced.
 * A run's model list covers the entire pinned plan (also queued stages and future retries). */
export function createModelWithdrawal(ports: {
  advanceGeneration: typeof advanceGeneration;
  resolve: (model: ModelId) => ModelId | undefined;
}) {
  async function current(tx: Tx, target: SwitchTarget, model: ModelId) {
    return (
      (await read<GenerationSwitch>(tx, key("switch", ...scopeModel(target, model)))) ?? {
        generation: 0,
        enabled: false,
      }
    );
  }
  async function change(
    tx: Tx,
    actor: AutonomyOperator | undefined,
    input: Command,
    enabled: boolean,
  ) {
    if (!actor?.userId.trim() || !actor.roles.includes("admin")) return denied("forbidden");
    if (!input || typeof input !== "object" || "enabled" in input) return denied("invalid_command");
    const { model: raw, ...request } = input;
    if (
      !validateRef("domain.schema.json#/$defs/SetAutonomySwitchRequest", { ...request, enabled })
        .ok ||
      !request.reason.trim() ||
      !raw
    )
      return denied("invalid_command");
    const { target, reason, expectedGeneration } = request;
    if (
      target.kind === "global"
        ? actor.factoryOperator !== true
        : target.tenantId !== actor.tenantId || target.teamId !== actor.teamId
    )
      return denied("forbidden");
    const model = ports.resolve(raw);
    if (!model) return denied("unknown_model");
    const old = await current(tx, target, model);
    const next = ports.advanceGeneration(old, expectedGeneration, enabled);
    if (!next || next.enabled === old.enabled) return denied("stale_or_unchanged");
    const parts = scopeModel(target, model);
    const auditId = key("audit", ...parts, next.generation);
    await write(tx, auditId, {
      kind: enabled ? "emergency_withdrawal" : "policy_lift",
      actor: actor.userId,
      recordedAt: new Date().toISOString(),
      reason,
      target,
      model,
      ...next,
    });
    await write(tx, key("switch", ...parts), next);
    const runIds = enabled ? ((await read<string[]>(tx, key("active", ...parts))) ?? []) : [];
    const removals = new Map<string, string[]>();
    for (const id of runIds) {
      const run = await read<Run>(tx, runKey(id));
      if (run?.state !== "active") throw Error("inconsistent active withdrawal index");
      await write(tx, runKey(id), { ...run, state: "pending", withdrawal: auditId });
      for (const k of activeKeys(run)) {
        const members = removals.get(k);
        if (members) members.push(id);
        else removals.set(k, [id]);
      }
    }
    for (const [k, ids] of removals) await updateIndex(tx, k, ids, false);
    if (runIds.length) await updateIndex(tx, pending, runIds, true);
    return { ok: true as const, generation: next.generation, auditId, runIds };
  }
  async function allows(tx: Tx, id: string, requested?: ModelId) {
    const run = await read<Run>(tx, runKey(id));
    if (run?.state !== "active") return false;
    if (!requested) return true;
    const model = ports.resolve(requested);
    return !!model && run.models.some((m) => modelKey(m) === modelKey(model));
  }
  return {
    withdraw: (tx: Tx, who: AutonomyOperator | undefined, cmd: Command) =>
      change(tx, who, cmd, true),
    liftPolicy: (tx: Tx, who: AutonomyOperator | undefined, cmd: Command) =>
      change(tx, who, cmd, false),
    async admit(tx: Tx, id: string, scope: Scope, requested: readonly ModelId[]) {
      if (
        !id.trim() ||
        scope.kind !== "workflow" ||
        !validateRef("domain.schema.json#/$defs/SwitchTarget", scope).ok ||
        (await read(tx, runKey(id)))
      )
        return denied("invalid_admission");
      const models = new Map<string, ModelId>();
      for (const raw of requested) {
        const model = ports.resolve(raw);
        if (!model) return denied("unknown_model");
        for (const target of targets(scope)) {
          if ((await current(tx, target, model)).enabled) return denied("model_withdrawn");
        }
        models.set(modelKey(model), model);
      }
      const run: Run = { scope, models: [...models.values()], state: "active" };
      await write(tx, runKey(id), run);
      for (const k of activeKeys(run)) await updateIndex(tx, k, [id], true);
      return { ok: true as const };
    },
    allows,
    /** Normally finished runs may still publish issue status and deliver revert effects.
     * A withdrawn run, including one already cancelled, has no such authority. */
    async allowsDispatch(tx: Tx, id: string) {
      const state = (await read<Run>(tx, runKey(id)))?.state;
      return state === "active" || state === "finished";
    },
    /** Call inside P4-10b createAutonomySubmissionAuthority.resolve(tx, request). */
    async assertEffect(
      tx: Tx,
      effect: Pick<Parameters<EffectSubmissionFence["submit"]>[0], "runId">,
    ) {
      if (!(await allows(tx, effect.runId))) throw Error("effect fenced by model withdrawal");
    },
    /** Both model-specific switch generations, in stable global/workflow order. Mint and use
     * this binding only in the same writer transaction as accepting the operation. */
    async binding(tx: Tx, id: string, requested: ModelId) {
      const run = await read<Run>(tx, runKey(id));
      const model = ports.resolve(requested);
      if (
        run?.state !== "active" ||
        !model ||
        !run.models.some((m) => modelKey(m) === modelKey(model))
      )
        return;
      const global = await current(tx, { kind: "global" }, model);
      const scoped = await current(tx, run.scope, model);
      if (!global.enabled && !scoped.enabled)
        return {
          runId: id,
          ...model,
          modelGlobalSwitchGen: global.generation,
          modelScopeSwitchGen: scoped.generation,
        };
    },
    async finish(tx: Tx, id: string) {
      const run = await read<Run>(tx, runKey(id));
      if (run?.state !== "active") return false;
      for (const k of activeKeys(run)) await updateIndex(tx, k, [id], false);
      await write(tx, runKey(id), { ...run, state: "finished" });
      return true;
    },
    pending: async (tx: Tx) => (await read<string[]>(tx, pending)) ?? [],
    /** Call after idempotent grant/process cancellation was acknowledged. The supplied
     * callback commits terminal workflow state and budget, unless the enclosing command already does so. */
    async acknowledge(tx: Tx, id: string, settle?: (tx: Tx, id: string) => Promise<void>) {
      const run = await read<Run>(tx, runKey(id));
      if (run?.state !== "pending") return false;
      await settle?.(tx, id);
      await write(tx, runKey(id), { ...run, state: "cancelled" });
      await updateIndex(tx, pending, [id], false);
      return true;
    },
    status: (tx: Tx, id: string) => read<Run>(tx, runKey(id)),
  };
}
export type { ModelWithdrawalOptions } from "./engine.ts";
export { reconcileWithdrawals } from "./reconcile.ts";
