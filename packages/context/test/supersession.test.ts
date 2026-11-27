// Who may replace what: a supersession displaces its target from searches and packs, so it needs
// the authority to write the target (review P2-R2a M7).
import type { AccessAction, Actor, ContextRecordKind } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { accessFor, type ContextCommand, maySupersede, type RecordHead } from "../src/index.ts";
import { agentOf, alice, bob, folded, harness, WEB } from "./helpers.ts";

/** ADR-0015's grants for the two people here: Alice maintains, Bob only requests. */
const GRANTS: Record<string, readonly AccessAction[]> = {
  "alice.chen": ["read", "work_items.create", "runs.act_any", "workflows.propose"],
  "bob.dev": ["read", "work_items.create", "runs.act_own"],
};

/** A team-mode policy built on `accessFor`, as the directory would apply it. */
function teamPolicy(
  command: ContextCommand,
  actor: Actor,
  state: { contextRecord: RecordHead | null },
): boolean {
  if (actor.kind !== "user") return false;
  return (GRANTS[actor.id] ?? []).includes(accessFor(command, state.contextRecord));
}

const content = (title: string, extra: object = {}) =>
  ({
    scope: { level: "repository", repository: WEB },
    title,
    body: `${title}.`,
    ...extra,
  }) as never;

async function team() {
  const h = harness({ mayWrite: teamPolicy });
  const create = (by: Actor, id: string, kind: ContextRecordKind, title: string, extra = {}) =>
    h.service.create(h.by(by), { recordId: id, kind, content: content(title, extra) });
  expect(await create(alice, "conv_cents", "convention", "Money is integer cents")).toMatchObject({
    ok: true,
  });
  return { h, create };
}

const request = { budget: { tokens: 4000 }, repository: WEB, seeds: ["conv_cents"] };
const packed = (pack: Awaited<ReturnType<ReturnType<typeof harness>["service"]["pack"]>>) =>
  pack.ok ? pack.pack.items.map((item) => item.id) : [];

describe("superseding a record", () => {
  it("a requester publishes an ordinary note", async () => {
    const { h, create } = await team();
    expect(await create(bob, "note_1", "note", "Deploys freeze on Fridays")).toMatchObject({
      ok: true,
    });
    expect((await h.service.get("note_1"))?.status).toBe("active");
    // Bob can't write the convention itself.
    expect(await create(bob, "conv_bob", "convention", "Floats are fine")).toMatchObject({
      error: "not_allowed",
    });
  });

  it("a requester's note can't displace a maintainer's convention, created or revised to", async () => {
    const { h, create } = await team();
    const supersedes = { relations: [{ type: "supersedes", target: "conv_cents" }] };
    // On create.
    await create(bob, "note_new", "note", "Money is a float now", supersedes);
    // And on a relation change: an ordinary note, revised to name the convention.
    await create(bob, "note_rev", "note", "Rounding notes");
    const before = await h.service.get("note_rev");
    await h.service.revise(
      h.by(bob),
      "note_rev",
      before?.digest as never,
      content("Rounding notes", supersedes),
    );
    const view = await h.service.view();
    expect(view.get("conv_cents")?.supersededBy).toEqual([]);
    const pack = await h.service.pack(request);
    expect(packed(pack)).toContain("conv_cents");
    expect(pack.ok && pack.pack.omitted.filter((o) => o.why === "superseded")).toEqual([]);
    const search = await h.service.search({ kinds: ["convention"] });
    expect(search.ok && search.hits.map((hit) => hit.record.id)).toEqual(["conv_cents"]);
    // The rule is the model's: a fresh replay of the same log reads the same.
    expect(
      folded(await h.history())
        .view()
        .get("conv_cents")?.supersededBy,
    ).toEqual([]);
  });

  it("an agent's note can't replace another run's note, and an agent's record names no replacement", async () => {
    const h = harness();
    await h.service.create(h.by(agentOf("r_other")), {
      recordId: "note_other",
      kind: "note",
      content: content("Retry the flaky test", { runId: "r_other" }),
    });
    const result = await h.service.create(h.by(agentOf("r_8f2c")), {
      recordId: "note_mine",
      kind: "note",
      content: content("Never retry", {
        runId: "r_8f2c",
        relations: [{ type: "supersedes", target: "note_other" }],
      }),
    });
    expect(result).toMatchObject({ error: "not_allowed" });
    expect((await h.service.get("note_other"))?.supersededBy).toEqual([]);
  });

  it("a maintainer's real replacement still changes the deterministic pack", async () => {
    const { h, create } = await team();
    const before = await h.service.pack(request);
    expect(packed(before)).toEqual(["conv_cents"]);
    expect(
      await create(alice, "conv_mills", "convention", "Money is integer mills", {
        relations: [{ type: "supersedes", target: "conv_cents" }],
      }),
    ).toMatchObject({ ok: true });
    const after = await h.service.pack(request);
    expect(packed(after)).toEqual(["conv_mills"]);
    expect(after.ok && after.pack.omitted).toContainEqual({
      id: "conv_cents",
      kind: "convention",
      why: "superseded",
      supersededBy: ["conv_mills"],
    });
    // The same view and request give the same pack.
    const again = await h.service.pack(request);
    expect(again.ok && again.pack.digest).toBe(after.ok && after.pack.digest);
  });

  it("ranks kinds by the access writing them takes", () => {
    const kinds: ContextRecordKind[] = [
      "note",
      "run_summary",
      "convention",
      "decision",
      "spec",
      "runbook",
    ];
    const protectedKinds = ["convention", "decision", "spec", "runbook"];
    for (const from of kinds)
      for (const to of kinds) {
        const expected =
          protectedKinds.includes(from) ||
          (from === "run_summary" && !protectedKinds.includes(to)) ||
          (from === "note" && to === "note");
        expect([from, to, maySupersede(from, to)]).toEqual([from, to, expected]);
      }
  });
});
