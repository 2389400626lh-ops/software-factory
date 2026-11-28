/**
 * The scheduled findings report (architecture plan §5.12; P2-44 writes it, `findingsReports` serves
 * it): the newest report beside the Inbox's run rows. It isn't an `InboxItem`, whose rows all name
 * a run; it has its own route and its own row.
 *
 * Pure: no I/O, no React.
 */
import type { FindingsReportInboxItem } from "@agentrail/contracts";

/** The report the Inbox shows: the newest, by its window's end (the route sends newest first). */
export function newestReport(
  reports: readonly FindingsReportInboxItem[],
): FindingsReportInboxItem | undefined {
  let best: FindingsReportInboxItem | undefined;
  for (const r of reports)
    if (!best || Date.parse(r.report.window.to) > Date.parse(best.report.window.to)) best = r;
  return best;
}

const day = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });

/** "24 November to 1 December" (the window's end is exclusive: the last day is the day before). */
export function windowText(w: { from: string; to: string }): string {
  const last = new Date(Date.parse(w.to) - 1).toISOString();
  return `${day(w.from)} to ${day(last)}`;
}

/** The row's count: "7 findings", "1 finding", "no findings". */
export const findingsCount = (n: number): string =>
  n === 0 ? "no findings" : `${n} ${n === 1 ? "finding" : "findings"}`;

/**
 * Does the Inbox show the report? In the Team view always (it is the team's); in Mine only to its
 * audience (maintainers and admins; the owner in solo mode), as `mine` says.
 */
export const showsReport = (item: Pick<FindingsReportInboxItem, "mine">, scope: "team" | "mine") =>
  scope === "team" || item.mine;
