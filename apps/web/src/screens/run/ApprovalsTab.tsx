/** Approvals: the policy, quorum progress, the timeout ladder and the audit trail (thin). */
import { Section } from "@/components/bits";
import { useNow, usePeople } from "@/data/react";
import { clock, relative } from "@/lib/format";
import { bindingOf, exclusionFor, explainBinding, quorumStatus } from "@/model/approval";
import { short } from "@/model/events";
import type { RunDetail } from "@/model/types";

export function ApprovalsTab({ run }: { run: RunDetail }) {
  const people = usePeople();
  const now = useNow(30_000);
  const { policy, artifact } = run;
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
