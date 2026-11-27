import type { ContextRecordKind, ContextScope } from "@agentrail/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  assemblePack,
  type ContextPack,
  type ContextView,
  estimateTokens,
  PACK_LIMITS,
  type PackRequest,
  renderRecord,
} from "../src/index.ts";
import { API, agentOf, folded, globs, harness, library, WEB, word, write } from "./helpers.ts";

const team = { level: "team" } as const;
const web = { level: "repository", repository: WEB } as const;
const billing: ContextScope = { level: "paths", repository: WEB, paths: ["billing/**"] };

async function shelf() {
  const h = harness();
  const add = async (
    id: string,
    kind: ContextRecordKind,
    title: string,
    extra: object = {},
    by = h.by(),
  ) => {
    h.clock.now += 1_000;
    const content = { scope: team, title, body: `${title}. It says so.`, ...extra } as never;
    expect(await h.service.create(by, { recordId: id, kind, content })).toMatchObject({ ok: true });
  };
  await add("conv_team", "convention", "Small pull requests");
  await add("conv_web", "convention", "TypeScript is strict", { scope: web });
  await add("conv_cents", "convention", "Money is integer cents", { scope: billing });
  await add("dec_sqlite", "decision", "Ledger in SQLite", { scope: web });
  await add("dec_pg", "decision", "Ledger in Postgres", {
    scope: web,
    relations: [
      { type: "supersedes", target: "dec_sqlite" },
      { type: "depends_on", target: "conv_cents" },
    ],
  });
  await add("spec_invoice", "spec", "Invoice totals", {
    scope: billing,
    relations: [
      { type: "depends_on", target: "dec_sqlite" },
      { type: "derived_from", target: "gone" },
    ],
  });
  await add("dec_block", "decision", "Tax rules are unsettled", {
    scope: web,
    relations: [{ type: "blocks", target: "spec_invoice" }],
  });
  await add("run_api", "runbook", "Deploying the API", {
    scope: { level: "repository", repository: API },
  });
  await add("run_web", "runbook", "Deploying the web app", { scope: web });
  await add(
    "sum_billing",
    "run_summary",
    "Fixed invoice rounding",
    { scope: billing, runId: "r_8f2c" },
    h.by(agentOf("r_8f2c")),
  );
  await add("sum_docs", "run_summary", "Rewrote the docs index", {
    scope: { level: "paths", repository: WEB, paths: ["docs/**"] },
    runId: "r_91aa",
  });
  await add("note_team", "note", "Deploys freeze on Fridays");
  await add("note_invoice", "note", "Invoice PDFs are cached", { scope: web });
  return h;
}
const pack = (view: ContextView, request: PackRequest) => {
  const result = assemblePack(view, request);
  if (!result.ok) throw new Error(result.detail);
  return result.pack;
};
const order = (p: ContextPack) => p.items.map((item) => item.id);
const big = { tokens: 100_000 };

describe("the context pack", () => {
  it("packs pinned texts, the seeds, what they need, then what applies, narrowest first", async () => {
    const h = await shelf();
    const view = await h.service.view();
    const p = pack(view, {
      budget: big,
      repository: WEB,
      paths: ["billing/invoice.ts"],
      seeds: ["spec_invoice"],
      text: "invoice rounding",
      pinned: [
        { id: "work_item", title: "Work item w_12", text: "Invoice totals are off by a cent." },
      ],
    });
    expect(order(p)).toEqual([
      "work_item",
      "spec_invoice",
      // What the seed needs: the decision that replaced the one it names, and what blocks it.
      "dec_pg",
      "dec_block",
      "conv_cents",
      // Conventions: the repository's before the team's.
      "conv_web",
      "conv_team",
      "run_web",
      // Related only: the summary scoped to these paths, the note that matches the text.
      "sum_billing",
      "note_invoice",
    ]);
    expect(p.items.map((item) => [item.tier, item.why.rule])).toEqual([
      [0, "pinned"],
      [1, "seed"],
      [2, "relation"],
      [2, "relation"],
      [2, "relation"],
      [3, "scope"],
      [3, "scope"],
      [5, "scope"],
      [6, "scope"],
      [7, "scope"],
    ]);
    expect(p.items[2]?.why).toEqual({
      rule: "relation",
      relation: "supersedes",
      from: "dec_sqlite",
      direction: "in",
      depth: 1,
    });
    expect(p.items[3]?.why).toEqual({
      rule: "relation",
      relation: "blocks",
      from: "spec_invoice",
      direction: "in",
      depth: 1,
    });
    expect(p.items[4]?.why).toEqual({
      rule: "relation",
      relation: "depends_on",
      from: "dec_pg",
      direction: "out",
      depth: 2,
    });
    expect(p.items[8]?.why).toEqual({
      rule: "scope",
      level: "paths",
      paths: [{ mine: "billing/invoice.ts", theirs: "billing/**" }],
      score: 18,
    });
    expect(p.items[9]?.why).toEqual({ rule: "scope", level: "repository", score: 9 });
    expect(p.omitted).toEqual([
      { id: "dec_sqlite", kind: "decision", why: "superseded", supersededBy: ["dec_pg"] },
      { id: "gone", why: "missing" },
    ]);
    expect(p.asOf).toEqual({ position: 13, event: "team:13" });
    expect(p.text).toBe(p.items.map((item) => item.text).join("\n\n"));
    expect(p.items[1]).toMatchObject({
      source: "record",
      kind: "spec",
      revision: 1,
      cut: false,
      by: { kind: "user", id: "alice.chen" },
    });
    expect(p.items[1]?.text).toBe(
      `## Spec: Invoice totals\n[spec_invoice, revision 1 (${p.items[1]?.digest?.slice(0, 19)}), scope acme/web: billing/**, written by alice.chen]\n\nInvoice totals. It says so.`,
    );
    // An agent's writing says so, for whoever builds the prompt around it.
    expect(p.items[8]?.text).toContain("written by an agent in run r_8f2c]");
    expect(p.items[0]?.text).toBe("## Work item w_12\n\nInvoice totals are off by a cent.");
  });

  it("with no repository packs only what the team shares; with no text or paths, no summaries or notes", async () => {
    const view = await (await shelf()).service.view();
    expect(order(pack(view, { budget: big }))).toEqual(["conv_team"]);
    expect(order(pack(view, { budget: big, text: "fridays" }))).toEqual(["conv_team", "note_team"]);
    expect(order(pack(view, { budget: big, repository: API }))).toEqual(["conv_team", "run_api"]);
    expect(order(pack(view, { budget: big, repository: WEB }))).toEqual([
      "conv_cents",
      "conv_web",
      "conv_team",
      "spec_invoice",
      "dec_block",
      "dec_pg",
      "run_web",
    ]);
  });

  it("never packs a retired record, and says why a seed was left out", async () => {
    const h = await shelf();
    await h.service.retire(h.by(), "dec_pg", (await h.service.get("dec_pg"))?.digest as never);
    const p = pack(await h.service.view(), {
      budget: big,
      repository: WEB,
      seeds: ["dec_pg", "nope", "dec_sqlite"],
    });
    expect(p.omitted.slice(0, 2)).toEqual([
      { id: "dec_pg", kind: "decision", why: "retired" },
      { id: "nope", why: "missing" },
    ]);
    // Its replacement retired, the SQLite decision stands again.
    expect(order(p)).toContain("dec_sqlite");
    expect(order(p)).not.toContain("dec_pg");
  });

  it("leaves out what doesn't fit and says what it would have cost, but cuts a linked record to fit", async () => {
    const h = harness();
    const body = "The ledger is append-only. ".repeat(200);
    await h.service.create(h.by(), {
      recordId: "spec",
      kind: "spec",
      content: { scope: team, title: "Ledger", body },
    });
    await h.service.create(h.by(), {
      recordId: "conv_short",
      kind: "convention",
      content: { scope: team, title: "Short", body: "Be brief." },
    });
    await h.service.create(h.by(), {
      recordId: "conv_long",
      kind: "convention",
      content: { scope: team, title: "Long", body },
    });
    const view = await h.service.view();
    const full = pack(view, { budget: big, seeds: ["spec"] });
    expect(order(full)).toEqual(["spec", "conv_long", "conv_short"]);
    expect(full.items.every((item) => !item.cut)).toBe(true);

    // The long convention comes first and doesn't fit; the short one after it still does. The
    // spec is not linked to the work, so it is left out whole rather than cut.
    const unlinked = pack(view, { budget: { tokens: 100 } });
    expect(order(unlinked)).toEqual(["conv_short"]);
    expect(unlinked.omitted).toEqual([
      {
        id: "conv_long",
        kind: "convention",
        why: "over_budget",
        tokens: full.items[1]?.tokens,
        left: 100,
      },
      {
        id: "spec",
        kind: "spec",
        why: "over_budget",
        tokens: full.items[0]?.tokens,
        left: 100 - unlinked.budget.used,
      },
    ]);

    // Linked, the spec is cut to what the budget has, and takes all of it.
    const p = pack(view, { budget: { tokens: 400 }, seeds: ["spec"] });
    expect(order(p)).toEqual(["spec"]);
    expect(p.items[0]?.cut).toBe(true);
    expect(p.items[0]?.text.endsWith("\n\n[cut to fit the budget]")).toBe(true);
    expect(p.items[0]?.text).toContain("The ledger is append-only. The ledger");
    expect(p.budget.used).toBeGreaterThan(395);
    expect(p.budget.used).toBeLessThanOrEqual(400);
    expect(estimateTokens(p.text)).toBeLessThanOrEqual(400);
    expect(p.omitted.map((o) => [o.id, o.why])).toEqual([
      ["conv_long", "over_budget"],
      ["conv_short", "over_budget"],
    ]);
    // Too little left to say anything: the seed is left out whole.
    const tiny = pack(view, { budget: { tokens: PACK_LIMITS.minCutTokens - 1 }, seeds: ["spec"] });
    expect(tiny.omitted[0]).toMatchObject({ id: "spec", why: "over_budget" });
    expect(pack(view, { budget: { tokens: 0 } })).toMatchObject({
      items: [],
      text: "",
      budget: { tokens: 0, used: 0 },
      omittedCount: 3,
    });
  });

  it("a few summaries and notes at most, the best matches first", async () => {
    const h = harness();
    // The older a summary, the more it says about the ledger.
    const count = PACK_LIMITS.runSummaries + 3;
    for (let n = 0; n < count; n++)
      await h.service.create(h.by(), {
        recordId: `sum_${n}`,
        kind: "run_summary",
        content: {
          scope: team,
          title: n === 6 ? "Ledger run" : `Run ${n}`,
          body: "ledger ".repeat(Math.max(1, 4 - n)),
          runId: "r_8f2c",
        },
      });
    const p = pack(await h.service.view(), { budget: big, text: "ledger deploys" });
    // By score (9, 4, 3, 2), then the most recent of those that score 1.
    expect(order(p)).toEqual(["sum_6", "sum_0", "sum_1", "sum_2", "sum_7"]);
    expect(p.omitted).toEqual(
      ["sum_5", "sum_4", "sum_3"].map((id) => ({ id, kind: "run_summary", why: "over_limit" })),
    );
    // A summary with none of the words is not related, and is not a candidate at all.
    expect(pack(await h.service.view(), { budget: big, text: "deploys" }).omittedCount).toBe(0);
  });

  it("refuses a request outside its bounds", async () => {
    const view = await (await shelf()).service.view();
    for (const request of [
      { budget: { tokens: -1 } },
      { budget: { tokens: 1.5 } },
      { budget: { tokens: Number.POSITIVE_INFINITY } },
      { budget: {} },
      { budget: big, repository: "nope" },
      { budget: big, paths: ["src"] },
      { budget: big, repository: WEB, paths: ["src/[ab]"] },
      { budget: big, seeds: ["has space"] },
      { budget: big, seeds: Array.from({ length: PACK_LIMITS.seeds + 1 }, (_, i) => `s${i}`) },
      { budget: big, text: "x".repeat(PACK_LIMITS.text + 1) },
      { budget: big, pinned: [{ id: "a", title: "A" }] },
      {
        budget: big,
        pinned: Array.from({ length: PACK_LIMITS.pinned + 1 }, (_, i) => ({
          id: `p${i}`,
          title: "P",
          text: "p",
        })),
      },
    ] as never[])
      expect([request, assemblePack(view, request)]).toEqual([
        request,
        expect.objectContaining({ ok: false, error: "invalid_request" }),
      ]);
  });

  it("is the same pack whenever it is built from the same position", async () => {
    const h = await shelf();
    const request: PackRequest = {
      budget: { tokens: 600 },
      repository: WEB,
      paths: ["billing"],
      seeds: ["spec_invoice"],
      text: "invoice",
    };
    const then = pack(await h.service.view(), request);
    // The log moves on: a revision, a retirement, a new record.
    await h.service.revise(
      h.by(),
      "conv_cents",
      (await h.service.get("conv_cents"))?.digest as never,
      { scope: billing, title: "Money is integer cents", body: "Rewritten." },
    );
    await h.service.retire(
      h.by(),
      "dec_block",
      (await h.service.get("dec_block"))?.digest as never,
    );
    await h.service.create(h.by(), {
      recordId: "conv_new",
      kind: "convention",
      content: { scope: billing, title: "New", body: "New." },
    });
    expect(pack(await h.service.view(), request).digest).not.toBe(then.digest);
    const at = await h.service.at(then.asOf.position);
    expect(at.ok && pack(at.view, request)).toEqual(then);
    const byEvent = await h.service.at(then.asOf.event as never);
    expect(byEvent.ok && pack(byEvent.view, request)).toEqual(then);
    // And on another machine that holds the same log.
    const replica = folded(await h.history()).at(then.asOf.position);
    expect(replica.ok && pack(replica.view, request)).toEqual(then);
  });

  const request = fc.record(
    {
      budget: fc.record({ tokens: fc.integer({ min: 0, max: 1_500 }) }),
      repository: fc.constantFrom(WEB, API),
      seeds: fc.uniqueArray(
        fc.integer({ min: 0, max: 48 }).map((n) => `rec_${n}`),
        { maxLength: 4 },
      ),
      text: fc.array(word, { maxLength: 3 }).map((w) => w.join(" ")),
      pinned: fc.array(
        fc.record({
          id: fc.constantFrom("work_item", "agents_md"),
          title: word,
          text: fc.array(word, { maxLength: 40 }).map((w) => w.join(" ")),
        }),
        { maxLength: 2 },
      ),
    },
    { requiredKeys: ["budget"] },
  );
  const withPaths = fc
    .tuple(request, fc.option(globs, { nil: undefined }))
    .map(([r, paths]) =>
      r.repository && paths ? { ...r, paths } : r,
    ) as fc.Arbitrary<PackRequest>;
  const narrow = { team: 0, repository: 1, paths: 2 } as const;

  it("any request: within the budget, in order, explained, and the same on a replica", async () => {
    await fc.assert(
      fc.asyncProperty(library(), withPaths, async (entries, r) => {
        const h = harness();
        await write(h, entries);
        const view = await h.service.view();
        const p = pack(view, r);
        // The budget holds, item by item and for the text as a whole.
        expect(p.budget.used).toBe(p.items.reduce((sum, item) => sum + item.tokens, 0));
        expect(p.budget.used).toBeLessThanOrEqual(r.budget.tokens);
        expect(estimateTokens(p.text)).toBeLessThanOrEqual(r.budget.tokens);
        expect(p.text).toBe(p.items.map((item) => item.text).join("\n\n"));
        for (const item of p.items) expect(item.tokens).toBe(estimateTokens(`${item.text}\n\n`));
        // In order: by tier; inside a tier of scoped records, narrower scope then better match
        // then more recent.
        for (let i = 1; i < p.items.length; i++) {
          const [a, b] = [p.items[i - 1], p.items[i]] as [(typeof p.items)[0], (typeof p.items)[0]];
          expect(a.tier).toBeLessThanOrEqual(b.tier);
          if (a.tier !== b.tier || a.why.rule !== "scope" || b.why.rule !== "scope") continue;
          const [ra, rb] = [view.get(a.id), view.get(b.id)];
          if (!ra || !rb) throw new Error("a packed record is in the view");
          const key = (rec: typeof ra, score: number) => [
            narrow[rec.content.scope.level],
            score,
            rec.written.position,
          ];
          const [ka, kb] = [key(ra, a.why.score), key(rb, b.why.score)];
          const first = ka.findIndex((value, n) => value !== kb[n]);
          expect((ka[first] as number) > (kb[first] as number)).toBe(true);
        }
        // Only records that stand, each once, as the view holds them; only whole unless linked.
        const packed = p.items.filter((item) => item.source === "record");
        expect(new Set(packed.map((item) => item.id)).size).toBe(packed.length);
        for (const item of packed) {
          const rec = view.get(item.id);
          expect(rec).toMatchObject({
            status: "active",
            supersededBy: [],
            digest: item.digest,
            revision: item.revision,
          });
          if (!item.cut && rec) expect(item.text).toBe(renderRecord(rec));
          if (item.cut) expect(item.tier).toBeLessThanOrEqual(2);
          if (item.why.rule === "scope" && r.repository === undefined)
            expect(rec?.content.scope.level).toBe("team");
        }
        // Explained: every seed is packed or its omission says why; what didn't fit didn't fit.
        expect(p.omittedCount).toBe(p.omitted.length);
        for (const seed of r.seeds ?? [])
          expect(
            p.items.some((item) => item.id === seed) || p.omitted.some((o) => o.id === seed),
          ).toBe(true);
        for (const o of p.omitted) {
          if (o.why === "over_budget") expect(o.tokens as number).toBeGreaterThan(o.left as number);
          if (o.why === "retired") expect(view.get(o.id)?.status).toBe("retired");
          if (o.why === "superseded")
            expect([...(view.get(o.id)?.supersededBy ?? [])].sort()).toEqual(o.supersededBy);
          if (o.why === "missing") expect(view.get(o.id)).toBeUndefined();
        }
        // Deterministic: again from this view, and from the log folded afresh.
        expect(pack(view, r)).toEqual(p);
        expect(pack(folded(await h.history()).view(), r)).toEqual(p);
      }),
      { numRuns: 40 },
    );
  });

  it("fits the budget by any counter, even one that makes a joined text cost more than its parts", async () => {
    // Each text costs its length, and joining texts costs extra: the per-item sums undercount.
    const harsh = (text: string) => text.length + 40 * (text.split("\n\n## ").length - 1);
    await fc.assert(
      fc.asyncProperty(library(12), fc.integer({ min: 0, max: 3_000 }), async (entries, tokens) => {
        const h = harness();
        await write(h, entries);
        const p = pack(await h.service.view(), {
          budget: { tokens },
          repository: WEB,
          estimate: harsh,
        });
        expect(harsh(p.text)).toBeLessThanOrEqual(tokens);
        expect(p.budget.used).toBeLessThanOrEqual(tokens);
      }),
      { numRuns: 30 },
    );
  });
});
