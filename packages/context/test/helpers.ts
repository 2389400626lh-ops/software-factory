// A context engine on a memory store with a clock the test moves, and arbitraries for the
// property tests.
import type {
  Actor,
  ContextRecordContent,
  ContextRecordKind,
  ContextScope,
  EventEnvelope,
} from "@agentrail/contracts";
import { engine } from "@agentrail/core";
import { memoryStore } from "@agentrail/workflow";
import fc from "fast-check";
import {
  type ContextDomainOptions,
  type ContextView,
  contextDomain,
  contextModel,
  contextReader,
  contextService,
  RECORD_KINDS,
} from "../src/index.ts";

export const START = Date.parse("2026-11-27T09:00:00.000Z");
export const alice: Actor = { kind: "user", id: "alice.chen" };
export const bob: Actor = { kind: "user", id: "bob.dev" };
export const coordinator: Actor = { kind: "system", component: "coordinator" };
export const agentOf = (runId: string): Actor => ({ kind: "agent", runId, harness: "claude-code" });
export const WEB = "acme/web";
export const API = "acme/api";

export function harness(options?: ContextDomainOptions) {
  const clock = { now: START };
  const store = memoryStore();
  const core = engine(store, "team", contextDomain(options), () => clock.now);
  const reader = contextReader(store);
  const service = contextService({ handle: core.handle, reader, clock: () => clock.now });
  let n = 0;
  return {
    clock,
    store,
    core,
    reader,
    service,
    /** A fresh idempotency key for each write. */
    by: (actor: Actor = alice) => ({ key: `k${++n}`, actor }),
    /** Fires every timer that is due. Returns how many fired. */
    async fire() {
      let fired = 0;
      while (await core.fireTimer()) fired++;
      await reader.sync();
      return fired;
    },
    history: () => core.history(),
  };
}

export type Harness = ReturnType<typeof harness>;

/** A model folded from scratch. */
export function folded(events: readonly EventEnvelope[]) {
  const model = contextModel();
  for (const event of events) model.apply(event);
  return model;
}

/** Everything a view shows, as plain data, to compare two views. */
export function snapshot(view: ContextView, now: number) {
  const records = view.records();
  return {
    position: view.position,
    event: view.event,
    records,
    histories: records.map((r) => view.history(r.id)),
    edges: records.map((r) => ({ out: view.outgoing(r.id), in: view.incoming(r.id) })),
    reservations: view.reservations({ now }),
  };
}

const WORDS = [
  "billing",
  "ledger",
  "invoice",
  "cents",
  "auth",
  "token",
  "deploy",
  "cache",
  "retry",
];
export const word = fc.constantFrom(...WORDS);
export const sentence = fc.array(word, { minLength: 1, maxLength: 12 }).map((w) => w.join(" "));
export const segment = fc.constantFrom("billing", "auth", "docs", "src", "api", "web", "lib");
export const glob = fc
  .tuple(
    fc.array(segment, { minLength: 1, maxLength: 3 }),
    fc.constantFrom("", "/**", "/*", "/*.ts"),
  )
  .map(([dirs, tail]) => `${dirs.join("/")}${tail}`);
export const globs = fc.uniqueArray(glob, { minLength: 1, maxLength: 3 });
export const repository = fc.constantFrom(WEB, API);
export const scope: fc.Arbitrary<ContextScope> = fc.oneof(
  fc.constant<ContextScope>({ level: "team" }),
  repository.map((r): ContextScope => ({ level: "repository", repository: r })),
  fc.tuple(repository, globs).map(
    ([r, paths]): ContextScope => ({
      level: "paths",
      repository: r,
      paths,
    }),
  ),
);
export const recordKind: fc.Arbitrary<ContextRecordKind> = fc.constantFrom(...RECORD_KINDS);
export const recordId = fc.integer({ min: 0, max: 7 }).map((n) => `rec_${n}`);

export function content(
  kind: ContextRecordKind,
  self?: string,
): fc.Arbitrary<ContextRecordContent> {
  return fc
    .record({
      scope,
      title: sentence,
      body: fc.array(sentence, { maxLength: 6 }).map((lines) => lines.join("\n")),
      tags: fc.uniqueArray(word, { maxLength: 3 }),
      relations: fc.uniqueArray(
        fc.record({
          type: fc.constantFrom("supersedes", "depends_on", "blocks", "derived_from"),
          target: recordId,
        }),
        { maxLength: 3, selector: (r) => `${r.type} ${r.target}` },
      ),
    })
    .map((c) => ({
      ...c,
      // fast-check's records have no prototype, which the engine's lossless JSON check refuses.
      relations: c.relations
        .filter((r) => r.target !== self)
        .map(({ type, target }) => ({ type, target })) as ContextRecordContent["relations"] & {},
      ...(kind === "run_summary" ? { runId: "r_8f2c" } : {}),
    }));
}

/** One step of a random history: a write, or time passing. */
export type Step =
  | { op: "create"; id: string; kind: ContextRecordKind; content: ContextRecordContent }
  | { op: "revise"; id: string; content: ContextRecordContent; stale: boolean }
  | { op: "retire"; id: string }
  | { op: "reserve"; id: string; repository: string; paths: string[]; run: string; ttlMs: number }
  | { op: "heartbeat"; id: string; repository: string; run: string }
  | { op: "release"; id: string; repository: string; run: string }
  | { op: "wait"; ms: number; fire: boolean };

const run = fc.constantFrom("r_a", "r_b", "r_c");
const reservationId = fc.integer({ min: 0, max: 5 }).map((n) => `rsv_${n}`);
export const step: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc
      .tuple(recordId, recordKind)
      .chain(([id, kind]) =>
        content(kind, id).map((c): Step => ({ op: "create", id, kind, content: c })),
      ),
  },
  {
    weight: 4,
    arbitrary: fc.tuple(recordId, fc.boolean()).chain(([id, stale]) =>
      // The kind isn't known here: a run id satisfies every kind.
      content("run_summary", id).map((c): Step => ({ op: "revise", id, content: c, stale })),
    ),
  },
  { weight: 1, arbitrary: recordId.map((id): Step => ({ op: "retire", id })) },
  {
    weight: 3,
    arbitrary: fc
      .record({
        id: reservationId,
        repository,
        paths: globs,
        run,
        ttlMs: fc.integer({ min: 1_000, max: 60_000 }),
      })
      .map((r): Step => ({ op: "reserve", ...r })),
  },
  {
    weight: 2,
    arbitrary: fc
      .record({ id: reservationId, repository, run })
      .map((r): Step => ({ op: "heartbeat", ...r })),
  },
  {
    weight: 1,
    arbitrary: fc
      .record({ id: reservationId, repository, run })
      .map((r): Step => ({ op: "release", ...r })),
  },
  {
    weight: 3,
    arbitrary: fc
      .record({ ms: fc.integer({ min: 0, max: 40_000 }), fire: fc.boolean() })
      .map((w): Step => ({ op: "wait", ...w })),
  },
);
export const steps = fc.array(step, { maxLength: 30 });

/** Plays steps through the engine. Refusals are part of a random history and are ignored. */
export async function play(h: Harness, list: readonly Step[]) {
  for (const s of list) {
    const holder = "run" in s ? ({ kind: "run", runId: s.run } as const) : undefined;
    switch (s.op) {
      case "create":
        await h.service.create(h.by(), { recordId: s.id, kind: s.kind, content: s.content });
        break;
      case "revise":
      case "retire": {
        const record = await h.service.get(s.id);
        if (!record) break;
        const expect =
          s.op === "revise" && s.stale ? (`sha256:${"0".repeat(64)}` as const) : record.digest;
        if (s.op === "retire") await h.service.retire(h.by(), s.id, expect);
        else await h.service.revise(h.by(), s.id, expect, s.content);
        break;
      }
      case "reserve":
        await h.service.reserve(h.by(coordinator), {
          reservationId: s.id,
          repository: s.repository,
          paths: s.paths,
          holder: holder as NonNullable<typeof holder>,
          ttlMs: s.ttlMs,
        });
        break;
      case "heartbeat":
      case "release":
        await h.service[s.op](h.by(coordinator), {
          reservationId: s.id,
          repository: s.repository,
          holder: holder as NonNullable<typeof holder>,
        });
        break;
      case "wait":
        h.clock.now += s.ms;
        if (s.fire) await h.fire();
        break;
    }
  }
}

/** Records to search and pack: `min` to `max` of them, about one in six retired afterwards. */
export function library(max = 24, min = 8) {
  const entry = fc
    .tuple(fc.integer({ min: 0, max: max * 2 }), recordKind, fc.integer({ min: 0, max: 5 }))
    .chain(([n, kind, die]) =>
      content(kind, `rec_${n}`).map((c) => ({
        id: `rec_${n}`,
        kind,
        content: c,
        retired: die === 0,
      })),
    );
  return fc.uniqueArray(entry, { minLength: min, maxLength: max, selector: (e) => e.id });
}

export type Library = ReturnType<typeof library> extends fc.Arbitrary<infer T> ? T : never;

/** Writes a library through the service, a second apart, retiring the ones marked. */
export async function write(h: Harness, entries: Library) {
  for (const { id, kind, content: c } of entries) {
    h.clock.now += 1_000;
    const created = await h.service.create(h.by(), { recordId: id, kind, content: c });
    if (!created.ok) throw new Error(`create ${id}: ${created.error}`);
  }
  for (const { id, retired } of entries) {
    if (!retired) continue;
    const record = await h.service.get(id);
    if (record) await h.service.retire(h.by(), id, record.digest);
  }
}
