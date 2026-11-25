/**
 * `createPullRequestVerifier(deps)`: the one implementation of `VerifyPullRequest`
 * (src/contract.ts). README.md walks through it step by step.
 */
import type { Actor, EvidenceCard, Principal, RunStatus, WorkItem } from "@agentrail/contracts";
import {
  type Change,
  createMemoryGateCache,
  type DedupeLookup,
  type EvidenceSink,
  type GateCache,
  type GateEventDraft,
  type GatePassSummary,
  type ResolvedGate,
  runGatePass,
} from "@agentrail/gates";
import {
  finishCheckRun,
  type GitHubClient,
  gitPointer,
  readPullRequest,
  startCheckRun,
} from "@agentrail/github";
import { buildEvidenceCard } from "./card.ts";
import type { ConfigLoader } from "./config.ts";
import type { VerifyOutcome, VerifyPullRequest, VerifyResult } from "./contract.ts";
import {
  buildEvaluators,
  buildVerifier,
  type JudgeAccess,
  type VerifierSettings,
} from "./evaluators.ts";
import { memoryEvidenceSink } from "./evidence.ts";
import { verifyRunIdFor, workItemIdFor } from "./ids.ts";
import { matchPullRequest, PULL_REQUEST_SOURCE } from "./intake.ts";
import type { VerifyFact, VerifyLog } from "./log.ts";
import { resolveVerifyPlan, type VerifyPlan } from "./resolve.ts";
import { FINAL, runStateOf } from "./state.ts";

export type PullRequestVerifierDeps = {
  /** Reads the PR and publishes the check run. Needs `checks: write` to publish. */
  github: GitHubClient;
  /** The forge host in the ids (default "github.com"). */
  host?: string;
  /** Loads `.factory/` at the PR's base revision (see `baseConfigLoader`). */
  loadConfig: ConfigLoader;
  log: VerifyLog;
  verifier?: VerifierSettings;
  /** Where gate evidence goes (default: memory). */
  evidence?: EvidenceSink;
  /** The judge, only when a model catalog and model-proxy access are configured. */
  judge?: JudgeAccess;
  /** Overrides the default dedupe lookup (one run per PR, so never a duplicate). */
  dedupe?: DedupeLookup;
  /** Gate results reused across verifications by this verifier (default: in memory). */
  cache?: GateCache;
  /** Publish the evidence card as the "Factory gates" check run (default true). */
  checkRuns?: boolean;
  /** The check run's details link, such as the Actions run or the local web app. */
  detailsUrl?: (ids: { runId: string; workItemId: string }) => string | undefined;
  /** Who owns a run waiting on a merge, a gate error or an inconclusive gate. */
  maintainers?: Principal;
  /** Days until a waiting run's deadline (default 7). */
  waitingDays?: number;
  /** How often the external-check gates poll (default 5 s). */
  githubPollMs?: number;
  now?: () => number;
  /** Called with every evidence card, after it is built. */
  onEvidenceCard?: (card: EvidenceCard, outcome: VerifyOutcome) => void;
  /** Something didn't stop the verification but someone should know (a check run failed). */
  onWarning?: (message: string) => void;
};

const SYSTEM: Record<"intake" | "verify", Actor> = {
  intake: { kind: "system", component: "intake" },
  verify: { kind: "system", component: "verify" },
};
const DAY = 86_400_000;
const SLUG = /^[\w.-]+\/[\w.-]+$/;
const MAX_BODY = 8000;

type PrState = { state: "open" | "closed"; merged: boolean };

function decodeState(value: unknown): PrState {
  const pr = (value ?? {}) as Record<string, unknown>;
  return {
    // GitHub always sends `state`; an absent one is read as open.
    state: pr.state === "closed" ? "closed" : "open",
    merged: pr.merged === true,
  };
}

const skipped = (reason: Extract<VerifyOutcome, { status: "skipped" }>["reason"], detail: string) =>
  ({ ok: true, value: { status: "skipped", reason, detail } }) as const;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createPullRequestVerifier(deps: PullRequestVerifierDeps): VerifyPullRequest {
  const cache = deps.cache ?? createMemoryGateCache();
  const host = deps.host ?? "github.com";
  const now = deps.now ?? Date.now;
  const evidence = deps.evidence ?? memoryEvidenceSink();
  const warn = (text: string) => deps.onWarning?.(text);

  return async (target, options) => {
    try {
      return await verify(target, options);
    } catch (error) {
      if (options.signal.aborted) return { ok: false, error: "verification was canceled" };
      return { ok: false, error: message(error) };
    }
  };

  async function verify(
    target: Parameters<VerifyPullRequest>[0],
    options: Parameters<VerifyPullRequest>[1],
  ): Promise<VerifyResult> {
    const { signal } = options;
    const slug = target.repo;
    if (!SLUG.test(slug)) return { ok: false, error: `repo must be owner/name, not ${slug}` };

    // 1. The PR: open, not a draft, still at the head the caller saw.
    const state = await deps.github.request(`repos/${slug}/pulls/${target.number}`, decodeState, {
      signal,
    });
    if (!state.ok)
      return { ok: false, error: `reading PR #${target.number}: ${state.error.message}` };
    if (state.value.state === "closed")
      return skipped(
        "closed",
        `PR #${target.number} is ${state.value.merged ? "merged" : "closed"}`,
      );
    const read = await readPullRequest(deps.github, slug, target.number, signal);
    if (!read.ok)
      return { ok: false, error: `reading PR #${target.number}: ${read.error.message}` };
    const { reader } = read.value;
    const pr = read.value.change.pullRequest;
    if (!pr) return { ok: false, error: "the change has no pull request" };
    if (pr.draft) return skipped("draft", `PR #${pr.number} is a draft`);
    if (target.headSha !== undefined && read.value.change.head.sha !== target.headSha)
      return skipped(
        "head_moved",
        `PR #${pr.number}'s head is ${read.value.change.head.sha}, not ${target.headSha}`,
      );

    const workItemId = await workItemIdFor(host, slug, pr.number);
    const runId = await verifyRunIdFor(host, slug, pr.number);
    const change: Change & { pullRequest: typeof pr } = {
      ...read.value.change,
      pullRequest: pr,
      workItem: { id: workItemId, title: pr.title, ...(pr.body ? { body: pr.body } : {}) },
    };

    // 2. The run so far. The artifact hash covers the base commit, so a verified head was
    //    verified under this same base configuration: no need to fetch it again.
    const run = runStateOf(await deps.log.runEvents(runId));
    if (run.status !== undefined && FINAL.has(run.status))
      return {
        ok: false,
        error: `run ${runId} has already ended (${run.status}); a reopened PR needs a new run`,
      };
    const previous = run.verified.get(change.artifactHash);
    if (previous !== undefined && options.rerun === undefined)
      return skipped(
        "already_verified",
        `head ${change.head.sha.slice(0, 12)} was already verified (${previous}); pass rerun to verify it again`,
      );

    // 3. Configuration from the base revision, never the head.
    const loaded = await deps.loadConfig(change, signal);
    if (!loaded.ok) return { ok: false, error: loaded.error };
    if (!loaded.config)
      return skipped("no_matching_source", loaded.detail ?? "the base revision has no .factory/");
    const config = loaded.config;

    // 4. Intake: which source admits it, and the workflow's gates.
    const match = matchPullRequest(config.factory, change);
    if (!match.matched) return skipped(match.reason, match.detail);
    const resolved = await resolveVerifyPlan(config, match.source.workflow);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const plan = resolved.plan;

    const isolation = deps.verifier?.isolation === "local" ? "direct" : "container";
    const attempt = run.stageStarts + 1;
    const stage = { id: plan.stageId, attempt };
    // One pass per stage attempt; attempts always grow, so ids and append keys never repeat.
    const passId = `${runId}.p${attempt}`;
    const requester: Principal = {
      kind: change.author.kind === "bot" ? "bot" : "user",
      id: change.author.login,
      displayName: change.author.login,
    };
    const maintainers = deps.maintainers ?? {
      kind: "team",
      id: `${slug}:maintainers`,
      displayName: `${slug} maintainers`,
    };
    const at = () => now();
    const deadline = () => new Date(at() + (deps.waitingDays ?? 7) * DAY).toISOString();
    const runStream = `run:${runId}`;

    // 5. Lifecycle up to `verifying`.
    const before: VerifyFact[] = [];
    if (!run.created) {
      const workItem: WorkItem = {
        id: workItemId,
        title: pr.title.trim() === "" ? `PR #${pr.number}` : pr.title,
        ...(pr.body.trim() === "" ? {} : { body: pr.body.slice(0, MAX_BODY) }),
        source: { type: PULL_REQUEST_SOURCE, externalId: `#${pr.number}`, url: pr.url },
        requester,
        domain: "software",
        repo: change.repo.slug,
        ...(change.labels.length > 0 ? { labels: [...change.labels] } : {}),
        createdAt: new Date(at()).toISOString(),
      };
      before.push(
        fact(
          `${runId}:work_item.created`,
          `work_item:${workItemId}`,
          SYSTEM.intake,
          "work_item.created",
          {
            workItem,
          },
        ),
        fact(`${runId}:run.created`, runStream, SYSTEM.verify, "run.created", {
          runId,
          workItemId,
          template: plan.workflow,
          configDigest: plan.configDigest,
          initiator: { kind: "system", id: "verify" },
        }),
      );
    }
    const newVersion = !run.artifacts.includes(change.artifactHash);
    if (newVersion) {
      const supersedes = run.artifacts[run.artifacts.length - 1];
      before.push(
        fact(
          `${runId}:artifact:${change.artifactHash}`,
          runStream,
          SYSTEM.verify,
          "artifact.recorded",
          {
            manifest: {
              hash: change.artifactHash,
              name: "change",
              type: "git/pull_request",
              schemaVersion: 1,
              producedBy: { runId, stage },
              derivedFrom: [],
              ...(supersedes === undefined ? {} : { supersedes }),
              sizeBytes: 0,
              sensitivity: "normal",
              git: gitPointer(change),
              createdAt: new Date(at()).toISOString(),
            },
          },
        ),
      );
    }
    const from: RunStatus = run.status ?? "queued";
    if (from !== "verifying") {
      const first = !run.created || run.passes === 0;
      before.push(
        fact(`${passId}:verifying`, runStream, SYSTEM.verify, "run.status_changed", {
          runId,
          from,
          to: "verifying",
          reason: first ? "verify_only" : newVersion ? "new_artifact_version" : "rerun",
          detail: first
            ? `Verifying PR #${pr.number}.`
            : newVersion
              ? `PR #${pr.number} has a new head commit.`
              : `Verifying PR #${pr.number} again.`,
          stage,
        }),
      );
    }
    before.push(
      fact(`${passId}:stage.started`, runStream, SYSTEM.verify, "stage.started", {
        runId,
        stage,
        kind: "gate",
        ...(plan.runner === undefined ? {} : { runner: plan.runner }),
        isolation,
      }),
    );
    await deps.log.append(before);

    // 6. The check run, in progress.
    let checkRunId: number | undefined;
    if (deps.checkRuns ?? true) {
      const started = await startCheckRun(
        deps.github,
        slug,
        change.head.sha,
        deps.detailsUrl?.({ runId, workItemId }),
      );
      if (started.ok) checkRunId = started.value;
      else warn(`could not start the check run: ${started.error.message}`);
    }

    // 7. The gate pass. Every engine event is appended before the next one is made.
    let seq = 0;
    const emit = async (draft: GateEventDraft) => {
      seq++;
      await deps.log.append([
        {
          key: `${passId}:gate:${seq}`,
          type: draft.type,
          typeVersion: draft.typeVersion,
          stream: draft.stream,
          actor: draft.actor,
          payload: draft.payload,
          at: Date.parse(draft.occurredAt),
        },
      ]);
    };
    const result = await runGatePass(
      {
        runId,
        stage,
        passId,
        trigger: "verify_only",
        change,
        gates: plan.gates,
        waivers: run.waivers,
        resolutions: run.resolutions,
      },
      {
        evaluators: buildEvaluators({
          github: deps.github,
          ...(deps.githubPollMs === undefined ? {} : { githubPollMs: deps.githubPollMs }),
          ...(deps.dedupe ? { dedupe: deps.dedupe } : {}),
          ...(deps.judge ? { judge: deps.judge } : {}),
        }),
        verifier: buildVerifier({
          settings: deps.verifier ?? {},
          evidence,
          runner: plan.runner,
          runners: config.runners,
        }),
        reader,
        evidence,
        cache: rerunCache(cache, plan.gates, options.rerun),
        clock: { now },
        emit,
        signal,
      },
    );
    if (!result.ok) {
      await deps.log.append([
        fact(`${passId}:stage.completed`, runStream, SYSTEM.verify, "stage.completed", {
          runId,
          stage,
          outcome: "canceled",
          error: {
            code: result.error.kind,
            message: result.error.message.slice(0, 500) || "stopped",
          },
        }),
      ]);
      if (checkRunId !== undefined)
        await cancelCheckRun(deps.github, slug, checkRunId, result.error.message);
      return { ok: false, error: `the gate pass stopped: ${result.error.message}` };
    }
    const summary = result.summary;

    // 8. Lifecycle after the pass.
    const after: VerifyFact[] = [];
    if (summary.outcome !== "inconclusive") {
      after.push(
        fact(`${passId}:stage.completed`, runStream, SYSTEM.verify, "stage.completed", {
          runId,
          stage,
          outcome: summary.outcome === "satisfied" ? "succeeded" : "failed",
          usage: { costUsd: summary.costUsd, activeMs: summary.durationMs },
          ...(summary.outcome === "satisfied"
            ? {}
            : {
                error: {
                  code: summary.outcome === "error" ? "gate_error" : "gate_failed",
                  message: `Stopped at ${summary.stoppedAt ?? summary.blocking[0] ?? "a gate"}.`,
                },
              }),
        }),
      );
    }
    after.push(
      fact(`${passId}:settled`, runStream, SYSTEM.verify, "run.status_changed", {
        runId,
        from: "verifying",
        ...settle(summary, plan, { requester, maintainers, deadline: deadline() }),
        stage,
      }),
    );
    await deps.log.append(after);

    // 9. The evidence card, on the check run.
    const outcome: VerifyOutcome = {
      status: "verified",
      runId,
      workItemId,
      passId,
      artifactHash: change.artifactHash,
      headSha: change.head.sha,
      outcome: summary.outcome,
      workflow: plan.workflow.name,
    };
    const card = await buildEvidenceCard({
      runId,
      workItem: {
        id: workItemId,
        title: pr.title.trim() === "" ? `PR #${pr.number}` : pr.title,
        externalId: `#${pr.number}`,
        url: pr.url,
        sourceType: PULL_REQUEST_SOURCE,
      },
      workflow: { name: plan.workflow.name, version: plan.workflow.version },
      change,
      summary,
      version: newVersion
        ? run.artifacts.length + 1
        : Math.max(1, run.artifacts.indexOf(change.artifactHash) + 1),
      isolation,
      protectedPaths: protectedPathsOf(summary),
    });
    if (!card.ok) {
      if (checkRunId !== undefined) await cancelCheckRun(deps.github, slug, checkRunId, card.error);
      return { ok: false, error: card.error };
    }
    if (checkRunId !== undefined) {
      const finished = await finishCheckRun(deps.github, slug, checkRunId, card.card);
      if (finished.ok) outcome.checkRunId = checkRunId;
      else warn(`could not finish the check run: ${finished.error.message}`);
    }
    deps.onEvidenceCard?.(card.card, outcome);
    return { ok: true, value: outcome };

    function fact(
      key: string,
      stream: string,
      actor: Actor,
      type: VerifyFact["type"],
      payload: unknown,
    ): VerifyFact {
      return { key: `verify:${key}`, type, typeVersion: 1, stream, actor, payload, at: at() };
    }
  }
}

/** The run's next status once the pass is over (docs/phase-1/plan.md, Wave 2 decisions). */
function settle(
  summary: GatePassSummary,
  plan: VerifyPlan,
  who: { requester: Principal; maintainers: Principal; deadline: string },
) {
  const gate = summary.stoppedAt ?? summary.blocking[0] ?? plan.gates[0]?.name ?? "verify";
  const row = summary.rows.find((r) => r.name === gate);
  const why = row?.summary ? `${gate}: ${row.summary}` : gate;
  switch (summary.outcome) {
    case "satisfied": {
      const advisory = summary.results.filter(
        (r) => r.status === "done" && r.effect === "advisory",
      ).length;
      return {
        to: "awaiting_approval" as const,
        reason: "gates_satisfied",
        detail:
          advisory === 0
            ? "Every mandatory gate passed. A maintainer merges the PR on GitHub."
            : `Every mandatory gate passed, with ${advisory} advisory result${advisory === 1 ? "" : "s"}. A maintainer merges the PR on GitHub.`,
        waiting: { owner: who.maintainers, deadline: who.deadline },
      };
    }
    case "failed":
      return {
        to: "blocked" as const,
        reason: "gate_failed",
        detail: `${why}.`.slice(0, 500),
        blocked: { gate },
        waiting: { owner: who.requester, deadline: who.deadline },
      };
    case "error":
      return {
        to: "blocked" as const,
        reason: "gate_error",
        detail: `${why} (the gate itself failed; the workflow maintainer owns it).`.slice(0, 500),
        blocked: { gate },
        waiting: { owner: who.maintainers, deadline: who.deadline },
      };
    case "inconclusive":
      return {
        to: "awaiting_input" as const,
        reason: "gate_inconclusive",
        detail: `${why}: a person decides.`.slice(0, 500),
        waiting: { owner: who.maintainers, deadline: who.deadline },
      };
  }
}

/** Paths a protected_paths gate flagged, from its findings. */
function protectedPathsOf(summary: GatePassSummary): Set<string> {
  const paths = new Set<string>();
  for (const r of summary.results)
    if (r.status === "done" && r.kind === "builtin.protected_paths" && r.effectiveResult === "fail")
      for (const f of r.outcome.findings ?? []) if (f.path) paths.add(f.path);
  return paths;
}

/**
 * The cache, minus the gates being re-run: `rerun: []` re-runs every gate, `rerun: ["tests"]`
 * only that one. The fresh results are still stored for the next pass.
 */
function rerunCache(
  cache: GateCache,
  gates: readonly ResolvedGate[],
  rerun?: readonly string[],
): GateCache {
  if (rerun === undefined) return cache;
  const fresh = new Set(
    gates
      .filter((g) => rerun.length === 0 || rerun.includes(g.name))
      .map((g) => g.definitionDigest),
  );
  return {
    get: async (key) => (fresh.has(key.definitionDigest) ? undefined : cache.get(key)),
    set: (key, value) => cache.set(key, value),
  };
}

async function cancelCheckRun(github: GitHubClient, slug: string, id: number, why: string) {
  await github.request(`repos/${slug}/check-runs/${id}`, () => undefined, {
    method: "PATCH",
    body: {
      status: "completed",
      conclusion: "cancelled",
      output: { title: "Factory gates — cancelled", summary: why.slice(0, 1000) || "Stopped." },
    },
  });
}
