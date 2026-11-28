/**
 * A run refused at admission (ADR-0019 §6): the window it didn't fit, with the numbers, and
 * "Start over budget" for that window's owner only: an admin for a group's or the team's window,
 * a maintainer for a workflow's or the repository's. It admits the run past that one window; the
 * run still holds its estimate there, and any other full window still refuses it.
 */
import type { BudgetBlock, NodeView } from "@agentrail/contracts";
import { useState } from "react";
import { relative } from "../../lib/format.ts";
import type { Viewer } from "../../model/access.ts";
import {
  budgetLeft,
  budgetSentence,
  mayStartOverBudget,
  OVER_BUDGET_MIN,
  overBudgetProblem,
  scopeName,
  usd,
  whyNotOverBudget,
  windowName,
} from "../../model/budgets.ts";
import { Button } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { ReasonInput } from "./ReasonInput.tsx";

export function OverBudget({
  block,
  viewer,
  node,
  now,
  busy = false,
  groups,
  sentence = false,
  onStart,
}: {
  block: BudgetBlock;
  /** Say why in a sentence: only where the server's own sentence isn't already shown */
  sentence?: boolean;
  viewer: Viewer;
  node: NodeView | undefined;
  now: number;
  busy?: boolean;
  /** Group names by id, from the directory */
  groups?: ReadonlyMap<string, string>;
  /** Sends `retry` with `overBudget`; resolves true when it was accepted */
  onStart: (reason: string) => Promise<boolean>;
}) {
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState("");
  const may = mayStartOverBudget(viewer, node, block);
  const problem = overBudgetProblem(reason);
  const send = async () => {
    if (problem || busy) return;
    if (await onStart(reason.trim())) {
      setAsking(false);
      setReason("");
    }
  };
  return (
    <div className="sf-overbudget" data-budget-scope={block.scope.kind}>
      <dl className="sf-kv" data-budget-block>
        <dt>Window</dt>
        <dd>
          {scopeName(block.scope, groups)}, {windowName(block.window)}
          {block.endsAt && (
            <span className="sf-muted">
              {" "}
              · ends <time dateTime={block.endsAt}>{relative(Date.parse(block.endsAt), now)}</time>,
              and the run is admitted again then
            </span>
          )}
        </dd>
        <dt>Limit</dt>
        <dd className="sf-mono">{usd(block.limitUsd)}</dd>
        <dt>Spent, held</dt>
        <dd className="sf-mono">
          {usd(block.spentUsd)} · {usd(block.reservedUsd)}{" "}
          <span className="sf-muted">({usd(budgetLeft(block))} left)</span>
        </dd>
        <dt>This run needs</dt>
        <dd className="sf-mono">{usd(block.expectedUsd)}</dd>
      </dl>
      {sentence && <p className="sf-muted">{budgetSentence(block, groups)}</p>}
      {may ? (
        <div className="sf-row-actions">
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => setAsking(true)}
            data-start-over-budget
          >
            Start over budget
          </Button>
        </div>
      ) : (
        <p className="sf-muted" data-no-over-budget>
          {whyNotOverBudget(node, block)}
        </p>
      )}
      {asking && (
        <Dialog
          open
          onOpenChange={(o) => !o && setAsking(false)}
          title="Start this run over budget"
          footer={
            <>
              <Button variant="secondary" onClick={() => setAsking(false)}>
                Back
              </Button>
              <Button
                variant="primary"
                disabled={busy || problem !== undefined}
                onClick={() => void send()}
              >
                Start over budget
              </Button>
            </>
          }
        >
          <ReasonInput
            label="Why should it run now?"
            hint={`It starts past ${scopeName(block.scope, groups)}'s ${windowName(block.window)} budget only, still holding its ${usd(block.expectedUsd)} there; any other full window still stops it. Your name and reason are recorded with it.`}
            value={reason}
            onChange={setReason}
            min={OVER_BUDGET_MIN}
            onSubmitShortcut={() => void send()}
          />
        </Dialog>
      )}
    </div>
  );
}
