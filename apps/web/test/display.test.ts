/**
 * Display bugs found by the WebKit check (apps/mac/docs/webkit-check.md, P1-25b): a page rendered
 * while hidden, the Runs table's columns and the Runs board's width.
 */
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DataTable } from "../src/components/ui/data-table.tsx";
import { holdStillWhileHidden, REDUCED_MOTION } from "../src/lib/still.ts";
import { BOARD_COLUMNS } from "../src/model/states.ts";
import { RUNS_COLUMNS } from "../src/screens/runs-columns.ts";

const css = readFileSync(new URL("../src/styles/app.css", import.meta.url), "utf8");

function fakePage(visibility: DocumentVisibilityState) {
  const listeners = new Set<() => void>();
  const doc = {
    visibilityState: visibility,
    documentElement: { dataset: {} as DOMStringMap },
    addEventListener: (_: "visibilitychange", fn: () => void) => listeners.add(fn),
    removeEventListener: (_: "visibilitychange", fn: () => void) => listeners.delete(fn),
  };
  const real = (query: string) => ({ matches: false, media: query }) as unknown as MediaQueryList;
  const win = { matchMedia: real };
  const show = () => {
    doc.visibilityState = "visible";
    for (const fn of [...listeners]) fn();
  };
  return { doc, win, real, show, listeners };
}

describe("a page rendered while hidden", () => {
  it("holds motion still until it is first shown", () => {
    const page = fakePage("hidden");
    holdStillWhileHidden(page.doc, page.win);
    expect(page.doc.documentElement.dataset.still).toBe("");
    expect(page.win.matchMedia(REDUCED_MOTION).matches).toBe(true);
    expect(page.win.matchMedia("(prefers-reduced-motion:  reduce)").matches).toBe(true);
    expect(page.win.matchMedia("(prefers-color-scheme: dark)").matches).toBe(false);

    page.show();
    expect(page.doc.documentElement.dataset.still).toBeUndefined();
    expect(page.win.matchMedia).toBe(page.real);
    expect(page.win.matchMedia(REDUCED_MOTION).matches).toBe(false);
    expect(page.listeners.size).toBe(0);
  });

  it("changes nothing on a page that is visible when it starts", () => {
    const page = fakePage("visible");
    holdStillWhileHidden(page.doc, page.win);
    expect(page.doc.documentElement.dataset.still).toBeUndefined();
    expect(page.win.matchMedia).toBe(page.real);
    expect(page.listeners.size).toBe(0);
  });

  it("ends every CSS animation and transition at once while held (app.css)", () => {
    const rule = css.match(/:root\[data-still\] \*,[^{]*\{([^}]*)\}/);
    expect(rule?.[0]).toContain(":root[data-still] *::before");
    for (const declaration of [
      "animation-duration: 0s !important",
      "animation-delay: 0s !important",
      "transition-duration: 0s !important",
      "transition-delay: 0s !important",
    ])
      expect(rule?.[1]).toContain(declaration);
  });
});

describe("the Runs table", () => {
  const markup = renderToStaticMarkup(
    createElement(DataTable, {
      title: "Runs",
      columns: RUNS_COLUMNS,
      rows: [
        {
          id: "r_1",
          title: "Bump eslint to 9.x",
          template: "verify.pull-request v1",
          state: "blocked",
          risk: "low",
          gates: "1/7",
          cost: 0,
          agent: "0m",
          updated: "2h ago",
        },
      ],
      editable: false,
    }),
  );

  it("draws one checkbox per row and no empty logo square beside it", () => {
    expect(markup).toContain("Bump eslint to 9.x");
    expect(markup).not.toMatch(/class="ui-dt__logo/);
    expect(RUNS_COLUMNS.some((c) => c.type === "title")).toBe(false);
  });

  it("gives every narrow column room for its whole header", () => {
    // A header cell spends ~50px on its padding, the gap and the sort arrow; a 13–14px label
    // needs at most ~8px a character.
    const tooNarrow = RUNS_COLUMNS.filter((c) => c.key !== "title")
      .filter((c) => !(Number(/^(\d+)px$/.exec(c.width ?? "")?.[1]) >= 50 + c.label.length * 8))
      .map((c) => c.label);
    expect(tooNarrow).toEqual([]);
    // Run has no width: it takes what is left, and grows with the window
    expect(RUNS_COLUMNS.find((c) => c.key === "title")?.width).toBeUndefined();
  });
});

describe("the Runs board", () => {
  const MIN = 220;
  const GAP = 12;
  const steps = [
    ...css.matchAll(
      /@container \(min-width: (\d+)px\) \{\s*\.sf-board \{\s*--sf-board-cols: (\d+);/g,
    ),
  ].map((m) => ({ width: Number(m[1]), cols: Number(m[2]) }));

  it("shows only whole columns, each at least 220px wide", () => {
    expect(css).toMatch(
      /grid-auto-columns: calc\(\(100% - \(var\(--sf-board-cols\) - 1\) \* 12px\) \/ var\(--sf-board-cols\)\)/,
    );
    expect(steps.map((s) => s.cols)).toEqual([2, 3, 4, 5, 6]);
    for (const { width, cols } of steps) expect(width).toBe(cols * MIN + (cols - 1) * GAP);
    expect(steps.at(-1)?.cols).toBe(BOARD_COLUMNS.length);
  });

  it("fits four whole columns beside the nav in a 1280px window", () => {
    const nav = Number(/grid-template-columns: (\d+)px minmax\(0, 1fr\)/.exec(css)?.[1]);
    const padding = Number(/\.sf-page \{[^}]*padding: (\d+)px/.exec(css)?.[1]);
    const scrollbar = 15;
    const board = 1280 - nav - 2 * padding - scrollbar;
    const cols = steps.filter((s) => s.width <= board).at(-1)?.cols;
    expect(cols).toBe(4);
  });
});
