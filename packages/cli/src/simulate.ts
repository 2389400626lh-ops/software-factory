/**
 * `factory simulate`: compile `.factory/`, build a work item from the flags, and walk the
 * workflow with the engine's `simulate` (@agentrail/workflow): the real engine, scheduler and
 * coordinator over an in-memory log with a fake clock, a scenario standing in for the agents,
 * gates, people and effects. Prints the stage path and the events a real run would record.
 * Nothing runs and nothing is written.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { approvalPolicies } from "@agentrail/approvals";
import { budgetPolicy } from "@agentrail/budgets";
import type { FactoryEvent } from "@agentrail/contracts";
import {
  type AgentScript,
  type CompiledWorkflow,
  type EffectScript,
  type GateScript,
  type Scenario,
  type ScriptedDecision,
  type SimulationResult,
  simulate,
  type TriageResult,
} from "@agentrail/workflow";
import { parse } from "yaml";
import { builtinEntries } from "./checks/extends.ts";
import { defaultSeams } from "./defaults.ts";
import { formatHuman } from "./format.ts";
import type { CommandRuntime } from "./schemas-cmd.ts";
import type { Seams } from "./seams.ts";
import type { SimulateArgs } from "./simulate-args.ts";
import { isRec } from "./util.ts";
import { compileProblems, compileWorkspace, validateAndCompile } from "./validate.ts";
import { entriesOf, findFactoryDir, loadWorkspace } from "./workspace.ts";

export interface SimulateRuntime extends CommandRuntime {
  seams?: Seams;
}

// ---------------------------------------------------------------------------------------------
// The scenario file

const GATE_OUTCOMES = ["satisfied", "failed", "error", "inconclusive"] as const;
const DECISIONS = ["approve", "request_changes", "reject"] as const;
const EFFECTS = ["ok", "fail", "retryable"] as const;
const RISKS = ["low", "medium", "high"] as const;

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string[] };

const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T =>
  typeof v === "string" && (list as readonly string[]).includes(v);
const list = (l: readonly string[]) => l.join(", ");

/** Reads a scenario (YAML, snake_case keys) into the engine's `Scenario`. */
export function parseScenario(text: string): Parsed<Scenario> {
  let data: unknown;
  try {
    data = parse(text);
  } catch (error) {
    return { ok: false, error: [`YAML: ${(error as Error).message.split("\n")[0]}`] };
  }
  if (data === null || data === undefined) return { ok: true, value: {} };
  if (!isRec(data)) return { ok: false, error: ["the scenario must be a YAML mapping"] };
  const errors: string[] = [];
  const out: Scenario = {};
  const known = ["triage", "gates", "approvals", "agents", "answers", "effects", "change"];
  for (const key of Object.keys(data))
    if (!known.includes(key)) errors.push(`${key}: not a scenario field (${list(known)})`);

  if (data.triage !== undefined) {
    const t = data.triage;
    if (!isRec(t)) errors.push("triage: must be a mapping");
    else {
      const triage: Partial<TriageResult> = {};
      for (const [k, v] of Object.entries(t)) {
        if (k === "risk") {
          if (oneOf(RISKS, v)) triage.risk = v;
          else errors.push(`triage.risk: must be one of ${list(RISKS)}`);
        } else if (["class", "summary", "profile", "question", "duplicate_of"].includes(k)) {
          if (typeof v !== "string" || v === "") errors.push(`triage.${k}: must be a text`);
          else if (k === "duplicate_of") triage.duplicateOf = v;
          else triage[k as "class" | "summary" | "profile" | "question"] = v;
        } else errors.push(`triage.${k}: not a triage field`);
      }
      out.triage = triage;
    }
  }

  if (data.gates !== undefined) {
    if (!Array.isArray(data.gates)) errors.push("gates: must be a list, one entry per gate pass");
    else {
      out.gates = [];
      data.gates.forEach((g, i) => {
        const at = `gates[${i}]`;
        if (oneOf([...GATE_OUTCOMES, "broken"], g)) out.gates?.push(g as GateScript);
        else if (isRec(g) && oneOf(GATE_OUTCOMES, g.outcome)) {
          const extra = Object.keys(g).filter(
            (k) => !["outcome", "gate", "fingerprint", "advisory_fail"].includes(k),
          );
          if (extra.length > 0) errors.push(`${at}: unknown fields ${list(extra)}`);
          const step: Exclude<GateScript, string> = { outcome: g.outcome };
          if (typeof g.gate === "string") step.gate = g.gate;
          if (typeof g.fingerprint === "string") step.fingerprint = g.fingerprint;
          if (typeof g.advisory_fail === "string") step.advisoryFail = g.advisory_fail;
          out.gates?.push(step);
        } else
          errors.push(
            `${at}: must be one of ${list([...GATE_OUTCOMES, "broken"])}, or { outcome, gate, fingerprint }`,
          );
      });
    }
  }

  const perId = <T>(
    field: string,
    value: unknown,
    item: (v: unknown, at: string) => T | undefined,
  ): Record<string, T[]> | undefined => {
    if (value === undefined) return undefined;
    if (!isRec(value)) {
      errors.push(`${field}: must be a mapping of id to a list`);
      return undefined;
    }
    const result: Record<string, T[]> = {};
    for (const [id, entries] of Object.entries(value)) {
      if (!Array.isArray(entries)) {
        errors.push(`${field}.${id}: must be a list`);
        continue;
      }
      result[id] = entries.flatMap((v, i) => {
        const r = item(v, `${field}.${id}[${i}]`);
        return r === undefined ? [] : [r];
      });
    }
    return result;
  };

  const approvals = perId<ScriptedDecision>("approvals", data.approvals, (v, at) => {
    if (oneOf(DECISIONS, v)) return v;
    if (isRec(v) && oneOf(DECISIONS, v.decision)) {
      if (v.comment !== undefined && typeof v.comment !== "string") {
        errors.push(`${at}.comment: must be a text`);
        return undefined;
      }
      return {
        decision: v.decision,
        ...(typeof v.comment === "string" ? { comment: v.comment } : {}),
      };
    }
    errors.push(`${at}: must be one of ${list(DECISIONS)}, or { decision, comment }`);
    return undefined;
  });
  if (approvals) out.approvals = approvals;

  const agents = perId<AgentScript>("agents", data.agents, (v, at) => {
    if (v === "submit" || v === "budget_exceeded") return v;
    if (isRec(v) && typeof v.question === "string") {
      const options = Array.isArray(v.options) ? v.options.map(String) : undefined;
      return { question: v.question, ...(options ? { options } : {}) };
    }
    if (isRec(v) && typeof v.no_op === "string") return { no_op: v.no_op };
    if (isRec(v) && typeof v.fail === "string")
      return { fail: v.fail, ...(v.retryable === true ? { retryable: true } : {}) };
    errors.push(
      `${at}: must be submit, budget_exceeded, { question: "…" }, { no_op: "…" } or { fail: "…" }`,
    );
    return undefined;
  });
  if (agents) out.agents = agents;

  const effects = perId<EffectScript>("effects", data.effects, (v, at) => {
    if (oneOf(EFFECTS, v)) return v;
    errors.push(`${at}: must be one of ${list(EFFECTS)}`);
    return undefined;
  });
  if (effects) out.effects = effects;

  if (data.answers !== undefined) {
    if (!Array.isArray(data.answers) || data.answers.some((a) => typeof a !== "string"))
      errors.push("answers: must be a list of texts");
    else out.answers = data.answers as string[];
  }

  if (data.change !== undefined) {
    const c = data.change;
    const count = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0;
    if (
      !isRec(c) ||
      (c.paths !== undefined &&
        (!Array.isArray(c.paths) || c.paths.some((p) => typeof p !== "string"))) ||
      (c.lines_changed !== undefined && !count(c.lines_changed)) ||
      (c.files_changed !== undefined && !count(c.files_changed))
    )
      errors.push(
        "change: must be { paths: [texts], lines_changed: a whole number, files_changed: a whole number }",
      );
    else {
      const paths = (c.paths as string[] | undefined) ?? [];
      out.change = {
        paths,
        linesChanged: (c.lines_changed as number | undefined) ?? 0,
        filesChanged: (c.files_changed as number | undefined) ?? paths.length,
      };
    }
  }

  return errors.length > 0 ? { ok: false, error: errors } : { ok: true, value: out };
}

// ---------------------------------------------------------------------------------------------
// The command

export interface SimulateOutput {
  ok: true;
  workflow: { name: string; version: number; file: string; configDigest: string };
  workItem: { title: string; body?: string; labels: string[]; repo: string };
  scenario: string | null;
  status: SimulationResult["status"];
  reason: string | null;
  path: { stage: string; attempt: number; kind: string | null; skipped: string | null }[];
  actions: SimulationResult["actions"];
  events: FactoryEvent[];
  replayMatches: boolean;
}

/** The workflow intake starts for an issue, else `dev.issue-to-pr`. */
function defaultWorkflow(ws: ReturnType<typeof loadWorkspace>): string {
  const factory = entriesOf(ws, "Factory")[0]?.data;
  const intake = isRec(factory) && isRec(factory.spec) ? factory.spec.intake : undefined;
  const sources = isRec(intake) && Array.isArray(intake.sources) ? intake.sources : [];
  const issue = sources.find(
    (s) => isRec(s) && typeof s.type === "string" && s.type.startsWith("github.issue"),
  );
  return isRec(issue) && typeof issue.workflow === "string" ? issue.workflow : "dev.issue-to-pr";
}

/**
 * The first repository an issue source (`github.issue*`) for the selected workflow names
 * (`filter.repos`), if any. The source must start that workflow: its name, and its version when
 * the source pins one. A pull-request source for the same workflow name is not an issue's intake.
 */
function defaultRepo(
  ws: ReturnType<typeof loadWorkspace>,
  workflow: { name: string; version: number },
): string | undefined {
  const factory = entriesOf(ws, "Factory")[0]?.data;
  const intake = isRec(factory) && isRec(factory.spec) ? factory.spec.intake : undefined;
  const sources = isRec(intake) && Array.isArray(intake.sources) ? intake.sources : [];
  for (const source of sources) {
    if (!isRec(source) || typeof source.workflow !== "string") continue;
    if (typeof source.type !== "string" || !source.type.startsWith("github.issue")) continue;
    const [name, version] = source.workflow.split("@");
    if (name !== workflow.name) continue;
    if (version !== undefined && Number(version) !== workflow.version) continue;
    const repos = isRec(source.filter) ? source.filter.repos : undefined;
    const first = Array.isArray(repos) ? repos.find((r) => typeof r === "string") : undefined;
    if (typeof first === "string" && /^[^/\s]+\/[^/\s]+$/.test(first)) return first;
  }
  return undefined;
}

export async function simulateCommand(args: SimulateArgs, rt: SimulateRuntime): Promise<number> {
  let scenario: Scenario = {};
  if (args.scenario !== undefined) {
    let text: string;
    try {
      text = readFileSync(resolve(rt.cwd, args.scenario), "utf8");
    } catch {
      rt.err(`factory: cannot read the scenario ${args.scenario}\n`);
      return 2;
    }
    const parsed = parseScenario(text);
    if (!parsed.ok) {
      for (const e of parsed.error) rt.err(`factory: ${args.scenario}: ${e}\n`);
      return 2;
    }
    scenario = parsed.value;
  }

  const seams = rt.seams ?? defaultSeams();
  const found = findFactoryDir(args.dir, rt.cwd);
  if (!found.ok) {
    rt.err(`factory: ${found.error}\n`);
    return 1;
  }
  const report = await validateAndCompile({ dir: found.root, cwd: rt.cwd, seams });
  if (!report.ok) {
    rt.err(formatHuman(report));
    return 1;
  }
  const ws = loadWorkspace(found.root);
  const ref = args.workflow ?? defaultWorkflow(ws);
  const [name, version] = ref.split("@") as [string, string | undefined];
  // A built-in template the repository doesn't define is compiled when it is asked for.
  const builtin =
    builtinEntries().some((b) => b.name === name) &&
    !entriesOf(ws, "WorkflowTemplate").some((e) => e.name === name);
  const compiled = await compileWorkspace(ws, builtin ? { builtins: true } : {});
  if (!compiled.ok) {
    rt.err(
      formatHuman({
        ...report,
        ok: false,
        problems: compileProblems(ws, compiled.error),
        summary: { ...report.summary, errors: compiled.error.length, warnings: 0 },
      }),
    );
    return 1;
  }
  const workflow: CompiledWorkflow | undefined = compiled.value.get(
    name,
    version === undefined ? undefined : Number(version),
  );
  if (!workflow) {
    const names = compiled.value.workflows.map((w) => `${w.pin.name}@${w.pin.version}`).sort();
    rt.err(
      `factory: no workflow ${ref} in ${ws.rootDisplay}/workflows or the built-in templates${names.length ? ` (there are: ${names.join(", ")})` : ""}\n`,
    );
    return 1;
  }

  const repo = args.repo ?? defaultRepo(ws, workflow.pin) ?? "acme/app";
  const result = await simulate(
    workflow,
    {
      title: args.title,
      ...(args.body === undefined ? {} : { body: args.body }),
      repo,
      ...(args.labels.length > 0 ? { labels: args.labels } : {}),
    },
    // What the live engine enforces (R2c SYS-16): the real approval and budget policies.
    { policies: approvalPolicies(), budget: budgetPolicy(), ...scenario },
  );

  const output: SimulateOutput = {
    ok: true,
    workflow: {
      name: workflow.pin.name,
      version: workflow.pin.version,
      file: workflow.source.file,
      configDigest: workflow.configDigest,
    },
    workItem: {
      title: args.title,
      ...(args.body === undefined ? {} : { body: args.body }),
      labels: args.labels,
      repo,
    },
    scenario: args.scenario ?? null,
    status: result.status,
    reason: result.reason ?? null,
    path: result.path.map((s) => ({
      stage: s.stage.id,
      attempt: s.stage.attempt,
      kind: s.kind ?? null,
      skipped: s.skipped ?? null,
    })),
    actions: result.actions,
    events: result.events,
    replayMatches: result.replayMatches,
  };
  rt.out(args.json ? `${JSON.stringify(output, null, 2)}\n` : formatSimulation(output));
  return 0;
}

// ---------------------------------------------------------------------------------------------
// Output

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/** One line about an event: what it says, beyond its type. */
export function describeEvent(e: FactoryEvent): string {
  const p = (isRec(e.payload) ? e.payload : {}) as Record<string, unknown>;
  const stage = isRec(p.stage) ? `${str(p.stage.id) ?? "?"}#${String(p.stage.attempt ?? "?")}` : "";
  switch (e.type) {
    case "run.status_changed":
      return `${str(p.from) ?? "?"} → ${str(p.to) ?? "?"}${str(p.reason) ? ` (${str(p.reason)})` : ""}`;
    case "run.risk_classified":
      return `risk ${str(p.tier) ?? "?"}${str(p.previousTier) ? ` (was ${str(p.previousTier)})` : ""}`;
    case "work_item.classified":
      return [str(p.class), str(p.riskTier)].filter(Boolean).join(", ");
    case "stage.skipped":
      return `${stage} (${str(p.reason) ?? "skipped"})`;
    case "stage.completed":
      return `${stage} ${str(p.outcome) ?? ""}`.trim();
    case "stage.retry_scheduled":
      return `${stage} (${str(p.cause) ?? "retry"}${str(p.gate) ? `: ${str(p.gate)}` : ""})`;
    case "artifact.recorded": {
      const m = isRec(p.manifest) ? p.manifest : {};
      return `${str(m.name) ?? "?"} (${str(m.type) ?? "?"})`;
    }
    case "gate.result_recorded":
      return `${str(p.gate) ?? "?"}: ${str(p.result) ?? "?"}`;
    case "gate.pass_completed":
      return `${stage} ${str(p.outcome) ?? ""}`.trim();
    case "approval.requested":
      return `${stage} ${str(p.policy) ?? ""}`.trim();
    case "approval.decided": {
      const actor = e.actor as { kind: string; id?: string };
      return `${str(p.decision) ?? "?"}${actor.id ? ` by ${actor.id}` : ""}`;
    }
    case "timer.set":
      return `${str(p.purpose) ?? ""}`;
    case "effect.requested":
    case "effect.started":
    case "effect.succeeded":
    case "effect.failed":
      return str(p.effect) ?? "";
    default:
      return stage;
  }
}

function formatSimulation(o: SimulateOutput): string {
  const lines: string[] = [];
  lines.push(
    `factory simulate: ${o.workflow.name}@${o.workflow.version} (${o.workflow.file}). Nothing runs and nothing is written.`,
  );
  lines.push(
    `work item: ${JSON.stringify(o.workItem.title)} in ${o.workItem.repo}${o.workItem.labels.length ? `, labels ${o.workItem.labels.join(", ")}` : ""}`,
  );
  lines.push(
    `scenario: ${o.scenario ?? "none (triage says low risk; every gate passes, every approval approves, every effect succeeds)"}`,
  );
  lines.push("");
  lines.push("Stages:");
  const width = Math.max(...o.path.map((s) => `${s.stage}#${s.attempt}`.length), 8);
  o.path.forEach((s, i) => {
    const label = s.skipped ? `(${s.stage})` : `${s.stage}#${s.attempt}`;
    const what = s.skipped ? `skipped: ${s.skipped}` : (s.kind ?? "");
    lines.push(`  ${String(i + 1).padStart(2)}. ${label.padEnd(width + 2)}  ${what}`.trimEnd());
  });
  if (o.actions.length > 0) {
    lines.push("");
    lines.push("People:");
    for (const a of o.actions)
      lines.push(
        `  ${a.kind}${a.stage ? ` at ${a.stage}` : ""}${a.detail ? ` (${a.detail})` : ""}`,
      );
  }
  lines.push("");
  lines.push(`Result: ${o.status}${o.reason ? ` (${o.reason})` : ""}`);
  lines.push("");
  lines.push(`Events a real run would record (${o.events.length}):`);
  const typeWidth = Math.max(...o.events.map((e) => e.type.length), 10);
  o.events.forEach((e, i) => {
    const detail = describeEvent(e);
    lines.push(`  ${String(i + 1).padStart(3)}. ${e.type.padEnd(typeWidth)}  ${detail}`.trimEnd());
  });
  lines.push("");
  lines.push(
    o.replayMatches
      ? "replay: folding the log again gives the same run."
      : "replay: folding the log again gives a different run. This is an engine bug; please report it.",
  );
  return `${lines.join("\n")}\n`;
}
