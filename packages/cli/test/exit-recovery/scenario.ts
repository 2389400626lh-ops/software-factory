/** Synthetic workflow and process controls for the ADR-0014 and ADR-0018 recovery cases. */
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  API_ROUTES,
  type RunActionRequest,
  type RunDetailResponse,
  TEAM_API_ROUTES,
} from "@agentrail/contracts";
import type { EffectAttempt } from "@agentrail/core";
import { openSqlite } from "@agentrail/store";
import { expect } from "vitest";
import { page } from "../../../core/src/log.ts";
import { postOwner } from "../../src/team-client.ts";
import { crossProcessHarness, DONE, eventsOf, type Proc } from "../serve-workers/support.ts";
import {
  type Checkpoint,
  matchesEffect,
  type RecoveryOptions,
  type StorePoint,
} from "./checkpoints.ts";
import type { forgeEffects } from "./forge.ts";
import { workerLink } from "./partition.ts";

const sqlite = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

export const WORKFLOW = `# Synthetic fixture for ADR-0014 and ADR-0018.
apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: acme.remote, version: 1 }
spec:
  artifacts: { change: { type: git/change } }
  stages:
    - id: implement
      kind: agent
      agent: implement
      permissions: workspace_write
      outputs: [change]
    - { id: open_pr, kind: effect, effector: github.open_pull_request, input: change }
    - { id: comment, kind: effect, effector: github.comment, with: { body: "${DONE}" } }
    - { id: ready, kind: effect, effector: github.mark_ready, input: change }
    - { id: review, kind: approval, policy: review }
    - { id: merge, kind: effect, effector: github.merge_pull_request, input: change }
  approvals:
    review:
      approvers: { resolver: codeowners, fallback: "role:admin" }
      count: 1
      exclude: [agent]
      binds_to: change
`;

export type Run = { id: string };
export type IssueRun = Run & { issue: number };
type WorkerFault = "killed" | "cut off";

export async function recovery(
  provider: ReturnType<typeof forgeEffects>,
  options: {
    manualClock?: boolean;
    steppedWall?: boolean;
    files?: Record<string, string>;
    provider?: RecoveryOptions["provider"];
    reviewReply?: string;
  } = {},
) {
  const h = await crossProcessHarness({
    shortPaths: true,
    files: { "workflows/acme.yaml": WORKFLOW, ...options.files },
    interceptForge: provider.intercept,
  });
  h.readAsOwner();
  const clockFile = options.manualClock ? join(h.dir, "monotonic") : undefined;
  const wallClockFile = options.steppedWall ? join(h.dir, "wall-offset") : undefined;
  const ownerSocket = join(h.stateDir, "owner.sock");
  const timing = {
    ttlMs: 12_000,
    heartbeatMs: 2000,
    effectVisibilityMs: 700,
    monotonicScale: 100,
  };
  let c: Proc;
  let link: Awaited<ReturnType<typeof workerLink>> | undefined;
  let partitioned: Proc | undefined;

  async function writeClock(file: string | undefined, ms: number) {
    if (!file) throw Error("This recovery case lacks the requested clock");
    await writeFile(`${file}.next`, String(ms));
    await rename(`${file}.next`, file);
  }
  const advanceAmbiguity = (ms: number) => writeClock(clockFile, ms);
  let offset = 0;
  async function advanceWall(ms: number) {
    if (ms < 0) throw Error("The coordinator's wall clock cannot step backward");
    offset += ms;
    await writeClock(wallClockFile, offset);
  }
  if (wallClockFile) await advanceWall(0);

  async function restart(settings: RecoveryOptions = {}) {
    if (clockFile) await advanceAmbiguity(0);
    c = await h.coordinator({
      ...timing,
      recovery: { clockFile, wallClockFile, provider: options.provider, ...settings },
    });
  }

  async function startWorkers(fault?: WorkerFault) {
    const { reviewReply } = options;
    const workerOptions = reviewReply ? { reviewReply } : {};
    if (!fault) {
      await h.worker("a", "push", workerOptions);
      return;
    }
    if (fault === "cut off") link = await workerLink(join(h.dir, "laptop.sock"), h.socket);
    return h.worker("a", "wait", {
      ...workerOptions,
      socket: link ? join(h.dir, "laptop.sock") : h.socket,
    });
  }

  async function recoverWorker(id: string, a: Proc, fault: WorkerFault) {
    const session = (worker: Proc) =>
      worker.waitFor(
        (l) => l.event === "session" && l.runId === id,
        "the attempt's git session",
        30_000,
      );
    await session(a);
    if (fault === "killed") await a.kill();
    else {
      if (!link) throw Error("No worker link to cut");
      link.cut();
      partitioned = a;
    }
    const b = await h.worker(
      "b",
      "wait",
      options.reviewReply ? { reviewReply: options.reviewReply } : {},
    );
    await session(b);
    if (link) {
      await a.waitFor(
        (l) => l.event === "aborted" && l.runId === id,
        "the disconnected attempt to abort",
        15_000,
      );
      expect(a.child.exitCode).toBeNull();
      expect(a.child.signalCode).toBeNull();
      const restored = link;
      restored.restore();
      await h.until(
        async () => restored.reportRefusals,
        (codes) => codes.includes("stale_fence"),
        "the coordinator to refuse the stale report over the restored link",
        30_000,
      );
      await h.until(
        () => h.detail(id),
        (d) => eventsOf(d, "lease.conflict_detected").length === 1,
        "the live laptop's stale report refused and recorded",
        30_000,
      );
    }
    await h.release(id);
  }

  function post(path: string, body: unknown) {
    return postOwner(ownerSocket, path, body);
  }

  async function initialize(settings: RecoveryOptions = {}) {
    await restart(settings);
    const result = await post(TEAM_API_ROUTES.users, {
      kind: "initialize",
      id: "tester.owner",
      github: { kind: "github", login: "tester", id: 4242 },
    });
    expect(result).toMatchObject({ ok: true, value: { status: 202 } });
  }

  const wait = (id: string, ready: (d: RunDetailResponse) => boolean, what: string) =>
    h.until(() => h.detail(id), ready, what, 30_000);

  async function act(id: string, action: RunActionRequest) {
    const result = await post(API_ROUTES.runActions.replace(":id", id), action);
    expect(result).toMatchObject({ ok: true, value: { status: 202 } });
  }

  async function approval(run: Run, attempt = 1) {
    const detail = await wait(
      run.id,
      (d) =>
        d.approvals?.some(
          (a) => a.stage.attempt === attempt && (a.status === "open" || a.status === "satisfied"),
        ) === true,
      "the open or already decided approval",
    );
    const approval = detail.approvals?.find(
      (a) => a.stage.attempt === attempt && (a.status === "open" || a.status === "satisfied"),
    );
    if (!approval) throw Error("Missing open or satisfied approval");
    return approval;
  }

  async function approve(run: Run, attempt = 1) {
    const review = await approval(run, attempt);
    if (review.status === "open")
      await act(run.id, {
        kind: "decide",
        approvalId: review.approvalId,
        decision: "approve",
        bindsTo: review.bindsTo,
      });
  }

  async function startIssue(fault?: WorkerFault): Promise<IssueRun> {
    const a = await startWorkers(fault);
    const issue = h.issue("Recover the same change");
    const id = await h.runOf(issue.number);
    if (a && fault) await recoverWorker(id, a, fault);
    return { id, issue: issue.number };
  }

  return {
    h,
    post,
    initialize,
    startWorkers,
    recoverWorker,
    wait,
    act,
    approval,
    approve,
    restart,
    startIssue,
    async start(checkpoint?: Checkpoint, fault?: WorkerFault): Promise<IssueRun> {
      await initialize({ checkpoint });
      return startIssue(fault);
    },
    waitForCheckpoint(target: string, point: StorePoint) {
      return c.waitFor(
        (l) => l.event === "recovery-checkpoint" && l.target === target && l.point === point,
        `${target} ${point}`,
        30_000,
      );
    },
    waitForDue(target: string, offset: number) {
      return c.waitFor(
        (l) => l.event === "recovery-due" && l.target === target && l.offset === offset,
        `${target} visible to the restarted dispatcher`,
        30_000,
      );
    },
    advanceAmbiguity,
    advanceWall,
    crash: () => c.kill(),
    async finish(run: Run) {
      await approve(run);
      return wait(run.id, (d) => d.run.status === "succeeded", "the run to succeed");
    },
    async blocked(run: Run) {
      const detail = await wait(run.id, (d) => d.run.status === "blocked", "the run to block");
      expect(detail.run).toMatchObject({ reason: "outcome_unknown" });
      const blocked = detail.events.findLast(
        (e) => e.type === "run.status_changed" && e.payload.to === "blocked",
      );
      if (blocked?.type !== "run.status_changed" || !blocked.payload.blocked?.effect)
        throw Error("The block does not name its effect");
      return blocked.payload.blocked.effect;
    },
    async journal(run: Run, target: string) {
      // The live coordinator owns its SQLite file exclusively. Read its durable
      // state after the crash, using the same driver the coordinator uses.
      const store = await openSqlite(sqlite, join(h.stateDir, "factory.sqlite"));
      try {
        return await store.transaction(async (tx) => {
          const result = await page(tx, undefined, 1024, Infinity);
          if ("error" in result || result.commits.length === 1024)
            throw Error("The fixture must fit on one journal page");
          const attempts: EffectAttempt[] = [];
          let finishes = 0;
          let settlements = 0;
          for (const commit of result.commits) {
            if ("stub" in commit) throw Error("Unexpected commit stub");
            for (const change of commit.queue ?? []) {
              if (change.op !== "attempt" && change.op !== "finish") continue;
              if (!change.key.startsWith(`${run.id}:`) || !matchesEffect(change.key, target))
                continue;
              if (change.op === "attempt") attempts.push(change.attempt);
              else {
                finishes++;
                settlements += commit.events.filter(
                  (e) =>
                    e.type === "effect.succeeded" &&
                    e.stream === `run:${run.id}` &&
                    e.payload &&
                    typeof e.payload === "object" &&
                    "idempotencyKey" in e.payload &&
                    change.key.startsWith(`${e.payload.idempotencyKey}@`),
                ).length;
              }
            }
          }
          return { attempts, finishes, settlements };
        });
      } finally {
        await store.close();
      }
    },
    async assertGitHub(run: IssueRun) {
      const [pull] = h.pullsOf(run.id);
      expect(h.pullsOf(run.id)).toHaveLength(1);
      expect(h.doneComments(run.issue)).toHaveLength(1);
      expect(pull).toMatchObject({ draft: false, merged: true });
      expect(h.forge.refSha("refs/heads/main")).toBe(pull?.mergeSha);
      expect(pull?.mergeSha).not.toBe(h.forge.baseSha);
      for (const effect of [
        "open_pull_request",
        "comment",
        "mark_ready",
        "merge_pull_request",
      ] as const)
        expect(provider.count(effect), effect).toBe(1);
      const detail = await h.detail(run.id);
      expect(eventsOf(detail, "approval.decided")).toHaveLength(1);
    },
    assertWorkerRecovery(run: Run, done: RunDetailResponse, fault: WorkerFault) {
      expect(done.run.id).toBe(run.id);
      expect(
        eventsOf(done, "lease.granted").map((e) => (e.payload as { worker: string }).worker),
      ).toEqual(["worker-a", "worker-b"]);
      expect(eventsOf(done, "lease.expired")).toHaveLength(1);
      expect(
        eventsOf(done, "stage.completed").filter(
          (e) => (e.payload as { stage: { id: string } }).stage.id === "implement",
        ),
      ).toHaveLength(1);
      expect(eventsOf(done, "lease.conflict_detected")).toHaveLength(fault === "cut off" ? 1 : 0);
      if (fault === "cut off") {
        expect(partitioned?.child.exitCode).toBeNull();
        expect(partitioned?.child.signalCode).toBeNull();
      }
    },
    async close() {
      await link?.close();
      await h.close();
    },
  };
}

export type Recovery = Awaited<ReturnType<typeof recovery>>;
