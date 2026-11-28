/**
 * The weekly findings report (architecture plan §5.12; P2-44 writes it): its row beside the
 * Inbox's run rows, and the report itself, read from the blob store. It names no run and asks for
 * no decision: it is what the ledger shows for the last week, for maintainers and admins.
 */
import type { FindingsReportInboxItem } from "@agentrail/contracts";
import { Link } from "@tanstack/react-router";
import { relative } from "../../lib/format.ts";
import { findingsCount, windowText } from "../../model/findings.ts";
import { Hash } from "../bits.tsx";
import { RecordBody } from "../context/ContextBits.tsx";
import { Badge } from "../ui/badge.tsx";

/** The newest report as one row: what it covers, how many findings, and a link to read it. */
export function FindingsReportRow({ item, now }: { item: FindingsReportInboxItem; now: number }) {
  const r = item.report;
  return (
    <section
      className="sf-report-row"
      aria-label="Findings report"
      data-findings-report={r.reportId}
    >
      <div>
        <Badge tone={r.findings > 0 ? "warning" : "neutral"}>{findingsCount(r.findings)}</Badge>{" "}
        <strong>{item.title}</strong>{" "}
        <span className="sf-muted">
          {windowText(r.window)} · {item.why}
          {item.mine ? "" : " · for maintainers and admins"}
        </span>
      </div>
      <div>
        <span className="sf-muted">
          <time dateTime={item.since}>{relative(Date.parse(item.since), now)}</time>
        </span>{" "}
        <Link to="/findings/$reportId" params={{ reportId: r.reportId }} data-read-report>
          Read the report
        </Link>
      </div>
    </section>
  );
}

/** The report's Markdown, as React elements (no HTML from the blob is ever rendered as HTML). */
export function FindingsReportBody({
  item,
  markdown,
}: {
  item: FindingsReportInboxItem;
  markdown: string;
}) {
  const r = item.report;
  return (
    <article className="sf-stack" data-findings-body={r.reportId}>
      <p className="sf-muted">
        {windowText(r.window)} · {findingsCount(r.findings)} · Markdown <Hash value={r.markdown} />{" "}
        · JSON <Hash value={r.json} />
      </p>
      <RecordBody text={markdown} />
      <p className="sf-muted">
        Mined from the run ledger by the factory on its weekly schedule. The same report as JSON is
        what <code>factory findings --json</code> writes.
      </p>
    </article>
  );
}
