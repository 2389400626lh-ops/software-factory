import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admit } from "@agentrail/budgets";
import { advanceGeneration } from "@agentrail/server";
import { openSqlite } from "@agentrail/store";
import { expect, it } from "vitest";
import {
  createModelWithdrawal,
  type FactoryDocument,
  LOCAL_GRANT,
  type ModelWithdrawalOptions,
  memoryBlobStore,
  runIdFor,
  simpleBudgetPolicy,
  withdrawalCatalog,
} from "../../src/index.ts";
import { fakeDataPlane } from "../dispatch-fakes.ts";
import { coordinatorFor, HELLO } from "../dispatch-harness.ts";
import { START, setup } from "../fixture.ts";

const scope = {
  kind: "workflow" as const,
  tenantId: "tenant",
  teamId: "team",
  workflow: "release",
};
const model = { providerId: "test-provider", modelId: "a" };
const other = { ...model, modelId: "b" };
const actor = { ...scope, userId: "operator", roles: ["admin" as const] };
const command = { target: scope, model, reason: "withdraw model", expectedGeneration: 0 };
function workflow(name: string, agent: boolean): FactoryDocument {
  return {
    file: ".factory/workflows/" + name + ".yaml",
    data: {
      apiVersion: "factory/v1beta1",
      kind: "WorkflowTemplate",
      metadata: { name, version: 1 },
      spec: {
        artifacts: { triage: { type: "factory/triage" } },
        stages: agent
          ? [{ id: "work", kind: "agent", agent: "developer", outputs: ["triage"] }]
          : [{ id: "note", kind: "effect", effector: "github.comment", with: { body: "done" } }],
      },
    },
  };
}

it("fences real leases, reports and queued effects across withdrawal, SQLite restart and lift", async () => {
  const dir = await mkdtemp(join(tmpdir(), "withdraw-engine-"));
  const { open } = process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node");
  const reopen = () => openSqlite(open, join(dir, "runs.sqlite"));
  let store = await reopen();
  const blobs = memoryBlobStore();
  const relay = fakeDataPlane({ now: START });
  let partitioned = true;
  const configure = () => {
    const governance: ModelWithdrawalOptions = {
      authority: createModelWithdrawal({
        advanceGeneration,
        resolve: withdrawalCatalog([model, other]),
      }),
      scopeFor: () => scope,
      modelsFor: (config) => [config.pin.name === "healthy" ? other : model],
    };
    return {
      governance,
      harness: setup({
        store,
        blobs,
        docs: [workflow("affected", true), workflow("effect", false), workflow("healthy", false)],
        engine: { modelWithdrawal: governance },
        budget: { ...simpleBudgetPolicy(), admit },
        scheduler: {
          localWorker: false,
          onError: () => {},
          access: {
            dataPlane: {
              ...relay.plane,
              async revokeGrant(id) {
                if (partitioned)
                  return { ok: false, error: { code: "unreachable", message: "relay offline" } };
                return relay.plane.revokeGrant(id);
              },
            },
          },
          revokeWithdrawal: async (id) => {
            if (partitioned && id !== runIdFor("leased")) throw Error("proxy offline");
          },
        },
      }),
    };
  };
  try {
    const first = configure();
    let t = await first.harness;
    let authority = first.governance.authority;
    const active = await t.submit({ workflow: "affected", dedupeKey: "leased" });
    const queued = await t.submit({ workflow: "affected", dedupeKey: "queued" });
    const effect = await t.submit({ workflow: "effect", dedupeKey: "effect" });
    const healthy = await t.submit({ workflow: "healthy", dedupeKey: "healthy" });
    expect(await t.types(effect)).toContain("effect.requested");
    const worker = "local-executor";
    const workers = t.scheduler.workers;
    const grant = { ...LOCAL_GRANT, relay: true };
    workers.admit(worker, grant, { proof: worker, ask: async () => grant });
    expect((await workers.hello(worker, HELLO)).ok).toBe(true);
    const claim = (id: string, key: string) =>
      workers.claimRun(
        id,
        worker,
        { claimId: key, free: 1, waitMs: 0 },
        new AbortController().signal,
      );
    const leased = await claim(active, "first");
    if (!leased.ok || !leased.value)
      throw Error("expected worker assignment: " + JSON.stringify(leased));
    const fence = leased.value.lease.fence;
    const grantId = `dp:${leased.value.lease.leaseId}`;
    expect(relay.live(grantId)).toBe(true);
    expect(await store.transaction((tx) => authority.withdraw(tx, actor, command))).toMatchObject({
      ok: true,
      runIds: [active, queued, effect],
    });
    const request = t.request({ workflow: "affected", dedupeKey: "denied" });
    expect(await t.coordinator.submitWorkItem(request)).toMatchObject({
      ok: false,
      error: { code: "model_withdrawn" },
    });
    expect(await t.events(runIdFor(request.dedupeKey))).toEqual([]);
    expect(await claim(queued, "late")).toMatchObject({ ok: true, value: null });
    expect(await workers.renew(worker, fence)).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
    const factsBeforeReport = await t.types(active);
    expect(
      await workers.report(worker, fence, { outcome: { kind: "canceled", usage: { costUsd: 0 } } }),
    ).toMatchObject({ ok: false, error: { code: "stale_fence" } });
    expect(await t.types(active)).toEqual(factsBeforeReport);
    await t.drain();
    expect(t.effectors.calls.some((call) => call.runId === effect)).toBe(false);
    expect(t.effectors.calls.some((call) => call.runId === healthy)).toBe(true);
    expect(await store.transaction((tx) => authority.status(tx, healthy))).toMatchObject({
      state: "finished",
    });
    expect(await store.transaction(authority.pending)).toEqual([active, queued, effect]);

    await store.close();
    store = await reopen();
    partitioned = false;
    const second = configure();
    t = await second.harness;
    authority = second.governance.authority;
    await t.scheduler.tick();
    expect(relay.grant(grantId)?.revoked).toBe(true);
    expect(await t.scheduler.reconcileWithdrawals()).toEqual([]);
    for (const id of [active, queued, effect]) {
      expect((await t.view(id)).status).toBe("canceled");
      const facts = await t.events(id);
      expect(
        facts.filter((e) => e.type === "run.status_changed" && e.payload.to === "canceled"),
      ).toHaveLength(1);
      expect(facts.filter((e) => e.type === "budget.released")).toHaveLength(1);
    }
    expect(
      await store.transaction((tx) =>
        authority.liftPolicy(tx, actor, { ...command, expectedGeneration: 1 }),
      ),
    ).toMatchObject({ ok: true });
    const fresh = await t.submit({ workflow: "affected", dedupeKey: "fresh" });
    expect(await store.transaction((tx) => authority.allows(tx, fresh))).toBe(true);
    expect(await store.transaction((tx) => authority.allows(tx, active))).toBe(false);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("refuses an in-flight report when withdrawal wins after the lease renewal", async () => {
  const authority = createModelWithdrawal({
    advanceGeneration,
    resolve: withdrawalCatalog([model]),
  });
  const coordinator = await coordinatorFor({
    engine: { modelWithdrawal: { authority, scopeFor: () => scope, modelsFor: () => [model] } },
  });
  const id = await coordinator.submit();
  const worker = coordinator.worker("worker");
  expect((await worker.hello()).ok).toBe(true);
  const assignment = await worker.assigned("claim");
  const before = await coordinator.t.types(id);
  // Freeze runs after report admission and before the final outcome writer transaction.
  coordinator.git.hooks.freezing = async () => {
    expect(
      await coordinator.t.store.transaction((tx) => authority.withdraw(tx, actor, command)),
    ).toMatchObject({ ok: true, runIds: [id] });
  };
  expect(
    await worker.report(assignment.lease.fence, { kind: "canceled", usage: { costUsd: 0 } }),
  ).toMatchObject({ ok: false, error: { code: "stale_fence" } });
  expect(await coordinator.t.types(id)).toEqual(before);
  expect(
    await coordinator.t.engine.core.receipt(`outcome:${assignment.lease.leaseId}`),
  ).toBeUndefined();
});
