/**
 * Artifact, rendered by type (thin in the prototype): a code diff with a DiffTimeline, an IaC plan,
 * an SRE hypothesis board with citation chips, a perf yardstick, or a spec question.
 * Opening this tab counts as opening the diff of this exact version.
 */
import { useEffect } from "react";
import { DiffView, Hash, Section } from "@/components/bits";
import { Badge } from "@/components/ui/badge";
import { DiffTimeline } from "@/components/ui/diff-timeline";
import { useFactory } from "@/data/react";
import type { RunDetail } from "@/model/types";

export function ArtifactTab({ run }: { run: RunDetail }) {
  const { client } = useFactory();
  const hash = run.artifact?.hash;
  useEffect(() => {
    if (hash && run.files.length > 0) client.recordDiffViewed(run.id, hash);
  }, [client, run.id, hash, run.files.length]);

  return (
    <div className="sf-stack">
      {run.artifact && (
        <p className="sf-muted">
          <code>{run.artifact.type}</code> · version {run.artifact.version} ·{" "}
          <Hash value={run.artifact.hash} />
        </p>
      )}

      {run.plan && (
        <Section title="Plan · terraform">
          <table className="sf-table">
            <thead>
              <tr>
                <th scope="col">Resource</th>
                <th scope="col">Action</th>
                <th scope="col">Change</th>
              </tr>
            </thead>
            <tbody>
              {run.plan.map((p) => (
                <tr key={p.resource}>
                  <td>
                    <code>{p.resource}</code>
                  </td>
                  <td>
                    <Badge
                      tone={p.action === "delete" || p.action === "replace" ? "danger" : "warning"}
                    >
                      {p.action}
                    </Badge>
                  </td>
                  <td>{p.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
      )}

      {run.hypotheses && (
        <Section title="Hypotheses · every claim cites a recorded query">
          <ul className="sf-hypotheses">
            {run.hypotheses.map((h) => (
              <li key={h.id}>
                <Badge
                  tone={
                    h.confidence === "high"
                      ? "success"
                      : h.confidence === "medium"
                        ? "warning"
                        : "neutral"
                  }
                >
                  {h.confidence}
                </Badge>{" "}
                {h.text}
                <span className="sf-chips">
                  {h.citations.map((c) => (
                    <code key={c} className="sf-chip">
                      {c}
                    </code>
                  ))}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {run.fanout && (
        <Section title="Yardstick (approved before the search)">
          <ul className="sf-plain">
            <li>
              Target: wall time of <code>parse_rows</code> on the large workload, minimize
            </li>
            <li>Minimum effect: {run.fanout.minEffectPct}% at the lower 95% bound</li>
            <li>Baseline A/A noise: ±{run.fanout.baselineNoisePct}%</li>
            <li>
              Guard: {run.fanout.guard}; the rest of <code>bench/</code> may not regress more than
              2%
            </li>
            <li>
              Protected for the whole run: <code>bench/**</code>, <code>tests/oracle/**</code>
            </li>
          </ul>
        </Section>
      )}

      {run.question && (
        <Section title="Open question">
          <blockquote className="sf-claim">{run.question.text}</blockquote>
        </Section>
      )}

      {run.files.length > 0 && run.artifact?.type === "git/pull_request" && (
        <DiffTimeline
          agent={{ id: run.id, name: "implement" }}
          context={run.artifact.pr ? `PR #${run.artifact.pr.number}` : undefined}
          edits={run.files.map((f, i) => ({
            at: 40 + i * 70,
            file: f.path,
            added: f.added,
            removed: f.removed,
          }))}
        />
      )}

      {run.files.map((f) =>
        f.diff ? (
          <DiffView key={f.path} path={f.path} diff={f.diff} />
        ) : (
          <p key={f.path} className="sf-muted">
            <code>{f.path}</code> +{f.added} −{f.removed} (no excerpt in the fixtures)
          </p>
        ),
      )}

      {!run.artifact && !run.plan && !run.hypotheses && !run.question && (
        <p className="sf-muted">No artifact yet.</p>
      )}
    </div>
  );
}
