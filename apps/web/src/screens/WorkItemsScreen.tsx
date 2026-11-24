/** Work items (thin): each item with its runs, and trace links from request to PR to deploy. */
import { Link } from "@tanstack/react-router";
import { RunStateBadge } from "@/components/bits";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { useRuns } from "@/data/react";

export function WorkItemsScreen() {
  const runs = useRuns();
  const byItem = new Map<string, NonNullable<typeof runs.data>>();
  for (const r of runs.data ?? [])
    byItem.set(r.workItem.ref, [...(byItem.get(r.workItem.ref) ?? []), r]);
  return (
    <div className="sf-page">
      <header className="sf-page__head">
        <h1>Work items</h1>
        <span className="sf-muted">From GitHub issues, PagerDuty, the ledger and requests</span>
      </header>
      <ul className="sf-cards">
        {[...byItem].map(([ref, list]) => (
          <li key={ref}>
            <Card>
              <CardHeader
                title={<code>{ref}</code>}
                description={`${list[0]?.workItem.source} · ${list.length} run${list.length === 1 ? "" : "s"}`}
                titleAs="h2"
              />
              <CardContent>
                <ul className="sf-plain">
                  {list.map((r) => (
                    <li key={r.id} className="sf-trace-links">
                      <Link to="/runs/$runId" params={{ runId: r.id }}>
                        {r.title}
                      </Link>{" "}
                      <RunStateBadge state={r.state} />
                      <span className="sf-muted">
                        {" "}
                        request → {r.artifactHash ? "artifact" : "…"} →{" "}
                        {r.state === "succeeded" ? "merged → live" : "not merged"}
                      </span>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          </li>
        ))}
      </ul>
    </div>
  );
}
