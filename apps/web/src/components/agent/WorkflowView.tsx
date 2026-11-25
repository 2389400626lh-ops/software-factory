/**
 * One effective workflow, read-only: where it is defined, how work reaches it, and its stages in
 * order with what each one runs (an agent, gates, an approval, an effector) and when.
 */
import type { WorkflowsResponse } from "@agentrail/contracts";

type Workflow = WorkflowsResponse[number];

const KIND_WORD: Record<string, string> = {
  agent: "agent",
  gate: "gates",
  approval: "approval",
  effect: "effect",
  verify_live: "live check",
  spawn: "spawn",
  wait: "wait",
  fanout: "fanout",
  loop: "loop",
};

const shortHash = (h: string) => (h.includes(":") ? (h.split(":")[1] ?? h) : h).slice(0, 10);

export function WorkflowView({ workflow }: { workflow: Workflow }) {
  const w = workflow;
  return (
    <article className="sf-wf" data-workflow={w.name}>
      <header className="sf-wf__head">
        <h2>
          <code>{w.name}</code> <span className="sf-muted">v{w.version}</span>
        </h2>
        {w.description && <p>{w.description}</p>}
        <p className="sf-muted">
          Defined in <code>{w.source.path}</code>
          {w.source.extends && (
            <>
              , extending <code>{w.source.extends}</code>
            </>
          )}{" "}
          · digest <code title={w.digest}>{shortHash(w.digest)}</code>
        </p>
      </header>

      <section>
        <h3 className="sf-h">Intake</h3>
        {w.intake.length === 0 ? (
          <p className="sf-muted">Nothing starts this workflow by itself.</p>
        ) : (
          <ul className="sf-plain">
            {w.intake.map((i) => (
              <li key={`${i.source}:${i.filter ?? ""}`}>
                <code>{i.source}</code>
                {i.filter && <span className="sf-muted"> when {i.filter}</span>}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h3 className="sf-h">Stages</h3>
        <table className="sf-table sf-wf__stages">
          <thead>
            <tr>
              <th scope="col">#</th>
              <th scope="col">Stage</th>
              <th scope="col">Kind</th>
              <th scope="col">Runs</th>
              <th scope="col">Only when</th>
            </tr>
          </thead>
          <tbody>
            {w.stages.map((s, i) => (
              <tr key={s.id} data-stage={s.id} data-kind={s.kind}>
                <td className="sf-mono sf-muted">{i + 1}</td>
                <th scope="row">
                  <code>{s.id}</code>
                </th>
                <td>{KIND_WORD[s.kind] ?? s.kind}</td>
                <td>
                  {s.agent && (
                    <span>
                      agent <code>{s.agent}</code>{" "}
                    </span>
                  )}
                  {s.approval && (
                    <span>
                      approval policy <code>{s.approval}</code>{" "}
                    </span>
                  )}
                  {s.effector && (
                    <span>
                      effector <code>{s.effector}</code>{" "}
                    </span>
                  )}
                  {s.gates && s.gates.length > 0 && (
                    <span>
                      {s.agent ? "then gates " : "gates "}
                      {s.gates.map((g) => (
                        <code key={g}>{g} </code>
                      ))}
                    </span>
                  )}
                </td>
                <td>{s.when ? <code>{s.when}</code> : <span className="sf-muted">always</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </article>
  );
}
