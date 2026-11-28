/**
 * Budgets (ADR-0019 §6): every spend window with a limit, today's and this month's, in admission's
 * order (workflow, group, repository, team), with what is spent and what open runs hold; then the
 * runs refused at admission, each linking to where its window's owner can start it over budget.
 */
import { Link } from "@tanstack/react-router";
import { RunStateBadge, Section } from "../components/bits.tsx";
import { EmptyState } from "../components/ui/empty-state.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import { useBudgets, useGroupNames, useRuns, useViewer } from "../data/react.tsx";
import { scopeName, scopeOwnerText, usd, windowRows } from "../model/budgets.ts";

export function BudgetsScreen() {
  const viewer = useViewer();
  const budgets = useBudgets();
  const groups = useGroupNames();
  const runs = useRuns();
  const refused = (runs.data ?? []).filter(
    (r) => r.state === "blocked" && r.blocked?.reason === "budget_exceeded" && r.blocked.budget,
  );
  const rows = budgets.data ? windowRows(budgets.data.windows, groups) : [];
  return (
    <div className="sf-page sf-budgets">
      <header className="sf-page__head">
        <h1>Budgets</h1>
        <span className="sf-muted">
          Spend windows with a limit. A run starts only if its estimate fits every one of them.
        </span>
      </header>
      {budgets.error && !budgets.data ? (
        <EmptyState
          title={viewer.mode === "team" ? "Couldn't load the budgets" : "No budgets here"}
          text={budgets.error}
          tall
        />
      ) : !budgets.data ? (
        <Skeleton height={220} />
      ) : rows.length === 0 ? (
        <EmptyState
          title="No spend limits"
          text="No workflow, group, repository or team has a budget, so admission holds nothing back."
          tall
        />
      ) : (
        <Section title="Windows">
          <div className="sf-scroll-x">
            <table className="sf-table" data-budget-windows>
              <thead>
                <tr>
                  <th scope="col">Whose</th>
                  <th scope="col">Window</th>
                  <th scope="col">Spent and held</th>
                  <th scope="col">Limit</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((w) => (
                  <tr key={w.key} data-window-state={w.state}>
                    <th scope="row">{w.scope}</th>
                    <td>{w.window}</td>
                    <td>
                      <span
                        className="sf-s"
                        data-s={
                          w.state === "full" ? "fail" : w.state === "near" ? "waiting" : "pass"
                        }
                      >
                        {w.state === "full" ? "full" : w.state === "near" ? "nearly full" : "room"}
                      </span>{" "}
                      {w.text}
                      <span className="sf-window__bar" data-state={w.state} aria-hidden="true">
                        <b style={{ width: `${Math.min(100, Math.round(w.used * 100))}%` }} />
                      </span>
                    </td>
                    <td className="sf-mono">{usd(w.limitUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="sf-muted">
            A run holds its estimate in each window until it ends, less what it has spent; it can
            spend past its estimate, up to its own cost limit.
          </p>
        </Section>
      )}
      <Section title="Refused at admission">
        {refused.length === 0 ? (
          <p className="sf-muted">No run is waiting for room in a budget.</p>
        ) : (
          <ul className="sf-plain sf-children" data-budget-refused>
            {refused.map((r) => {
              const b = r.blocked?.budget;
              return (
                <li key={r.id} data-run={r.id}>
                  <RunStateBadge state={r.state} />{" "}
                  <Link to="/runs/$runId" params={{ runId: r.id }} search={{ tab: "decision" }}>
                    {r.title}
                  </Link>{" "}
                  {b && (
                    <span className="sf-muted">
                      needs {usd(b.expectedUsd)} in {scopeName(b.scope, groups)}'s {b.window}{" "}
                      budget; {scopeOwnerText(b.scope)} can start it over budget
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Section>
    </div>
  );
}
