/**
 * Demo data for `factory up --demo`: verify-only runs (Milestone 1a) on five pull requests, as
 * catalog events. Nothing here touches a forge or a model; repositories, PRs and commits are made
 * up, and every hash is derived from a label.
 *
 * - #913 failed `fail_to_pass` on its first version, passed on the second: awaiting approval.
 * - #917 touched a protected path: blocked, gate_failed.
 * - #921 the advisory-turned-soft judge was inconclusive: awaiting input (an inbox ask).
 * - #925 is verifying now; `live` finishes it, so the UI shows updates arriving over SSE.
 * - #902 the secret scanner's verifier image was missing twice: blocked, gate_error.
 */
import { createHash } from "node:crypto";
import type { Actor, EventEnvelope, FactoryEvent, Principal } from "@agentrail/contracts";
import { formatEventId } from "@agentrail/contracts";
import { tick } from "@agentrail/core";
import type { CatalogFact } from "./core-source.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const REPO = "acme/billing";

const sha = (label: string) => createHash("sha256").update(`demo:${label}`).digest("hex");
const hash = (label: string) => `sha256:${sha(label)}`;
const commit = (label: string) => sha(label).slice(0, 40);

const intake: Actor = { kind: "system", component: "intake" };
const coordinator: Actor = { kind: "system", component: "coordinator" };
const verifier: Actor = { kind: "system", component: "verifier" };

type GateSpec = {
  gate: string;
  kind: string;
  enforcement: "shadow" | "advisory" | "soft_mandatory" | "hard_mandatory";
};

const GATES: GateSpec[] = [
  { gate: "required_checks", kind: "external_check", enforcement: "hard_mandatory" },
  { gate: "protected_paths", kind: "builtin.protected_paths", enforcement: "hard_mandatory" },
  { gate: "diff_limits", kind: "builtin.diff_limits", enforcement: "soft_mandatory" },
  { gate: "secret_scan", kind: "builtin.secret_scan", enforcement: "hard_mandatory" },
  { gate: "tests", kind: "command", enforcement: "hard_mandatory" },
  { gate: "fail_to_pass", kind: "builtin.fail_to_pass", enforcement: "hard_mandatory" },
  { gate: "ai_review", kind: "llm_judge", enforcement: "advisory" },
];

type Result = {
  result: "pass" | "fail" | "inconclusive" | "error";
  summary: string;
  durationMs: number;
  extra?: Record<string, unknown>;
};

interface PrSpec {
  runId: string;
  workItemId: string;
  number: number;
  title: string;
  author: Principal;
  createdAt: number;
}

export interface DemoData {
  /** Events to seed, in log order, with their intended wall-clock times. */
  seed: CatalogFact[];
  /** Events that finish the in-progress run, to append live a few seconds apart. */
  live: Omit<CatalogFact, "at">[];
}

/** The demo event sequence, timed relative to `now`. `owner` is who waiting runs wait on. */
export function demoData(now: number, owner: Principal): DemoData {
  const seed: CatalogFact[] = [];
  const live: Omit<CatalogFact, "at">[] = [];

  function push(
    list: CatalogFact[] | Omit<CatalogFact, "at">[],
    at: number | undefined,
    stream: string,
    actor: Actor,
    type: FactoryEvent["type"],
    payload: unknown,
  ) {
    const fact = {
      type,
      typeVersion: 1,
      payload,
      stream,
      actor,
      ...(at === undefined ? {} : { at }),
    };
    (list as CatalogFact[]).push(fact as CatalogFact);
  }

  function open(pr: PrSpec) {
    const t = pr.createdAt;
    const url = `https://github.example/${REPO}/pull/${pr.number}`;
    push(seed, t, `work_item:${pr.workItemId}`, intake, "work_item.created", {
      workItem: {
        id: pr.workItemId,
        title: pr.title,
        source: { type: "github.pull_request_labeled", externalId: `#${pr.number}`, url },
        requester: pr.author,
        domain: "software",
        riskTier: "low",
        repo: REPO,
        labels: ["factory:verify"],
        createdAt: new Date(t).toISOString(),
      },
    });
    push(seed, t + 1000, `run:${pr.runId}`, coordinator, "run.created", {
      runId: pr.runId,
      workItemId: pr.workItemId,
      template: { name: "verify.pull-request", version: 1, digest: hash("template") },
      configDigest: hash("config"),
      initiator: { kind: "system", id: "intake" },
    });
    push(seed, t + 2000, `run:${pr.runId}`, coordinator, "run.status_changed", {
      runId: pr.runId,
      from: "queued",
      to: "verifying",
      reason: "verify_only",
      detail: `Verifying PR #${pr.number}.`,
      stage: { id: "verify", attempt: 1 },
    });
    push(seed, t + 3000, `run:${pr.runId}`, coordinator, "stage.started", {
      runId: pr.runId,
      stage: { id: "verify", attempt: 1 },
      kind: "gate",
      pool: "local",
      isolation: "container",
    });
  }

  function version(pr: PrSpec, v: number, at: number) {
    const artifact = hash(`${pr.runId}:v${v}`);
    push(seed, at, `run:${pr.runId}`, coordinator, "artifact.recorded", {
      manifest: {
        hash: artifact,
        name: "change",
        type: "git/pull_request",
        schemaVersion: 1,
        producedBy: { runId: pr.runId, stage: { id: "verify", attempt: 1 } },
        derivedFrom: [],
        ...(v > 1 ? { supersedes: hash(`${pr.runId}:v${v - 1}`) } : {}),
        sizeBytes: 0,
        sensitivity: "normal",
        git: {
          repo: REPO,
          commit: commit(`${pr.runId}:v${v}`),
          branch: `pr-${pr.number}`,
          baseRef: "main",
          baseCommit: commit("main"),
          pullRequest: {
            number: pr.number,
            url: `https://github.example/${REPO}/pull/${pr.number}`,
          },
        },
        createdAt: new Date(at).toISOString(),
      },
    });
    return artifact;
  }

  /** A gate pass. Results for gates missing from `results` stay pending. */
  function pass(
    pr: PrSpec,
    artifact: string,
    n: number,
    at: number,
    results: Record<string, Result>,
    end: { outcome: "satisfied" | "failed" | "error" | "inconclusive"; stoppedAt?: string } | null,
    liveGates: Record<string, Result> = {},
  ) {
    const passId = `${pr.runId}.p${n}`;
    const stage = { id: "verify", attempt: 1 };
    const base = { runId: pr.runId, stage, passId, artifactHash: artifact };
    push(seed, at, `run:${pr.runId}`, verifier, "gate.pass_started", {
      ...base,
      trigger: n === 1 ? "verify_only" : "new_artifact_version",
      baseSha: commit("main"),
      gates: GATES.map((g) => g.gate),
    });
    let t = at;
    const record = (
      list: CatalogFact[] | Omit<CatalogFact, "at">[],
      when: number | undefined,
      g: GateSpec,
      r: Result,
      execution = 1,
    ) =>
      push(list, when, `run:${pr.runId}`, verifier, "gate.result_recorded", {
        ...base,
        gate: g.gate,
        kind: g.kind,
        enforcement: g.enforcement,
        result: r.result,
        baseSha: commit("main"),
        definitionDigest: hash(`gate:${g.gate}`),
        cached: false,
        execution,
        durationMs: r.durationMs,
        summary: r.summary,
        evidence: [{ hash: hash(`${passId}:${g.gate}:log`), kind: "log", label: `${g.gate} log` }],
        ...(r.result === "fail" ? { fingerprint: sha(`${g.gate}:${r.summary}`).slice(0, 16) } : {}),
        ...r.extra,
      });
    for (const g of GATES) {
      const r = results[g.gate];
      if (r) {
        t += r.durationMs;
        if (r.result === "error") record(seed, t - 1, g, r, 1);
        record(seed, t, g, r, r.result === "error" ? 2 : 1);
      }
    }
    for (const g of GATES) {
      const r = liveGates[g.gate];
      if (r) record(live, undefined, g, r);
    }
    if (end) {
      push(seed, t + 500, `run:${pr.runId}`, verifier, "gate.pass_completed", {
        ...base,
        outcome: end.outcome,
        ...(end.stoppedAt ? { stoppedAt: end.stoppedAt } : {}),
      });
    }
    return t + 1000;
  }

  const green: Record<string, Result> = {
    required_checks: { result: "pass", summary: "4 of 4 required checks passed", durationMs: 900 },
    protected_paths: { result: "pass", summary: "No protected paths touched", durationMs: 120 },
    diff_limits: { result: "pass", summary: "+38/−6 in 2 files", durationMs: 80 },
    secret_scan: { result: "pass", summary: "No secrets found", durationMs: 2400 },
    tests: {
      result: "pass",
      summary: "412 passed",
      durationMs: 48_000,
      extra: { metrics: { passed: 412, failed: 0 } },
    },
    fail_to_pass: {
      result: "pass",
      summary: "1 new test fails on base and passes on head",
      durationMs: 61_000,
    },
    ai_review: {
      result: "fail",
      summary: "1 finding: the null check hides a missing invoice",
      durationMs: 14_000,
      extra: {
        judge: { model: "openai/gpt-6.2", confidence: 0.82 },
        findings: [
          {
            severity: "low",
            message: "Returning an empty export hides a missing invoice; consider logging it.",
            path: "src/export/invoice.ts",
            line: 41,
          },
        ],
      },
    },
  };

  const { ai_review: _judge, ...withoutJudge } = green;

  const waitingOn = (at: number, days: number) => ({
    owner,
    deadline: new Date(at + days * DAY).toISOString(),
  });

  // #913: two versions; the first fails fail_to_pass, the second passes.
  {
    const pr: PrSpec = {
      runId: "r_demo913",
      workItemId: "w_demo913",
      number: 913,
      title: "Fix null check in invoice export",
      author: { kind: "bot", id: "claude-code", displayName: "Claude Code" },
      createdAt: now - 3 * HOUR,
    };
    open(pr);
    let t = pr.createdAt + 4000;
    const v1 = version(pr, 1, t);
    t = pass(
      pr,
      v1,
      1,
      t + 1000,
      {
        // The pass stops at fail_to_pass, so the judge never runs on this version.
        ...withoutJudge,
        fail_to_pass: {
          result: "fail",
          summary: "The new test already passes on base",
          durationMs: 58_000,
          extra: {
            findings: [
              {
                severity: "high",
                message: "test_export_null_invoice passes on main, so it does not prove the fix",
                test: "test_export_null_invoice",
              },
            ],
          },
        },
      },
      { outcome: "failed", stoppedAt: "fail_to_pass" },
    );
    push(seed, t, `run:${pr.runId}`, coordinator, "run.status_changed", {
      runId: pr.runId,
      from: "verifying",
      to: "blocked",
      reason: "gate_failed",
      detail: "fail_to_pass: the new test already passes on base.",
      stage: { id: "verify", attempt: 1 },
      blocked: { gate: "fail_to_pass", retriesUsed: 0 },
      waiting: waitingOn(t, 3),
    });
    t += 40 * MIN;
    const v2 = version(pr, 2, t);
    push(seed, t + 500, `run:${pr.runId}`, coordinator, "run.status_changed", {
      runId: pr.runId,
      from: "blocked",
      to: "verifying",
      reason: "new_artifact_version",
      detail: "The PR has a new head commit.",
      stage: { id: "verify", attempt: 1 },
    });
    t = pass(pr, v2, 2, t + 1000, green, { outcome: "satisfied" });
    push(seed, t, `run:${pr.runId}`, coordinator, "stage.completed", {
      runId: pr.runId,
      stage: { id: "verify", attempt: 1 },
      outcome: "succeeded",
    });
    push(seed, t + 100, `run:${pr.runId}`, coordinator, "run.status_changed", {
      runId: pr.runId,
      from: "verifying",
      to: "awaiting_approval",
      reason: "gates_satisfied",
      detail: "Every mandatory gate passed. One advisory finding.",
      stage: { id: "verify", attempt: 1 },
      waiting: waitingOn(t, 7),
    });
  }

  // #917: protected path.
  {
    const pr: PrSpec = {
      runId: "r_demo917",
      workItemId: "w_demo917",
      number: 917,
      title: "Bump eslint to 9.x",
      author: { kind: "bot", id: "renovate", displayName: "Renovate" },
      createdAt: now - 2 * HOUR,
    };
    open(pr);
    const v1 = version(pr, 1, pr.createdAt + 4000);
    const t = pass(
      pr,
      v1,
      1,
      pr.createdAt + 5000,
      {
        required_checks: green.required_checks as Result,
        protected_paths: {
          result: "fail",
          summary: "Touches .github/workflows/ci.yml",
          durationMs: 110,
          extra: {
            findings: [
              {
                severity: "high",
                message: "CI workflow files are protected; a maintainer must make this change.",
                path: ".github/workflows/ci.yml",
              },
            ],
          },
        },
      },
      { outcome: "failed", stoppedAt: "protected_paths" },
    );
    push(seed, t, `run:${pr.runId}`, coordinator, "stage.completed", {
      runId: pr.runId,
      stage: { id: "verify", attempt: 1 },
      outcome: "failed",
      error: { code: "gate_failed", message: "protected_paths failed" },
    });
    push(seed, t + 100, `run:${pr.runId}`, coordinator, "run.status_changed", {
      runId: pr.runId,
      from: "verifying",
      to: "blocked",
      reason: "gate_failed",
      detail: "protected_paths: the PR changes .github/workflows/ci.yml.",
      stage: { id: "verify", attempt: 1 },
      blocked: { gate: "protected_paths", retriesUsed: 0, paths: [".github/workflows/ci.yml"] },
      waiting: waitingOn(t, 3),
    });
  }

  // #921: the judge is soft_mandatory here and could not decide.
  {
    const pr: PrSpec = {
      runId: "r_demo921",
      workItemId: "w_demo921",
      number: 921,
      title: "Add CSV export for invoices",
      author: { kind: "bot", id: "codex", displayName: "Codex" },
      createdAt: now - 90 * MIN,
    };
    open(pr);
    const v1 = version(pr, 1, pr.createdAt + 4000);
    const t = pass(
      pr,
      v1,
      1,
      pr.createdAt + 5000,
      {
        ...green,
        diff_limits: { result: "pass", summary: "+212/−14 in 6 files", durationMs: 90 },
        tests: {
          result: "pass",
          summary: "431 passed",
          durationMs: 52_000,
          extra: { metrics: { passed: 431, failed: 0 } },
        },
        fail_to_pass: {
          result: "pass",
          summary: "3 new tests fail on base and pass on head",
          durationMs: 64_000,
        },
        ai_review: {
          result: "inconclusive",
          summary: "Judge confidence 0.41 is below the 0.7 threshold",
          durationMs: 17_000,
          extra: { judge: { model: "openai/gpt-6.2", confidence: 0.41 } },
        },
      },
      { outcome: "inconclusive", stoppedAt: "ai_review" },
    );
    push(seed, t, `run:${pr.runId}`, coordinator, "run.status_changed", {
      runId: pr.runId,
      from: "verifying",
      to: "awaiting_input",
      reason: "gate_inconclusive",
      detail: "ai_review could not decide; a person must.",
      stage: { id: "verify", attempt: 1 },
      waiting: waitingOn(t, 2),
    });
  }

  // #902: the verifier image for secret_scan is missing; the retry failed too.
  {
    const pr: PrSpec = {
      runId: "r_demo902",
      workItemId: "w_demo902",
      number: 902,
      title: "Docs: clarify factory.yaml defaults",
      author: { kind: "user", id: "dana", displayName: "Dana" },
      createdAt: now - 40 * MIN,
    };
    open(pr);
    const v1 = version(pr, 1, pr.createdAt + 4000);
    const t = pass(
      pr,
      v1,
      1,
      pr.createdAt + 5000,
      {
        required_checks: green.required_checks as Result,
        protected_paths: green.protected_paths as Result,
        diff_limits: { result: "pass", summary: "+12/−3 in 1 file", durationMs: 70 },
        secret_scan: {
          result: "error",
          summary: "Verifier image sf-verifier:local was not found",
          durationMs: 1500,
        },
      },
      { outcome: "error", stoppedAt: "secret_scan" },
    );
    push(seed, t, `run:${pr.runId}`, coordinator, "stage.completed", {
      runId: pr.runId,
      stage: { id: "verify", attempt: 1 },
      outcome: "failed",
      error: { code: "verifier_image_missing", message: "sf-verifier:local was not found" },
    });
    push(seed, t + 100, `run:${pr.runId}`, coordinator, "run.status_changed", {
      runId: pr.runId,
      from: "verifying",
      to: "blocked",
      reason: "gate_error",
      detail: "secret_scan could not run: the verifier image is missing.",
      stage: { id: "verify", attempt: 1 },
      blocked: { gate: "secret_scan", retriesUsed: 1 },
      waiting: waitingOn(t, 3),
    });
  }

  // #925: verifying now. The slow gates finish live.
  {
    const pr: PrSpec = {
      runId: "r_demo925",
      workItemId: "w_demo925",
      number: 925,
      title: "Refactor retry helper",
      author: { kind: "bot", id: "claude-code", displayName: "Claude Code" },
      createdAt: now - 5 * MIN,
    };
    open(pr);
    const v1 = version(pr, 1, pr.createdAt + 4000);
    const fast = {
      required_checks: green.required_checks as Result,
      protected_paths: green.protected_paths as Result,
      diff_limits: { result: "pass", summary: "+64/−51 in 3 files", durationMs: 75 },
      secret_scan: green.secret_scan as Result,
    } satisfies Record<string, Result>;
    pass(pr, v1, 1, pr.createdAt + 5000, fast, null, {
      tests: {
        result: "pass",
        summary: "409 passed",
        durationMs: 47_000,
        extra: { metrics: { passed: 409, failed: 0 } },
      },
      fail_to_pass: {
        result: "pass",
        summary: "2 new tests fail on base and pass on head",
        durationMs: 59_000,
      },
      ai_review: {
        result: "pass",
        summary: "No findings",
        durationMs: 12_000,
        extra: { judge: { model: "openai/gpt-6.2", confidence: 0.9 } },
      },
    });
    const base = {
      runId: pr.runId,
      stage: { id: "verify", attempt: 1 },
      passId: `${pr.runId}.p1`,
      artifactHash: v1,
    };
    push(live, undefined, `run:${pr.runId}`, verifier, "gate.pass_completed", {
      ...base,
      outcome: "satisfied",
    });
    push(live, undefined, `run:${pr.runId}`, coordinator, "stage.completed", {
      runId: pr.runId,
      stage: { id: "verify", attempt: 1 },
      outcome: "succeeded",
    });
    push(live, undefined, `run:${pr.runId}`, coordinator, "run.status_changed", {
      runId: pr.runId,
      from: "verifying",
      to: "awaiting_approval",
      reason: "gates_satisfied",
      detail: "Every gate passed.",
      stage: { id: "verify", attempt: 1 },
      waiting: waitingOn(now, 7),
    });
  }

  seed.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  return { seed, live };
}

/** Gives facts full envelopes (ids, HLCs) as one node would, for the in-memory source. */
export function toEvents(facts: readonly CatalogFact[], node = "demo", start = 1): FactoryEvent[] {
  let hlc: string | undefined;
  return facts.map((fact, i) => {
    const at = fact.at ?? Date.now();
    hlc = tick(node, at, hlc);
    const seq = start + i;
    const event: EventEnvelope = {
      id: formatEventId(node, seq),
      node,
      seq,
      hlc,
      type: fact.type,
      typeVersion: fact.typeVersion,
      stream: fact.stream,
      actor: fact.actor,
      occurredAt: new Date(at).toISOString(),
      ...(fact.correlationId === undefined ? {} : { correlationId: fact.correlationId }),
      payload: fact.payload,
    };
    return event as FactoryEvent;
  });
}
