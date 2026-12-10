/**
 * Demo data for `factory up --demo`: verify-only runs (Milestone 1a) as catalog events. Nothing
 * here touches a forge or a model; repositories, PRs, people and commits are made up, and every
 * hash is derived from a label.
 *
 * It follows the real gate engine (packages/gates, `runGatePass`) and the verify-only lifecycle
 * in docs/phase-1/plan.md (Wave 2 decisions):
 *
 * - Gates run in tiers, static → execution → external → judge. A tier always finishes; the pass
 *   stops after the first tier with a mandatory gate that did not pass, and later tiers record no
 *   result. `simulatePass` enforces this, so no demo pass can break it.
 * - An error is retried once and recorded once, with `execution: 2`. Every result that is not a
 *   pass carries a fingerprint.
 * - Every `gate.pass_started` carries `plan` (kind, enforcement, tier per gate).
 * - Lifecycle: `queued` → `verifying` → `awaiting_approval` (satisfied; the approval is a person
 *   merging on GitHub) | `blocked` (`gate_failed`, `gate_error`) | `awaiting_input` (inconclusive
 *   mandatory gate). A new head SHA goes back to `verifying`. `change.resolved` ends the run:
 *   merged → `succeeded`, closed → `rejected`.
 *
 * Current runs (the ones the board and Inbox show as open):
 *
 * - #913 failed `fail_to_pass` on its first version, passed on the second: awaiting a merge.
 * - #917 touched a protected path: blocked, gate_failed.
 * - #921 the judge (soft mandatory here) was inconclusive: awaiting input (an Inbox ask).
 * - #925 is verifying now; `live` finishes it, so the UI shows updates arriving over SSE.
 * - #902 the secret scanner's verifier image was missing twice: blocked, gate_error.
 *
 * And four weeks of resolved history (`HISTORY`), so Insights has something to read: several
 * task kinds, merges untouched and after edits, closed PRs, two reverts, flaky tests, and the
 * same failure fingerprints coming back.
 */

import { createHash } from "node:crypto";
import {
  contextReader,
  contextService,
  normalizeContent,
  recordStream,
  revisionDigest,
} from "@agentrail/context";
import {
  type Actor,
  type ContextRecordContent,
  type ContextRecordKind,
  type EventEnvelope,
  type FactoryEvent,
  formatEventId,
  type Group,
  type Principal,
  type TeamBudgets,
  type TeamPolicy,
} from "@agentrail/contracts";
import { tick } from "@agentrail/core";
import type { DirectorySnapshot } from "@agentrail/directory";
import type { EventStore } from "@agentrail/store";
import { digestOf } from "@agentrail/workflow";
import type { BudgetSnapshot } from "./budget-windows.ts";
import type { ContextRoutesOptions } from "./context-routes.ts";
import type { CatalogFact, CoreSource } from "./core-source.ts";
import { demoAgent } from "./demo-agent.ts";
import { demoAgentRuns } from "./demo-agent-runs.ts";
import type { PolicyRoutesOptions } from "./policy-routes.ts";
import type { TeamOptions } from "./team.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const REPO = "acme/billing";
const VERIFY_LABEL = "factory:verify";

const sha = (label: string) => createHash("sha256").update(`demo:${label}`).digest("hex");
const hash = (label: string) => `sha256:${sha(label)}`;
const commit = (label: string) => sha(label).slice(0, 40);
const prUrl = (n: number) => `https://github.example/${REPO}/pull/${n}`;

const intake: Actor = { kind: "system", component: "intake" };
const coordinator: Actor = { kind: "system", component: "coordinator" };
const verifier: Actor = { kind: "system", component: "verifier" };
const poller: Actor = { kind: "system", component: "pr-poller" };

export type DemoTier = "static" | "execution" | "external" | "judge";
export const DEMO_TIERS: readonly DemoTier[] = ["static", "execution", "external", "judge"];

type Enforcement = "shadow" | "advisory" | "soft_mandatory" | "hard_mandatory";

export type DemoGate = {
  gate: string;
  kind: string;
  enforcement: Enforcement;
  tier: DemoTier;
};

/** The verify.pull-request workflow's gates, in the order the engine considers them. */
export const DEMO_GATES: readonly DemoGate[] = [
  {
    gate: "protected_paths",
    kind: "builtin.protected_paths",
    enforcement: "hard_mandatory",
    tier: "static",
  },
  {
    gate: "diff_limits",
    kind: "builtin.diff_limits",
    enforcement: "soft_mandatory",
    tier: "static",
  },
  {
    gate: "secret_scan",
    kind: "builtin.secret_scan",
    enforcement: "hard_mandatory",
    tier: "execution",
  },
  { gate: "tests", kind: "command", enforcement: "hard_mandatory", tier: "execution" },
  {
    gate: "fail_to_pass",
    kind: "builtin.fail_to_pass",
    enforcement: "hard_mandatory",
    tier: "execution",
  },
  {
    gate: "required_checks",
    kind: "external_check",
    enforcement: "hard_mandatory",
    tier: "external",
  },
  { gate: "ai_review", kind: "llm_judge", enforcement: "advisory", tier: "judge" },
];

type Result = {
  result: "pass" | "fail" | "inconclusive" | "error";
  summary: string;
  durationMs: number;
  /** Required for anything but a pass (the engine always records one). */
  fingerprint?: string;
  /** Judge spend, reported on the stage's usage. */
  costUsd?: number;
  extra?: Record<string, unknown>;
};

type Outcome = "satisfied" | "failed" | "error" | "inconclusive";

const MANDATORY = new Set<Enforcement>(["soft_mandatory", "hard_mandatory"]);
const OUTCOME_OF = { fail: "failed", error: "error", inconclusive: "inconclusive" } as const;

export type SimulatedPass = {
  /** Gates that ran, in the order their results arrive (by tier, then by duration). */
  ran: { gate: DemoGate; result: Result; endsAtMs: number }[];
  /** Gates the engine did not run because the pass stopped. */
  notRun: DemoGate[];
  outcome: Outcome;
  stoppedAt?: string;
  durationMs: number;
};

/**
 * What the engine does with these results: tiers in order, every gate of a started tier runs,
 * the pass stops after the first tier with a mandatory gate that did not pass. Results given for
 * gates in later tiers are dropped, exactly as those gates would never run. `pending` gates (the
 * live run's slow ones) have no result yet, and the pass has no outcome while any is pending.
 */
export function simulatePass(
  gates: readonly DemoGate[],
  results: Readonly<Record<string, Result>>,
): SimulatedPass {
  const ran: SimulatedPass["ran"] = [];
  const notRun: DemoGate[] = [];
  let stoppedAt: string | undefined;
  let outcome: Outcome = "satisfied";
  let clock = 0;
  for (const tier of DEMO_TIERS) {
    const members = gates.filter((g) => g.tier === tier);
    if (members.length === 0) continue;
    if (stoppedAt !== undefined) {
      notRun.push(...members);
      continue;
    }
    const done = members.flatMap((gate) => {
      const result = results[gate.gate];
      if (!result) throw new Error(`demo: ${gate.gate} has no result in a tier that ran`);
      return [{ gate, result, endsAtMs: clock + result.durationMs }];
    });
    done.sort((a, b) => a.endsAtMs - b.endsAtMs);
    ran.push(...done);
    clock = Math.max(...done.map((d) => d.endsAtMs));
    const blocking = done.filter(
      (d) => MANDATORY.has(d.gate.enforcement) && d.result.result !== "pass",
    );
    for (const result of ["fail", "error", "inconclusive"] as const) {
      const first = members.find((m) =>
        blocking.some((b) => b.gate === m && b.result.result === result),
      );
      if (first) {
        stoppedAt = first.gate;
        outcome = OUTCOME_OF[result];
        break;
      }
    }
  }
  return {
    ran,
    notRun,
    outcome,
    ...(stoppedAt === undefined ? {} : { stoppedAt }),
    durationMs: clock,
  };
}

/* ------------------------------------------------------------------ results */

const fp = (gate: string, what: string) => `${gate}:${what}`;

const GREEN: Record<string, Result> = {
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
  required_checks: { result: "pass", summary: "4 of 4 required checks passed", durationMs: 900 },
  ai_review: {
    result: "pass",
    summary: "No findings",
    durationMs: 12_000,
    costUsd: 0.06,
    extra: { judge: { model: "openai/gpt-6.2", confidence: 0.9 } },
  },
};

const JUDGE_FINDING: Result = {
  result: "fail",
  summary: "1 finding: the null check hides a missing invoice",
  durationMs: 14_000,
  costUsd: 0.08,
  fingerprint: fp("ai_review", "hides_missing_invoice"),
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
};

/** Failures that come back across PRs, so Insights has repeated fingerprints to show. */
const FAILURES = {
  rateLimitTest: {
    tests: {
      result: "fail",
      summary: "1 failed, 411 passed: resets the window after 60 s",
      durationMs: 51_000,
      fingerprint: fp("tests", "billing/ratelimit.test.ts:resets_window"),
      extra: {
        metrics: { passed: 411, failed: 1 },
        findings: [
          {
            severity: "high",
            message: "Expected 0 requests in the new window, got 3",
            path: "billing/ratelimit.test.ts",
            line: 88,
            test: "billing/ratelimit.test.ts › resets the window after 60 s",
          },
        ],
      },
    },
  },
  passesOnBase: {
    fail_to_pass: {
      result: "fail",
      summary: "The new test already passes on base",
      durationMs: 58_000,
      fingerprint: fp("fail_to_pass", "passes_on_base"),
      extra: {
        findings: [
          {
            severity: "high",
            message: "The new test passes on main, so it does not prove the fix",
            test: "test_export_null_invoice",
          },
        ],
      },
    },
  },
  protectedWorkflow: {
    protected_paths: {
      result: "fail",
      summary: "Touches .github/workflows/ci.yml",
      durationMs: 110,
      fingerprint: fp("protected_paths", ".github/workflows/ci.yml"),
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
  tooLarge: {
    diff_limits: {
      result: "fail",
      summary: "+688/−121 in 23 files, over the 400-line limit",
      durationMs: 95,
      fingerprint: fp("diff_limits", "over_400_lines"),
    },
  },
  lintCheck: {
    required_checks: {
      result: "fail",
      summary: "lint failed (1 of 4 required checks)",
      durationMs: 1100,
      fingerprint: fp("required_checks", "lint"),
    },
  },
  imageMissing: {
    secret_scan: {
      result: "error",
      summary: "Verifier image sf-verifier:local was not found",
      durationMs: 1500,
      fingerprint: fp("secret_scan", "verifier_image_missing"),
    },
  },
} satisfies Record<string, Record<string, Result>>;

const FLAKY: Record<string, Result> = {
  tests: {
    result: "pass",
    summary: "412 passed · 1 flaky",
    durationMs: 63_000,
    extra: {
      flaky: true,
      metrics: { passed: 412, failed: 0 },
      findings: [
        {
          severity: "low",
          message: "Failed once, passed on the automatic rerun",
          test: "e2e/checkout.spec.ts › applies a coupon at checkout",
        },
      ],
    },
  },
};

/* ------------------------------------------------------------------ people */

const PEOPLE = {
  claude: { kind: "bot", id: "claude-code", displayName: "Claude Code" },
  codex: { kind: "bot", id: "codex", displayName: "Codex" },
  renovate: { kind: "bot", id: "renovate", displayName: "Renovate" },
  dana: { kind: "user", id: "dana", displayName: "Dana" },
  jun: { kind: "user", id: "jun", displayName: "Jun Kato" },
} satisfies Record<string, Principal>;

/* ------------------------------------------------------------------ the builder */

interface PrSpec {
  runId: string;
  workItemId: string;
  number: number;
  title: string;
  author: Principal;
  labels: string[];
  createdAt: number;
}

export interface DemoData {
  /** Events to seed, in log order, with their intended wall-clock times. */
  seed: CatalogFact[];
  /** Events to append live a few seconds apart. */
  live: Omit<CatalogFact, "at">[];
  blobs: ReturnType<typeof demoAgent>["blobs"];
}

export type DemoTeam = {
  team: TeamOptions;
  context: ContextRoutesOptions;
  wave4: PolicyRoutesOptions;
};

const BILLING_GROUP: Group = {
  id: "billing",
  displayName: "Billing",
  members: ["maya.chen"],
  repos: [REPO],
  budgets: { daily: { maxCostUsd: 60 }, monthly: { maxCostUsd: 900 } },
};

const DEMO_TEAM_BUDGETS: TeamBudgets = {
  daily: { max_cost_usd: 120 },
  monthly: { max_cost_usd: 1_800 },
};

const DEMO_TEAM_POLICY: TeamPolicy = {
  apiVersion: "factory/v1beta1",
  kind: "TeamPolicy",
  description: "Keep billing changes reviewed and model spend predictable.",
  spec: {
    floors: {
      approvals: { min_count: 1, exclude: ["agent", "requester"] },
      never_auto: { tiers: ["high"], paths: ["src/payments/**"] },
    },
    budgets: DEMO_TEAM_BUDGETS,
  },
};

/** The sample team's configuration and context. The CLI supplies its throwaway demo store. */
export async function demoTeam(
  now: number,
  owner: Principal,
  store: EventStore,
  source: Pick<CoreSource, "append">,
): Promise<DemoTeam> {
  const maintainer = { kind: "user", id: "maya.chen", displayName: "Maya Chen" } as const;
  const directory: DirectorySnapshot = {
    owner: owner.id,
    users: [
      {
        id: owner.id,
        displayName: owner.displayName ?? owner.id,
        roles: ["viewer"],
        identities: [],
        status: "active",
      },
      {
        id: maintainer.id,
        displayName: maintainer.displayName,
        roles: ["maintainer"],
        identities: [],
        status: "active",
      },
    ],
    groups: [BILLING_GROUP],
    bindings: [],
  };
  const facts: (CatalogFact & { key: string })[] = [];
  function add(
    recordId: string,
    kind: ContextRecordKind,
    content: ContextRecordContent,
    at: number,
    previousDigest?: string,
  ) {
    const revision = previousDigest ? 2 : 1;
    const digest = revisionDigest(recordId, kind, content);
    facts.push({
      type: previousDigest ? "context.record_revised" : "context.record_created",
      typeVersion: 1,
      stream: recordStream(recordId),
      actor: { kind: "user", id: maintainer.id },
      at,
      key: `demo:context:${recordId}:${revision}`,
      payload: {
        recordId,
        kind,
        content: normalizeContent(content),
        revision,
        digest,
        ...(previousDigest && { previousDigest }),
      },
    });
    return digest;
  }
  const coding: ContextRecordContent = {
    scope: { level: "team" },
    title: "Team coding conventions",
    body: "Use strict TypeScript and keep changes testable through their public entry points.",
    tags: ["typescript", "testing"],
  };
  const previous = add("ctx_coding", "convention", coding, now - 7 * DAY);
  add(
    "ctx_ledger",
    "decision",
    {
      scope: { level: "repository", repository: REPO },
      title: "Store money in integer minor units",
      body: "Persist amounts in integer minor units together with their currency. Convert to display amounts at the edge.",
      tags: ["billing", "currency"],
    },
    now - 5 * DAY,
  );
  add(
    "ctx_payment_security",
    "note",
    {
      scope: { level: "paths", repository: REPO, paths: ["src/payments/**"] },
      title: "Payment webhook safety",
      body: "Verify the signature on the raw body before parsing a webhook. Deduplicate delivery IDs before posting to the ledger.",
      tags: ["security", "payments"],
      relations: [{ type: "depends_on", target: "ctx_ledger" }],
    },
    now - 2 * DAY,
  );
  add(
    "ctx_coding",
    "convention",
    {
      ...coding,
      body: `${coding.body} Add a regression test for each change to payment behavior.`,
    },
    now - DAY,
    previous,
  );
  await source.append(facts);

  const budgets: BudgetSnapshot = {
    team: DEMO_TEAM_BUDGETS,
    groups: directory.groups,
    repositories: [
      {
        repo: REPO,
        budgets: {
          daily: { max_cost_usd: 45 },
          workflows: { "dev.issue-to-pr": { daily: { max_cost_usd: 30 } } },
        },
      },
    ],
    book: {
      spend: ({ start, end }) =>
        now >= start && now < end
          ? [
              {
                id: "demo-spend",
                runId: "r_demoagent",
                workflow: "dev.issue-to-pr",
                repo: REPO,
                groups: [BILLING_GROUP.id],
                usd: 18.5,
                at: now,
              },
            ]
          : [],
      reservations: () => [
        {
          runId: "r_demomine",
          workflow: "dev.issue-to-pr",
          repo: REPO,
          groups: [BILLING_GROUP.id],
          usd: 6,
          spentUsd: 0,
          at: now,
        },
      ],
    },
  };
  return {
    team: { node: "demo", directory: () => directory },
    context: {
      service: contextService({
        reader: contextReader(store),
        handle: async () => ({ ok: false, error: "not-authority" }),
      }),
    },
    wave4: {
      now: () => now,
      budgets: async () => budgets,
      policy: {
        read: async () => ({
          version: 1,
          digest: digestOf(DEMO_TEAM_POLICY),
          policy: DEMO_TEAM_POLICY,
          setAt: new Date(now - 7 * DAY).toISOString(),
          setBy: maintainer,
        }),
        set: async () => ({ ok: false, error: "not-authority" }),
      },
    },
  };
}

type Version = {
  /** Overrides of the all-green results for this version's pass. */
  results?: Record<string, Result>;
  /** Minutes between the previous step and this push. */
  afterMin?: number;
};

type HistorySpec = {
  number: number;
  title: string;
  author: keyof typeof PEOPLE;
  labels: string[];
  daysAgo: number;
  versions: Version[];
  end: { resolution: "merged" | "closed"; afterMin: number; by: keyof typeof PEOPLE };
  /** Days after the merge that a revert was found. */
  revertAfterDays?: number;
};

/**
 * Four weeks of verify-only PRs, all resolved on GitHub. Kinds come from labels (see
 * `@agentrail/ledger`'s `KNOWN_LABELS`): bug → bugfix, dependencies → deps, documentation → docs,
 * enhancement → feature, refactor → refactor.
 */
const HISTORY: HistorySpec[] = [
  {
    number: 861,
    title: "Fix rounding in tax totals",
    author: "claude",
    labels: ["bug"],
    daysAgo: 27.6,
    versions: [{}],
    end: { resolution: "merged", afterMin: 95, by: "dana" },
  },
  {
    number: 862,
    title: "Bump vitest to 4.1",
    author: "renovate",
    labels: ["dependencies"],
    daysAgo: 27.2,
    versions: [{}],
    end: { resolution: "merged", afterMin: 30, by: "jun" },
  },
  {
    number: 864,
    title: "Docs: invoice webhook retries",
    author: "dana",
    labels: ["documentation"],
    daysAgo: 26.4,
    versions: [{ results: { ai_review: JUDGE_FINDING } }],
    end: { resolution: "merged", afterMin: 20, by: "jun" },
  },
  {
    number: 866,
    title: "Fix off-by-one in rate limiter window",
    author: "codex",
    labels: ["bug"],
    daysAgo: 25.3,
    versions: [{ results: FAILURES.rateLimitTest }, { afterMin: 55 }],
    end: { resolution: "merged", afterMin: 180, by: "dana" },
  },
  {
    number: 868,
    title: "Add invoice PDF download",
    author: "claude",
    labels: ["enhancement"],
    daysAgo: 24.5,
    versions: [{ results: { ai_review: JUDGE_FINDING } }, { afterMin: 140 }],
    end: { resolution: "merged", afterMin: 300, by: "dana" },
  },
  {
    number: 870,
    title: "Update actions/checkout to v5",
    author: "renovate",
    labels: ["dependencies"],
    daysAgo: 23.4,
    versions: [{ results: FAILURES.protectedWorkflow }],
    end: { resolution: "closed", afterMin: 120, by: "jun" },
  },
  {
    number: 871,
    title: "Extract currency formatting helper",
    author: "codex",
    labels: ["refactor"],
    daysAgo: 22.3,
    versions: [{ results: FLAKY }],
    end: { resolution: "merged", afterMin: 70, by: "dana" },
  },
  {
    number: 873,
    title: "Fix duplicate dunning emails",
    author: "claude",
    labels: ["bug"],
    daysAgo: 21.5,
    versions: [{}],
    end: { resolution: "merged", afterMin: 50, by: "jun" },
    revertAfterDays: 2,
  },
  {
    number: 875,
    title: "Docs: local setup on Windows",
    author: "jun",
    labels: ["documentation"],
    daysAgo: 20.2,
    versions: [{}],
    end: { resolution: "merged", afterMin: 15, by: "dana" },
  },
  {
    number: 877,
    title: "Multi-currency price books",
    author: "codex",
    labels: ["enhancement"],
    daysAgo: 19.4,
    versions: [{ results: FAILURES.tooLarge }],
    end: { resolution: "closed", afterMin: 1440, by: "dana" },
  },
  {
    number: 879,
    title: "Bump stripe-node to 19.2",
    author: "renovate",
    labels: ["dependencies"],
    daysAgo: 18.3,
    versions: [{}],
    end: { resolution: "merged", afterMin: 40, by: "jun" },
  },
  {
    number: 880,
    title: "Fix credit note sign on refunds",
    author: "claude",
    labels: ["bug"],
    daysAgo: 17.5,
    versions: [{ results: FAILURES.passesOnBase }, { afterMin: 35 }],
    end: { resolution: "merged", afterMin: 120, by: "dana" },
  },
  {
    number: 882,
    title: "Split billing service into modules",
    author: "claude",
    labels: ["refactor"],
    daysAgo: 16.4,
    versions: [
      { results: FAILURES.rateLimitTest },
      { results: FAILURES.rateLimitTest, afterMin: 45 },
      { afterMin: 70 },
    ],
    end: { resolution: "merged", afterMin: 360, by: "jun" },
  },
  {
    number: 884,
    title: "Fix proration for mid-cycle upgrades",
    author: "codex",
    labels: ["bug"],
    daysAgo: 15.3,
    versions: [{ results: FLAKY }],
    end: { resolution: "merged", afterMin: 35, by: "dana" },
  },
  {
    number: 886,
    title: "Usage-based billing meters",
    author: "claude",
    labels: ["enhancement"],
    daysAgo: 14.5,
    versions: [{}, { afterMin: 600 }],
    end: { resolution: "merged", afterMin: 1440, by: "dana" },
  },
  {
    number: 888,
    title: "Bump eslint-plugin-import",
    author: "renovate",
    labels: ["dependencies"],
    daysAgo: 13.2,
    versions: [{ results: FAILURES.lintCheck }],
    end: { resolution: "closed", afterMin: 180, by: "jun" },
  },
  {
    number: 889,
    title: "Docs: refund API examples",
    author: "dana",
    labels: ["documentation"],
    daysAgo: 12.4,
    versions: [{}],
    end: { resolution: "merged", afterMin: 10, by: "jun" },
  },
  {
    number: 891,
    title: "Fix timezone in invoice due dates",
    author: "codex",
    labels: ["bug"],
    daysAgo: 11.3,
    versions: [{ results: FAILURES.imageMissing }, { afterMin: 25 }],
    end: { resolution: "merged", afterMin: 90, by: "dana" },
  },
  {
    number: 893,
    title: "Customer portal theming",
    author: "codex",
    labels: ["enhancement"],
    daysAgo: 10.5,
    versions: [{ results: { ai_review: JUDGE_FINDING } }],
    end: { resolution: "closed", afterMin: 2880, by: "dana" },
  },
  {
    number: 895,
    title: "Fix retry storm on webhook failures",
    author: "claude",
    labels: ["bug"],
    daysAgo: 9.4,
    versions: [{ results: FAILURES.rateLimitTest }],
    end: { resolution: "closed", afterMin: 240, by: "jun" },
  },
  {
    number: 896,
    title: "Bump zod to 4.3",
    author: "renovate",
    labels: ["dependencies"],
    daysAgo: 8.3,
    versions: [{}],
    end: { resolution: "merged", afterMin: 25, by: "jun" },
  },
  {
    number: 898,
    title: "Replace hand-rolled LRU with lru-cache",
    author: "codex",
    labels: ["refactor"],
    daysAgo: 7.4,
    versions: [{ results: FLAKY }],
    end: { resolution: "merged", afterMin: 120, by: "dana" },
  },
  {
    number: 899,
    title: "Fix coupon stacking order",
    author: "claude",
    labels: ["bug"],
    daysAgo: 6.5,
    versions: [{}],
    end: { resolution: "merged", afterMin: 45, by: "dana" },
    revertAfterDays: 1.5,
  },
  {
    number: 900,
    title: "Annual plan discounts",
    author: "claude",
    labels: ["enhancement"],
    daysAgo: 5.4,
    versions: [{ results: FAILURES.passesOnBase }, { afterMin: 40 }, { afterMin: 90 }],
    end: { resolution: "merged", afterMin: 240, by: "jun" },
  },
  {
    number: 903,
    title: "Docs: glossary of billing terms",
    author: "jun",
    labels: ["documentation"],
    daysAgo: 4.3,
    versions: [{}],
    end: { resolution: "merged", afterMin: 12, by: "dana" },
  },
  {
    number: 905,
    title: "Bump hono to 4.13",
    author: "renovate",
    labels: ["dependencies"],
    daysAgo: 3.4,
    versions: [{}],
    end: { resolution: "merged", afterMin: 20, by: "jun" },
  },
  {
    number: 907,
    title: "Fix negative balance after partial refund",
    author: "codex",
    labels: ["bug"],
    daysAgo: 2.3,
    versions: [{ results: FLAKY }],
    end: { resolution: "merged", afterMin: 80, by: "dana" },
  },
  {
    number: 909,
    title: "Inline the ledger writer",
    author: "claude",
    labels: ["refactor"],
    daysAgo: 1.4,
    versions: [{ results: FAILURES.rateLimitTest }],
    end: { resolution: "closed", afterMin: 240, by: "jun" },
  },
];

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

  const waitingOn = (at: number, days: number) => ({
    owner,
    deadline: new Date(at + days * DAY).toISOString(),
  });

  /** Per run: the current stage attempt and status, so every transition names its `from`. */
  const state = new Map<string, { attempt: number; status: string; version: number }>();
  const stageOf = (pr: PrSpec) => ({ id: "verify", attempt: state.get(pr.runId)?.attempt ?? 1 });

  function status(
    pr: PrSpec,
    at: number,
    to: string,
    reason: string,
    detail: string,
    more: Record<string, unknown> = {},
    list: CatalogFact[] | Omit<CatalogFact, "at">[] = seed,
  ) {
    const s = state.get(pr.runId);
    if (!s) throw new Error(`demo: ${pr.runId} has no state`);
    push(
      list,
      list === seed ? at : undefined,
      `run:${pr.runId}`,
      coordinator,
      "run.status_changed",
      {
        runId: pr.runId,
        from: s.status,
        to,
        reason,
        detail,
        stage: stageOf(pr),
        ...more,
      },
    );
    s.status = to;
  }

  function open(pr: PrSpec) {
    const t = pr.createdAt;
    push(seed, t, `work_item:${pr.workItemId}`, intake, "work_item.created", {
      workItem: {
        id: pr.workItemId,
        title: pr.title,
        source: {
          type: "github.pull_request_labeled",
          externalId: `#${pr.number}`,
          url: prUrl(pr.number),
        },
        requester: pr.author,
        domain: "software",
        riskTier: "low",
        repo: REPO,
        labels: [VERIFY_LABEL, ...pr.labels],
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
    state.set(pr.runId, { attempt: 1, status: "queued", version: 0 });
    status(pr, t + 2000, "verifying", "verify_only", `Verifying PR #${pr.number}.`);
  }

  /** Records the next head SHA as a new artifact version and starts the stage on it. */
  function version(pr: PrSpec, at: number): string {
    const s = state.get(pr.runId);
    if (!s) throw new Error(`demo: ${pr.runId} has no state`);
    s.version += 1;
    const v = s.version;
    if (v > 1) {
      s.attempt += 1;
      status(pr, at - 1000, "verifying", "new_artifact_version", "The PR has a new head commit.");
    }
    push(seed, at - 500, `run:${pr.runId}`, coordinator, "stage.started", {
      runId: pr.runId,
      stage: stageOf(pr),
      kind: "gate",
      pool: "local",
      isolation: "container",
    });
    const artifact = hash(`${pr.runId}:v${v}`);
    push(seed, at, `run:${pr.runId}`, coordinator, "artifact.recorded", {
      manifest: {
        hash: artifact,
        name: "change",
        type: "git/pull_request",
        schemaVersion: 1,
        producedBy: { runId: pr.runId, stage: stageOf(pr) },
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
          pullRequest: { number: pr.number, url: prUrl(pr.number) },
        },
        createdAt: new Date(at).toISOString(),
      },
    });
    return artifact;
  }

  /**
   * One gate pass over the current version. `liveGates` have no result in the seed: their
   * results, and the pass's end, arrive live. Returns when the pass ended and what it decided.
   */
  function pass(
    pr: PrSpec,
    artifact: string,
    at: number,
    results: Record<string, Result>,
    options: { gates?: readonly DemoGate[]; liveGates?: readonly string[] } = {},
  ) {
    const gates = options.gates ?? DEMO_GATES;
    const liveGates = new Set(options.liveGates ?? []);
    const s = state.get(pr.runId);
    if (!s) throw new Error(`demo: ${pr.runId} has no state`);
    const passId = `${pr.runId}.p${s.version}`;
    const stage = stageOf(pr);
    const base = { runId: pr.runId, stage, passId, artifactHash: artifact };
    push(seed, at, `run:${pr.runId}`, verifier, "gate.pass_started", {
      ...base,
      trigger: s.version === 1 ? "verify_only" : "new_artifact_version",
      baseSha: commit("main"),
      gates: gates.map((g) => g.gate),
      plan: gates.map(({ gate, kind, enforcement, tier }) => ({ gate, kind, enforcement, tier })),
    });
    const sim = simulatePass(gates, results);
    let costUsd = 0;
    for (const { gate, result, endsAtMs } of sim.ran) {
      if (result.result !== "pass" && result.fingerprint === undefined)
        throw new Error(`demo: ${gate.gate} did not pass but has no fingerprint`);
      costUsd += result.costUsd ?? 0;
      const isLive = liveGates.has(gate.gate);
      push(
        isLive ? live : seed,
        isLive ? undefined : at + endsAtMs,
        `run:${pr.runId}`,
        verifier,
        "gate.result_recorded",
        {
          ...base,
          gate: gate.gate,
          kind: gate.kind,
          enforcement: gate.enforcement,
          result: result.result,
          baseSha: commit("main"),
          definitionDigest: hash(`gate:${gate.gate}`),
          cached: false,
          execution: result.result === "error" ? 2 : 1,
          durationMs: result.durationMs,
          summary: result.summary,
          evidence: [
            { hash: hash(`${passId}:${gate.gate}:log`), kind: "log", label: `${gate.gate} log` },
          ],
          ...(result.fingerprint === undefined ? {} : { fingerprint: result.fingerprint }),
          ...result.extra,
        },
      );
    }
    const end = at + sim.durationMs + 500;
    const completed = {
      ...base,
      outcome: sim.outcome,
      ...(sim.stoppedAt === undefined ? {} : { stoppedAt: sim.stoppedAt }),
    };
    const usage = costUsd > 0 ? { usage: { costUsd: Math.round(costUsd * 1e6) / 1e6 } } : {};
    const tail = liveGates.size > 0 ? live : seed;
    const when = liveGates.size > 0 ? undefined : end;
    push(tail, when, `run:${pr.runId}`, verifier, "gate.pass_completed", completed);
    if (sim.outcome === "satisfied") {
      push(
        tail,
        when === undefined ? undefined : when + 50,
        `run:${pr.runId}`,
        coordinator,
        "stage.completed",
        {
          runId: pr.runId,
          stage,
          outcome: "succeeded",
          ...usage,
        },
      );
    } else if (sim.outcome !== "inconclusive") {
      push(
        tail,
        when === undefined ? undefined : when + 50,
        `run:${pr.runId}`,
        coordinator,
        "stage.completed",
        {
          runId: pr.runId,
          stage,
          outcome: "failed",
          error: {
            code: sim.outcome === "error" ? "gate_error" : "gate_failed",
            message: `${sim.stoppedAt} did not pass`,
          },
          ...usage,
        },
      );
    }
    return { end: end + 100, sim, tail };
  }

  /** The status a finished pass leads to, as the verify-only lifecycle has it. */
  function afterPass(
    pr: PrSpec,
    at: number,
    sim: SimulatedPass,
    detail?: string,
    list: CatalogFact[] | Omit<CatalogFact, "at">[] = seed,
  ) {
    const gate = sim.stoppedAt ?? "";
    switch (sim.outcome) {
      case "satisfied": {
        const advisory = sim.ran.filter(
          (r) => !MANDATORY.has(r.gate.enforcement) && r.result.result !== "pass",
        ).length;
        status(
          pr,
          at,
          "awaiting_approval",
          "gates_satisfied",
          detail ??
            `Every mandatory gate passed${advisory > 0 ? `; ${advisory} advisory finding${advisory === 1 ? "" : "s"}` : ""}. Waiting for someone to merge it on GitHub.`,
          { waiting: waitingOn(at, 7) },
          list,
        );
        return;
      }
      case "failed":
      case "error":
        status(
          pr,
          at,
          "blocked",
          sim.outcome === "error" ? "gate_error" : "gate_failed",
          detail ?? `${gate} did not pass.`,
          {
            blocked: { gate, retriesUsed: sim.outcome === "error" ? 1 : 0 },
            waiting: waitingOn(at, 3),
          },
          list,
        );
        return;
      case "inconclusive":
        status(
          pr,
          at,
          "awaiting_input",
          "gate_inconclusive",
          detail ?? `${gate} could not decide; a person must.`,
          { waiting: waitingOn(at, 2) },
          list,
        );
        return;
    }
  }

  /** The PR was merged or closed on GitHub: `change.resolved`, then the run ends. */
  function resolve(pr: PrSpec, at: number, resolution: "merged" | "closed", by: Principal) {
    const s = state.get(pr.runId);
    if (!s) throw new Error(`demo: ${pr.runId} has no state`);
    const head = `${pr.runId}:v${s.version}`;
    push(seed, at, `run:${pr.runId}`, poller, "change.resolved", {
      runId: pr.runId,
      resolution,
      headSha: commit(head),
      artifactHash: hash(head),
      ...(resolution === "merged" ? { mergeSha: commit(`${pr.runId}:merge`) } : {}),
      by,
      url: prUrl(pr.number),
      observedVia: "poll",
    });
    const name = by.displayName ?? by.id;
    status(
      pr,
      at + 200,
      resolution === "merged" ? "succeeded" : "rejected",
      resolution === "merged" ? "change_merged" : "change_closed",
      resolution === "merged"
        ? `Merged on GitHub by ${name}.`
        : `Closed on GitHub by ${name} without merging.`,
    );
  }

  const prOf = (spec: {
    number: number;
    title: string;
    author: Principal;
    labels: string[];
    createdAt: number;
  }): PrSpec => ({
    runId: `r_demo${spec.number}`,
    workItemId: `w_demo${spec.number}`,
    ...spec,
  });

  /* ---------------------------------------------------------------- history */

  for (const h of HISTORY) {
    const pr = prOf({
      number: h.number,
      title: h.title,
      author: PEOPLE[h.author],
      labels: h.labels,
      createdAt: now - h.daysAgo * DAY,
    });
    open(pr);
    let t = pr.createdAt + 4000;
    for (const v of h.versions) {
      t += (v.afterMin ?? 0) * MIN;
      const artifact = version(pr, t);
      const done = pass(pr, artifact, t + 1000, { ...GREEN, ...v.results });
      afterPass(pr, done.end, done.sim);
      t = done.end;
    }
    const resolvedAt = t + h.end.afterMin * MIN;
    resolve(pr, resolvedAt, h.end.resolution, PEOPLE[h.end.by]);
    if (h.revertAfterDays !== undefined) {
      push(
        seed,
        resolvedAt + h.revertAfterDays * DAY,
        `run:${pr.runId}`,
        poller,
        "change.reverted",
        {
          runId: pr.runId,
          revertSha: commit(`${pr.runId}:revert`),
          by: PEOPLE.dana,
          url: prUrl(h.number + 1000),
          detectedBy: "observer",
          reason: "regression",
        },
      );
    }
  }

  /* ---------------------------------------------------------------- current runs */

  // #913: two versions; the first fails fail_to_pass, the second passes and waits for a merge.
  {
    const pr = prOf({
      number: 913,
      title: "Fix null check in invoice export",
      author: PEOPLE.claude,
      labels: ["bug"],
      createdAt: now - 3 * HOUR,
    });
    open(pr);
    let t = pr.createdAt + 4000;
    const v1 = version(pr, t);
    // The pass stops after the execution tier, so required_checks and the judge never run.
    let done = pass(pr, v1, t + 1000, { ...GREEN, ...FAILURES.passesOnBase });
    afterPass(pr, done.end, done.sim, "fail_to_pass: the new test already passes on base.");
    t = done.end + 40 * MIN;
    const v2 = version(pr, t);
    done = pass(pr, v2, t + 1000, { ...GREEN, ai_review: JUDGE_FINDING });
    afterPass(pr, done.end, done.sim);
  }

  // #917: protected path; the static tier stops the pass.
  {
    const pr = prOf({
      number: 917,
      title: "Bump eslint to 9.x",
      author: PEOPLE.renovate,
      labels: ["dependencies"],
      createdAt: now - 2 * HOUR,
    });
    open(pr);
    const v1 = version(pr, pr.createdAt + 4000);
    const done = pass(pr, v1, pr.createdAt + 5000, { ...GREEN, ...FAILURES.protectedWorkflow });
    afterPass(pr, done.end, done.sim, "protected_paths: the PR changes .github/workflows/ci.yml.");
  }

  // #921: the judge is soft_mandatory in this workflow and could not decide.
  {
    const pr = prOf({
      number: 921,
      title: "Add CSV export for invoices",
      author: PEOPLE.codex,
      labels: ["enhancement"],
      createdAt: now - 90 * MIN,
    });
    open(pr);
    const v1 = version(pr, pr.createdAt + 4000);
    const gates = DEMO_GATES.map((g) =>
      g.gate === "ai_review" ? { ...g, enforcement: "soft_mandatory" as const } : g,
    );
    const done = pass(
      pr,
      v1,
      pr.createdAt + 5000,
      {
        ...GREEN,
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
          costUsd: 0.09,
          fingerprint: fp("ai_review", "low_confidence"),
          extra: { judge: { model: "openai/gpt-6.2", confidence: 0.41 } },
        },
      },
      { gates },
    );
    afterPass(pr, done.end, done.sim, "ai_review could not decide; a person must.");
  }

  // #902: the verifier image for secret_scan is missing; the retry failed too.
  {
    const pr = prOf({
      number: 902,
      title: "Docs: clarify factory.yaml defaults",
      author: PEOPLE.dana,
      labels: ["documentation"],
      createdAt: now - 40 * MIN,
    });
    open(pr);
    const v1 = version(pr, pr.createdAt + 4000);
    const done = pass(pr, v1, pr.createdAt + 5000, {
      ...GREEN,
      diff_limits: { result: "pass", summary: "+12/−3 in 1 file", durationMs: 70 },
      ...FAILURES.imageMissing,
    });
    afterPass(pr, done.end, done.sim, "secret_scan could not run: the verifier image is missing.");
  }

  // #925: verifying now. The slow gates finish live.
  {
    const pr = prOf({
      number: 925,
      title: "Refactor retry helper",
      author: PEOPLE.claude,
      labels: ["refactor"],
      createdAt: now - 5 * MIN,
    });
    open(pr);
    const v1 = version(pr, pr.createdAt + 4000);
    const done = pass(
      pr,
      v1,
      pr.createdAt + 5000,
      {
        ...GREEN,
        diff_limits: { result: "pass", summary: "+64/−51 in 3 files", durationMs: 75 },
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
      },
      { liveGates: ["tests", "fail_to_pass", "required_checks", "ai_review"] },
    );
    afterPass(
      pr,
      0,
      done.sim,
      "Every gate passed. Waiting for someone to merge it on GitHub.",
      live,
    );
  }

  const agent = demoAgent(now, owner, { coreCompatible: true });
  seed.push(...agent.seed);
  live.push(...agent.live);
  const more = demoAgentRuns(now, owner, { coreCompatible: true });
  seed.push(...more.seed);
  seed.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  const blobs: DemoData["blobs"] = {
    get: async (hash) => more.blobs.get(hash) ?? (await agent.blobs.get(hash)),
  };
  return { seed, live, blobs };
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
