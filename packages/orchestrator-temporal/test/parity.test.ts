import { createLocalOrchestrator, runOrchestratorParityScenario } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { createTemporalOrchestrator } from "../src/index.ts";
import { fixture, ids } from "./fixture.ts";

it("preserves every coordinator decision and observation on both backends", async () => {
  async function run(temporal: boolean) {
    const receipts = new Map<string, unknown>();
    let epoch = 1;
    const options = {
      ...fixture(),
      now: () => 1_760_000_000_000,
      currentEpoch: () => epoch,
      readExternalReceipt: async (...scope: string[]) => {
        const key = JSON.stringify(scope);
        return receipts.has(key)
          ? { found: true as const, result: receipts.get(key) }
          : { found: false as const };
      },
    };
    const orchestrator = temporal
      ? createTemporalOrchestrator(options)
      : createLocalOrchestrator(options);
    return runOrchestratorParityScenario(
      {
        orchestrator,
        setEpoch: (n) => {
          epoch = n;
        },
        seedExternalReceipt: (id, act, key, value) => {
          receipts.set(JSON.stringify([id, act, key]), value);
        },
      },
      ids,
    );
  }
  const local = await run(false),
    temporal = await run(true);
  expect(temporal.normalized).toStrictEqual(local.normalized);
  expect(temporal.observations).toStrictEqual(local.observations);
  expect(JSON.stringify(temporal.normalized)).toBe(JSON.stringify(local.normalized));
});
