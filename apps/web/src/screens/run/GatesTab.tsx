/**
 * Gates: one evidence block per gate on the current version, with re-run and (for soft gates
 * only) a recorded waiver. Results on earlier versions are kept but marked as not counting.
 */
import { useState } from "react";
import { StateBadge } from "@/components/bits";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { CodeBlock } from "@/components/ui/code-block";
import { Dialog } from "@/components/ui/dialog";
import { TextArea } from "@/components/ui/text-area";
import { toast } from "@/components/ui/toaster";
import { useFactory, useMe } from "@/data/react";
import { currentEvidence } from "@/model/approval";
import { short } from "@/model/events";
import { semanticOfGate } from "@/model/states";
import type { EvidenceCard, RunDetail } from "@/model/types";

const KIND: Record<EvidenceCard["kind"], string> = {
  command: "command · verifier sandbox",
  builtin: "built-in check",
  policy: "policy (CEL / Rego)",
  external_check: "external check",
  llm_judge: "LLM judge · other vendor · fresh context",
};

const TIER: Record<EvidenceCard["enforcement"], string> = {
  shadow: "shadow: recorded only",
  advisory: "advisory: shown, blocks auto-approval",
  soft_mandatory: "soft mandatory: blocks, can be waived with a reason",
  hard_mandatory: "hard mandatory: blocks, no waiver",
};

export function GatesTab({ run }: { run: RunDetail }) {
  const { client } = useFactory();
  const me = useMe();
  const [waiving, setWaiving] = useState<EvidenceCard | null>(null);
  const hash = run.artifact?.hash;
  if (!hash) return <p className="sf-muted">No artifact, so no gates yet.</p>;
  const current = currentEvidence(run.evidence, hash);
  const older = run.evidence.filter((e) => e.artifactHash !== hash);

  const rerun = async (gate: string) => {
    const r = await client.act(run.id, { kind: "rerun_gate", gate });
    if (r.ok) toast.success(`Re-running ${gate}`);
    else toast.error(r.error);
  };

  return (
    <div className="sf-gates">
      <p className="sf-muted">
        Results for version {run.artifact?.version} (<code>{short(hash)}</code>), cheapest first.
        Gates run in a fresh verifier sandbox, never in the agent's box.
      </p>
      <div className="sf-gates__grid">
        {current.map((e) => {
          const s = semanticOfGate(e.result, e.enforcement);
          const canWaive =
            e.enforcement === "soft_mandatory" && (e.result === "fail" || e.result === "error");
          const failing =
            e.result === "fail" || e.result === "error" || e.result === "inconclusive";
          return (
            <Card key={e.gate} as="article">
              <CardHeader
                title={<code>{e.gate}</code>}
                description={`${KIND[e.kind]} · ${TIER[e.enforcement]}`}
                action={
                  <StateBadge
                    state={(e.findings?.length ?? 0) > 0 && s === "pass" ? "waiting" : s}
                    label={e.result}
                  />
                }
                titleAs="h3"
              />
              <CardContent>
                <p>{e.summary}</p>
                {e.findings && e.findings.length > 0 && (
                  <ul className="sf-findings">
                    {e.findings.map((f) => (
                      <li key={f}>{f}</li>
                    ))}
                  </ul>
                )}
                {e.detail && <CodeBlock code={e.detail} language="bash" copyable maxHeight={160} />}
                {e.durationMs !== undefined && (
                  <p className="sf-muted">took {Math.round(e.durationMs / 1000)}s</p>
                )}
                {e.waiver && (
                  <p className="sf-muted">
                    Waived by {e.waiver.by}: {e.waiver.reason}
                  </p>
                )}
                {(failing || canWaive) && (
                  <div className="sf-row-actions">
                    {failing && (
                      <Button size="sm" variant="secondary" onClick={() => rerun(e.gate)}>
                        Re-run
                      </Button>
                    )}
                    {canWaive && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={me.id === run.requesterId}
                        title={
                          me.id === run.requesterId
                            ? "The requester can't waive their own gate"
                            : undefined
                        }
                        onClick={() => setWaiving(e)}
                      >
                        Waive…
                      </Button>
                    )}
                  </div>
                )}
              </CardContent>
            </Card>
          );
        })}
      </div>
      {older.length > 0 && (
        <details className="sf-older">
          <summary>
            {older.length} result{older.length === 1 ? "" : "s"} on earlier versions (don't count)
          </summary>
          <ul>
            {older.map((e) => (
              <li key={`${e.artifactHash}:${e.gate}`}>
                <code>{short(e.artifactHash)}</code> <code>{e.gate}</code>: {e.result} · {e.summary}
              </li>
            ))}
          </ul>
        </details>
      )}
      {waiving && <WaiveDialog gate={waiving} runId={run.id} onClose={() => setWaiving(null)} />}
    </div>
  );
}

function WaiveDialog({
  gate,
  runId,
  onClose,
}: {
  gate: EvidenceCard;
  runId: string;
  onClose: () => void;
}) {
  const { client } = useFactory();
  const [reason, setReason] = useState("");
  const send = async () => {
    const r = await client.act(runId, { kind: "waive", gate: gate.gate, reason });
    if (r.ok) {
      toast.success(`${gate.gate} waived`, {
        description: "The waiver is recorded and counted in Insights.",
      });
      onClose();
    } else toast.error(r.error);
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Waive ${gate.gate}`}
      description="Soft-mandatory gates can be waived by someone other than the requester and the agent, with a written reason."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={reason.trim().length < 10} onClick={send}>
            Waive gate
          </Button>
        </>
      }
    >
      <TextArea
        label="Reason"
        hint="At least 10 characters. Shown on the evidence card."
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        minRows={3}
        data-autofocus
      />
    </Dialog>
  );
}
