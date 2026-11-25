/**
 * Approvals: quorum progress, who is excluded and why, and the audit trail of decisions. Agent
 * runs show the server's approvals (`ApprovalView`); the older demo runs derive theirs.
 */

import type { ApprovalView } from "@agentrail/contracts";
import { LineComments } from "@/components/agent/LineComments";
import { Hash, Section } from "@/components/bits";
import { useFactory, useNow, usePeople } from "@/data/react";
import { clock, relative } from "@/lib/format";
import { bindingOf, exclusionFor, explainBinding, quorumStatus } from "@/model/approval";
import { approvalAvailability, exclusionReason, quorumOf } from "@/model/decisions";
import { short } from "@/model/events";
import type { RunDetail } from "@/model/types";

const STATUS: Record<ApprovalView["status"], { s: string; text: string }> = {
  open: { s: "waiting", text: "waiting for a decision" },
  satisfied: { s: "pass", text: "approved" },
  changes_requested: { s: "stale", text: "changes requested" },
  rejected: { s: "fail", text: "rejected" },
  expired: { s: "neutral", text: "expired" },
  invalidated: { s: "neutral", text: "replaced by a newer version" },
};

const DECISION: Record<string, string> = {
  approve: "approved",
  request_changes: "requested changes",
  reject: "rejected",
  edit: "edited",
  respond: "responded",
};

/**
 * An agent run's approvals, newest first, as the server reports them: what each binds, quorum
 * progress per group, who is excluded and why, every decision with its comments, and whether the
 * viewer may decide.
 */
function ServerApprovals({ run, approvals }: { run: RunDetail; approvals: ApprovalView[] }) {
  const { client } = useFactory();
  const now = useNow(30_000);
  if (approvals.length === 0)
    return <p className="sf-muted">This run hasn't asked for an approval yet.</p>;
  return (
    <div className="sf-stack">
      {[...approvals].reverse().map((a) => {
        const status = STATUS[a.status];
        const mine = approvalAvailability(a, client.capabilities);
        return (
          <Section
            key={a.approvalId}
            title={`${a.stage.id.replace(/_/g, " ")}${a.stage.attempt > 1 ? ` · round ${a.stage.attempt}` : ""} · policy ${a.policy}`}
            aside={
              <span className="sf-s" data-s={status.s} data-approval-status={a.status}>
                {status.text}
              </span>
            }
          >
            <p className="sf-muted">
              Binds to{" "}
              {a.bindsTo.map((b) => (
                <span key={b.hash}>
                  <code>{b.name}</code> <Hash value={b.hash} />{" "}
                </span>
              ))}
              {a.expiresAt && a.status === "open" && (
                <>· expires {relative(Date.parse(a.expiresAt), now)}</>
              )}
            </p>
            {quorumOf(a).map((g) => (
              <div key={g.group} className="sf-approval__group" data-group={g.group}>
                <div className="sf-quorum" aria-hidden="true">
                  {Array.from({ length: g.need }, (_, i) => (
                    <span
                      // biome-ignore lint/suspicious/noArrayIndexKey: slots are positional
                      key={i}
                      className="sf-quorum__slot"
                      data-filled={i < g.have || undefined}
                    />
                  ))}
                </div>
                <meter className="sf-sr" min={0} max={g.need} value={g.have}>
                  {g.have} of {g.need} approvals
                </meter>
                <span>
                  {g.have} of {g.need} from <code>{g.group}</code>
                </span>
                <span className="sf-muted">
                  {" "}
                  · may approve:{" "}
                  {a.quorum
                    .find((q) => q.group === g.group)
                    ?.eligible.map((p) => {
                      const escalated = run.escalatedApprovers?.[a.approvalId]?.includes(
                        p.id.toLowerCase(),
                      );
                      return `${p.displayName ?? p.id}${escalated ? " (escalated)" : ""}`;
                    })
                    .join(", ") || "nobody"}
                </span>
              </div>
            ))}
            {a.excluded.length > 0 && (
              <p className="sf-muted" data-excluded>
                Can't approve:{" "}
                {a.excluded.map((p, i) => (
                  <span key={p.id}>
                    {i > 0 && ", "}
                    <span className="sf-struck">{p.displayName ?? p.id}</span> (
                    {exclusionReason(p, run)})
                  </span>
                ))}
              </p>
            )}
            {a.status === "open" && (
              <p
                className="sf-s"
                data-s={mine.enabled ? "pass" : "waiting"}
                data-viewer-can-decide={mine.enabled}
              >
                {mine.enabled ? "You can decide this" : `You can't decide this: ${mine.reason}`}
              </p>
            )}
            {a.decisions.length === 0 && <p className="sf-muted">No decisions yet.</p>}
            <ol className="sf-events">
              {a.decisions.map((d) => (
                <li key={`${d.actor.id}:${d.at}`}>
                  <time className="sf-mono sf-muted" dateTime={d.at}>
                    {clock(Date.parse(d.at))}
                  </time>
                  <span className="sf-events__actor">{d.actor.displayName ?? d.actor.id}</span>
                  <span>
                    {DECISION[d.decision] ?? d.decision} via {d.channel.replace("_", " ")}
                    {d.comment && <span className="sf-muted"> · “{d.comment}”</span>}
                    {d.comments && d.comments.length > 0 && <LineComments comments={d.comments} />}
                  </span>
                </li>
              ))}
            </ol>
          </Section>
        );
      })}
    </div>
  );
}

export function ApprovalsTab({ run }: { run: RunDetail }) {
  const people = usePeople();
  const now = useNow(30_000);
  const { policy, artifact } = run;
  if (run.approvalViews) return <ServerApprovals run={run} approvals={run.approvalViews} />;
  if (!policy || !artifact)
    return <p className="sf-muted">This run has no approval stage with an artifact yet.</p>;
  const q = quorumStatus(run, policy, run.approvals, artifact, people);
  return (
    <div className="sf-stack">
      <Section title={`Quorum · ${q.have} of ${q.need}`}>
        <div className="sf-quorum" aria-hidden="true">
          {Array.from({ length: q.need }, (_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: slots are positional
            <span key={i} className="sf-quorum__slot" data-filled={i < q.have || undefined} />
          ))}
        </div>
        <meter className="sf-sr" min={0} max={q.need} value={q.have}>
          {q.have} of {q.need} approvals
        </meter>
        <p className="sf-muted">
          {policy.groupLabel}:{" "}
          {policy.eligible.map((id) => {
            const p = people.get(id);
            const ex = p ? exclusionFor(p, run, policy) : null;
            return (
              <span
                key={id}
                className={ex ? "sf-struck" : undefined}
                title={ex ? `excluded: ${ex}` : undefined}
              >
                {p?.name ?? id}
                {ex ? ` (${ex.replace("_", " ")})` : ""}{" "}
              </span>
            );
          })}
        </p>
        <p className="sf-muted">
          Excluded by default: {policy.exclude.map((e) => e.replace("_", " ")).join(", ")}. Bound to{" "}
          <code>{short(artifact.hash)}</code>.
        </p>
      </Section>
      <Section title="Timeout ladder">
        <ul className="sf-plain">
          {policy.remindAt && <li>remind {relative(policy.remindAt, now)}</li>}
          {policy.escalateAt && <li>escalate {relative(policy.escalateAt, now)}</li>}
          {policy.expireAt && (
            <li>expire {relative(policy.expireAt, now)} (declared outcome: expired)</li>
          )}
        </ul>
      </Section>
      <Section title="Audit trail">
        <ol className="sf-events">
          {run.approvals.length === 0 && <li className="sf-muted">No decisions yet.</li>}
          {run.approvals.map((a) => {
            const b = bindingOf(a, artifact);
            return (
              <li key={a.id}>
                <time className="sf-mono sf-muted">{clock(a.at)}</time>
                <span className="sf-events__actor">
                  {people.get(a.approverId)?.name ?? a.approverId}
                </span>
                <span className={b === "stale" ? "sf-struck" : undefined}>
                  {a.decision.replace("_", " ")} <code>{short(a.artifactHash)}</code> via{" "}
                  {a.channel}
                  {a.reason && <span className="sf-muted"> · “{a.reason}”</span>}
                </span>
                {b !== "current" && (
                  <span
                    className="sf-s"
                    data-s={b === "stale" ? "stale" : "pass"}
                    title={explainBinding(a, artifact)}
                  >
                    {b === "stale" ? "stale" : "carried over"}
                  </span>
                )}
              </li>
            );
          })}
        </ol>
      </Section>
    </div>
  );
}
