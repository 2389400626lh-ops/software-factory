import type { EventEnvelope } from "@agentrail/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { holderKey, type PathLeases, pathsOverlap, pathsStream } from "../src/index.ts";
import {
  API,
  agentOf,
  alice,
  bob,
  coordinator,
  harness,
  play,
  START,
  steps,
  WEB,
} from "./helpers.ts";

const runA = { kind: "run", runId: "r_a" } as const;
const runB = { kind: "run", runId: "r_b" } as const;
const types = (events: EventEnvelope[]) => events.map((e) => e.type);

describe("path reservations", () => {
  it("refuses paths another holder has, with the reservations in the way", async () => {
    const h = harness();
    const first = await h.service.reserve(h.by(coordinator), {
      reservationId: "a1",
      repository: WEB,
      paths: ["billing/**", "docs"],
      holder: runA,
      ttlMs: 60_000,
    });
    expect(first).toMatchObject({ ok: true, reservationId: "a1" });
    expect(
      await h.service.reserve(h.by(coordinator), {
        reservationId: "b1",
        repository: WEB,
        paths: ["billing/api/*.ts", "src"],
        holder: runB,
      }),
    ).toEqual({
      ok: false,
      error: "conflict",
      conflicts: [
        {
          reservationId: "a1",
          holder: runA,
          expiresAt: new Date(START + 60_000).toISOString(),
          paths: [{ mine: "billing/api/*.ts", theirs: "billing/**" }],
        },
      ],
      reservationId: "b1",
    });
    // Paths that don't overlap, the same paths in another repository, and the holder's own.
    expect(
      await h.service.reserve(h.by(coordinator), {
        reservationId: "b2",
        repository: WEB,
        paths: ["src"],
        holder: runB,
      }),
    ).toMatchObject({ ok: true });
    expect(
      await h.service.reserve(h.by(coordinator), {
        reservationId: "b3",
        repository: API,
        paths: ["billing"],
        holder: runB,
      }),
    ).toMatchObject({ ok: true });
    expect(
      await h.service.reserve(h.by(coordinator), {
        reservationId: "a2",
        repository: WEB,
        paths: ["billing/api"],
        holder: runA,
      }),
    ).toMatchObject({ ok: true });
    // One branch of a run is not another.
    expect(
      await h.service.reserve(h.by(coordinator), {
        reservationId: "a3",
        repository: WEB,
        paths: ["docs/x"],
        holder: { ...runA, branch: "b1" },
      }),
    ).toMatchObject({ error: "conflict" });
    expect((await h.service.reservations({ repository: WEB })).map((r) => r.id)).toEqual([
      "a1",
      "b2",
      "a2",
    ]);
    expect((await h.service.reservations()).map((r) => r.id)).toEqual(["a1", "b2", "b3", "a2"]);
  });

  it("ends a lease at its deadline by itself: no timer has to fire", async () => {
    const h = harness();
    await h.service.reserve(h.by(coordinator), {
      reservationId: "a1",
      repository: WEB,
      paths: ["billing"],
      holder: runA,
      ttlMs: 10_000,
    });
    h.clock.now = START + 9_999;
    expect(
      await h.service.reserve(h.by(coordinator), {
        reservationId: "b1",
        repository: WEB,
        paths: ["billing"],
        holder: runB,
      }),
    ).toMatchObject({ error: "conflict" });
    h.clock.now = START + 10_000;
    expect(await h.service.reservations()).toEqual([]);
    expect(
      await h.service.heartbeat(h.by(coordinator), {
        reservationId: "a1",
        repository: WEB,
        holder: runA,
      }),
    ).toMatchObject({ error: "expired" });
    expect(
      await h.service.reserve(h.by(coordinator), {
        reservationId: "b1",
        repository: WEB,
        paths: ["billing"],
        holder: runB,
        ttlMs: 10_000,
      }),
    ).toMatchObject({ ok: true });
    // The decider's row no longer carries the dead lease: it doesn't grow with history.
    const row = (await h.core.projections(pathsStream(WEB))).contextPaths as PathLeases;
    expect(row.leases.map((l) => l.id)).toEqual(["b1"]);
    // The timer then records the first lease's end, and leaves the second alone.
    expect(await h.fire()).toBe(1);
    expect(types(await h.history())).toEqual([
      "context.paths_reserved",
      "context.paths_reserved",
      "context.reservation_expired",
    ]);
    expect((await h.history()).at(-1)).toMatchObject({
      actor: { kind: "system", component: "coordinator" },
      payload: {
        reservationId: "a1",
        repository: WEB,
        expiresAt: new Date(START + 10_000).toISOString(),
      },
      causationId: "team:1",
    });
    expect((await h.service.reservations()).map((r) => r.id)).toEqual(["b1"]);
    expect((await h.core.replay()).matches).toBe(true);
  });

  it("a heartbeat moves the deadline, never earlier, and only the holder's does", async () => {
    const h = harness();
    await h.service.reserve(h.by(coordinator), {
      reservationId: "a1",
      repository: WEB,
      paths: ["billing"],
      holder: runA,
      ttlMs: 10_000,
    });
    const beat = (holder: typeof runA | typeof runB = runA) =>
      h.service.heartbeat(h.by(coordinator), { reservationId: "a1", repository: WEB, holder });
    // At the time it was taken, a heartbeat would not move the deadline: nothing is written.
    expect(await beat()).toEqual({ ok: true, events: [] });
    h.clock.now = START + 6_000;
    expect(await beat(runB)).toMatchObject({ error: "not_holder" });
    expect(await beat()).toMatchObject({ ok: true, events: ["team:2"] });
    expect((await h.service.reservations())[0]?.expiresAt).toBe(
      new Date(START + 16_000).toISOString(),
    );
    // The first deadline passes: the timer set for it was canceled, and the lease lives on.
    h.clock.now = START + 12_000;
    expect(await h.fire()).toBe(0);
    expect((await h.service.reservations()).map((r) => r.id)).toEqual(["a1"]);
    h.clock.now = START + 16_000;
    expect(await h.fire()).toBe(1);
    expect(await h.service.reservations()).toEqual([]);
    expect(await beat()).toMatchObject({ error: "unknown_reservation" });
    expect(
      await h.service.heartbeat(h.by(coordinator), {
        reservationId: "nope",
        repository: WEB,
        holder: runA,
      }),
    ).toMatchObject({ error: "unknown_reservation" });
    expect(types(await h.history())).toEqual([
      "context.paths_reserved",
      "context.reservation_renewed",
      "context.reservation_expired",
    ]);
  });

  it("a release frees the paths at once and cancels the timer", async () => {
    const h = harness();
    await h.service.reserve(h.by(coordinator), {
      reservationId: "a1",
      repository: WEB,
      paths: ["billing"],
      holder: runA,
      ttlMs: 10_000,
    });
    const release = (holder: typeof runA | typeof runB) =>
      h.service.release(h.by(coordinator), {
        reservationId: "a1",
        repository: WEB,
        holder,
        reason: "Done",
      });
    expect(await release(runB)).toMatchObject({ error: "not_holder" });
    expect(await release(runA)).toMatchObject({ ok: true });
    expect(await release(runA)).toEqual({ ok: true, events: [] });
    expect(
      await h.service.reserve(h.by(coordinator), {
        reservationId: "b1",
        repository: WEB,
        paths: ["billing"],
        holder: runB,
      }),
    ).toMatchObject({ ok: true });
    // The id is not free again until its old deadline has passed.
    expect(
      await h.service.reserve(h.by(coordinator), {
        reservationId: "a1",
        repository: WEB,
        paths: ["docs"],
        holder: runA,
      }),
    ).toMatchObject({ error: "duplicate" });
    h.clock.now = START + 60_000;
    expect(await h.fire()).toBe(0);
    expect(types(await h.history())).not.toContain("context.reservation_expired");
    expect(
      await h.service.reserve(h.by(coordinator), {
        reservationId: "a1",
        repository: WEB,
        paths: ["docs"],
        holder: runA,
      }),
    ).toMatchObject({ ok: true });
    expect((await h.core.replay()).matches).toBe(true);
  });

  it("holds requests to the limits", async () => {
    const h = harness({ reservations: { perRepository: 2, maxTtlMs: 20_000 } });
    const reserve = (extra: object) =>
      h.service.reserve(h.by(coordinator), {
        repository: WEB,
        paths: ["a"],
        holder: runA,
        ...extra,
      } as never);
    for (const bad of [
      { ttlMs: 999 },
      { ttlMs: 20_001 },
      { ttlMs: 1_500.5 },
      { paths: [] },
      { paths: ["src/{a,b}"] },
      { paths: ["/abs"] },
      { repository: "nope" },
      { reservationId: "has space" },
      { holder: { kind: "run", runId: "nope" } },
      { holder: { kind: "run", runId: "r_a", branch: "main" } },
      { holder: { kind: "user", id: "" } },
      { purpose: "" },
    ])
      expect([bad, await reserve(bad)]).toEqual([
        bad,
        expect.objectContaining({ error: "invalid_reservation" }),
      ]);
    expect(await reserve({ paths: ["a"] })).toMatchObject({ ok: true });
    expect(await reserve({ paths: ["b"] })).toMatchObject({ ok: true });
    expect(await reserve({ paths: ["c"] })).toMatchObject({ error: "too_many" });
    // An expired lease no longer counts.
    h.clock.now += 20_000;
    expect(await reserve({ paths: ["c"], ttlMs: 20_000 })).toMatchObject({ ok: true });
  });

  it("lets an agent hold paths for its own run only, and a person in their own name", async () => {
    const h = harness();
    const agent = agentOf("r_a");
    expect(
      await h.service.reserve(h.by(agent), { repository: WEB, paths: ["a"], holder: runB }),
    ).toMatchObject({ error: "not_allowed" });
    expect(
      await h.service.reserve(h.by(agent), { repository: WEB, paths: ["a"], holder: runA }),
    ).toMatchObject({ ok: true });
    expect(
      await h.service.reserve(h.by(alice), {
        repository: WEB,
        paths: ["b"],
        holder: { kind: "user", id: "bob.dev" },
      }),
    ).toMatchObject({ error: "not_allowed" });
    expect(
      await h.service.reserve(h.by(bob), {
        reservationId: "bob",
        repository: WEB,
        paths: ["b"],
        holder: { kind: "user", id: "bob.dev" },
      }),
    ).toMatchObject({ ok: true });
    expect(
      await h.service.reserve(h.by(alice), {
        repository: WEB,
        paths: ["b/c"],
        holder: { kind: "user", id: "alice.chen" },
      }),
    ).toMatchObject({ error: "conflict" });
  });

  it("briefs a run on who else touches its paths, taking nothing", async () => {
    const h = harness();
    await h.service.reserve(h.by(coordinator), {
      reservationId: "a1",
      repository: WEB,
      paths: ["billing/**"],
      holder: runA,
      ttlMs: 60_000,
    });
    await h.service
      .reserve(h.by(coordinator), {
        reservationId: "b1",
        repository: WEB,
        paths: ["billing/api", "docs"],
        holder: { ...runB, branch: "b2" },
        ttlMs: 60_000,
      })
      .then((r) => expect(r).toMatchObject({ error: "conflict" }));
    await h.service.reserve(h.by(bob), {
      reservationId: "bob",
      repository: WEB,
      paths: ["docs"],
      holder: { kind: "user", id: "bob.dev" },
      ttlMs: 30_000,
    });
    const mine = { kind: "run", runId: "r_c" } as const;
    const briefing = await h.service.briefing({
      repository: WEB,
      paths: ["billing/invoice.ts", "docs/guide.md"],
      holder: mine,
    });
    expect(briefing.overlaps.map((o) => o.reservationId)).toEqual(["a1", "bob"]);
    expect(briefing.text).toBe(
      [
        "2 other holders touch paths that overlap yours in acme/web:",
        `- run r_a holds billing/** until ${new Date(START + 60_000).toISOString()}`,
        `- bob.dev holds docs until ${new Date(START + 30_000).toISOString()}`,
      ].join("\n"),
    );
    expect(await h.service.briefing({ repository: WEB, paths: ["billing"], holder: runA })).toEqual(
      { overlaps: [], text: "" },
    );
    expect(await h.service.briefing({ repository: API, paths: ["billing"] })).toEqual({
      overlaps: [],
      text: "",
    });
    h.clock.now = START + 30_000;
    expect(
      (await h.service.briefing({ repository: WEB, paths: ["docs"], holder: mine })).text,
    ).toBe("");
    expect(
      (await h.service.briefing({ repository: WEB, paths: ["billing"], holder: mine })).text,
    ).toMatch(/^One other holder touches/);
    expect(await h.history()).toHaveLength(2);
  });

  it("a lease is held exactly until one lease length after its last heartbeat in time", async () => {
    const schedule = fc.record({
      ttlMs: fc.integer({ min: 1_000, max: 30_000 }),
      beats: fc.array(fc.integer({ min: 0, max: 20_000 }), { maxLength: 8 }),
      fire: fc.boolean(),
    });
    await fc.assert(
      fc.asyncProperty(schedule, async ({ ttlMs, beats, fire }) => {
        const h = harness();
        const lease = { reservationId: "a1", repository: WEB, holder: runA };
        await h.service.reserve(h.by(coordinator), { ...lease, paths: ["billing"], ttlMs });
        let deadline = START + ttlMs;
        for (const gap of beats) {
          h.clock.now += gap;
          if (fire) await h.fire();
          const held = h.clock.now < deadline;
          expect((await h.service.reservations()).length).toBe(held ? 1 : 0);
          const beat = await h.service.heartbeat(h.by(coordinator), lease);
          if (held) {
            expect(beat.ok).toBe(true);
            deadline = Math.max(deadline, h.clock.now + ttlMs);
            expect((await h.service.reservations())[0]?.expiresAt).toBe(
              new Date(deadline).toISOString(),
            );
          } else expect(beat).toMatchObject({ ok: false });
        }
        // Just before the deadline it is held; at the deadline it is not, timer or no timer.
        if (h.clock.now < deadline) {
          h.clock.now = deadline - 1;
          expect((await h.service.reservations()).length).toBe(1);
          expect(await h.fire()).toBe(0);
          h.clock.now = deadline;
        }
        expect(await h.service.reservations()).toEqual([]);
        await h.fire();
        const expired = (await h.history()).filter((e) => e.type === "context.reservation_expired");
        expect(expired.map((e) => (e.payload as { expiresAt: string }).expiresAt)).toEqual([
          new Date(deadline).toISOString(),
        ]);
        expect(await h.fire()).toBe(0);
        expect((await h.core.replay()).matches).toBe(true);
      }),
      { numRuns: 40 },
    );
  });

  it("never lets two holders hold overlapping paths, and the two folds agree on who holds what", async () => {
    await fc.assert(
      fc.asyncProperty(steps, async (list) => {
        const h = harness();
        // Checked after every step, not only at the end.
        for (const step of list) {
          await play(h, [step]);
          const now = h.clock.now;
          for (const repository of [WEB, API]) {
            const held = await h.service.reservations({ repository });
            for (const a of held)
              for (const b of held)
                if (holderKey(a.holder) !== holderKey(b.holder))
                  expect(pathsOverlap(a.paths, b.paths)).toEqual([]);
            // The decider's own row says the same.
            const row = (await h.core.projections(pathsStream(repository)))
              .contextPaths as PathLeases;
            const live = row.leases.filter((l) => !l.released && l.expiresAt > now);
            expect(live.map((l) => [l.id, new Date(l.expiresAt).toISOString()]).sort()).toEqual(
              held.map((r) => [r.id, r.expiresAt]).sort(),
            );
          }
        }
      }),
      { numRuns: 40 },
    );
  });
});
