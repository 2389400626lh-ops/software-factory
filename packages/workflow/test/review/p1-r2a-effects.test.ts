import { expect, it } from "vitest";
import { SYSTEM } from "../../src/index.ts";
import { requester, setup } from "../fixture.ts";

// FX-01: record the normal start receipt, then lose the worker before it makes the external call.
it.skip("does not deliver the pending draft-PR effect for the first time after a successful cancellation", async () => {
  const t = await setup();
  const id = await t.submit();
  for (let i = 0; i < 20 && (await t.view(id)).current.kind !== "effect"; i++) {
    await t.scheduler.tick();
    while (t.scheduler.inFlight()) await new Promise((r) => setTimeout(r, 1));
  }
  const fx = Object.values((await t.view(id)).effects).find(
    (x) => x.effect === "github.open_pull_request",
  );
  if (!fx) throw Error("missing pending PR");
  const dispatch = await t.engine.core.dispatch(async (job) => {
    const started = await t.engine.handle({
      key: `effect-start:${job.key}`,
      stream: job.stream,
      actor: SYSTEM.effects,
      body: { type: "effect_started", key: fx.key },
    });
    if (!started.ok || !started.ids.length) throw Error("start receipt missing");
    throw Error("fixture stopped after commit");
  }, 1000);
  expect(dispatch.status).toBe("retry");
  expect((await t.view(id)).effects[fx.key]?.status).toBe("started");
  const canceled = await t.act(id, { kind: "cancel" }, requester);
  if (!canceled.ok) {
    expect(canceled.error.code).toBe("not_applicable"); // Refusing cancellation of an in-flight write is also safe.
    return;
  }
  expect((await t.view(id)).status).toBe("canceled");
  expect(t.effectors.calls).toHaveLength(0);
  t.clock.now += 1001;
  await t.drain();
  expect(t.effectors.calls.map((x) => x.effect)).toEqual([]);
});
