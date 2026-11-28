/**
 * The team policy (ADR-0019): what every run here is held to, read by everyone; edited by admins.
 *
 * A save names the version the admin read (`expect`). If another admin set a version since, the
 * server refuses it (`stale_policy`) and saves nothing: the editor keeps the admin's text, shows
 * the version that is current now, and saves over it only when pressed again, naming that version.
 * A policy the schema refuses (`invalid_policy`) lists each problem; nothing is saved.
 */
import type { TeamPolicyPut, TeamPolicyResponse } from "@agentrail/contracts";
import { type ChangeEvent, useState } from "react";
import type { PolicyWrite } from "../../data/client.ts";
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
}: {
  current: TeamPolicyResponse;
  /** Sends the PUT; the editor handles what comes back */
  onSave: (put: TeamPolicyPut) => Promise<PolicyWrite>;
}) {
  const [text, setText] = useState(() => policyText(current.policy));
  const [reason, setReason] = useState("");
  const [gate, setGate] = useState<PolicyGate>({ state: "ready", expect: current.version });
  const [problems, setProblems] = useState<{ pointer: string; message: string }[]>([]);
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const parsed = parsePolicy(text);
  const save = async () => {
    if (!parsed.ok || busy) return;
    setBusy(true);
    setError(undefined);
    setProblems([]);
    const r = await onSave({
      policy: parsed.policy,
      expect: gate.expect,
      ...(reason.trim() ? { reason: reason.trim() } : {}),
    });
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
          onChange={(e: ChangeEvent<HTMLTextAreaElement>) => setText(e.target.value)}
          {...(!parsed.ok ? { error: parsed.error } : {})}
        />
        <TextField
          label="Why (optional, recorded with the change)"
          value={reason}
          onChange={(e: ChangeEvent<HTMLInputElement>) => setReason(e.target.value)}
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
      </div>
    </Section>
  );
}
