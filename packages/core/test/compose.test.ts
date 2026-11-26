// composeDomains (ADR-0013, change 8): several domains in one engine, routed by stream prefix.
import type { EventStore } from "@agentrail/store";
import { describe, expect, it } from "vitest";
import { type Command, composeDomains, type Domain, engine, type Json } from "../src/index.ts";
import { backends, withStores } from "./stores.ts";

type Roles = Record<string, string[]>;
const system = { kind: "system", component: "test" } as const;

// Both domains fold every event they are shown into `seen…`, so an event that reached the wrong
// domain's projection would show.
const directory: Domain<
  { user: string; role: string },
  { directory: Roles; seenByDirectory: string[] }
> = {
  projections: {
    directory: {
      initial: {},
      reduce: (roles, e) => {
        if (e.type !== "user.role_granted") return roles;
        const p = e.payload as { user: string; role: string };
        return { ...roles, [p.user]: [...(roles[p.user] ?? []), p.role] };
      },
    },
    seenByDirectory: { initial: [], reduce: (seen, e) => [...seen, e.type] },
  },
  decide: (command) => [{ type: "user.role_granted", typeVersion: 1, payload: command.body }],
  // No `completed`: the engine records this domain's effect outcomes itself.
  intents: (e) => ({ effects: [{ key: `announce-${e.id}`, request: null }] }),
  accepts: (e) => e.typeVersion === 1 && e.type === "user.role_granted",
};

type RunBody = { op: "approve"; by: string } | { op: "posted"; result: Json };
const runs: Domain<RunBody, { run: string[]; seenByRuns: string[] }> = {
  projections: {
    run: { perStream: true, initial: [], reduce: (log, e) => [...log, e.type] },
    seenByRuns: { initial: [], reduce: (seen, e) => [...seen, e.type] },
  },
  // The decider reads another domain's global projection: who may approve.
  decide(command, state) {
    const b = command.body;
    if (b.op === "posted") return [{ type: "run.posted", typeVersion: 1, payload: b.result }];
    const roles = (state as unknown as { directory: Roles }).directory[b.by] ?? [];
    return [
      {
        type: roles.includes("approver") ? "run.approved" : "run.refused",
        typeVersion: 1,
        payload: { by: b.by },
      },
    ];
  },
  intents: (e) =>
    e.type === "run.approved" ? { effects: [{ key: `merge-${e.id}`, request: null }] } : {},
  completed: (effect, result) => ({
    key: `posted:${effect.key}`,
    stream: effect.stream,
    actor: system,
    body: { op: "posted", result: result ?? null },
  }),
  workerCommand: (command) => command.body.op === "approve",
  accepts: (e) => e.typeVersion === 1 && e.type.startsWith("run."),
};

const composed = () =>
  composeDomains([
    { prefix: "run:", domain: runs },
    { prefix: "directory", domain: directory },
  ]);
const app = (store: EventStore) => engine(store, "n", composed(), () => 100);
const grant = (key: string, user: string, role: string): Command<Json> => ({
  key,
  stream: "directory",
  actor: system,
  body: { user, role },
});
const approve = (key: string, run: string, by: string): Command<Json> => ({
  key,
  stream: `run:${run}`,
  actor: system,
  body: { op: "approve", by },
});

for (const backend of backends)
  describe(`composeDomains on ${backend}`, () => {
    it("keeps two domains' projections apart, and one decider reads the other's global projection in its transaction", () =>
      withStores(backend, async (open) => {
        const store = await open();
        try {
          const both = app(store);
          expect((await both.handle(approve("a1", "r1", "priya"))).ok).toBe(true);
          expect((await both.handle(grant("g1", "priya", "approver"))).ok).toBe(true);
          expect((await both.handle(approve("a2", "r1", "priya"))).ok).toBe(true);
          expect((await both.handle(approve("a3", "r2", "dev"))).ok).toBe(true);
          expect((await both.history()).map((e) => `${e.stream} ${e.type}`)).toEqual([
            "run:r1 run.refused",
            "directory user.role_granted",
            "run:r1 run.approved",
            "run:r2 run.refused",
          ]);
          expect(await both.projections("run:r1")).toEqual({
            run: ["run.refused", "run.approved"],
            seenByRuns: ["run.refused", "run.approved", "run.refused"],
            directory: { priya: ["approver"] },
            seenByDirectory: ["user.role_granted"],
          });
          // Another domain's per-stream projection reads as its initial value.
          expect((await both.projections("directory")).run).toEqual([]);
          expect((await both.replay()).matches).toBe(true);

          // Each domain keeps its own way of recording an effect's outcome.
          expect(await both.dispatch(async () => "announced")).toEqual({
            status: "recorded",
            key: "announce-n:2",
          });
          expect(await both.dispatch(async () => ({ merged: true }))).toEqual({
            status: "recorded",
            key: "merge-n:3",
          });
          expect((await both.history()).slice(4).map((e) => [e.stream, e.type, e.payload])).toEqual(
            [
              ["directory", "effect.succeeded", { key: "announce-n:2", result: "announced" }],
              ["run:r1", "run.posted", { merged: true }],
            ],
          );
          expect((await both.replay()).matches).toBe(true);
          // The engine's own completion event stayed in its stream's domain.
          const after = await both.projections("run:r1");
          expect(after.seenByDirectory).toEqual(["user.role_granted", "effect.succeeded"]);
          expect(after.seenByRuns).toEqual([
            "run.refused",
            "run.approved",
            "run.refused",
            "run.posted",
          ]);
        } finally {
          await store.close();
        }
      }));

    it("routes worker commands, peer events and unknown streams by prefix", () =>
      withStores(backend, async (open) => {
        const store = await open();
        try {
          const both = app(store);
          const fence = await both.leases.claim("run:r1", "w", 1000);
          const other = await both.leases.claim("directory", "w", 1000);
          if (!fence.ok || !other.ok) throw new Error("claim failed");
          expect((await both.handleWorker(approve("w1", "r1", "x"), fence.lease)).ok).toBe(true);
          expect(await both.handleWorker(grant("w2", "x", "admin"), other.lease)).toEqual({
            ok: false,
            error: "worker-command-denied",
          });
          await expect(
            both.handle({ ...grant("u1", "x", "y"), stream: "elsewhere" }),
          ).rejects.toThrow('no domain takes commands for stream "elsewhere"');
          expect(
            composed().accepts({ ...(await both.history())[0], stream: "elsewhere" } as never),
          ).toBe(false);
          expect((await both.history()).length).toBe(1);
        } finally {
          await store.close();
        }
      }));
  });

it("the longest prefix wins, and two domains may share neither a prefix nor a projection name", () => {
  const special: typeof runs = { ...runs, projections: { special: runs.projections.run } as never };
  const routed = composeDomains([
    { prefix: "run:", domain: runs },
    { prefix: "run:special:", domain: special },
  ]);
  const event = { stream: "run:special:1", type: "run.approved", typeVersion: 1 } as never;
  expect(routed.projections.special?.appliesTo?.(event)).toBe(true);
  expect(routed.projections.run?.appliesTo?.(event)).toBe(false);
  expect(() =>
    composeDomains([
      { prefix: "a", domain: runs },
      { prefix: "a", domain: directory },
    ]),
  ).toThrow("two domains share a stream prefix");
  expect(() =>
    composeDomains([
      { prefix: "a", domain: runs },
      { prefix: "b", domain: runs },
    ]),
  ).toThrow('two domains define the projection "run"');
});
