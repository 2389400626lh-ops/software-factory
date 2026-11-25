/**
 * Approve, request changes or reject one approval. It says what the decision binds to (the exact
 * hashes on screen), asks for the comment a request for changes or a rejection needs, and when
 * the viewer can't decide it says why, in the server's words.
 */
import type { Binding, PlanComment } from "@agentrail/contracts";
import { useState } from "react";
import {
  type Availability,
  type DecisionDraft,
  MIN_REASON,
  validateDecision,
} from "../../model/decisions.ts";
import type { Decision } from "../../model/types.ts";
import { Button } from "../ui/button.tsx";
import { TextArea } from "../ui/text-area.tsx";
import { ReasonInput } from "./ReasonInput.tsx";

export type DecisionControlsProps = {
  availability: Availability;
  /** What is being decided, in a few words: "the plan (version 2)" */
  subject: string;
  bindsTo: readonly Binding[];
  /** Plan review: line comments that go with a request for changes */
  comments?: readonly PlanComment[];
  /** The form that starts open (tests, and "Request changes" from elsewhere) */
  initial?: Exclude<Decision, "approve"> | null;
  busy?: boolean;
  onDecide: (draft: DecisionDraft) => void;
};

const shortHash = (h: string) => (h.includes(":") ? (h.split(":")[1] ?? h) : h).slice(0, 10);

const FORM: Record<Exclude<Decision, "approve">, { label: string; hint: string; send: string }> = {
  request_changes: {
    label: "What should change?",
    hint: "Goes to the agent, which works on a new version. This decision stays in the audit trail.",
    send: "Send back to the agent",
  },
  reject: {
    label: "Why are you rejecting it?",
    hint: "Ends the run. Nothing is merged.",
    send: "Reject and end the run",
  },
};

export function DecisionControls({
  availability,
  subject,
  bindsTo,
  comments = [],
  initial = null,
  busy = false,
  onDecide,
}: DecisionControlsProps) {
  const [open, setOpen] = useState<Exclude<Decision, "approve"> | null>(initial);
  const [comment, setComment] = useState("");
  const off = !availability.enabled || busy;
  const draft = (decision: Decision): DecisionDraft => ({
    decision,
    comment,
    comments: decision === "request_changes" ? [...comments] : [],
  });
  const check = open ? validateDecision(draft(open)) : undefined;
  return (
    <div className="sf-decide" data-can-decide={availability.enabled}>
      <p className="sf-decide__binds">
        Your decision binds to {subject}:{" "}
        {bindsTo.map((b) => (
          <code key={`${b.name}:${b.hash}`} title={b.hash}>
            {b.name} {shortHash(b.hash)}
          </code>
        ))}
        <span className="sf-muted"> If it changes before you decide, the decision is refused.</span>
      </p>
      {!availability.enabled && (
        <p className="sf-decide__why sf-s" data-s="waiting" role="note">
          You can't decide this: {availability.reason}
        </p>
      )}
      <div className="sf-row-actions">
        <Button
          variant="primary"
          disabled={off}
          onClick={() => onDecide({ decision: "approve", comment: "", comments: [] })}
        >
          Approve
        </Button>
        <Button
          variant="secondary"
          disabled={off}
          aria-expanded={open === "request_changes"}
          onClick={() => setOpen(open === "request_changes" ? null : "request_changes")}
        >
          Request changes
          {comments.length > 0
            ? ` (${comments.length} line comment${comments.length === 1 ? "" : "s"})`
            : ""}
        </Button>
        <Button
          variant="ghost"
          disabled={off}
          aria-expanded={open === "reject"}
          onClick={() => setOpen(open === "reject" ? null : "reject")}
        >
          Reject
        </Button>
      </div>
      {open && availability.enabled && (
        <div className="sf-decide__form" data-form={open}>
          {open === "reject" ? (
            // The contract's rule, shown before anything is sent (reason_required)
            <ReasonInput
              label={FORM.reject.label}
              hint={FORM.reject.hint}
              value={comment}
              onChange={setComment}
              min={MIN_REASON}
            />
          ) : (
            <TextArea
              label={FORM[open].label}
              hint={check && !check.enabled ? check.reason : FORM[open].hint}
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              minRows={3}
              data-autofocus
            />
          )}
          <div className="sf-row-actions">
            <Button
              variant={open === "reject" ? "destructive" : "primary"}
              disabled={busy || !check?.enabled}
              onClick={() => onDecide(draft(open))}
            >
              {FORM[open].send}
            </Button>
            <Button variant="ghost" onClick={() => setOpen(null)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
