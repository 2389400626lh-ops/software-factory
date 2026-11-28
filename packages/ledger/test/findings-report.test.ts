/**
 * The findings report as an Inbox row (P2-44): a standalone `FindingsReportInboxItem`, built from
 * what `findings.reported` records. It names no run, so it is never an `InboxItem`.
 */
import { validateRef } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { findingsReportItem } from "../src/index.ts";

const row = {
  reportId: "findings_2026-11-16_2026-11-23",
  window: { from: "2026-11-16T00:00:00.000Z", to: "2026-11-23T00:00:00.000Z" },
  markdown: `sha256:${"7".repeat(64)}`,
  json: `sha256:${"8".repeat(64)}`,
  findings: 7,
  at: "2026-11-23T01:00:00.000Z",
};

describe("findingsReportItem", () => {
  it("is a FindingsReportInboxItem that the contract accepts", () => {
    const item = findingsReportItem(row, { mine: true });
    expect(validateRef("inbox-item.schema.json#/$defs/FindingsReportInboxItem", item).ok).toBe(
      true,
    );
  });

  it("names the report, its window and its two blobs", () => {
    const item = findingsReportItem(row, { mine: false });
    expect(item).toMatchObject({
      id: row.reportId,
      kind: "findings_report",
      since: row.at,
      mine: false,
      report: {
        reportId: row.reportId,
        window: row.window,
        markdown: row.markdown,
        json: row.json,
        findings: 7,
      },
    });
  });

  it("says in one sentence how many findings there were and which week", () => {
    expect(findingsReportItem(row, { mine: true }).why).toBe(
      "7 findings in the week to 23 November",
    );
    expect(findingsReportItem({ ...row, findings: 1 }, { mine: true }).why).toBe(
      "1 finding in the week to 23 November",
    );
    expect(findingsReportItem({ ...row, findings: 0 }, { mine: true }).why).toBe(
      "No findings in the week to 23 November",
    );
  });

  it("is for maintainers and admins unless told otherwise, and opens the report", () => {
    const item = findingsReportItem(row, { mine: true });
    expect(item.audience).toEqual(["maintainer", "admin"]);
    expect(item.actions.map((a) => a.id)).toEqual(["open"]);
    expect(findingsReportItem(row, { mine: true, audience: ["admin"] }).audience).toEqual([
      "admin",
    ]);
  });
});
