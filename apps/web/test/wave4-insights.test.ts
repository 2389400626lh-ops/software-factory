/**
 * Wave 4 (P2-43), Insights by group: the ledger asked for one directory group (`group`), and the
 * picker that chooses it. Each entry counts once in every group that owned its repository when its
 * run finished (the cut itself is property-tested in wave4-model.test.ts).
 */

import { readFileSync } from "node:fs";
import type { LedgerEntry } from "@agentrail/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { GroupPicker } from "../src/components/team/GroupPicker.tsx";
import { createFixtureClient } from "../src/data/fixture-client.ts";
import { insightsView, ledgerNow } from "../src/model/insights.ts";
import { InsightsBody } from "../src/screens/InsightsScreen.tsx";
import { exampleLedger } from "./contract-fixtures.ts";
import { manualScheduler, NOW } from "./helpers.ts";
import { textOf } from "./wave4-render.ts";

describe("Insights by group", () => {
  it("a group's insights are computed over its own entries only", async () => {
    const client = createFixtureClient({ team: true, scheduler: manualScheduler() });
    const all = await client.listLedger();
    const web = await client.listLedger({ group: ["demo/web"] });
    const sre = await client.listLedger({ group: ["sre"] });
    expect(web.every((e) => e.groups?.includes("demo/web"))).toBe(true);
    const runs = (entries: typeof all) =>
      insightsView(entries, ledgerNow(entries, NOW)).span.totals.runs;
    expect(runs(web)).toBe(web.length);
    // An entry of both groups counts in each: the groups add up to more than everyone
    const both = all.filter((e) => e.groups?.length === 2).length;
    expect(both).toBeGreaterThan(0);
    expect(web.length + sre.length).toBe(all.length + both);
  });

  it("the picker offers everyone and each group, and says what a group's numbers cover", () => {
    const groups = new Map([
      ["demo/web", "Web"],
      ["sre", "SRE"],
    ]);
    const everyone = renderToStaticMarkup(
      createElement(GroupPicker, { groups, value: "", onChange: () => {} }),
    );
    expect(everyone).toContain('data-group-picker="all"');
    for (const label of ["Everyone", "Web", "SRE"]) expect(textOf(everyone)).toContain(label);
    const web = renderToStaticMarkup(
      createElement(GroupPicker, { groups, value: "demo/web", onChange: () => {} }),
    );
    expect(web).toContain('data-group-picker="demo/web"');
    expect(textOf(web)).toContain("a run of two groups counts in each");
  });
});

it("shows recent merges without offering Undo in Insights", async () => {
  const sample = exampleLedger[0];
  if (!sample) throw new Error("expected a sample ledger entry");
  const entries: LedgerEntry[] = [
    {
      ...sample,
      outcome: {
        value: "accepted_untouched",
        basis: "change_merged",
        edits: 0,
        decidedBy: "human",
      },
    },
  ];
  const markup = renderToStaticMarkup(
    createElement(InsightsBody, {
      view: insightsView(entries, ledgerNow(entries, NOW)),
      entries,
      source: "fixture ledger",
      picker: null,
    }),
  );
  expect(markup).toContain("Recent merges");
  expect(markup).toContain("Merged PR");
  expect(markup.includes('aria-label="Undo:')).toBe(false);
});

it("uses a factory label in the sidebar header", () => {
  const shell = readFileSync(new URL("../src/shell/Shell.tsx", import.meta.url), "utf8");
  const sidebar = shell.match(/className="sf-nav__team">(.*?)<\/div>/s)?.[1] ?? "";
  expect(sidebar).toMatch(/\bFactory\b/);
});
