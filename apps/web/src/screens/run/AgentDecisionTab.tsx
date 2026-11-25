/**
 * The Decision tab of an agent run (Milestone 1b): the readiness headline first, then the one
 * thing the run needs from a person, if anything: a plan to review, a change to approve, a
 * question to answer, a block to clear. A merged change can be reverted from here.
 *
 * Who may decide is the server's call (`ApprovalView.viewer`); this tab shows its answer.
 */
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { DecisionControls } from "@/components/agent/DecisionControls";
import { EstimateView } from "@/components/agent/EstimateView";
import { ReadinessHeadline } from "@/components/agent/Readiness";
import { Hash, Section } from "@/components/bits";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { TextArea } from "@/components/ui/text-area";
import { toast } from "@/components/ui/toaster";
import type { RunAction } from "@/data/client";
import { useBlob, useFactory, useMe, useNow, usePeople } from "@/data/react";
import { relative } from "@/lib/format";
import { currentEvidence } from "@/model/approval";
import {
  approvalAvailability,
  type DecisionDraft,
  decisionInput,
  isPlanApproval,
  MIN_REASON,
  openApprovalOf,
} from "@/model/decisions";
import { BLOCKED, isFinal, semanticOfGate } from "@/model/states";
import type { RunDetail } from "@/model/types";
import type { RunTab } from "../RunDetailScreen";

type Ask = {
  kind: "guide" | "cancel" | "revert";
  title: string;
  label: string;
  hint: string;
  min: number;
  send: string;
};

const ASK: Record<Ask["kind"], Ask> = {
  guide: {
    kind: "guide",
    title: "Guide the agent",
    label: "What should it do differently?",
    hint: "Goes to the agent as one more attempt. It doesn't use up a gate retry.",
    min: 1,
    send: "Send guidance",
  },
  cancel: {
    kind: "cancel",
    title: "Cancel this run",
    label: "Why? (optional)",
    hint: "The run ends. Its branch and evidence stay.",
    min: 0,
    send: "Cancel the run",
  },
  revert: {
    kind: "revert",
    title: "Revert the merged change",
    label: "Why is it being reverted?",
    hint: `At least ${MIN_REASON} characters. The bot opens a revert pull request; the ledger records the change as reverted.`,
    min: MIN_REASON,
    send: "Open the revert",
  },
};

export function AgentDecisionTab({ run, onTab }: { run: RunDetail; onTab: (t: RunTab) => void }) {
  const { client } = useFactory();
  const me = useMe();
  const people = usePeople();
  const now = useNow(30_000);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [busy, setBusy] = useState(false);
  const caps = client.capabilities;
  const approval = openApprovalOf(run);
  const plan = approval ? isPlanApproval(approval, run.artifactViews) : false;
  const artifact = run.artifact;
  const gates = artifact ? currentEvidence(run.evidence, artifact.hash) : [];
  const name = (id: string) => (id === me.id ? "you" : (people.get(id)?.name ?? id));

  const act = async (action: RunAction, done: string) => {
    setBusy(true);
    const r = await client.act(run.id, action);
    setBusy(false);
    if (r.ok) {
      toast.success(done);
      setAsk(null);
    } else toast.error("Not done", { description: r.error });
  };

  const decide = async (draft: DecisionDraft) => {
    if (!approval) return;
    setBusy(true);
    const r = await client.decide(decisionInput(run.id, approval, draft));
    setBusy(false);
    if (r.ok)
      toast.success(
        draft.decision === "approve"
          ? "Approved"
          : draft.decision === "reject"
            ? "Rejected"
            : "Sent back to the agent",
      );
    else toast.error("Not recorded", { description: r.error });
  };

  const merged = run.resolution?.kind === "merged";
  const reverted = run.resolution?.reverted;
  const working = !isFinal(run.state) && run.state !== "applying";

  return (
    <div className="sf-stack sf-agentdecision">
      {run.readiness && <ReadinessHeadline readiness={run.readiness} />}

      {approval && plan && (
        <Section title="A plan is waiting for review">
          <p>
            The agent wrote a plan and stopped. Nothing is implemented until someone approves it.
          </p>
          <div className="sf-row-actions">
            <Link to="/runs/$runId/plan" params={{ runId: run.id }} className="sf-linkbutton">
              Review the plan
            </Link>
          </div>
          {!approvalAvailability(approval, caps).enabled && (
            <p className="sf-s" data-s="waiting" role="note">
              You can't decide this:{" "}
              {(approvalAvailability(approval, caps) as { reason: string }).reason}
            </p>
          )}
        </Section>
      )}

      {approval && !plan && (
        <Section title="You are approving">
          {artifact && (
            <div className="sf-bind">
              <dl>
                {artifact.pr && (
                  <>
                    <dt>PR</dt>
                    <dd>
                      {artifact.pr.url ? (
                        <a href={artifact.pr.url} target="_blank" rel="noreferrer">
                          #{artifact.pr.number}
                        </a>
                      ) : (
                        `#${artifact.pr.number}`
                      )}{" "}
                      <code>@ {artifact.pr.headSha.slice(0, 7)}</code>
                    </dd>
                  </>
                )}
                <dt>artifact</dt>
                <dd>
                  <Hash value={artifact.hash} />{" "}
                  <span className="sf-muted">
                    {artifact.type} · version {artifact.version}
                  </span>
                </dd>
                {artifact.base && (
                  <>
                    <dt>base</dt>
                    <dd>
                      <code>
                        {artifact.base.ref} @ {artifact.base.sha.slice(0, 7)}
                      </code>
                    </dd>
                  </>
                )}
              </dl>
            </div>
          )}
          <DecisionControls
            availability={approvalAvailability(approval, caps)}
            subject="this exact version"
            bindsTo={approval.bindsTo}
            busy={busy}
            onDecide={decide}
          />
        </Section>
      )}

      {run.state === "awaiting_input" && run.question && (
        <AnswerForm
          run={run}
          busy={busy}
          asked={run.question.ownerId ? name(run.question.ownerId) : undefined}
          canAnswer={caps.actions.has("answer")}
          onAnswer={(text) =>
            act(
              { kind: "answer", text, questionId: run.question?.questionId },
              "Answer sent; the agent continues",
            )
          }
        />
      )}

      {run.state === "blocked" && run.blocked && (
        <Section title={`Blocked: ${BLOCKED[run.blocked.reason].label}`}>
          <p>{run.blocked.detail}</p>
          <div className="sf-row-actions">
            {caps.actions.has("retry") && (
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => act({ kind: "retry" }, "Queued to try again")}
              >
                Try again
              </Button>
            )}
            {caps.actions.has("guide") && (
              <Button variant="secondary" disabled={busy} onClick={() => setAsk(ASK.guide)}>
                Guide the agent
              </Button>
            )}
          </div>
        </Section>
      )}

      {merged && (
        <Section title={reverted ? "Merged, then reverted" : "Merged"}>
          <p data-merge-state={reverted ? "reverted" : "merged"}>
            {run.artifact?.pr ? `PR #${run.artifact.pr.number}` : "The change"} was merged
            {run.resolution?.by ? ` by ${run.resolution.by}` : ""}{" "}
            {relative(run.resolution?.at ?? 0, now)}.
            {reverted && (
              <>
                {" "}
                It was reverted{reverted.by ? ` by ${reverted.by}` : ""}{" "}
                {relative(reverted.at, now)}.
              </>
            )}
          </p>
          {run.revert ? (
            <p
              className="sf-s"
              data-s={run.revert.state === "failed" ? "fail" : "waiting"}
              data-revert={run.revert.state}
            >
              {run.revert.state === "opened" ? (
                <>
                  A revert pull request is open
                  {run.revert.url && (
                    <>
                      :{" "}
                      <a href={run.revert.url} target="_blank" rel="noreferrer">
                        {run.revert.url.replace(/^https?:\/\//, "")}
                      </a>
                    </>
                  )}
                </>
              ) : run.revert.state === "failed" ? (
                `The revert failed: ${run.revert.error ?? "no reason given"}`
              ) : (
                "A revert was asked for; the bot is opening the pull request"
              )}
            </p>
          ) : (
            !reverted &&
            caps.actions.has("revert") && (
              <div className="sf-row-actions">
                <Button variant="destructive" disabled={busy} onClick={() => setAsk(ASK.revert)}>
                  Revert
                </Button>
              </div>
            )
          )}
        </Section>
      )}

      {!approval && !run.question && run.state !== "blocked" && !merged && (
        <Section title={isFinal(run.state) ? "This run has ended" : "Nothing needs you right now"}>
          <p className="sf-muted">{run.statusDetail ?? "The run is moving on its own."}</p>
        </Section>
      )}

      {gates.length > 0 && (
        <Section
          title="Verified evidence"
          aside={
            <button type="button" className="sf-linkish" onClick={() => onTab("gates")}>
              All gate evidence
            </button>
          }
        >
          <ul className="sf-plain sf-gatelist">
            {gates.map((g) => (
              <li key={g.gate}>
                <span className="sf-s" data-s={semanticOfGate(g.result, g.enforcement)}>
                  {g.result.replace("_", " ")}
                </span>{" "}
                <code>{g.gate}</code> <span className="sf-muted">{g.summary}</span>
              </li>
            ))}
          </ul>
          {run.claims.length > 0 && (
            <p className="sf-muted">
              The agent says (not verified): {run.claims.map((c) => c.text).join(" ")}
            </p>
          )}
        </Section>
      )}

      {run.request && (
        <Section title="The request">
          <p>
            <strong>{run.request.title}</strong>
          </p>
          {run.request.body && <p className="sf-request__body">{run.request.body}</p>}
          <p className="sf-muted">
            {run.request.source.url ? (
              <a href={run.request.source.url} target="_blank" rel="noreferrer">
                {run.request.source.externalId ?? run.request.source.type}
              </a>
            ) : (
              (run.request.source.externalId ?? run.request.source.type)
            )}{" "}
            · requested by {name(run.request.requester.id)}
            {run.request.class && ` · triaged as ${run.request.class}`}
          </p>
        </Section>
      )}

      {(run.artifactViews?.length ?? 0) > 0 && (
        <Section title="What the run produced">
          <ul className="sf-plain sf-artifacts">
            {run.artifactViews?.map((a) => (
              <li key={`${a.name}:${a.hash}`} data-artifact-type={a.type}>
                <code>{a.name}</code> <span className="sf-muted">{a.type}</span>{" "}
                <Hash value={a.hash} />{" "}
                <span className="sf-muted">
                  {a.stage.id}
                  {a.stage.attempt > 1 ? ` (attempt ${a.stage.attempt})` : ""}
                  {a.supersededBy ? " · replaced by a newer version" : ""}
                </span>{" "}
                {a.type === "text/spec" && (
                  <Link to="/runs/$runId/plan" params={{ runId: run.id }}>
                    Read the plan
                  </Link>
                )}
                {a.pullRequest && (
                  <a href={a.pullRequest.url} target="_blank" rel="noreferrer">
                    PR #{a.pullRequest.number}
                  </a>
                )}
                {a.type === "factory/triage" && <TriageSummary hash={a.hash} />}
              </li>
            ))}
          </ul>
        </Section>
      )}

      {run.estimate && (
        <Section title="Estimate and spend">
          <EstimateView estimate={run.estimate} spentUsd={run.costUsd} />
        </Section>
      )}

      {working && caps.actions.has("cancel") && (
        <div className="sf-row-actions">
          {run.state === "running" && caps.actions.has("guide") && (
            <Button variant="ghost" disabled={busy} onClick={() => setAsk(ASK.guide)}>
              Guide the agent
            </Button>
          )}
          <Button variant="ghost" disabled={busy} onClick={() => setAsk(ASK.cancel)}>
            Cancel the run
          </Button>
        </div>
      )}

      {ask && (
        <AskDialog
          ask={ask}
          busy={busy}
          onClose={() => setAsk(null)}
          onSend={(text) => {
            if (ask.kind === "guide") return act({ kind: "guide", text }, "Guidance sent");
            if (ask.kind === "revert")
              return act({ kind: "revert", reason: text }, "Revert asked for");
            return act(
              text ? { kind: "cancel", reason: text } : { kind: "cancel" },
              "Run canceled",
            );
          }}
        />
      )}
    </div>
  );
}

/** The triage agent's result, read from its blob: class, risk and its one-paragraph summary. */
function TriageSummary({ hash }: { hash: string }) {
  const blob = useBlob(hash);
  if (blob.status !== "ready") return null;
  let parsed: { class?: unknown; risk?: unknown; summary?: unknown };
  try {
    parsed = JSON.parse(blob.blob.text) as typeof parsed;
  } catch {
    return null;
  }
  if (typeof parsed.summary !== "string") return null;
  return (
    <p className="sf-triage" data-triage>
      {typeof parsed.class === "string" && <code>{parsed.class}</code>}{" "}
      {typeof parsed.risk === "string" && (
        <span className="sf-muted">suggested risk {parsed.risk} · </span>
      )}
      {parsed.summary}
    </p>
  );
}

function AnswerForm({
  run,
  asked,
  busy,
  canAnswer,
  onAnswer,
}: {
  run: RunDetail;
  asked: string | undefined;
  busy: boolean;
  canAnswer: boolean;
  onAnswer: (text: string) => void;
}) {
  const [text, setText] = useState("");
  const q = run.question;
  if (!q) return null;
  return (
    <Section title="The agent asked a question">
      <p className="sf-question">“{q.text}”</p>
      <p className="sf-muted">
        Asked by the {q.askedBy} stage
        {asked ? ` · ${asked === "you" ? "you are" : `${asked} is`} asked to answer` : ""}. The run
        waits until someone does.
      </p>
      {q.options && q.options.length > 0 && (
        <fieldset className="sf-row-actions sf-options">
          <legend className="sf-sr">Suggested answers</legend>
          {q.options.map((o) => (
            <Button
              key={o}
              size="sm"
              variant="secondary"
              disabled={!canAnswer}
              onClick={() => setText(o)}
            >
              {o}
            </Button>
          ))}
        </fieldset>
      )}
      <TextArea
        label="Your answer"
        hint="Recorded with the run, so the question isn't asked again."
        value={text}
        onChange={(e) => setText(e.target.value)}
        onSubmitShortcut={(v) => v.trim() && canAnswer && onAnswer(v.trim())}
        minRows={2}
        disabled={!canAnswer}
      />
      <div className="sf-row-actions">
        <Button
          variant="primary"
          disabled={busy || !canAnswer || text.trim().length === 0}
          onClick={() => onAnswer(text.trim())}
        >
          Send answer
        </Button>
      </div>
    </Section>
  );
}

function AskDialog({
  ask,
  busy,
  onClose,
  onSend,
}: {
  ask: Ask;
  busy: boolean;
  onClose: () => void;
  onSend: (text: string) => void;
}) {
  const [text, setText] = useState("");
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={ask.title}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Back
          </Button>
          <Button
            variant={ask.kind === "guide" ? "primary" : "destructive"}
            disabled={busy || text.trim().length < ask.min}
            onClick={() => onSend(text.trim())}
          >
            {ask.send}
          </Button>
        </>
      }
    >
      <TextArea
        label={ask.label}
        hint={ask.hint}
        value={text}
        onChange={(e) => setText(e.target.value)}
        minRows={3}
        data-autofocus
      />
    </Dialog>
  );
}
