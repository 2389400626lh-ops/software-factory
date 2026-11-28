/**
 * Small building blocks of our own, composed from affectUI's Badge and Kbd. These live in the app
 * (not a package) by design: see the license notes in apps/web/affectui.json.
 */

import { short } from "../model/events.ts";
import {
  RUN_STATE_LABEL,
  semanticOfGate,
  semanticOfRun,
  semanticOfStage,
} from "../model/states.ts";
import type {
  GateEvidence,
  RiskTier,
  RunState,
  SemanticState,
  StageSummary,
} from "../model/types.ts";
import { GLYPH, TONE } from "../theme/semantic.ts";
import { Badge } from "./ui/badge.tsx";
import { toast } from "./ui/toaster.tsx";

export function StateBadge({
  state,
  label,
  size = "sm",
}: {
  state: SemanticState;
  label: string;
  size?: "sm" | "md";
}) {
  return (
    <Badge
      tone={TONE[state]}
      size={size}
      dot={state === "running"}
      live={state === "running"}
      icon={
        state === "running" ? undefined : (
          <span aria-hidden="true" className="sf-glyph">
            {GLYPH[state]}
          </span>
        )
      }
      className={state === "blocked" ? "sf-badge-blocked" : undefined}
    >
      {label}
    </Badge>
  );
}

/**
 * A run's state. `phase` (model/phase.ts) relabels the states Wave 8 added where the status alone
 * doesn't say enough: an `applying` run the merge queue holds is "merge queued".
 */
export function RunStateBadge({
  state,
  size,
  phase,
}: {
  state: RunState;
  size?: "sm" | "md";
  phase?: { label: string; s: SemanticState } | undefined;
}) {
  return (
    <StateBadge
      state={phase?.s ?? semanticOfRun(state)}
      label={phase?.label ?? RUN_STATE_LABEL[state]}
      size={size}
    />
  );
}

const RISK_TONE = { low: "neutral", medium: "warning", high: "danger" } as const;

/** Nothing for a run whose risk isn't classified (verify-only runs often aren't). */
export function RiskBadge({ risk, long }: { risk: RiskTier | undefined; long?: boolean }) {
  if (risk === undefined) return null;
  return (
    <Badge tone={RISK_TONE[risk]} className="sf-risk" data-risk={risk}>
      {long ? `${risk} risk` : risk}
    </Badge>
  );
}

/** The stage rail, reused everywhere: dots for list rows, labeled steps on detail screens. */
export function StageRail({ stages, labeled }: { stages: StageSummary[]; labeled?: boolean }) {
  const current = stages.find(
    (s) => s.state === "running" || s.state === "waiting" || s.state === "failed",
  );
  const describe = stages
    .map((s) => `${s.id} ${s.state}${s.note ? ` (${s.note})` : ""}`)
    .join(", ");
  return (
    <ol className={labeled ? "sf-rail sf-rail--big" : "sf-rail"} aria-label={`Stages: ${describe}`}>
      {stages.map((s, i) => (
        <li
          key={s.id}
          className="sf-rail__step"
          data-state={s.state}
          aria-current={s === current ? "step" : undefined}
          title={labeled ? undefined : `${s.id}: ${s.state}${s.note ? ` · ${s.note}` : ""}`}
        >
          {i > 0 && <span className="sf-rail__line" aria-hidden="true" />}
          <span
            className="sf-rail__dot sf-s"
            data-s={semanticOfStage(s.state)}
            aria-hidden="true"
          />
          {labeled && (
            <span className="sf-rail__label">
              {s.id}
              {s.note && <span className="sf-muted"> · {s.note}</span>}
            </span>
          )}
        </li>
      ))}
    </ol>
  );
}

/** A content hash in the mockups' short form, with the full value on hover and a copy button. */
export function Hash({ value, label }: { value: string; label?: string }) {
  return (
    <span className="sf-hash">
      <code title={value}>{label ?? short(value)}</code>
      <button
        type="button"
        className="sf-hash__copy"
        aria-label={`Copy ${value}`}
        onClick={() => {
          navigator.clipboard?.writeText(value).then(
            () => toast.success("Copied", { description: short(value) }),
            () => toast.error("Couldn't copy"),
          );
        }}
      >
        ⧉
      </button>
    </span>
  );
}

export function GateSummary({
  gates,
}: {
  gates: { passed: number; total: number; advisoryFindings: number; failing: number };
}) {
  if (gates.total === 0) return <span className="sf-muted">no gates yet</span>;
  const s: SemanticState =
    gates.failing > 0
      ? "fail"
      : gates.passed < gates.total
        ? gates.advisoryFindings > 0
          ? "waiting"
          : "running"
        : gates.advisoryFindings > 0
          ? "waiting"
          : "pass";
  return (
    <span className="sf-s" data-s={s}>
      gates {gates.passed}/{gates.total}
      {gates.advisoryFindings > 0 && ` · ${gates.advisoryFindings} advisory`}
      {gates.failing > 0 && ` · ${gates.failing} failing`}
    </span>
  );
}

const ENFORCEMENT_LABEL: Record<GateEvidence["enforcement"], string> = {
  shadow: "shadow",
  advisory: "advisory",
  soft_mandatory: "soft",
  hard_mandatory: "hard",
};

export function GateRow({
  card,
  showEnforcement,
}: {
  card: GateEvidence;
  showEnforcement?: boolean;
}) {
  const s = semanticOfGate(card.result, card.enforcement);
  const findings = card.findings?.length ?? 0;
  const shown: SemanticState = s === "pass" && findings > 0 ? "waiting" : s;
  return (
    <div className="sf-gate" data-result={card.result}>
      <span className="sf-gate__mark sf-s" data-s={shown} title={card.result}>
        <span aria-hidden="true">{shown === "waiting" ? "!" : GLYPH[shown]}</span>
        <span className="sf-sr">
          {card.result}
          {findings ? ` with ${findings} finding${findings === 1 ? "" : "s"}` : ""}
        </span>
      </span>
      <code className="sf-gate__name">{card.gate}</code>
      <span className="sf-gate__summary">
        {card.summary}
        {findings > 0 && <span className="sf-gate__finding">“{card.findings?.[0]?.message}”</span>}
        {card.flaky && (
          <span className="sf-s" data-s="waiting">
            {" "}
            · flaky
          </span>
        )}
        {card.cached && <span className="sf-muted"> · cached</span>}
        {card.waiver && <span className="sf-muted"> · waived: {card.waiver.reason}</span>}
      </span>
      {showEnforcement && (
        <span className="sf-gate__enf sf-muted">{ENFORCEMENT_LABEL[card.enforcement]}</span>
      )}
    </div>
  );
}

export function Section({
  title,
  children,
  aside,
}: {
  title: string;
  children: React.ReactNode;
  aside?: React.ReactNode;
}) {
  return (
    <section className="sf-sec">
      <header className="sf-sec__head">
        <h3 className="sf-h">{title}</h3>
        {aside}
      </header>
      {children}
    </section>
  );
}

/** A plain unified-diff view: adds and removes tinted, line numbers off. */
export function DiffView({ diff, path }: { diff: string; path?: string }) {
  const lines = diff.split("\n");
  return (
    <figure className="sf-diff">
      {path && <figcaption className="sf-diff__path">{path}</figcaption>}
      <pre>
        {lines.map((l, i) => {
          const kind =
            l.startsWith("@@") || l.startsWith("--- ") || l.startsWith("+++ ")
              ? "hunk"
              : l.startsWith("+")
                ? "add"
                : l.startsWith("-")
                  ? "del"
                  : "ctx";
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: diff lines are positional
            <span key={i} className="sf-diff__line" data-kind={kind}>
              {l || " "}
              {"\n"}
            </span>
          );
        })}
      </pre>
    </figure>
  );
}
