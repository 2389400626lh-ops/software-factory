import { approvalPolicies } from "@agentrail/approvals";
import { expect, it } from "vitest";
import {
  type ApprovalPolicies,
  createScheduler,
  type FactoryDocument,
  gitChangeOf,
} from "../../src/index.ts";
import { autoSetupOptions, owner, requester, reviewer, setup } from "../fixture.ts";

function overlay(spec: Record<string, unknown>): FactoryDocument {
  return {
    file: ".factory/workflows/review.yaml",
    data: {
      apiVersion: "factory/v1beta1",
      kind: "WorkflowTemplate",
      metadata: { name: "review.fixture", version: 1 },
      extends: "dev.issue-to-pr@1",
      spec,
    },
  };
}

// APR-01: observe the policy argument on an ordinary permitted web decision. The probe always refuses.
it("passes the pinned review restrictions to the decision policy", async () => {
  const real = approvalPolicies();
  let observed: unknown;
  const probe: ApprovalPolicies = {
    open: real.open,
    decide(state) {
      observed = state.opened;
      return { accepted: false, code: "not_eligible", message: "End of policy probe" };
    },
  };
  const t = await setup({
    docs: [
      overlay({
        stages: [{ id: "review", policy: "ordered" }],
        approvals: {
          ordered: {
            binds_to: "change",
            channels: ["web"],
            decisions: ["approve"],
            order: "sequential",
            quorum: [{ name: "lead", approvers: { static: ["user:owner"] }, count: 1 }],
          },
        },
      }),
    ],
    approvals: probe,
  });
  const id = await t.submit({ workflow: "review.fixture" });
  await t.drain();
  await t.decide(id, "approve", owner);
  expect(observed).toMatchObject({
    channels: ["web"],
    decisions: ["approve"],
    order: "sequential",
  });
});

// FLOW-01: the fixture forge enforces GitHub's rule that the PR must be ready before merge.
it("takes a draft PR through the ready transition before merging", async () => {
  const t = await setup();
  let draft = true;
  for (const fx of t.effectors) {
    const apply = fx.apply;
    fx.apply = async (request, signal) => {
      if (fx.name === "github.mark_ready") draft = false;
      if (fx.name === "github.merge_pull_request" && draft)
        return {
          ok: false,
          retryable: false,
          error: { code: "not_mergeable", message: "PR is a draft" },
        };
      return apply(request, signal);
    };
  }
  const id = await t.submit();
  await t.drain();
  expect((await t.decide(id, "approve")).ok).toBe(true);
  await t.drain();
  expect((await t.view(id)).status).toBe("succeeded");
});

// RISK-01: a transient failure to read the change is different from measuring an empty diff.
it("does not open low-risk review for a submitted change with unknown size and paths", async () => {
  const t = await setup();
  t.engine.options.describeChange = async () => undefined;
  const id = await t.submit();
  await t.drain();
  const v = await t.view(id);
  expect(v.artifacts.change).toBeDefined();
  expect(Object.values(v.approvals).map((a) => a.policy)).not.toContain("review");
});

// LEASE-01: the replacement holds the real store lease before the first worker finishes preparing.
it("rechecks ownership after a slow repository lookup before invoking the executor", async () => {
  const t = await setup();
  const id = await t.submit();
  const stream = `run:${id}`;
  let starts = 0;
  let replaced = false;
  const worker = createScheduler({
    engine: t.engine,
    gates: t.gates,
    effectors: t.effectors,
    workerId: "first",
    leaseTtlMs: 1000,
    async resolveRepo() {
      t.clock.now += 1001;
      replaced = (await t.engine.core.leases.claim(stream, "replacement", 60_000)).ok;
      return {
        ok: true,
        value: {
          cloneUrl: "https://example.invalid/repo.git",
          baseRef: "main",
          baseSha: "a".repeat(40),
        },
      };
    },
    executor: {
      async run() {
        starts++;
        return { kind: "canceled", usage: { costUsd: 0 } };
      },
    },
  });
  await worker.drain();
  expect(replaced).toBe(true);
  expect(starts).toBe(0);
});

// RERUN-01: the runner contract uses an empty array for a deliberate fresh run of every gate.
it("bypasses the cache for every gate when a person requests a full rerun", async () => {
  const t = await setup({ gates: ["error", "satisfied"] });
  const id = await t.submit();
  await t.drain();
  expect((await t.act(id, { kind: "rerun_gate" }, requester)).ok).toBe(true);
  await t.drain();
  expect(t.gates.requests).toHaveLength(2);
  expect(t.gates.requests[1]?.rerun).toEqual([]);
});

// REC-01: commit all gate facts, including completion, then restart before the worker reports back.
it("settles a durably completed gate pass across a coordinator restart", async () => {
  const t = await setup();
  const id = await t.submit();
  for (let i = 0; i < 20 && (await t.view(id)).current.kind !== "gates"; i++) {
    await t.scheduler.tick();
    while (t.scheduler.inFlight()) await new Promise((r) => setTimeout(r, 1));
  }
  const v = await t.view(id);
  const cur = v.current;
  const change = gitChangeOf(v);
  if (cur.kind !== "gates" || !change) throw Error("fixture did not reach verification");
  const gates = t.factory
    .get("dev.issue-to-pr")
    ?.definition.spec.stages.find((s) => s.id === cur.stage.id);
  if (gates?.kind !== "agent") throw Error("no agent gate plan");
  await t.gates.run(
    {
      runId: id,
      stage: cur.stage,
      passId: cur.passId,
      change,
      gates: gates.gates ?? [],
      workItem: v.workItem,
    },
    new AbortController().signal,
  );
  expect((await t.view(id)).passes[cur.passId]?.outcome).toBe("satisfied");
  const restarted = await setup({ store: t.store, blobs: t.blobs, gates: ["broken"] });
  await restarted.drain();
  expect((await restarted.view(id)).status).toBe("awaiting_approval");
});

// APR-02: an in-scope auto approval depends on the classified work, scope and mode reaching open().
it("uses the configured autonomy scope and classified work when opening a review", async () => {
  const t = await setup({
    docs: [overlay({ autonomy: { mode: "auto", scope: { tiers: ["low"] } } })],
    approvals: approvalPolicies(),
    ...autoSetupOptions(),
  });
  const id = await t.submit({ workflow: "review.fixture" });
  await t.drain();
  expect(await t.types(id)).toContain("approval.auto_approved");
});

// APR-03: the escalation recipient differs from the original reviewer.
it("escalates an unanswered approval to the policy's named backup", async () => {
  const t = await setup({
    docs: [
      overlay({
        approvals: {
          review: {
            timeout: {
              escalate_after: "1h",
              escalate_to: { static: [`user:${reviewer.id}`] },
              expire_after: "2d",
            },
          },
        },
      }),
    ],
    approvals: approvalPolicies(),
  });
  const id = await t.submit({ workflow: "review.fixture" });
  await t.drain();
  t.clock.now += 3_600_000;
  await t.drain();
  const event = (await t.events(id)).find((e) => e.type === "approval.escalated");
  expect(event?.payload.to).toEqual([reviewer]);
});
