import type { ContextRecordKind } from "@agentrail/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  RECORD_KINDS,
  SEARCH_LIMITS,
  type SearchHit,
  type SearchQuery,
  searchContext,
} from "../src/index.ts";
import { API, harness, library, WEB, word, write } from "./helpers.ts";

const team = { level: "team" } as const;
const record = (title: string, body: string, extra: object = {}) =>
  ({ scope: team, title, body, ...extra }) as never;

async function shelf() {
  const h = harness();
  const add = async (id: string, kind: ContextRecordKind, content: never) => {
    h.clock.now += 1_000;
    expect(await h.service.create(h.by(), { recordId: id, kind, content })).toMatchObject({
      ok: true,
    });
  };
  await add(
    "conv_cents",
    "convention",
    record("Money is integer cents", "Never a float. Invoices sum cents.", {
      scope: { level: "paths", repository: WEB, paths: ["billing/**"] },
      tags: ["billing", "money"],
    }),
  );
  await add(
    "dec_sqlite",
    "decision",
    record("Ledger in SQLite", "One file per tenant.", {
      scope: { level: "repository", repository: WEB },
      tags: ["storage"],
    }),
  );
  await add(
    "dec_pg",
    "decision",
    record("Ledger in Postgres", "Tenants share a database; the ledger rows carry the tenant.", {
      scope: { level: "repository", repository: WEB },
      tags: ["storage"],
      relations: [{ type: "supersedes", target: "dec_sqlite" }],
    }),
  );
  await add(
    "run_deploy",
    "runbook",
    record("Deploying the API", "Roll the ledger migration first.", {
      scope: { level: "repository", repository: API },
    }),
  );
  await add("note_friday", "note", record("Deploys freeze on Fridays", "After 14:00."));
  await add(
    "sum_1",
    "run_summary",
    record("Fixed invoice rounding", "Totals summed rounded lines.", {
      scope: { level: "paths", repository: WEB, paths: ["billing/invoice.ts"] },
      runId: "r_8f2c",
    }),
  );
  return h;
}
const ids = (page: { ok: boolean; hits?: SearchHit[] }) => page.hits?.map((hit) => hit.record.id);

describe("search", () => {
  it("finds by kind, scope, tag, run and text, newest first, without retired or superseded records", async () => {
    const h = await shelf();
    const search = async (query: SearchQuery) => ids(await h.service.search(query));
    expect(await search({})).toEqual([
      "sum_1",
      "note_friday",
      "run_deploy",
      "dec_pg",
      "conv_cents",
    ]);
    expect(await search({ kinds: ["decision"] })).toEqual(["dec_pg"]);
    expect(await search({ kinds: ["decision"], include: { superseded: true } })).toEqual([
      "dec_pg",
      "dec_sqlite",
    ]);
    expect(await search({ kinds: ["decision", "runbook"] })).toEqual(["run_deploy", "dec_pg"]);
    // What applies to a repository: its own records, its paths' records, and the team's.
    expect(await search({ repository: WEB })).toEqual([
      "sum_1",
      "note_friday",
      "dec_pg",
      "conv_cents",
    ]);
    expect(await search({ repository: API })).toEqual(["note_friday", "run_deploy"]);
    expect(await search({ repository: WEB, paths: ["billing/invoice.ts"] })).toEqual([
      "sum_1",
      "note_friday",
      "dec_pg",
      "conv_cents",
    ]);
    expect(await search({ repository: WEB, paths: ["billing/tax.ts"] })).toEqual([
      "note_friday",
      "dec_pg",
      "conv_cents",
    ]);
    expect(await search({ repository: WEB, paths: ["docs"] })).toEqual(["note_friday", "dec_pg"]);
    expect(await search({ repository: WEB, level: "paths" })).toEqual(["sum_1", "conv_cents"]);
    expect(await search({ level: "team" })).toEqual(["note_friday"]);
    expect(await search({ tags: ["storage"] })).toEqual(["dec_pg"]);
    expect(await search({ tags: ["billing", "money"] })).toEqual(["conv_cents"]);
    expect(await search({ tags: ["billing", "storage"] })).toEqual([]);
    expect(await search({ runId: "r_8f2c" })).toEqual(["sum_1"]);
    // Text: every word, anywhere, any case; the title counts most.
    expect(await search({ text: "LEDGER" })).toEqual(["dec_pg", "run_deploy"]);
    expect(await search({ text: "ledger tenant" })).toEqual(["dec_pg"]);
    expect(await search({ text: "ledger, deploying!" })).toEqual(["run_deploy"]);
    expect(await search({ text: "cents" })).toEqual(["conv_cents"]);
    expect(await search({ text: "nothing-like-this" })).toEqual([]);

    const pg = (await h.service.get("dec_pg"))?.digest as never;
    await h.service.retire(h.by(), "dec_pg", pg);
    expect(await search({ kinds: ["decision"] })).toEqual(["dec_sqlite"]);
    expect(await search({ kinds: ["decision"], include: { retired: true } })).toEqual([
      "dec_pg",
      "dec_sqlite",
    ]);
  });

  it("gives hits a score, the words found and one line of the body, never the body", async () => {
    const h = harness();
    const long = `${"Preamble. ".repeat(40)}The ledger\n\n is   append-only. ${"Tail. ".repeat(80)}`;
    await h.service.create(h.by(), {
      recordId: "s_1",
      kind: "spec",
      content: record("Ledger spec", long, { tags: ["ledger"] }),
    });
    const page = await h.service.search({ text: "Ledger append" });
    if (!page.ok) throw new Error(page.detail);
    const [hit] = page.hits;
    expect(hit).toMatchObject({ score: 8 + 4 + 1 + 1, matched: ["ledger", "append"] });
    expect(hit?.record).toMatchObject({
      id: "s_1",
      kind: "spec",
      title: "Ledger spec",
      scope: team,
      tags: ["ledger"],
      revision: 1,
    });
    expect(hit?.record).not.toHaveProperty("content");
    expect(hit?.snippet).toMatch(/^….*The ledger is append-only\. Tail\./);
    expect(hit?.snippet.length).toBeLessThanOrEqual(SEARCH_LIMITS.snippet);
    expect(JSON.stringify(page).length).toBeLessThan(1_500);
  });

  it("refuses a query outside its bounds", async () => {
    const h = await shelf();
    for (const query of [
      { limit: 0 },
      { limit: -3 },
      { limit: 1.5 },
      { limit: Number.NaN },
      { limit: Number.POSITIVE_INFINITY },
      { text: "x".repeat(SEARCH_LIMITS.text + 1) },
      { kinds: ["poem"] },
      { repository: "nope" },
      { paths: ["src"] },
      { repository: WEB, paths: ["src/{a,b}"] },
      { repository: WEB, paths: [] },
      { level: "galaxy" },
      { tags: Array.from({ length: SEARCH_LIMITS.tags + 1 }, (_, i) => `t${i}`) },
      { runId: "nope" },
      { cursor: "abc" },
      { cursor: "999:0" },
    ] as never[])
      expect([query, await h.service.search(query)]).toEqual([
        query,
        expect.objectContaining({ ok: false, error: "invalid_query" }),
      ]);
    // Only the first words of a long text are searched for.
    const many = Array.from({ length: 12 }, (_, i) => `w${i}`).join(" ");
    const page = await h.service.search({ text: `ledger ${many}` });
    expect(page.ok && page.total).toBe(0);
    const head = searchContext(await h.service.view(), { text: `${many} ledger` });
    expect(head.ok && head.total).toBe(0);
  });

  it("pages at the position the first page was read at, whatever is written meanwhile", async () => {
    const h = await shelf();
    const first = await h.service.search({ limit: 2 });
    if (!first.ok) throw new Error(first.detail);
    expect(ids(first)).toEqual(["sum_1", "note_friday"]);
    expect(first).toMatchObject({ total: 5, position: 6, nextCursor: "6:2" });
    // A new record, and one of the next page's retired, between the pages.
    await h.service.create(h.by(), {
      recordId: "note_new",
      kind: "note",
      content: record("New", "New."),
    });
    await h.service.retire(
      h.by(),
      "run_deploy",
      (await h.service.get("run_deploy"))?.digest as never,
    );
    const second = await h.service.search({ limit: 2, cursor: first.nextCursor as string });
    expect(ids(second)).toEqual(["run_deploy", "dec_pg"]);
    const third = await h.service.search({
      limit: 2,
      cursor: (second.ok && second.nextCursor) as string,
    });
    expect(ids(third)).toEqual(["conv_cents"]);
    expect(third.ok && third.nextCursor).toBeUndefined();
    expect(ids(await h.service.search({ limit: 2 }))).toEqual(["note_new", "sum_1"]);
    // A view at another position doesn't take the cursor.
    expect(searchContext(await h.service.view(), { cursor: "6:2" })).toMatchObject({ ok: false });
  });

  it("never returns more than the limit, nor more than the most a page may hold", async () => {
    const h = harness();
    for (let n = 0; n < SEARCH_LIMITS.maxLimit + 30; n++)
      await h.service.create(h.by(), {
        recordId: `n_${n}`,
        kind: "note",
        content: record(`Note ${n}`, "ledger"),
      });
    const sizes: number[] = [];
    let cursor: string | undefined;
    do {
      const page = await h.service.search({
        limit: 10_000,
        text: "ledger",
        ...(cursor ? { cursor } : {}),
      });
      if (!page.ok) throw new Error(page.detail);
      expect(page.total).toBe(SEARCH_LIMITS.maxLimit + 30);
      sizes.push(page.hits.length);
      cursor = page.nextCursor;
    } while (cursor);
    expect(sizes).toEqual([SEARCH_LIMITS.maxLimit, 30]);
    const page = await h.service.search({});
    expect(page.ok && page.hits.length).toBe(SEARCH_LIMITS.defaultLimit);
  });

  it("any query: pages are bounded and ordered, and together hold each match once", async () => {
    const query = fc.record(
      {
        kinds: fc.uniqueArray(fc.constantFrom(...RECORD_KINDS), { minLength: 1, maxLength: 3 }),
        repository: fc.constantFrom(WEB, API),
        level: fc.constantFrom("team", "repository", "paths"),
        tags: fc.uniqueArray(word, { maxLength: 2 }),
        text: fc.array(word, { maxLength: 3 }).map((w) => w.join(" ")),
        include: fc.record({ retired: fc.boolean(), superseded: fc.boolean() }),
        limit: fc.integer({ min: 1, max: 400 }),
      },
      { requiredKeys: [] },
    );
    await fc.assert(
      fc.asyncProperty(library(), query, async (entries, q) => {
        const h = harness();
        await write(h, entries);
        const view = await h.service.view();
        const size = Math.min(q.limit ?? SEARCH_LIMITS.defaultLimit, SEARCH_LIMITS.maxLimit);
        const hits: SearchHit[] = [];
        let total = -1;
        for (let cursor: string | undefined, pages = 0; pages === 0 || cursor; pages++) {
          const page = searchContext(view, { ...q, ...(cursor ? { cursor } : {}) } as SearchQuery);
          if (!page.ok) throw new Error(page.detail);
          expect(page.hits.length).toBeLessThanOrEqual(size);
          // Every page but the last is full.
          if (page.nextCursor) expect(page.hits.length).toBe(size);
          total = page.total;
          hits.push(...page.hits);
          cursor = page.nextCursor;
        }
        expect(hits.length).toBe(total);
        expect(new Set(hits.map((hit) => hit.record.id)).size).toBe(total);
        // Ordered: by score, then the most recently written, then by id.
        for (let i = 1; i < hits.length; i++) {
          const [a, b] = [hits[i - 1] as SearchHit, hits[i] as SearchHit];
          expect(a.score).toBeGreaterThanOrEqual(b.score);
          if (a.score === b.score)
            expect(a.record.written.position).toBeGreaterThan(b.record.written.position);
        }
        // Exactly the records an independent reading of the query picks.
        const terms = [...new Set((q.text ?? "").split(" ").filter(Boolean))];
        const expected = view.records().filter((r) => {
          const c = r.content;
          const text = `${c.title}\n${c.body}\n${(c.tags ?? []).join("\n")}`.toLowerCase();
          return (
            (!q.kinds || q.kinds.includes(r.kind)) &&
            (q.include?.retired || r.status === "active") &&
            (q.include?.superseded || r.supersededBy.length === 0) &&
            (!q.level || c.scope.level === q.level) &&
            (!q.repository || c.scope.level === "team" || c.scope.repository === q.repository) &&
            (q.tags ?? []).every((tag) => c.tags?.includes(tag)) &&
            terms.every((term) => text.includes(term))
          );
        });
        expect(hits.map((hit) => hit.record.id).sort()).toEqual(expected.map((r) => r.id).sort());
        for (const hit of hits) {
          expect(hit.snippet.length).toBeLessThanOrEqual(SEARCH_LIMITS.snippet);
          expect(hit.score > 0).toBe(terms.length > 0);
        }
      }),
      { numRuns: 40 },
    );
  });
});
