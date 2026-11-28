/**
 * The findings report as an Inbox row (Phase 2, P2-44): the `FindingsReportInboxItem` that the
 * findings route serves, built from what `findings.reported` recorded. The report names no run,
 * so the row is standalone, never an `InboxItem` (ADR-0019's Wave 4-0 notes).
 */

import type { FindingsReportInboxItem, Role, Timestamp } from "@agentrail/contracts";

/** What `findings.reported` records, with the event's time. */
export type FindingsReportRow = {
  readonly reportId: string;
  readonly window: { readonly from: Timestamp; readonly to: Timestamp };
  /** The blob hashes of the report as Markdown and as JSON. */
  readonly markdown: string;
  readonly json: string;
  readonly findings: number;
  /** When the event was recorded (`occurredAt`). */
  readonly at: Timestamp;
};

export type FindingsReportItemOptions = {
  /** True when the viewer holds one of the audience's roles. */
  readonly mine: boolean;
  /** Who the report is for. Default: maintainers and admins (team mode). */
  readonly audience?: readonly Role[];
};

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/** A UTC date as "23 November", the way the week is named in the row's sentences. */
const dayAndMonth = (iso: string): string => {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
};

export function findingsReportItem(
  row: FindingsReportRow,
  options: FindingsReportItemOptions,
): FindingsReportInboxItem {
  const week = `the week to ${dayAndMonth(row.window.to)}`;
  const why =
    row.findings === 0
      ? `No findings in ${week}`
      : `${row.findings} ${row.findings === 1 ? "finding" : "findings"} in ${week}`;
  return {
    id: row.reportId,
    kind: "findings_report",
    title: `Findings, ${week}`,
    why,
    since: row.at,
    mine: options.mine,
    audience: [...(options.audience ?? ["maintainer", "admin"])],
    report: {
      reportId: row.reportId,
      window: { from: row.window.from, to: row.window.to },
      markdown: row.markdown,
      json: row.json,
      findings: row.findings,
    },
    actions: [{ id: "open", label: "Read the report", primary: true }],
  };
}
