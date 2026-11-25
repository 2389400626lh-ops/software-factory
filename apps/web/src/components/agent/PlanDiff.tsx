/** What changed between two versions of a plan, line by line. */
import { type DiffOp, diffStat } from "../../model/line-diff.ts";

export function PlanDiff({ ops }: { ops: readonly DiffOp[] }) {
  const stat = diffStat(ops);
  if (stat.added === 0 && stat.removed === 0)
    return <p className="sf-muted">The two versions are the same text.</p>;
  return (
    <figure className="sf-diff sf-plandiff">
      <figcaption className="sf-diff__path">
        {stat.added} added · {stat.removed} removed
      </figcaption>
      <pre>
        {ops.map((op, i) => (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: diff lines are positional
            key={i}
            className="sf-diff__line"
            data-kind={op.kind === "add" ? "add" : op.kind === "remove" ? "del" : "ctx"}
          >
            <span className="sf-sr">
              {op.kind === "add" ? "added: " : op.kind === "remove" ? "removed: " : ""}
            </span>
            {op.kind === "add" ? "+ " : op.kind === "remove" ? "− " : "  "}
            {op.text || " "}
            {"\n"}
          </span>
        ))}
      </pre>
    </figure>
  );
}
