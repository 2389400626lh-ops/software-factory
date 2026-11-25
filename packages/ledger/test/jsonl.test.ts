import { readFileSync } from "node:fs";
import { type EventEnvelope, type LedgerEntry, validate } from "@agentrail/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  compareEntries,
  entriesOf,
  exportJsonl,
  foldLedger,
  importFacts,
  initialLedgerState,
  mergeEntries,
  parseJsonl,
  planImport,
  projectLedger,
  reduceLedger,
} from "../src/index.ts";
import { buildRun, runScript } from "./scenarios.ts";
import { makeLog, repoRoot } from "./support.ts";

/**
 * Entries as machines that saw different amounts of the same runs would export them: every
 * prefix of each run's log yields a version of its entry.
 */
const entryVersions = fc
  .array(runScript, { minLength: 1, maxLength: 4 })
  .map((runs) =>
    runs.flatMap((script, i) => {
      const events = buildRun(i, script).flat();
      let state = initialLedgerState();
      const out: LedgerEntry[] = [];
      for (const event of events) {
        state = reduceLedger(state, event);
        out.push(...entriesOf(state));
      }
      return out;
    }),
  )
  .filter((entries) => entries.length > 0);

/** A few files, each a random subset of the versions, possibly overlapping. */
const files = entryVersions.chain((entries) =>
  fc
    .array(fc.subarray(entries), { minLength: 1, maxLength: 4 })
    .map((parts) => ({ entries, parts })),
);

const example = readFileSync(`${repoRoot}examples/ledger/ledger.jsonl`, "utf8");

describe("export", () => {
  it("is one canonical line per id, sorted by id, ending in a newline", () => {
    const entries = parseJsonl(example).entries;
    const text = exportJsonl([...entries].reverse());
    expect(text).toBe(example);
    expect(text.endsWith("\n")).toBe(true);
    const ids = text
      .trimEnd()
      .split("\n")
      .map((line) => (JSON.parse(line) as LedgerEntry).id);
    expect(ids).toEqual([...ids].sort());
    for (const line of text.trimEnd().split("\n")) {
      expect(line).toBe(canonicalJson(JSON.parse(line)));
    }
  });

  it("gives the same bytes for the same entries in any order, and round-trips", () => {
    fc.assert(
      fc.property(entryVersions, fc.nat(), (entries, seed) => {
        const shuffled = [...entries].sort(
          (a, b) =>
            ((canonicalJson(a).length * 31 + seed) % 7) -
            ((canonicalJson(b).length * 31 + seed) % 7),
        );
        const text = exportJsonl(entries);
        expect(exportJsonl(shuffled)).toBe(text);
        const parsed = parseJsonl(text);
        expect(parsed.problems).toEqual([]);
        expect(parsed.entries).toEqual(mergeEntries(entries));
        expect(exportJsonl(parsed.entries)).toBe(text);
      }),
      { numRuns: 60 },
    );
  });
});

describe("import", () => {
  it("is idempotent: importing the same file again changes nothing", () => {
    fc.assert(
      fc.property(files, ({ parts }) => {
        const [first = [], ...others] = parts;
        let ledger: LedgerEntry[] = mergeEntries(first);
        for (const part of others) {
          const once = planImport(ledger, parseJsonl(exportJsonl(part)).entries);
          const twice = planImport(once.entries, part);
          expect(twice.changed).toEqual([]);
          expect(twice.report.added).toEqual([]);
          expect(twice.report.replaced).toEqual([]);
          expect(twice.entries).toEqual(once.entries);
          ledger = once.entries;
        }
      }),
      { numRuns: 60 },
    );
  });

  it("gives one result for overlapping files in any order, never duplicating an entry", () => {
    fc.assert(
      fc.property(files, ({ parts }) => {
        const forward = parts.reduce<LedgerEntry[]>((l, p) => planImport(l, p).entries, []);
        const backward = [...parts]
          .reverse()
          .reduce<LedgerEntry[]>((l, p) => planImport(l, p).entries, []);
        const all = planImport([], parts.flat()).entries;
        expect(forward).toEqual(backward);
        expect(forward).toEqual(all);
        expect(new Set(forward.map((e) => e.id)).size).toBe(forward.length);
      }),
      { numRuns: 80 },
    );
  });

  it("keeps the most final, then the latest version of each run", () => {
    fc.assert(
      fc.property(entryVersions, (entries) => {
        for (const merged of mergeEntries(entries)) {
          for (const other of entries.filter((e) => e.id === merged.id)) {
            expect(compareEntries(merged, other)).toBeGreaterThanOrEqual(0);
          }
        }
      }),
      { numRuns: 40 },
    );
  });

  it("prefers a decided entry over a pending one with a higher version", () => {
    const [entry] = parseJsonl(example).entries.filter((e) => e.id === "le_ren1");
    const merged = entry as LedgerEntry;
    const pending: LedgerEntry = {
      ...merged,
      version: merged.version + 5,
      outcome: { value: "pending", basis: "none", edits: 0, decidedBy: "none" },
    };
    const plan = planImport([merged], [pending]);
    expect(plan.entries).toEqual([merged]);
    expect(plan.report).toEqual({
      added: [],
      replaced: [],
      unchanged: ["le_ren1"],
      conflicts: [],
      rejected: [],
    });
  });

  it("reports a conflict (same id and version, different content) and resolves it the same way from either side", () => {
    const [entry] = parseJsonl(example).entries.filter((e) => e.id === "le_c0p1");
    const a = entry as LedgerEntry;
    const b: LedgerEntry = { ...a, cost: { ...a.cost, usd: 0.75 } };
    const ab = planImport([a], [b]);
    const ba = planImport([b], [a]);
    expect(ab.entries).toEqual(ba.entries);
    expect(ab.report.conflicts).toHaveLength(1);
    expect(ba.report.conflicts).toHaveLength(1);
    const winner = ab.entries[0];
    expect(ab.report.conflicts[0]?.kept).toBe(winner === b ? "incoming" : "current");
    expect(ba.report.conflicts[0]?.kept).toBe(winner === a ? "incoming" : "current");
    // Inside one file, too.
    expect(planImport([], [a, b]).report.conflicts).toHaveLength(1);
  });

  it("reports what it added, replaced and left alone", () => {
    const entries = parseJsonl(example).entries;
    const older = {
      ...(entries[1] as LedgerEntry),
      version: 1,
      updatedAt: "2026-11-01T00:00:00.000Z",
    };
    const plan = planImport([older, entries[2] as LedgerEntry], entries);
    expect(plan.report.replaced).toEqual([
      { id: older.id, from: 1, to: (entries[1] as LedgerEntry).version },
    ]);
    expect(plan.report.unchanged).toEqual([(entries[2] as LedgerEntry).id]);
    expect(plan.report.added).toHaveLength(entries.length - 2);
    expect(plan.changed.map((e) => e.id)).toEqual(
      entries.filter((_, i) => i !== 2).map((e) => e.id),
    );
    expect(plan.entries).toEqual(entries);
  });

  it("appends ledger.entry_imported events that are catalog-valid and rebuild the same ledger", () => {
    const entries = parseJsonl(example).entries;
    const plan = planImport([], entries);
    const log = makeLog("laptop");
    const events: EventEnvelope[] = importFacts(plan.changed, {
      name: "ledger-11873042.jsonl",
      digest: `sha256:${"ab".repeat(32)}`,
    }).map((fact) =>
      log.emit(fact.type, "ledger:import", fact.payload, { actor: { kind: "user", id: "alice" } }),
    );
    for (const event of events) {
      const result = validate("Event", event);
      expect(result.ok ? [] : result.errors).toEqual([]);
    }
    expect(projectLedger(events)).toEqual(entries);
    expect(entriesOf(foldLedger([...events, ...events]))).toEqual(entries);
  });
});

describe("parsing", () => {
  it("skips blank lines, accepts CRLF, and reports bad lines by number", () => {
    const [first, second] = example.trimEnd().split("\n");
    const text = [
      first,
      "",
      "{not json",
      JSON.stringify({ ...JSON.parse(second as string), surprise: 1 }),
      second,
      "",
    ].join("\r\n");
    const { entries, problems } = parseJsonl(text);
    expect(entries.map((e) => e.id)).toEqual([
      (JSON.parse(first as string) as LedgerEntry).id,
      (JSON.parse(second as string) as LedgerEntry).id,
    ]);
    expect(problems.map((p) => [p.line, p.message.split(":")[0]])).toEqual([
      [3, "not JSON"],
      [4, "not a valid LedgerEntry"],
    ]);
    expect(problems[1]?.issues?.[0]).toMatchObject({
      keyword: "additionalProperties",
      params: { additionalProperty: "surprise" },
    });
  });
});

describe("examples/ledger/ledger.jsonl", () => {
  const entries = example
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as LedgerEntry);

  it("validates, and covers every outcome but abandoned, both provenances and every source kind", () => {
    for (const entry of entries) {
      const result = validate("LedgerEntry", entry);
      expect(result.ok ? [] : result.errors, entry.id).toEqual([]);
    }
    expect(new Set(entries.map((e) => e.outcome.value))).toEqual(
      new Set(["accepted_untouched", "accepted_after_edits", "rejected", "reverted", "pending"]),
    );
    expect(new Set(entries.map((e) => e.provenance.kind))).toEqual(
      new Set(["coordinator", "github_action"]),
    );
    expect(new Set(entries.map((e) => e.source.kind))).toEqual(
      new Set(["harness", "bot", "human"]),
    );
  });

  it("rejects an unknown field in every object (closed objects)", () => {
    let probed = 0;
    for (const entry of entries) {
      const doc = structuredClone(entry) as unknown;
      const probe = (node: unknown, pointer: string): void => {
        if (Array.isArray(node)) {
          node.forEach((item, i) => {
            probe(item, `${pointer}/${i}`);
          });
          return;
        }
        if (node === null || typeof node !== "object") return;
        const target = node as Record<string, unknown>;
        target.zz_unknown = 1;
        expect(validate("LedgerEntry", doc).ok, `${entry.id}${pointer}`).toBe(false);
        delete target.zz_unknown;
        probed += 1;
        for (const [key, child] of Object.entries(target)) probe(child, `${pointer}/${key}`);
      };
      probe(doc, "");
    }
    expect(probed).toBeGreaterThan(50);
  });
});
