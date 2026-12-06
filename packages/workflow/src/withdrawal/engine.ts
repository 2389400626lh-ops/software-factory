import type { RunStatusChangedPayload, SwitchTarget } from "@agentrail/contracts";
import type { EngineOptions } from "@agentrail/core";
import type { CompiledWorkflow } from "../compile.ts";
import { LeaseLapsed, type RunCommand } from "../decide.ts";
import { LEASE_COMMANDS } from "../domain.ts";
import { TERMINAL } from "../state.ts";
import type { createModelWithdrawal, ModelId } from "./index.ts";

export interface ModelWithdrawalOptions {
  authority: ReturnType<typeof createModelWithdrawal>;
  scopeFor(config: CompiledWorkflow): Extract<SwitchTarget, { kind: "workflow" }>;
  modelsFor(config: CompiledWorkflow): readonly ModelId[];
}

export class WithdrawalRefused extends Error {}

/** Fenced worker commands roll back, including their receipt. Timer and outbox results
 * for permanently fenced runs are consumed so unrelated work can make progress. */
export function withdrawalGuard(
  { authority }: ModelWithdrawalOptions,
  previous?: EngineOptions["allowDecision"],
): NonNullable<EngineOptions["allowDecision"]> {
  return async (tx, command) => {
    if (previous && !(await previous(tx, command))) return false;
    if (!command.stream.startsWith("run:")) return true;
    const id = command.stream.slice(4);
    const body = command.body as unknown as RunCommand;
    if (body.type === "submit") return true;
    if (
      body.type === "lease_granted" ||
      body.type === "agent_outcome" ||
      body.type === "blackboard_append" ||
      LEASE_COMMANDS.has(body.type)
    ) {
      if (!(await authority.allows(tx, id)))
        throw new LeaseLapsed("Model withdrawal fenced this attempt.");
      return true;
    }
    const run = await authority.status(tx, id);
    if (body.type === "model_withdrawal_cancel") {
      if (run?.state !== "pending") throw new WithdrawalRefused("withdrawal_not_pending");
      return true;
    }
    return run?.state === "active" || run?.state === "finished";
  };
}

/** These lifecycle changes commit or roll back together with the command's facts and receipt. */
export function withdrawalRecorder(
  options: ModelWithdrawalOptions,
  configs: ReadonlyMap<string, CompiledWorkflow>,
  next?: EngineOptions["prepareFact"],
): NonNullable<EngineOptions["prepareFact"]> {
  const { authority } = options;
  return async (tx, fact, command, views, now) => {
    if (command.stream.startsWith("run:")) {
      const id = command.stream.slice(4);
      const body = command.body as unknown as RunCommand;
      if (body.type === "submit" && fact.type === "run.created") {
        const config = configs.get(body.configDigest);
        if (!config || body.runId !== id) throw Error("invalid run admission");
        const admitted = await authority.admit(
          tx,
          id,
          options.scopeFor(config),
          options.modelsFor(config),
        );
        if (!admitted.ok) throw new WithdrawalRefused(admitted.error);
      }
      if (
        fact.type === "run.status_changed" &&
        TERMINAL.has((fact.payload as RunStatusChangedPayload).to)
      ) {
        if (body.type === "model_withdrawal_cancel") {
          // cancelRun has already emitted the budget release in this transaction.
          if (!(await authority.acknowledge(tx, id)))
            throw new WithdrawalRefused("withdrawal_not_pending");
        } else await authority.finish(tx, id);
      }
    }
    return next ? next(tx, fact, command, views, now) : fact;
  };
}
