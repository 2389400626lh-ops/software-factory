/**
 * Live fanout of a perf.optimize run (docs/ui/mockups-v0.html, frame 3). Candidates race in
 * separate sandboxes, scored by the same gates; one that games the benchmark is shown as
 * disqualified, not hidden. Three views of the same data: the candidate table (ours), the race
 * (affectUI ParallelAttempts) and every generation (affectUI FanoutGrid).
 */
import { useState } from "react";
import { Section } from "@/components/bits";
import { Button } from "@/components/ui/button";
import { FanoutGrid, type FanoutTask } from "@/components/ui/fan-out-grid";
import { type Attempt, ParallelAttempts } from "@/components/ui/parallel-attempts";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { toast } from "@/components/ui/toaster";
import { useNow } from "@/data/react";
import { money } from "@/lib/format";
import type { Candidate, RunDetail } from "@/model/types";

type View = "table" | "race" | "all";

const speed = (c: Candidate) =>
  c.speedup !== undefined
    ? `${c.speedup.toFixed(2)}×${c.ci !== undefined ? ` ±${c.ci.toFixed(2).replace(/^0/, "")}` : ""}`
    : "—";

export function toAttempt(c: Candidate): Attempt {
  const base = { id: c.id, name: c.id, approach: c.idea, model: "Sonnet 5.5", cost: c.costUsd };
  if (c.status === "running" || c.status === "queued") {
    return {
      ...base,
      status: "running",
      progress: c.gatesPassed / c.gatesTotal,
      step: c.runner ? `quick_bench on ${c.runner}` : `gates ${c.gatesPassed}/${c.gatesTotal}`,
    };
  }
  if (c.status === "disqualified") {
    return {
      ...base,
      status: "failed",
      progress: c.gatesPassed / c.gatesTotal,
      note: `Disqualified: ${c.disqualifiedBy?.gate} (${c.disqualifiedBy?.reason})`,
    };
  }
  return {
    ...base,
    status: "done",
    score: Math.max(0, Math.round(((c.speedup ?? 1) - 1) * 100)),
    note: `${speed(c)} · gates ${c.gatesPassed}/${c.gatesTotal} · ${c.diffLines} lines${c.status === "kept" ? " · kept" : ""}`,
    ...(c.startMs !== undefined && c.endMs !== undefined ? { took: c.endMs - c.startMs } : {}),
  };
}

export function toFanoutTask(c: Candidate): FanoutTask {
  const status: FanoutTask["status"] =
    c.status === "queued"
      ? "queued"
      : c.status === "running"
        ? "running"
        : c.status === "disqualified"
          ? "failed"
          : "done";
  const t: FanoutTask = {
    id: c.id,
    label: `${c.id} · ${c.idea}`,
    status,
    worker: `generation ${c.generation}`,
    cost: c.costUsd,
  };
  if (c.startMs !== undefined) t.start = c.startMs;
  if (c.endMs !== undefined) t.end = c.endMs;
  if (c.speedup !== undefined && status === "done")
    t.result = `${speed(c)}${c.status === "kept" ? " · kept for the next generation" : ""}`;
  if (c.disqualifiedBy) t.error = `${c.disqualifiedBy.gate}: ${c.disqualifiedBy.reason}`;
  return t;
}

export function FanoutTab({ run }: { run: RunDetail }) {
  const [view, setView] = useState<View>("table");
  const now = useNow(1000);
  const f = run.fanout;
  if (!f) return null;
  const current = f.candidates
    .filter((c) => c.generation === f.generation)
    .sort((a, b) => rank(a) - rank(b) || (b.speedup ?? 0) - (a.speedup ?? 0));
  const maxGain = Math.max(
    ...current.filter((c) => c.status !== "disqualified").map((c) => (c.speedup ?? 1) - 1),
    0.01,
  );
  const kept = current.filter((c) => c.status === "kept");
  const running = current.find((c) => c.status === "running");

  return (
    <div className="sf-fanout">
      <p className="sf-run__meta">
        <code>
          {run.template.name} v{run.template.version} · generation {f.generation} of{" "}
          {f.maxGenerations} · width {f.width}
        </code>
        <span>baseline 1.00× · A/A noise ±{f.baselineNoisePct}%</span>
        <span>min effect {f.minEffectPct}%</span>
        <span className="sf-mono">{money(run.costUsd)} so far</span>
      </p>
      <SegmentedControl<View>
        size="sm"
        aria-label="Fanout view"
        value={view}
        onChange={setView}
        options={[
          { value: "table", label: "Candidates" },
          { value: "race", label: "Race" },
          { value: "all", label: "All generations", count: f.candidates.length },
        ]}
      />
      <div className="sf-fanout__grid">
        <div className="sf-fanout__main">
          {view === "table" && (
            <div className="sf-scroll-x">
              <table className="sf-table sf-cands">
                <caption className="sf-sr">Generation {f.generation} candidates</caption>
                <thead>
                  <tr>
                    <th scope="col">#</th>
                    <th scope="col">Idea</th>
                    <th scope="col">quick_bench</th>
                    <th scope="col">Gates</th>
                    <th scope="col">Diff</th>
                  </tr>
                </thead>
                <tbody>
                  {current.map((c) => (
                    <tr key={c.id} data-status={c.status}>
                      <td>
                        <code>{c.id}</code>
                        {c.status === "kept" && <span className="sf-sr"> (kept)</span>}
                      </td>
                      <td>{c.idea}</td>
                      <td className="sf-mono">
                        {c.status === "running" ? (
                          <span>
                            <span className="sf-pulse" aria-hidden="true" />{" "}
                            <span className="sf-muted">running on {c.runner}</span>
                          </span>
                        ) : c.status === "disqualified" ? (
                          <span className={c.speedup ? "sf-s" : "sf-muted"} data-s="fail">
                            {c.speedup ? `${c.speedup.toFixed(2)}×` : "—"}
                          </span>
                        ) : (
                          <>
                            {speed(c)}
                            <span className="sf-bar" aria-hidden="true">
                              <b
                                style={{
                                  width: `${Math.round((100 * ((c.speedup ?? 1) - 1)) / maxGain)}%`,
                                }}
                              />
                            </span>
                          </>
                        )}
                      </td>
                      <td>
                        {c.disqualifiedBy ? (
                          <span className="sf-s" data-s="fail">
                            ✕ {c.disqualifiedBy.gate}
                            <br />
                            <span className="sf-mono">{c.disqualifiedBy.reason}</span>
                          </span>
                        ) : c.gatesPassed === c.gatesTotal ? (
                          <span className="sf-s" data-s="pass">
                            ✓ {c.gatesPassed}/{c.gatesTotal}
                          </span>
                        ) : (
                          <span className="sf-muted">
                            {c.gatesPassed}/{c.gatesTotal}
                          </span>
                        )}
                      </td>
                      <td className="sf-mono">{c.diffLines}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {view === "race" && (
            <ParallelAttempts
              title={`Generation ${f.generation}`}
              task="Score: % faster than baseline on quick_bench"
              attempts={current.map(toAttempt)}
              picked={kept[0]?.id ?? null}
              onPick={(a) =>
                toast.info(`${a.name} sent to confirm`, {
                  description:
                    "Fixture only. Confirm re-measures on held-out inputs, 50 interleaved runs.",
                })
              }
            />
          )}
          {view === "all" && (
            <FanoutGrid
              title="Search"
              job={`${f.maxGenerations} generations × ${f.width}`}
              tasks={f.candidates.map(toFanoutTask)}
              workers={f.width}
              now={now - run.startedAt}
            />
          )}
        </div>
        <aside className="sf-fanout__side">
          <Section title="Blackboard · shared by siblings">
            <ul className="sf-notes">
              {f.blackboard.map((n) => (
                <li key={n.id}>
                  <code className="sf-muted">{n.candidateId}</code> {n.text}
                </li>
              ))}
            </ul>
          </Section>
          <Section title="Next">
            <p className="sf-muted">
              The top {kept.length} ({f.selection}) seed generation {f.generation + 1}. The winner
              is then re-measured: 50 interleaved runs on a dedicated bench machine, with held-out
              inputs.
            </p>
          </Section>
        </aside>
      </div>
      <div className="sf-acts">
        {running && (
          <Button
            variant="secondary"
            onClick={() =>
              toast(`${running.id} terminal`, {
                description: "Streaming a sandbox terminal is Phase 1.",
              })
            }
          >
            Watch {running.id} terminal
          </Button>
        )}
        <Button
          variant="secondary"
          onClick={() =>
            toast("Stop search", {
              description: "Would end the loop and confirm the current best.",
            })
          }
        >
          Stop search
        </Button>
        {kept[0] && (
          <Button
            variant="secondary"
            onClick={() =>
              toast.info(`${kept[0]?.id} sent to confirm`, { description: "Fixture only." })
            }
          >
            Send {kept[0].id} to confirm now
          </Button>
        )}
        <span className="sf-policy">The guard: {f.guard}</span>
      </div>
    </div>
  );
}

const rank = (c: Candidate) =>
  ({ kept: 0, passed: 1, running: 2, queued: 3, disqualified: 4 })[c.status];
