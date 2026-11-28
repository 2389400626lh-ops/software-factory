/**
 * Wave 4 (P2-43), the findings report beside the Inbox's run rows (`findingsReports`, P2-44): its
 * row, shown in Mine only to its audience, and the report read from its Markdown blob, rendered as
 * React elements (nothing in the blob is ever HTML).
 */
import type { FindingsReportInboxItem } from "@agentrail/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FindingsReportBody, FindingsReportRow } from "../src/components/agent/FindingsReport.tsx";
import { demoFindings, FINDINGS_MARKDOWN } from "../src/data/demo/wave4-team.ts";
import { createFixtureClient } from "../src/data/fixture-client.ts";
import { showsReport } from "../src/model/findings.ts";
import { manualScheduler, NOW } from "./helpers.ts";
import { renderWithin, textOf } from "./wave4-render.ts";

const report = (mine: boolean): FindingsReportInboxItem => {
  const r = demoFindings(mine).reports[0];
  if (!r) throw new Error("no demo report");
  return r;
};

describe("the findings report in the Inbox", () => {
  it("is a row of its own, linking to the report", async () => {
    const client = createFixtureClient({ team: true, scheduler: manualScheduler() });
    const html = await renderWithin(client, () =>
      createElement(FindingsReportRow, { item: report(true), now: NOW }),
    );
    expect(html).toContain('data-findings-report="fr_2026-11-17"');
    expect(html).toContain('href="/findings/fr_2026-11-17"');
    expect(textOf(html)).toContain("4 findings");
    expect(textOf(html)).toContain("17 November to 23 November");
    expect(textOf(html)).not.toContain("for maintainers and admins");
  });

  it("shows in Team to everyone, and in Mine to its audience only", () => {
    expect(showsReport(report(true), "mine")).toBe(true);
    expect(showsReport(report(false), "mine")).toBe(false);
    expect(showsReport(report(false), "team")).toBe(true);
  });

  it("renders the report's Markdown as elements, never as HTML", () => {
    const html = renderToStaticMarkup(
      createElement(FindingsReportBody, { item: report(true), markdown: FINDINGS_MARKDOWN }),
    );
    expect(textOf(html)).toContain("Failures that keep coming back");
    const hostile = renderToStaticMarkup(
      createElement(FindingsReportBody, {
        item: report(true),
        markdown: "# Report\n\n<script>alert(1)</script> [x](javascript:alert(1))",
      }),
    );
    expect(hostile).not.toContain("<script>");
    expect(hostile).not.toContain('href="javascript:');
  });
});
