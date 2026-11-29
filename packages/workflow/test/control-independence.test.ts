import { expect, it } from "vitest";
import { decideRun, foldRun, type RunView, runStream, SYSTEM } from "../src/index.ts";
import { reviewer, setup } from "./fixture.ts";

it("checks replayed contributors independently of an approval provider's proposed quorum and auto decision", async () => {
  const t = await setup();
  const run = await t.submit();
  await t.drain();
  const log = await t.events(run);
  const n = log.findIndex((e) => e.type === "approval.requested");
  if (n < 0) throw Error("No approval opened.");
  const view = log.slice(0, n).reduce<RunView | null>(foldRun, null);
  if (view?.current.kind !== "approval") throw Error("No approval stage.");
  const stage = view.current.stage;
  const independent = { id: "independent", kind: "user" } as const;
  view.contributors = [reviewer];
  const result = decideRun(
    { type: "open_approval", stage, resolver: {} },
    view,
    runStream(run),
    SYSTEM.scheduler,
    t.clock.now,
    {
      ...t.engine.deps,
      approvals: {
        ...t.engine.deps.approvals,
        open: () => ({
          ok: true,
          value: {
            autoApprove: true,
            quorum: [{ group: "review", required: 1, eligible: [reviewer, independent] }],
            timers: [],
            excluded: [],
          },
        }),
      },
    },
  );
  if (!("facts" in result)) throw Error("Unexpected refusal.");
  expect(result.facts.some((f) => f.type === "approval.auto_approved")).toBe(false);
  expect(result.facts.find((f) => f.type === "approval.requested")?.payload).toMatchObject({
    excluded: [reviewer],
    quorum: [{ eligible: [independent] }],
  });
});
it("reopens a satisfied approval in the apply transaction if its counted voter later contributed", async () => {
  const t = await setup();
  const run = await t.submit();
  await t.drain();
  expect((await t.decide(run, "approve")).ok).toBe(true);
  await t.drain();
  const log = await t.events(run);
  const n = log.findIndex((e) => e.type === "effect.requested" && e.payload.approvalId);
  const view = log.slice(0, n + 1).reduce<RunView | null>(foldRun, null);
  const fx = view && Object.values(view.effects).find((f) => f.approvalId);
  if (!view || !fx?.approvalId) throw Error("No approved effector.");
  view.contributors = [reviewer];
  const result = decideRun(
    { type: "effect_started", key: fx.key },
    view,
    runStream(run),
    { kind: "effector", name: fx.effect, approvalId: fx.approvalId },
    t.clock.now,
    t.engine.deps,
  );
  if (!("facts" in result)) throw Error("No apply decision.");
  expect(result.facts.map((f) => f.type)).toContain("approval.independence_lost");
  expect(result.facts.map((f) => f.type)).not.toContain("effect.started");
  expect(result.facts.find((f) => f.type === "stage.started")?.payload).toMatchObject({
    kind: "approval",
  });
});
