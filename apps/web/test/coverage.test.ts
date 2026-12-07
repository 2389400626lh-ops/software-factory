import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { toRunDetail } from "../src/data/contract-map.ts";
import { createFixtureClient } from "../src/data/fixture-client.ts";
import { generateFixtures } from "../src/data/fixtures.ts";
import { FactoryProvider } from "../src/data/react.tsx";
import { coverageOf } from "../src/model/coverage.ts";
import type { RunDetail } from "../src/model/types.ts";
import { DecisionTab } from "../src/screens/run/DecisionTab.tsx";
import { exampleDetail } from "./contract-fixtures.ts";
import { manualScheduler, NOW } from "./helpers.ts";

const G = (head: string) => `${head}${"0".repeat(40 - head.length)}`;

const within = (el: ReactNode) => {
  const client = createFixtureClient({ scheduler: manualScheduler() });
  // biome-ignore lint/correctness/noChildrenProp: FactoryProvider requires children in its props type.
  return renderToStaticMarkup(createElement(FactoryProvider, { client, children: el }));
};

describe("coverageOf", () => {
  it("names the head and base the gates ran on, and what they don't cover", () => {
    const run = toRunDetail(exampleDetail());
    const c = coverageOf(run);
    expect(c).toMatchObject({ version: 2, headSha: G("7c2e1d4"), isolation: "microvm" });
    expect(c?.text).toBe(
      "These results are for version 2, head 7c2e1d4, built on main @ 91b0c2f. Commits main gained after 91b0c2f are not covered.",
    );
    // The example workflow ends with a verify_live stage
    expect(c?.later).toEqual([
      {
        when: "after_merge",
        text: "After the merge, live checks watch the merged commit on main.",
      },
    ]);
  });

  it("lists the checks that run later on other commits", () => {
    const run: RunDetail = {
      ...toRunDetail(exampleDetail()),
      mergeQueued: { since: NOW },
      liveWatch: { since: NOW, gates: ["error_rate"] },
    };
    expect(coverageOf(run)?.later).toEqual([
      {
        when: "merge_queue",
        text: "The merge queue runs the forge's required checks on the merge-group commit: this change on top of the latest main.",
      },
      {
        when: "after_merge",
        text: "After the merge, error_rate is watched on the merged commit on main.",
      },
    ]);
  });

  it("knows a verify_live stage is coming before it starts", () => {
    const example = toRunDetail(exampleDetail());
    const run: RunDetail = {
      ...example,
      stages: example.stages.filter((s) => s.kind !== "verify_live"),
    };
    expect(coverageOf(run)?.later).toEqual([]);
    const withLive: RunDetail = {
      ...run,
      stages: [...run.stages, { id: "watch", kind: "verify_live", state: "pending" }],
    };
    expect(coverageOf(withLive)?.later.map((l) => l.when)).toEqual(["after_merge"]);
    const skipped: RunDetail = {
      ...run,
      stages: [...run.stages, { id: "watch", kind: "verify_live", state: "skipped" }],
    };
    expect(coverageOf(skipped)?.later).toEqual([]);
  });

  it("is absent without an artifact", () => {
    const { artifact: _none, ...run } = toRunDetail(exampleDetail());
    expect(coverageOf(run as RunDetail)).toBeUndefined();
  });
});

describe("the Decision tab's evidence", () => {
  it("states the covered commit and links each check's evidence", () => {
    const html = within(
      createElement(DecisionTab, { run: toRunDetail(exampleDetail()), onTab: () => {} }),
    );
    expect(html).toContain(`data-head="${G("7c2e1d4")}"`);
    expect(html).toContain("Commits main gained after 91b0c2f are not covered.");
    expect(html).toContain('aria-label="Evidence for tests"');
    expect(html).toContain("JUnit report");
  });

  it("renders the stale-approval panel for the fixture run", () => {
    const run = generateFixtures({ now: NOW }).runs.find((r) => r.id === "r_471b");
    if (!run) throw new Error("fixture r_471b is missing");
    const html = within(createElement(DecisionTab, { run, onTab: () => {} }));
    expect(html).toContain("Changed since");
    expect(html).toContain("Checks on the new version");
  });
});
