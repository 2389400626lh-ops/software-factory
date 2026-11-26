/**
 * A person retrying an effect whose outcome is unknown, through the action endpoint and a real
 * coordinator (P2-R1a H4): `retry` with `effect` is accepted at the HTTP boundary, and a plain
 * `retry` of a run blocked as `outcome_unknown` re-requests the stored effect under its own key.
 * Neither starts the stage again under a new attempt (and a new provider marker).
 */
import { API_ROUTES, type Principal } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { type Effector, scriptedEffectors } from "../../workflow/src/index.ts";
import { owner, setup } from "../../workflow/test/fixture.ts";
import { coreSource, createApp } from "../src/index.ts";

const PORT = 7348;
const ORIGIN = `http://127.0.0.1:${PORT}`;

/** A coordinator whose pull request lookups fail three times: its run blocks as outcome_unknown. */
async function blocked() {
  const scripted = scriptedEffectors({
    "github.open_pull_request": ["retryable", "retryable", "retryable"],
  });
  // Opening a pull request is a lookup effect, as `factory up`'s is.
  const effectors = scripted.map((e) =>
    e.name === "github.open_pull_request" ? ({ ...e, guarantee: "lookup" } as Effector) : e,
  );
  // Lookup retries are held two minutes on core's monotonic clock (P2-F16): move it with the wall.
  const mono = { now: 0 };
  const t = await setup({ effectors, core: { monotonic: () => mono.now } });
  const advance = async (ms: number) => {
    t.clock.now += ms;
    mono.now += ms;
    await t.drain();
  };
  const runId = await t.submit();
  await t.drain();
  for (const ms of [30_000, 90_000, 60_000, 60_000]) await advance(ms);
  const key = `${runId}:open_pr:1:github.open_pull_request`;
  expect((await t.view(runId)).current).toMatchObject({
    kind: "blocked",
    reason: "outcome_unknown",
    effect: key,
  });
  const source = await coreSource(t.store, { owner: owner as Principal });
  await source.sync();
  const api = createApp({
    source,
    version: "0.0.0-test",
    me: owner as Principal,
    port: () => PORT,
    coordinator: t.coordinator,
  });
  const act = (body: unknown) =>
    api.fetch(
      new Request(`${ORIGIN}${API_ROUTES.runActions.replace(":id", runId)}`, {
        method: "POST",
        headers: {
          host: `127.0.0.1:${PORT}`,
          origin: ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
    );
  return { t, runId, key, act, scripted, advance };
}

describe("retrying an effect whose outcome is unknown, through the action endpoint", () => {
  it("accepts retry with effect, and re-requests that effect under its own key", async () => {
    const { t, runId, key, act, advance } = await blocked();
    const res = await act({ kind: "retry", effect: key });
    expect(res.status).toBe(202);
    await advance(120_000);
    const v = await t.view(runId);
    expect(v.effects[key]?.status).toBe("succeeded");
    expect(v.attempts.open_pr).toBe(1);
    expect(v.current).toMatchObject({ kind: "approval" });
  });

  it("resolves a plain retry to the stored effect, not a new attempt of the stage", async () => {
    const { t, runId, key, act, scripted, advance } = await blocked();
    const res = await act({ kind: "retry" });
    expect(res.status).toBe(202);
    await advance(120_000);
    const v = await t.view(runId);
    expect(v.effects[key]?.status).toBe("succeeded");
    expect(v.attempts.open_pr).toBe(1);
    // Every call carried the first attempt's key: the provider's marker never changed.
    const keys = new Set(
      scripted.calls
        .filter((c) => c.effect === "github.open_pull_request")
        .map((c) => c.idempotencyKey),
    );
    expect([...keys]).toEqual([key]);
  });

  it("refuses a malformed effect key at the boundary", async () => {
    const { act } = await blocked();
    for (const effect of ["", "with space", 7, "x".repeat(513)])
      expect((await act({ kind: "retry", effect })).status).toBe(400);
  });
});
