/**
 * The team policy (ADR-0019): what every run here is held to, read by everyone; edited by admins.
 *
 * A save names the version the admin read (`expect`). If another admin set a version since, the
 * server refuses it (`stale_policy`) and saves nothing: the editor keeps the admin's text, shows
 * the version that is current now, and saves over it only when pressed again, naming that version.
 * A policy the schema refuses (`invalid_policy`) lists each problem; nothing is saved.
 */
import type {
  TeamPolicyDryRunResponse,
  TeamPolicyPut,
  TeamPolicyResponse,
} from "@agentrail/contracts";
import { type ChangeEvent, useState } from "react";
import type { PolicyWrite, Result } from "../../data/client.ts";
import {
  afterSave,
  type PolicyGate,
  parsePolicy,
  policySections,
  policyText,
  staleText,
  versionLine,
} from "../../model/team-policy.ts";
import { Section } from "../bits.tsx";
import { Button } from "../ui/button.tsx";
import { TextArea } from "../ui/text-area.tsx";
import { TextField } from "../ui/text-field.tsx";

/** The policy in plain sentences, section by section. */
export function PolicyRead({ current }: { current: TeamPolicyResponse }) {
  const sections = policySections(current.policy);
  return (
    <div className="sf-stack" data-policy-version={current.version}>
      <p data-policy-version-line>
        {versionLine(current)}
        {current.setAt && (
          <span className="sf-muted">
            {" "}
            · <time dateTime={current.setAt}>{new Date(current.setAt).toUTCString()}</time>
          </span>
        )}
      </p>
      {current.policy?.description && <p className="sf-muted">{current.policy.description}</p>}
      {current.version > 0 && sections.length === 0 && (
        <p className="sf-muted">This version sets nothing: no floors, no allow lists, no budget.</p>
      )}
      {sections.map((s) => (
        <Section key={s.title} title={s.title}>
          <ul className="sf-plain sf-findings">
            {s.lines.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        </Section>
      ))}
      <p className="sf-muted">
        Floors with an order (a gate's enforcement, an approval count, exclusions) raise a
        repository's weaker settings; anything below a floor that can't be raised doesn't compile.
        Runs keep the version they started under. <code>factory validate --team-policy</code>{" "}
        reports every place a repository is below one.
      </p>
    </div>
  );
}

/** The admin's editor: the policy as JSON, a reason, and a save that names the version read. */
export function PolicyEditor({
  current,
  onSave,
  onPreview,
}: {
  current: TeamPolicyResponse;
  /** Sends the PUT; the editor handles what comes back */
  onSave: (put: TeamPolicyPut) => Promise<PolicyWrite>;
  onPreview?: (put: TeamPolicyPut) => Promise<Result<TeamPolicyDryRunResponse>>;
}) {
  const [text, setText] = useState(() => policyText(current.policy));
  const [reason, setReason] = useState("");
  const [gate, setGate] = useState<PolicyGate>({ state: "ready", expect: current.version });
  const [problems, setProblems] = useState<{ pointer: string; message: string }[]>([]);
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [impact, setImpact] = useState<Result<TeamPolicyDryRunResponse>>();
  const parsed = parsePolicy(text);
  const put = parsed.ok
    ? {
        policy: parsed.policy,
        expect: gate.expect,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      }
    : undefined;
  const preview = async () => {
    if (!put || busy || !onPreview) return;
    setBusy(true);
    setImpact(undefined);
    setImpact(await onPreview(put));
    setBusy(false);
  };
  const save = async () => {
    if (!put || busy) return;
    setBusy(true);
    setImpact(undefined);
    setError(undefined);
    setProblems([]);
    const r = await onSave(put);
    setBusy(false);
    const next = afterSave(gate, r);
    setGate(next.gate);
    setProblems(next.problems);
    setError(next.error);
    if (r.ok) setReason("");
  };
  return (
    <Section title="Change the policy">
      <div className="sf-stack sf-policy-edit" data-policy-editor data-expect={gate.expect}>
        {gate.state === "over" && (
          <div className="sf-stack" data-policy-stale={gate.current.version}>
            <p className="sf-s" data-s="stale" role="alert">
              {staleText(gate.current)}
            </p>
            <PolicyRead current={gate.current} />
          </div>
        )}
        <TextArea
          label="The policy (JSON)"
          hint="A TeamPolicy document. Every key is optional; an empty spec clears every floor."
          value={text}
          minRows={14}
          maxRows={40}
          spellCheck={false}
          disabled={busy}
          onChange={(e: ChangeEvent<HTMLTextAreaElement>) => {
            setText(e.target.value);
            setImpact(undefined);
          }}
          {...(!parsed.ok ? { error: parsed.error } : {})}
        />
        <TextField
          label="Why (optional, recorded with the change)"
          value={reason}
          disabled={busy}
          onChange={(e: ChangeEvent<HTMLInputElement>) => {
            setReason(e.target.value);
            setImpact(undefined);
          }}
        />
        {problems.length > 0 && (
          <div role="alert" data-policy-problems>
            <p className="sf-s" data-s="fail">
              The policy isn't valid, so nothing was saved:
            </p>
            <ul className="sf-policy-problems">
              {problems.map((p) => (
                <li key={`${p.pointer}:${p.message}`}>
                  <code>{p.pointer || "/"}</code> {p.message}
                </li>
              ))}
            </ul>
          </div>
        )}
        {error && problems.length === 0 && gate.state !== "over" && (
          <p className="sf-s" data-s="fail" role="alert">
            {error}
          </p>
        )}
        <div className="sf-row-actions">
          {onPreview && (
            <Button variant="secondary" disabled={busy || !put} onClick={() => void preview()}>
              Preview impact
            </Button>
          )}
          <Button
            variant={gate.state === "over" ? "destructive" : "primary"}
            disabled={busy || !parsed.ok}
            onClick={() => void save()}
            data-save-policy={gate.expect}
          >
            {gate.state === "over"
              ? `Replace version ${gate.current.version} with this`
              : `Save as version ${gate.expect + 1}`}
          </Button>
        </div>
        {impact &&
          (impact.ok ? <PolicyImpact report={impact.value} /> : <p role="alert">{impact.error}</p>)}
      </div>
    </Section>
  );
}

function PolicyImpact({ report }: { report: TeamPolicyDryRunResponse }) {
  const { summary, impacts } = report;
  return (
    <div className="sf-stack" aria-live="polite">
      <p>
        {summary.ok} compliant · {summary.raised} raised · {summary.refused} refused
      </p>
      {impacts.length === 0 && <p>No configured repository workflows to evaluate.</p>}
      {impacts
        .filter((i) => i.status !== "ok")
        .map((impact) => (
          <div key={`${impact.repo}/${impact.workflow}`}>
            <strong>
              {impact.repo} · {impact.workflow} · {impact.status}
            </strong>
            <ul>
              {[...new Set(impact.status === "raised" ? impact.raised : impact.reasons)].map(
                (item) => (
                  <li key={item}>{item}</li>
                ),
              )}
            </ul>
          </div>
        ))}
    </div>
  );
}
