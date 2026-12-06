import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advanceGeneration } from "@agentrail/server";
import { openSqlite } from "@agentrail/store";
import {
  createModelWithdrawal,
  fileOutbox,
  memoryBlobStore,
  SYSTEM,
  simpleApprovalPolicies,
  simpleBudgetPolicy,
  withdrawalCatalog,
  workflowEngine,
} from "@agentrail/workflow";
import { expect, it } from "vitest";
import { conformance } from "./check-fixture.ts";

conformance(
  "native-macos",
  "checks macOS placement, archive boundaries, environment and host qualification",
);
conformance(
  "native-windows",
  "checks Windows placement, archive boundaries, environment and host qualification",
);
conformance(
  "model-withdrawal",
  "aborts streaming, rejects stale reports, settles once and admits fresh work after lift",
);

it("rejects a buffered worker outcome on reconnect with its unexpired lease", async () => {
  const dir = await mkdtemp(join(tmpdir(), "withdraw-reconnect-"));
  const { open } = process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node");
  const reopen = () => openSqlite(open, join(dir, "coordinator.sqlite"));
  const scope = {
    kind: "workflow" as const,
    tenantId: "tenant",
    teamId: "team",
    workflow: "release",
  };
  const model = { providerId: "test-provider", modelId: "candidate" };
  const withdrawn = { target: scope, model, expectedGeneration: 0, reason: "fixture recall" };
  const actor = { ...scope, userId: "operator", roles: ["admin" as const] };
  const owner = { kind: "user" as const, id: "owner" },
    agent = { kind: "bot" as const, id: "runner" };
  const run = "r_buffered",
    stream = "run:" + run;
  let db = await reopen();
  function connect() {
    const authority = createModelWithdrawal({
      advanceGeneration,
      resolve: withdrawalCatalog([model]),
    });
    const engine = workflowEngine({
      node: "local",
      store: db,
      clock: () => 100,
      blobs: memoryBlobStore(),
      approvals: simpleApprovalPolicies(),
      budget: simpleBudgetPolicy(),
      identity: { owner, agent, overrideActors: [] },
      effectors: [],
      modelWithdrawal: { authority, scopeFor: () => scope, modelsFor: () => [model] },
    });
    return { engine, authority };
  }
  try {
    const first = connect();
    expect(await db.transaction((tx) => first.authority.admit(tx, run, scope, [model]))).toEqual({
      ok: true,
    });
    const claim = await first.engine.core.leases.claim(stream, "worker", 60000);
    if (!claim.ok) throw Error("fixture lease refused");
    const { generation, epoch } = claim.lease;
    const queue = join(dir, "worker-outbox");
    await fileOutbox(queue).put({
      leaseId: `r_buffered:build:1:g${generation}e${epoch}`,
      fence: claim.lease,
      lost: false,
      report: { outcome: { kind: "canceled", usage: { costUsd: 0 } } },
    });
    expect(
      await db.transaction((tx) => first.authority.withdraw(tx, actor, withdrawn)),
    ).toMatchObject({ ok: true, runIds: [run] });
    await db.close();
    db = await reopen();
    const recovered = connect();
    const pending = await fileOutbox(queue).list();
    expect(pending).toHaveLength(1);
    const entry = pending[0]!;
    // No lease expiry or epoch bump can explain this refusal. Only withdrawal changed.
    expect((await recovered.engine.core.leases.confirm(entry.fence)).ok).toBe(true);
    const key = "outcome:" + entry.leaseId;
    if (entry.report.outcome.kind !== "canceled") throw Error("unexpected buffered outcome");
    const result = await recovered.engine.handle(
      {
        key,
        stream,
        actor: SYSTEM.scheduler,
        body: {
          type: "agent_outcome",
          stage: { id: "build", attempt: 1 },
          leaseId: entry.leaseId,
          outcome: entry.report.outcome,
        },
      },
      entry.fence,
    );
    expect(result).toEqual({ ok: false, error: "stale-fence" });
    expect(await recovered.engine.core.receipt(key)).toBeUndefined();
    expect(await recovered.engine.core.history()).toEqual([]);
  } finally {
    await db.close();
    await rm(dir, { force: true, recursive: true });
  }
});
