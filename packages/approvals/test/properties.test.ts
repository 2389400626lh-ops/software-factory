import type { Binding, Exclusion, Principal, QuorumGroup } from "@agentrail/contracts";
import type { ApprovalParties, ApprovalState } from "@agentrail/workflow";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  accountKey,
  excludedParties,
  includesPrincipal,
  openedState,
  principalKey,
} from "../src/index.ts";
import { bindsTo, decision, hash, input, NOW, policies, user } from "./fixture.ts";

const POOL = ["ann", "ben", "cat", "dan", "eve", "fay"];
const EXCLUSIONS: Exclusion[] = ["requester", "run_initiator", "agent", "last_pusher"];

// Ids are drawn in random case: separation of duties must hold for `Ann` as for `ann`.
const person = fc
  .tuple(fc.constantFrom(...POOL), fc.boolean())
  .map(([id, upper]) => user(upper ? id.toUpperCase() : id));
const parties: fc.Arbitrary<ApprovalParties> = fc
  .record({
    requester: person,
    initiator: person,
    agent: fc.oneof(person, fc.constant<Principal>({ kind: "bot", id: "factory-bot" })),
    lastPusher: fc.option(person, { nil: undefined }),
  })
  .map(({ lastPusher, ...rest }) => (lastPusher ? { ...rest, lastPusher } : rest));
const groups: fc.Arbitrary<QuorumGroup[]> = fc
  .array(
    fc.record({
      members: fc.uniqueArray(fc.constantFrom(...POOL), { minLength: 1, maxLength: 5 }),
      count: fc.integer({ min: 1, max: 3 }),
    }),
    { minLength: 1, maxLength: 3 },
  )
  .map((gs) =>
    gs.map((g, i) => ({
      name: `g${i}`,
      approvers: { static: g.members.map((m) => `user:${m}`) },
      count: g.count,
    })),
  );
const scenario = fc.record({
  quorum: groups,
  exclude: fc.option(fc.subarray(EXCLUSIONS), { nil: undefined }),
  order: fc.constantFrom<"any" | "sequential">("any", "sequential"),
  parties,
  actors: fc.array(person, { maxLength: 12 }),
});

/** Brute force: can distinct actors fill every group's seats? */
function feasible(state: ApprovalState, actors: Principal[]): boolean {
  const need = state.opened.quorum.map((g) => g.required);
  const fill = (i: number): boolean => {
    if (i === actors.length) return need.every((n) => n === 0);
    if (fill(i + 1)) return true;
    for (const [g, group] of state.opened.quorum.entries()) {
      if ((need[g] ?? 0) > 0 && includesPrincipal(group.eligible, actors[i] as Principal)) {
        need[g] = (need[g] ?? 0) - 1;
        const ok = fill(i + 1);
        need[g] = (need[g] ?? 0) + 1;
        if (ok) return true;
      }
    }
    return false;
  };
  return fill(0);
}

type Scenario = typeof scenario extends fc.Arbitrary<infer T> ? T : never;

function setup(s: Scenario) {
  const opened = policies.open(
    input(
      { quorum: s.quorum, order: s.order, ...(s.exclude ? { exclude: s.exclude } : {}) },
      { parties: s.parties },
    ),
  );
  return opened.ok ? openedState("apr_1", bindsTo, opened.value) : null;
}

describe("separation of duties and quorum", () => {
  it("never lets an excluded party approve, and satisfies only with every group's count from distinct eligible actors", () => {
    fc.assert(
      fc.property(scenario, (s) => {
        let state = setup(s);
        fc.pre(state !== null);
        if (!state) return;
        const excluded = excludedParties(s.exclude ?? EXCLUSIONS, s.parties);
        const eligibleAnywhere = (p: Principal) =>
          state?.opened.quorum.some((g) => includesPrincipal(g.eligible, p)) ?? false;
        for (const g of state.opened.quorum)
          for (const p of g.eligible) expect(excluded.has(accountKey(p))).toBe(false);
        const counted: Principal[] = [];
        for (const [i, actor] of s.actors.entries()) {
          const verdict = policies.decide(state, decision(actor, { at: NOW + i }), s.parties);
          if (!verdict.accepted) continue;
          expect(excluded.has(accountKey(actor))).toBe(false);
          expect(eligibleAnywhere(actor)).toBe(true);
          expect(counted.some((c) => principalKey(c) === principalKey(actor))).toBe(false);
          counted.push(actor);
          // Closed exactly when the counted approvers can fill every seat.
          expect(verdict.closed === "satisfied").toBe(feasible(verdict.state, counted));
          state = verdict.state;
          if (verdict.closed) break;
        }
        if (state.status !== "satisfied") expect(feasible(state, counted)).toBe(false);
      }),
      { numRuns: 400 },
    );
  });

  it("satisfies once every eligible person approves, in any order, when the policy opened", () => {
    fc.assert(
      fc.property(scenario, fc.integer(), (s, seed) => {
        let state = setup(s);
        fc.pre(state !== null);
        if (!state) return;
        const everyone = [
          ...new Map(
            state.opened.quorum.flatMap((g) => g.eligible).map((p) => [principalKey(p), p]),
          ).values(),
        ];
        const order = everyone
          .map((p, i) => ({ p, k: (Math.imul(i + 1, seed | 1) >>> 0) % 997 }))
          .sort((a, b) => a.k - b.k)
          .map((x) => x.p);
        for (const actor of order) {
          if (state.status !== "open") break;
          const verdict = policies.decide(state, decision(actor), s.parties);
          if (verdict.accepted) state = verdict.state;
          else expect(s.order === "sequential" && verdict.code === "not_eligible").toBe(true);
        }
        // Sequential order may refuse someone whose group isn't up yet; retry until stable.
        for (let round = 0; round < 3 && state.status === "open"; round++)
          for (const actor of order) {
            const verdict = policies.decide(state, decision(actor), s.parties);
            if (verdict.accepted) state = verdict.state;
          }
        expect(state.status).toBe("satisfied");
      }),
      { numRuns: 300 },
    );
  });
});

const mutation = fc.oneof(
  fc.record({
    kind: fc.constant("hash" as const),
    index: fc.nat(),
    c: fc.constantFrom(..."0123456789cdef"),
  }),
  fc.record({
    kind: fc.constant("rename" as const),
    index: fc.nat(),
    name: fc.constantFrom("spec", "plan", "x"),
  }),
  fc.record({ kind: fc.constant("drop" as const), index: fc.nat() }),
  fc.record({ kind: fc.constant("add" as const), c: fc.constantFrom(..."0123456789abcdef") }),
  fc.record({ kind: fc.constant("duplicate" as const), index: fc.nat() }),
);

/** Changes one binding: its hash, its name, its presence, or adds one. */
function apply(
  list: Binding[],
  m:
    | { kind: "hash"; index: number; c: string }
    | { kind: "rename"; index: number; name: string }
    | { kind: "drop"; index: number }
    | { kind: "add"; c: string }
    | { kind: "duplicate"; index: number },
): Binding[] {
  if (list.length === 0) return [{ name: "change", hash: hash("9") }];
  const i = "index" in m ? m.index % list.length : 0;
  const at = list[i] as Binding;
  switch (m.kind) {
    case "hash": {
      const flipped = at.hash.replace(/.$/, (last) =>
        last === m.c ? (m.c === "0" ? "1" : "0") : m.c,
      );
      return list.map((b, j) => (j === i ? { ...b, hash: flipped } : b));
    }
    case "rename":
      return list.map((b, j) => (j === i ? { ...b, name: m.name } : b));
    case "drop":
      return list.filter((_, j) => j !== i);
    case "add":
      return [...list, { name: "extra", hash: hash(m.c) }];
    case "duplicate":
      return [...list, at];
  }
}

describe("bindings", () => {
  it("refuses any change to the bindings, whoever decides and whatever they decide", () => {
    const state = openedState(
      "apr_1",
      bindsTo,
      (() => {
        const o = policies.open(input());
        if (!o.ok) throw Error(o.error.message);
        return o.value;
      })(),
    );
    fc.assert(
      fc.property(
        fc.array(mutation, { minLength: 1, maxLength: 3 }),
        fc.constantFrom("bob", "carol"),
        fc.constantFrom("approve" as const, "request_changes" as const, "reject" as const),
        fc.boolean(),
        (mutations, actor, verdictKind, shuffle) => {
          let changed = mutations.reduce<Binding[]>((list, m) => apply(list, m), bindsTo);
          if (shuffle) changed = [...changed].reverse();
          const same =
            changed.length === bindsTo.length &&
            [...changed]
              .map((b) => b.name + b.hash)
              .sort()
              .join() ===
              [...bindsTo]
                .map((b) => b.name + b.hash)
                .sort()
                .join();
          fc.pre(!same);
          const verdict = policies.decide(
            state,
            decision(actor, { bindsTo: changed, decision: verdictKind, comment: "why" }),
            { requester: user("alice"), initiator: user("alice"), agent: user("bot") },
          );
          expect(verdict).toMatchObject({ accepted: false, code: "stale_binding" });
        },
      ),
      { numRuns: 300 },
    );
  });
});
