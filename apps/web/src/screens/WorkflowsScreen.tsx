/**
 * Workflows (thin): templates with versions, gate pass rates, and the earned-autonomy panel
 * (affectUI AutonomyDial) with a team-wide kill switch.
 */
import { useState } from "react";
import { type AgentAction, AutonomyDial, type AutonomyLevel } from "@/components/ui/autonomy-dial";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toaster";
import { useRuns } from "@/data/react";

const ACTIONS: AgentAction[] = [
  { id: "merge-docs", label: "Merge docs changes", detail: "low tier · docs/**", risk: "safe" },
  {
    id: "merge-deps",
    label: "Merge dependency bumps",
    detail: "low tier · lockfile + manifest",
    risk: "safe",
  },
  { id: "merge-low", label: "Merge other low-tier fixes", detail: "bugfix-small", risk: "risky" },
  {
    id: "merge-protected",
    label: "Merge changes to protected paths",
    detail: "auth, billing, infra, .factory/",
    risk: "destructive",
  },
];

/** Never auto-approved, whatever the level (§5.5) */
const ALWAYS_ASK = ["merge-protected"];

const GATE_STATS = [
  { gate: "tests", pass: 91, runs: 212 },
  { gate: "fail_to_pass", pass: 84, runs: 198 },
  { gate: "required_checks", pass: 97, runs: 212 },
  { gate: "diff_limits", pass: 99, runs: 212 },
  { gate: "ai_review (advisory)", pass: 88, runs: 190 },
];

export function WorkflowsScreen() {
  const runs = useRuns();
  const [level, setLevel] = useState<AutonomyLevel>(1);
  const [pinned, setPinned] = useState<string[]>(ALWAYS_ASK);
  const [kill, setKill] = useState(false);
  const templates = new Map<string, { version: number; runs: number }>();
  for (const r of runs.data ?? []) {
    const t = templates.get(r.template.name) ?? { version: r.template.version, runs: 0 };
    templates.set(r.template.name, {
      version: Math.max(t.version, r.template.version),
      runs: t.runs + 1,
    });
  }
  return (
    <div className="sf-page">
      <header className="sf-page__head">
        <h1>Workflows</h1>
        <span className="sf-muted">Templates from .factory/workflows, pinned in factory.lock</span>
      </header>
      <ul className="sf-cards">
        {[...templates].map(([name, t]) => (
          <li key={name}>
            <Card>
              <CardHeader
                title={<code>{name}</code>}
                description={`v${t.version} · ${t.runs} runs in the fixtures`}
                titleAs="h2"
              />
            </Card>
          </li>
        ))}
      </ul>
      <div className="sf-insights__grid">
        <Card as="section">
          <CardHeader
            title="dev.issue-to-pr v7 · gate pass rate"
            description="Last 30 days"
            titleAs="h2"
          />
          <CardContent>
            <table className="sf-table">
              <thead>
                <tr>
                  <th scope="col">Gate</th>
                  <th scope="col">Pass</th>
                  <th scope="col">Runs</th>
                </tr>
              </thead>
              <tbody>
                {GATE_STATS.map((g) => (
                  <tr key={g.gate}>
                    <td>
                      <code>{g.gate}</code>
                    </td>
                    <td className="sf-mono">{g.pass}%</td>
                    <td className="sf-mono">{g.runs}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardContent>
        </Card>
        <div className="sf-stack">
          <AutonomyDial
            title="dev.issue-to-pr · autonomy"
            subtitle={
              kill
                ? "Kill switch on: every action asks"
                : "Mode per action: approve → shadow → auto, earned from the ledger"
            }
            actions={ACTIONS}
            level={kill ? 0 : level}
            onLevelChange={(l) => {
              if (kill) return toast.info("Turn the kill switch off first");
              setLevel(l);
              toast(`Autonomy level ${l}`, {
                description: "Promotion needs 30 runs, ≥95% agreement and 0 reverts in 14 days.",
              });
            }}
            pinned={pinned}
            onPinnedChange={(p) => {
              // Protected paths stay locked: the plan never auto-approves them
              setPinned([...new Set([...p, ...ALWAYS_ASK])]);
            }}
          />
          <Switch
            placement="end"
            label="Team-wide kill switch"
            description="Turns autonomy off for every workflow, at once"
            checked={kill}
            onChange={(e) => setKill(e.target.checked)}
          />
        </div>
      </div>
    </div>
  );
}
