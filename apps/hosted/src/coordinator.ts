import { isDeepStrictEqual } from "node:util";
import type { RunDetailResponse } from "@agentrail/contracts";
import type { Notifier } from "@agentrail/notify";
import { type AppOptions, blobPolicies, type CoreSource, coreSource } from "@agentrail/server";
import type { EventStore, StoreTransaction } from "@agentrail/store";
import type { BlobStore } from "@agentrail/workflow";
import { batch, config, estimate, gatePass, intake, review, stage, workflows } from "./events.ts";
import { type Change, gates, type HostedExecutor, type Mode, type Task } from "./executor.ts";
import { fail, field, id, runnerStatus, type Workspace } from "./model.ts";
import { dispatchRunPush } from "./push.ts";
import { feedbackFor, localKeyId, modelFor, reportedChange } from "./runner-jobs.ts";
import { digest } from "./storage.ts";

const ok = <T>(value: T) => ({ ok: true as const, value });
const refuse = (code: string, message: string) => ({
  ok: false as const,
  error: { code, message },
});
export function coordinator(
  store: EventStore,
  source: CoreSource,
  blobs: BlobStore,
  workspace: () => Promise<Workspace>,
  executor: HostedExecutor | undefined,
  mode: Mode,
  delay: number,
  notifier?: Notifier,
) {
  const policies = blobPolicies(blobs);
  const queueLocal = (w: Workspace) =>
    mode === "byo_worker" || w.runners?.some((r) => runnerStatus(r) === "online");
  const queueKey = (runId: string) => `local-runner/${runId}`;
  const jobs = new Set<Promise<void>>();
  let closing = false;
  // Commit all facts for a transition and its receipt under the store's workspace lock.
  // Publish to the long-lived SSE source only after the outer transaction commits.
  async function command<T>(work: (writer: CoreSource, tx: StoreTransaction) => Promise<T>) {
    const result = await store.transaction(async (tx) => {
      const writer = await coreSource(
        { transaction: (fn) => fn(tx), close: async () => {} },
        { readOnly: true, policies },
      );
      try {
        return await work(writer, tx);
      } finally {
        await writer.close();
      }
    });
    await source.sync();
    return result;
  }
  const append = (writer: CoreSource, b: ReturnType<typeof batch>) =>
    writer.append(b.facts.map((f) => ({ ...f, key: id() })));
  function taskOf(w: Workspace, r: RunDetailResponse): Task {
    const wi = r.workItem;
    if (!wi?.repo) throw Error("Missing work item");
    const pinned = r.events.find((e) => e.type === "run.created")?.payload.params;
    const repo = w.repos.find((row) => row.id === pinned?.repoId),
      key = w.keys.find((k) => k.id === pinned?.modelKeyId);
    if (!repo || (!key && pinned?.modelKeyId !== localKeyId) || pinned?.executorMode !== mode)
      throw Error("Run binding unavailable");
    return {
      repoId: repo.id,
      modelKeyId: key?.id ?? localKeyId,
      executorMode: mode,
      tenantId: w.tenantId,
      teamId: w.teamId,
      runId: r.run.id,
      title: wi.title,
      ...(wi.body && { body: wi.body }),
      repo: wi.repo,
      revision: (r.approvals?.length ?? 0) + 1,
    };
  }
  function recordReview(
    b: ReturnType<typeof batch>,
    task: Task,
    change: Change,
    w: Workspace,
    r: RunDetailResponse,
  ) {
    const reviewers = w.members
      .filter((m) => m.role !== "viewer")
      .map((m) => ({ kind: "user" as const, id: m.userId }));
    return review(b, task, blobs, change, reviewers, r.workItem?.requester);
  }
  async function advance(runId: string) {
    const w = await workspace();
    const committed = await command(async (writer, tx) => {
      const r = await writer.getRun(runId);
      if (!r) return;
      const status = r.run.status;
      if (status !== "running" && status !== "approved") return;
      if (status === "running" && (await tx.get("checkpoint", queueKey(runId)))) return;
      const b = batch(runId);
      try {
        if (!executor) throw Error("Missing executor adapter");
        const task = taskOf(w, r);
        if (status === "running") {
          const feedback = feedbackFor(r);
          const change = await executor.prepare({ ...task, ...(feedback && { feedback }) });
          await recordReview(b, task, change, w, r);
        } else {
          const a = r.approvals?.at(-1),
            binding = a?.bindsTo.find((v) => v.name === "change");
          if (!binding || a?.status !== "satisfied") throw Error("Missing approval");
          const blob = await blobs.get(binding.hash);
          if (!blob || digest(blob.content) !== binding.hash)
            throw Error("Artifact integrity error");
          const applied = await executor.apply(
            { ...task, revision: task.revision - 1 },
            binding.hash,
            blob.content,
          );
          b.add(
            "run.status_changed",
            {
              runId,
              from: "approved",
              to: "applying",
              stage: stage("apply"),
              reason: "effect_started",
            },
            { kind: "effector", name: "hosted.apply", approvalId: a.approvalId },
          );
          b.add("stage.started", { runId, stage: stage("apply"), kind: "effect" });
          for (const effect of ["hosted.open_pull_request", "hosted.merge_pull_request"]) {
            b.add("effect.requested", {
              runId,
              stage: stage("apply"),
              approvalId: a.approvalId,
              artifactHash: binding.hash,
              effect,
              kind: "effector",
              idempotencyKey: `${runId}:apply:1:${effect}`,
            });
          }
          b.add("stage.completed", { runId, stage: stage("apply"), outcome: "succeeded" });
          b.add("change.resolved", {
            runId,
            resolution: "merged",
            artifactHash: binding.hash,
            ...applied,
            observedVia: "action",
          });
          b.add("run.status_changed", {
            runId,
            from: "applying",
            to: "succeeded",
            reason: "completed",
            detail: "Approved change applied.",
          });
        }
      } catch {
        b.facts.length = 0;
        b.add("run.status_changed", {
          runId,
          from: status,
          to: "failed",
          reason: "executor_failed",
          detail: "The executor could not complete this stage.",
        });
      }
      await append(writer, b);
      return { facts: b.facts, previous: r };
    });
    if (committed && notifier) {
      try {
        await dispatchRunPush(store, workspace, notifier, committed.facts, committed.previous);
      } catch {
        console.error("Hosted mobile push dispatch unavailable");
      }
    }
  }

  function schedule(runId: string) {
    if (closing) return;
    const job = (async () => {
      await new Promise((r) => setTimeout(r, delay));
      await advance(runId);
    })().catch(() => {
      console.error("Hosted run transition could not be recorded");
    });
    jobs.add(job);
    void job.finally(() => jobs.delete(job));
  }
  const api: NonNullable<AppOptions["coordinator"]> = {
    async estimate() {
      const w = await workspace(),
        key = modelFor(w);
      return key
        ? ok(estimate(key))
        : refuse("needs_connection", "Add a model key or subscription in /setup.");
    },
    async submitWorkItem(req) {
      const w = await workspace(),
        key = modelFor(w),
        repo = req.repo
          ? w.repos.find((v) => v.fullName.toLowerCase() === req.repo?.toLowerCase())
          : w.repos[0];
      if (!key || !repo)
        return refuse(
          "needs_connection",
          "Add a model key and connect the selected repository in /setup.",
        );
      if (!executor && !queueLocal(w))
        return refuse(
          "no_capacity",
          "The configured executor requires a connected runner and forge adapter.",
        );
      if (req.workflow && !workflows.some((v) => v.name === req.workflow))
        return refuse("invalid_workflow", "Unknown workflow.");
      const dedupe = digest(JSON.stringify([repo.fullName, req.title.trim().toLowerCase()]));
      const result = await command(async (writer, tx) => {
        const seen = await tx.get("checkpoint", `hosted-submit/${dedupe}`);
        if (seen)
          return {
            ...(JSON.parse(seen) as { runId: string; workItemId: string }),
            duplicate: true,
          };
        const suffix = id().replaceAll("-", ""),
          runId = `r_${suffix}`,
          workItemId = `w_${suffix}`,
          b = batch(runId);
        if (queueLocal(w)) await tx.put("checkpoint", queueKey(runId), "{}");
        await blobs.put(config, "application/json");
        intake(
          b,
          {
            tenantId: w.tenantId,
            teamId: w.teamId,
            runId,
            title: req.title,
            repo: repo.fullName,
            repoId: repo.id,
            modelKeyId: key.id,
            executorMode: mode,
            revision: 1,
          },
          workItemId,
          req,
          estimate(key),
        );
        await append(writer, b);
        await tx.put(
          "checkpoint",
          `hosted-submit/${dedupe}`,
          JSON.stringify({ runId, workItemId }),
        );
        return { runId, workItemId, duplicate: false };
      });
      if (!result.duplicate) schedule(result.runId);
      return ok(result);
    },
    async act(runId, action, caller, key, context) {
      const channel = context?.channel ?? "web";
      if (channel === "mobile_push" && action.kind !== "decide")
        return refuse("channel_not_allowed", "Mobile sessions may only submit approval decisions.");
      const w = await workspace(),
        member = w.members.find((m) => m.userId === caller.id);
      if (
        !member ||
        member.role === "viewer" ||
        (member.role === "reviewer" && action.kind !== "decide")
      )
        return refuse("not_eligible", "Workspace role cannot perform this action.");
      const result = await command(async (writer, tx) => {
        const receipt = `hosted-action/${digest(JSON.stringify([runId, caller.id, channel, key]))}`,
          sig = digest(JSON.stringify(action));
        // Before channel attribution all hosted receipts came from the web.
        const seen =
          (await tx.get("checkpoint", receipt)) ??
          (channel === "web"
            ? await tx.get(
                "checkpoint",
                `hosted-action/${digest(JSON.stringify([runId, caller.id, key]))}`,
              )
            : undefined);
        if (seen)
          return seen === sig ? ok(undefined) : refuse("stale_binding", "Action key already used.");
        const r = await writer.getRun(runId, caller);
        if (!r) return refuse("not_applicable", "Unknown run.");
        const b = batch(runId),
          actor = { kind: "user" as const, id: caller.id },
          status = r.run.status;
        if (action.kind === "decide") {
          const a = r.approvals?.at(-1);
          if (channel === "mobile_push" && (!r.run.riskTier || r.run.riskTier === "high"))
            return refuse(
              "channel_not_allowed",
              "High-risk or unclassified runs must be decided on the web.",
            );
          const channels = a?.rules?.channels;
          if (
            (channels && !channels.includes(channel)) ||
            (channel === "mobile_push" && !a?.rules) ||
            (channel === "mobile_push" && r.run.riskTier === "medium" && !channels)
          )
            return refuse(
              "channel_not_allowed",
              "This approval cannot be decided on this channel.",
            );
          if (
            !a ||
            a.approvalId !== action.approvalId ||
            action.bindsTo.length !== a.bindsTo.length ||
            !a.bindsTo.every((x) => action.bindsTo.some((y) => isDeepStrictEqual(x, y)))
          )
            return refuse("stale_binding", "The reviewed artifact has changed.");
          if (status !== "awaiting_approval" || !a.viewer.canDecide)
            return refuse(
              a.viewer.refusal ?? "already_decided",
              "This approval is no longer available.",
            );
          if (action.decision !== "approve" && !action.comment?.trim())
            return refuse("reason_required", "Explain the requested change or rejection.");
          if (action.decision === "request_changes")
            await tx.put("checkpoint", queueKey(runId), queueLocal(w) ? "{}" : "");
          const { kind: _, ...decision } = action;
          b.add("approval.decided", { runId, ...decision, group: "reviewers", channel }, actor);
          if (action.decision === "approve")
            b.add("approval.satisfied", { runId, approvalId: a.approvalId, bindsTo: a.bindsTo });
          b.add("run.status_changed", {
            runId,
            from: status,
            to:
              action.decision === "approve"
                ? "approved"
                : action.decision === "reject"
                  ? "rejected"
                  : "running",
            stage: stage(action.decision === "approve" ? "apply" : "review"),
          });
        } else if (status === "running" || status === "awaiting_approval") {
          if (action.kind === "cancel")
            b.add("run.status_changed", {
              runId,
              from: status,
              to: "canceled",
              ...(action.reason && { detail: action.reason }),
            });
          else if (action.kind === "guide" && status === "running")
            b.add(
              "session.guidance_sent",
              {
                runId,
                stage: stage("implement"),
                guidanceId: id(),
                mode: action.live ?? "next_turn",
                message: action.message,
              },
              actor,
            );
          else if (
            action.kind === "rerun_gate" &&
            status === "awaiting_approval" &&
            (!action.gate || gates.some((g) => g === action.gate))
          ) {
            const hash = r.approvals?.at(-1)?.bindsTo.find((x) => x.name === "change")?.hash;
            if (!hash || !executor?.rerun)
              return refuse("not_applicable", "No verifier available.");
            const task = taskOf(w, r),
              evidence: Change["evidence"] = await executor.rerun(task, hash);
            await gatePass(b, task, blobs, hash, evidence, id());
          } else return refuse("not_applicable", "Action unavailable at this stage.");
        } else return refuse("not_applicable", "Run is no longer active.");
        await append(writer, b);
        await tx.put("checkpoint", receipt, sig);
        return ok(undefined);
      });
      if (result.ok && action.kind === "decide" && action.decision !== "reject") schedule(runId);
      return result;
    },
  };
  return {
    api,
    async claim(w: Workspace, runnerId: string) {
      return command(async (writer, tx) => {
        const runs = (await writer.listRuns()).filter((r) => r.status === "running").reverse();
        for (const run of runs) {
          const key = queueKey(run.id),
            raw = await tx.get("checkpoint", key);
          if (!raw) continue;
          const lease = JSON.parse(raw);
          if (lease.until > Date.now() && w.runners?.some((r) => r.id === lease.owner)) continue;
          const detail = await writer.getRun(run.id);
          if (!detail) continue;
          let task: Task;
          try {
            task = taskOf(w, detail);
          } catch {
            const b = batch(run.id);
            b.add("run.status_changed", {
              runId: run.id,
              from: "running",
              to: "failed",
              reason: "executor_failed",
              detail: "The run's repository or execution binding is no longer available.",
            });
            await append(writer, b);
            await tx.put("checkpoint", key, "");
            continue;
          }
          const { title, body, revision, repo, runId } = task;
          await tx.put(
            "checkpoint",
            key,
            JSON.stringify({ owner: runnerId, revision, until: Date.now() + 5 * 60_000 }),
          );
          const feedback = feedbackFor(detail);
          return {
            runId,
            title,
            revision,
            repo,
            ...(body && { body }),
            ...(feedback && { feedback }),
          };
        }
        return null;
      });
    },
    async report(w: Workspace, runnerId: string, input: Record<string, unknown>) {
      const runId = field(input, "runId");
      const committed = await command(async (writer, tx) => {
        const lease = JSON.parse((await tx.get("checkpoint", queueKey(runId))) || "{}");
        const r = await writer.getRun(runId);
        if (
          r?.run.status !== "running" ||
          lease.owner !== runnerId ||
          lease.until <= Date.now() ||
          lease.revision !== input.revision
        )
          fail(409, "No active claim for this revision");
        const b = batch(runId);
        if (input.outcome === "failed") {
          b.add("run.status_changed", {
            runId,
            from: "running",
            to: "failed",
            reason: "executor_failed",
            detail: "The local runner could not prepare this revision.",
          });
        } else if (input.outcome === "prepared") {
          const task = taskOf(w, r);
          if (task.revision !== lease.revision) fail(409, "Revision changed");
          await recordReview(b, task, reportedChange(input), w, r);
        } else fail(400, "Invalid outcome");
        await append(writer, b);
        await tx.put("checkpoint", queueKey(runId), "");
        return { facts: b.facts, previous: r };
      });
      if (committed && notifier) {
        try {
          await dispatchRunPush(store, workspace, notifier, committed.facts, committed.previous);
        } catch {
          console.error("Hosted mobile push dispatch unavailable");
        }
      }
    },
    async resume() {
      for (const r of await source.listRuns())
        if (r.status === "running" || r.status === "approved") schedule(r.id);
    },
    async close() {
      closing = true;
      await Promise.all(jobs);
    },
  };
}
