/**
 * The New work item form, written for people who don't read diffs: say what you want, see what
 * it is expected to cost and where that number comes from, then start it. Nothing starts before
 * the estimate for exactly this request has been shown.
 */
import {
  canEstimate,
  canSubmit,
  currentEstimate,
  draftErrors,
  type EstimateState,
  type WorkItemDraft,
} from "../../model/work-item.ts";
import { Button } from "../ui/button.tsx";
import { TextArea } from "../ui/text-area.tsx";
import { TextField } from "../ui/text-field.tsx";
import { EstimateView } from "./EstimateView.tsx";

export type WorkItemFormProps = {
  draft: WorkItemDraft;
  onChange: (draft: WorkItemDraft) => void;
  estimate: EstimateState;
  /** Workflow names the person may pick; the first is the default */
  workflows: readonly string[];
  /** Hosted work starts in a connected repository. */
  repositories?: readonly string[];
  /** Show field errors (after the first try) */
  showErrors?: boolean;
  busy?: boolean;
  onEstimate: () => void;
  onSubmit: () => void;
};

export function WorkItemForm({
  draft,
  onChange,
  estimate,
  workflows,
  repositories,
  showErrors = false,
  busy = false,
  onEstimate,
  onSubmit,
}: WorkItemFormProps) {
  const errors = showErrors ? draftErrors(draft) : {};
  const set = (key: keyof WorkItemDraft) => (e: { target: { value: string } }) =>
    onChange({ ...draft, [key]: e.target.value });
  const shown = currentEstimate(draft, estimate);
  const estimable = canEstimate(draft);
  const submit = canSubmit(draft, estimate);
  return (
    <form
      className="sf-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (submit.enabled && !busy) onSubmit();
      }}
    >
      <TextField
        label="What do you want done?"
        hint="One line, as you'd title an issue"
        value={draft.title}
        onChange={set("title")}
        error={errors.title}
        required
        data-autofocus
      />
      <TextArea
        label="Details"
        hint="What's wrong or missing, how you'd know it's done, anything the agent should not touch"
        value={draft.body}
        onChange={set("body")}
        minRows={5}
        optional
      />
      <div className="sf-form__row">
        {repositories ? (
          <label className="sf-form__select">
            <span>Repository</span>
            <select value={draft.repo} onChange={set("repo")}>
              {repositories.map((repo) => (
                <option key={repo}>{repo}</option>
              ))}
            </select>
          </label>
        ) : (
          <TextField
            label="Repository"
            hint="owner/name. Leave empty when the factory has one repository"
            value={draft.repo}
            onChange={set("repo")}
            error={errors.repo}
            optional
          />
        )}
        <TextField
          label="Labels"
          hint="Separated by commas"
          value={draft.labels}
          onChange={set("labels")}
          optional
        />
      </div>
      {workflows.length > 1 && (
        <label className="sf-form__select">
          <span>Workflow</span>
          <select value={draft.workflow} onChange={set("workflow")}>
            <option value="">Default for web requests</option>
            {workflows.map((w) => (
              <option key={w} value={w}>
                {w}
              </option>
            ))}
          </select>
        </label>
      )}

      <section className="sf-form__estimate" aria-live="polite" data-estimate={shown.status}>
        <h2 className="sf-h">Expected cost</h2>
        {shown.status === "none" && (
          <p className="sf-muted">
            {estimate.status === "none"
              ? "See what this is expected to cost before it starts."
              : "You changed the request, so the estimate above no longer applies. Ask again."}
          </p>
        )}
        {shown.status === "loading" && <p className="sf-muted">Estimating…</p>}
        {shown.status === "ready" && <EstimateView estimate={shown.estimate} />}
        {shown.status === "failed" && (
          <p className="sf-s" data-s="waiting">
            No estimate: {shown.error}. You can still start the run; its budget limits what it
            spends.
          </p>
        )}
      </section>

      <div className="sf-row-actions">
        <Button
          type="button"
          variant={shown.status === "ready" || shown.status === "failed" ? "secondary" : "primary"}
          disabled={!estimable.enabled || shown.status === "loading" || busy}
          onClick={onEstimate}
        >
          {shown.status === "none" ? "See the estimate" : "Estimate again"}
        </Button>
        <Button type="submit" variant="primary" disabled={!submit.enabled || busy}>
          Start the run
        </Button>
        {!submit.enabled && <span className="sf-muted sf-form__why">{submit.reason}</span>}
      </div>
    </form>
  );
}
