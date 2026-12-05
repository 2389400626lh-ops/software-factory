import type { Actor, Stage, WaitStage } from "@agentrail/contracts";
import type { Json } from "@agentrail/core";
import { describe, expect, it } from "vitest";
import { compileFactory, type FactoryDocument } from "../src/compile.ts";
import { decideRun } from "../src/decide.ts";
import type { WaitCommand } from "../src/wait.ts";
import {
  factoryYaml,
  type Harness,
  loadAgent,
  owner,
  requester,
  runnerYaml,
  START,
  setup,
} from "./fixture.ts";
import { policyView } from "./policy-fixture.ts";

const window: WaitStage = {
  id: "window",
  kind: "wait",
  until: "calendar.in_window",
  calendar: "changes",
  timeout: "2h",
  on_timeout: "expire",
};
const plan: Stage = {
  id: "implement",
  kind: "agent",
  permissions: "workspace_write",
  outputs: ["change"],
};
const apply: Stage = { id: "apply", kind: "effect", effector: "github.comment", input: "change" };
const floor = policyView({ floors: { calendar_protection: { "devops.apply": "changes" } } });
const workflow = "ops.wait";
const system: Actor = { kind: "system", component: "authority" };
const utc = (time: number) => new Date(time).toISOString();
const stage = { id: "window", attempt: 1 };
function doc(stages: Stage[]): FactoryDocument {
  return {
    file: "wait.yaml",
    data: {
      apiVersion: "factory/v1beta1",
      kind: "WorkflowTemplate",
      metadata: { name: workflow, version: 1 },
      spec: {
        artifacts: { change: { type: "git/change" } },
        approvals: { review: { approvers: { static: ["user:reviewer"] }, binds_to: "change" } },
        stages,
      },
    },
  };
}
function compile(stages: Stage[], protectedEffect = false) {
  return compileFactory([factoryYaml(), runnerYaml, doc(stages)], {
    builtins: false,
    loadAgent,
    ...(protectedEffect && {
      teamPolicy: floor,
      effectClass: (name: string) => (name === "github.comment" ? "devops.apply" : undefined),
    }),
  });
}
async function send(
  t: Harness,
  id: string,
  body: WaitCommand,
  actor: Actor = system,
  key = body.type as string,
) {
  return t.engine.handle({ key, stream: "run:" + id, actor, body: body as unknown as Json });
}
async function protectedRun(openAt = START + 60_000, afterWait: Stage[] = []) {
  const compiled = await compile([plan, window, ...afterWait, apply], true);
  if (!compiled.ok) throw Error(JSON.stringify(compiled.error));
  const engine = {
    calendars: {
      read: () => ({ version: "v3", windows: [{ start: utc(openAt), end: utc(openAt + 60_000) }] }),
    },
    teamPolicy: { view: () => floor },
  };
  const factory = compiled.value;
  const t = await setup({ factory, engine });
  const id = await t.submit({ workflow, labels: ["emergency"] });
  await t.drain();
  expect((await t.view(id)).activeWait?.stage).toEqual(stage);
  return { t, id, engine, factory };
}

describe("journal-ordered waits", () => {
  it("restarts immediately after a calendar wake with identical bindings and effect keys", async () => {
    async function run(restart: boolean) {
      const initial = await protectedRun();
      let { t } = initial;
      const { id, engine, factory } = initial;
      expect(
        (await t.events(id)).find((e) => e.type === "wait.calendar_observed")?.payload.evidence,
      ).toMatchObject({ calendarVersion: "v3", inWindow: false });
      t.clock.now += 60_000;
      expect(await t.engine.core.fireTimer()).toBe(true);
      const events = await t.events(id);
      const entry = events.find((e) => e.type === "wait.entered");
      expect(entry?.payload.entrySeq).toBe(events.findIndex((e) => e === entry) + 1);
      const completion = events.find((e) => e.type === "wait.completed");
      expect(completion?.payload).toMatchObject({
        resolution: "calendar",
        evidence: { recordedAt: utc(START + 60_000), inWindow: true },
      });
      expect(events.find((e) => e.type === "timer.fired")).toBeDefined();
      if (restart)
        t = await setup({ factory, engine, store: t.store, blobs: t.blobs, clock: t.clock });
      await t.drain();
      expect(await t.checkLog()).toMatchObject({ matches: true });
      const view = await t.view(id);
      expect(view.status).toBe("succeeded");
      const fx = Object.values(view.effects).find((e) => e.stage.id === "apply");
      expect(fx?.artifactHash).toBeTruthy();
      expect(fx?.calendar?.scope.planHash).toBe(fx?.artifactHash);
      return [completion?.payload.planHash, fx?.artifactHash, fx?.key];
    }
    expect(await run(true)).toEqual(await run(false));
  });
  it("rechecks the window when the effect is dispatched after its wake", async () => {
    const { t, id } = await protectedRun();
    t.clock.now += 60_000;
    await t.engine.core.fireTimer();
    t.clock.now += 60_000;
    await t.drain();
    expect((await t.view(id)).status).toBe("blocked");
    expect((await t.types(id)).includes("effect.started")).toBe(false);
  });
  it("refuses a missing, conditional, bypassable, wrong or fail-open calendar guard", async () => {
    for (const stages of [
      [apply],
      [apply, window],
      [{ ...window, when: "true" }, apply],
      [{ ...window, until: "true" }, apply],
      [{ ...window, calendar: "other" }, apply],
      [{ ...window, on_timeout: "continue" as const }, apply],
    ])
      expect((await compile(stages, true)).ok).toBe(false);
  });
  it("an authenticated independent grant wakes once, spends once and supplies zero votes", async () => {
    const { t, id } = await protectedRun();
    const view = await t.view(id);
    const cmd: WaitCommand = {
      type: "wait_override",
      runId: id,
      stage,
      effect: "github.comment",
      planHash: view.artifacts.change!.hash,
      overrideId: "incident-grant",
      expiresAt: utc(START + 50_000),
      reason: "Restore service",
      incidentRef: "INC-42",
    };
    for (const bad of [
      { ...cmd, effect: "github.other" },
      { ...cmd, planHash: "sha256:" + "0".repeat(64) },
      { ...cmd, runId: "r_other" },
      { ...cmd, stage: { ...stage, attempt: 2 } },
      { ...cmd, expiresAt: utc(START) },
    ])
      expect(await t.engine.preview(id, bad, { kind: "user", id: owner.id })).toHaveProperty(
        "refusal",
      );
    expect(await t.engine.preview(id, cmd, { kind: "user", id: requester.id })).toMatchObject({
      refusal: { code: "separation_of_duties" },
    });
    await send(t, id, cmd, { kind: "user", id: owner.id });
    expect(await send(t, id, cmd, { kind: "user", id: owner.id }, "repeat-grant")).toMatchObject({
      ok: false,
      error: "wait-refused",
    });
    expect(await t.engine.preview(id, cmd, { kind: "user", id: owner.id })).toHaveProperty(
      "refusal",
    );
    await t.engine.core.fireTimer();
    const fx = Object.values((await t.view(id)).effects).find((e) => e.stage.id === "apply")!;
    await t.engine.handle({
      actor: system,
      stream: "run:" + id,
      key: "dispatch-grant",
      body: { type: "effect_started", key: fx.key },
    });
    expect((await t.view(id)).spentOverrides).toEqual(["incident-grant"]);
    const repeat = await t.engine.preview(id, { type: "effect_started", key: fx.key }, system);
    expect("facts" in repeat && repeat.facts.some((f) => f.type === "effect.started")).toBe(false);
    expect(
      "facts" in repeat && repeat.facts.find((f) => f.type === "effect.failed")?.payload,
    ).toMatchObject({ idempotencyKey: fx.key, error: { code: "outcome_unknown" } });
    expect((await t.types(id)).filter((e) => e === "approval.decided")).toEqual([]);
    expect((await t.events(id)).find((e) => e.type === "wait.override_granted")).toMatchObject({
      actor: { kind: "user", id: owner.id },
      payload: { countsTowardQuorum: false },
    });
    expect(await t.checkLog()).toMatchObject({ matches: true });
  });
  it("keeps a real approval open after an override and rejects an expired grant at dispatch", async () => {
    const { t, id } = await protectedRun(START + 60_000, [
      { id: "review", kind: "approval", policy: "review" },
    ]);
    const view = await t.view(id);
    const actor = { kind: "user", id: owner.id } as const;
    const cmd: WaitCommand = {
      type: "wait_override",
      runId: id,
      stage,
      effect: "github.comment",
      planHash: view.artifacts.change!.hash,
      overrideId: "expire-me",
      reason: "Production outage",
      incidentRef: "INC-58",
      expiresAt: utc(START + 10_000),
    };
    expect(
      decideRun(cmd, { ...view, contributors: [owner] }, "run:" + id, actor, START, t.engine.deps),
    ).toMatchObject({ refusal: { code: "separation_of_duties" } });
    await send(t, id, cmd, actor);
    await t.drain();
    const open = Object.values((await t.view(id)).approvals);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ status: "open", decisions: [] });
    t.clock.now += 10_000;
    expect(await t.decide(id, "approve")).toMatchObject({ ok: true });
    await t.drain();
    expect((await t.view(id)).status).toBe("blocked");
    expect(t.effectors.calls.filter((c) => c.stage.id === "apply")).toHaveLength(0);
    expect((await t.view(id)).spentOverrides).toBeUndefined();
  });

  it("isolates the calendar binding from work fields, labels and signal or agent claims", async () => {
    const { t, id } = await protectedRun();
    const view = await t.view(id);
    const signal: WaitCommand = {
      type: "wait_signal",
      stage,
      signalType: "ops.ready",
      deliveryId: "forged",
      correlationKey: view.activeWait!.correlationKey,
      observation: { calendar: { in_window: true }, inWindow: true },
    };
    expect(await send(t, id, signal, { kind: "agent", runId: id, harness: "codex" })).toMatchObject(
      { ok: false },
    );
    await send(t, id, signal, system, "authenticated-delivery");
    await send(t, id, { type: "wait_observe", stage });
    expect(
      (
        await compile([
          { id: "window", kind: "wait", until: "run.in_change_window || true", timeout: "2h" },
        ])
      ).ok,
    ).toBe(false);
    const after = await t.view(id);
    expect(after.activeWait?.observation?.evidence.inWindow).toBe(false);
    expect(after.workItem.labels).toContain("emergency");
    expect((await t.types(id)).includes("wait.completed")).toBe(false);
  });

  it("filters authenticated signals, deduplicates deliveries and clamps a replacement writer's time", async () => {
    const wait: WaitStage = {
      id: "window",
      kind: "wait",
      event: { type: "ops.ready", when: "event.ready == true" },
      timeout: "2h",
    };
    const t = await setup({ docs: [doc([wait])] });
    const id = await t.submit({ workflow });
    const active = (await t.view(id)).activeWait!;
    const cmd: WaitCommand = {
      type: "wait_signal",
      stage,
      signalType: "ops.ready",
      deliveryId: "signal-1",
      correlationKey: active.correlationKey,
      observation: { ready: false },
    };
    expect(await t.engine.preview(id, cmd, { kind: "user", id: owner.id })).toHaveProperty(
      "refusal",
    );
    expect(await t.engine.preview(id, { ...cmd, correlationKey: "old" }, system)).toHaveProperty(
      "refusal",
    );
    t.clock.now += 45_000;
    await send(t, id, cmd);
    expect(await t.engine.preview(id, cmd, system)).toHaveProperty("refusal");
    t.clock.now -= 40_000;
    const next = await setup({
      factory: t.factory,
      store: t.store,
      blobs: t.blobs,
      clock: t.clock,
    });
    await send(
      next,
      id,
      { ...cmd, observation: { ready: true }, deliveryId: "signal-2" },
      system,
      "second",
    );
    expect(
      (await next.events(id))
        .filter((e) => e.type === "wait.signal_received")
        .map((e) => e.payload.recordedAt),
    ).toEqual([utc(START + 45_000), utc(START + 45_000)]);
    expect((await next.view(id)).status).toBe("succeeded");
    expect(await next.checkLog()).toMatchObject({ matches: true });
  });
  it("resolves a late signal by the persisted timeout before its timer arrives", async () => {
    const t = await setup({
      docs: [
        doc([
          {
            id: "window",
            kind: "wait",
            event: { type: "ops.ready" },
            timeout: "1m",
            on_timeout: "expire",
          },
        ]),
      ],
    });
    const id = await t.submit({ workflow });
    t.clock.now += 60_000;
    await send(t, id, {
      type: "wait_signal",
      stage,
      correlationKey: (await t.view(id)).activeWait!.correlationKey,
      deliveryId: "late",
      signalType: "ops.ready",
      observation: {},
    });
    expect((await t.view(id)).status).toBe("expired");
    expect(
      (await t.events(id))
        .filter((e) => e.type === "wait.completed")
        .map((e) => e.payload.resolution),
    ).toEqual(["timeout"]);
  });
  it("checks plain conditions on a journaled timer and honors duration, fail and continue", async () => {
    for (const [selector, expected] of [
      [{ for: "1m" }, "succeeded"],
      [{ until: "true", timeout: "2m" }, "succeeded"],
      [{ until: "false", timeout: "1m" }, "failed"],
      [{ until: "false", timeout: "1m", on_timeout: "continue" }, "succeeded"],
    ] as const) {
      const t = await setup({ docs: [doc([{ id: "window", kind: "wait", ...selector }])] });
      const id = await t.submit({ workflow });
      expect((await t.view(id)).activeWait).toBeDefined();
      await t.drain();
      t.clock.now += 60_000;
      await t.drain();
      expect((await t.view(id)).status).toBe(expected);
    }
  });
});

it("binds the approval and guarded effect to the same calendar wake in the loop", async () => {
  const compiled = await compile(
    [
      {
        id: "cycle",
        total_budget: { max_cost_usd: 10, max_duration: "1h" },
        kind: "loop",
        max_iterations: 1,
        until: "true",
        body: [plan, { kind: "approval", id: "review", policy: "review" }, window, apply],
      },
    ],
    true,
  );
  if (!compiled.ok) throw Error(JSON.stringify(compiled.error));
  const t = await setup({
    factory: compiled.value,
    engine: {
      calendars: {
        read: () => ({
          version: "v1",
          windows: [{ start: utc(START - 1000), end: utc(START + 60000) }],
        }),
      },
      teamPolicy: { view: () => floor },
    },
  });
  const id = await t.submit({ workflow });
  await t.drain();
  const approval = Object.values((await t.view(id)).approvals)[0]!;
  expect(approval.stage.iteration).toBe(1);
  expect((await t.decide(id, "approve")).ok).toBe(true);
  await t.drain();
  const view = await t.view(id);
  const fx = Object.values(view.effects).find((e) => e.stage.id === "cycle.apply");
  expect(fx).toMatchObject({
    status: "succeeded",
    stage: { iteration: 1 },
    calendar: { scope: { stage: { iteration: 1 }, planHash: approval.bindsTo[0]!.hash } },
  });
  expect(view.status).toBe("succeeded");
});
