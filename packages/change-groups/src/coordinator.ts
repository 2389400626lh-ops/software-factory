import { isDeepStrictEqual } from "node:util";
import type { StoreTransaction } from "@agentrail/store";
import { digestOf, type GitChange } from "@agentrail/workflow";
import {
  type Actor,
  activeHuman,
  type GroupApproval,
  hasQuorum,
  type RevertApproval,
  verifyGroupApproval,
  verifyRevertApproval,
} from "./approvals.ts";
import {
  artifactHash,
  type ChangeGroupManifest,
  type ChangeGroupMember,
  canonicalPolicy,
  canonicalReservationOrder,
  denied,
  gitSha,
  manifestDigest,
  principal,
  reverseCompensationOrder,
  topologicalMergeOrder,
  validateChangeGroupManifest,
} from "./manifest.ts";
import type {
  ChangeGroup,
  CoordinatorOptions,
  MemberEffect,
  MemberJournal,
  Receipt,
} from "./ports.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function runPins(change: { git: GitChange; hash: string }) {
  const { repo, baseRef, baseSha, headSha } = change.git;
  return {
    repoId: repo,
    targetRef: baseRef.startsWith("refs/heads/") ? baseRef : "refs/heads/" + baseRef,
    expectedBaseSha: baseSha,
    headSha,
    artifactHash: change.hash,
  };
}

const success = (value: ChangeGroup) => ({ ok: true as const, value });
function journal(g: ChangeGroup, r: ChangeGroupMember) {
  return g.members.find((m) => m.repoId === r.repoId)!;
}
function effect(g: ChangeGroup, member: ChangeGroupMember, op: string): MemberEffect {
  return {
    groupId: g.manifest.groupId,
    manifestDigest: g.digest,
    member,
    effectKey: digestOf([g.digest, member.repoId, op]),
  };
}
const unknown = (reason: string): Receipt => ({ status: "unknown", reason });
function receipt(r: Receipt | undefined): Receipt {
  if (r?.status === "landed" && gitSha(r.landedSha)) return r;
  if ((r?.status === "unknown" || r?.status === "conflict") && typeof r.reason === "string")
    return r;
  return unknown("invalid_receipt");
}
function partial(g: ChangeGroup, reason: string) {
  g.state = "partial_failed";
  g.reason = reason;
  for (const row of g.members) if (row.status === "pending") row.status = "skipped";
  g.partialDigest = digestOf({ digest: g.digest, members: g.members, reason });
}
function invalidate(g: ChangeGroup, reason: string) {
  if (g.members.some((row) => row.receipts.length)) partial(g, reason);
  else {
    g.state = "invalidated";
    g.reason = reason;
  }
  return denied(reason);
}
type Result = ReturnType<typeof success | typeof denied>;
export function createChangeGroupCoordinator(o: CoordinatorOptions) {
  const scope = { tenantId: o.tenantId, teamId: o.teamId, cellId: o.cellId };
  const namespace = ["change-group/v1", o.tenantId, o.teamId, o.cellId];
  const key = (id: string) => JSON.stringify([...namespace, id]);
  const indexKey = JSON.stringify(["change-group-index/v1", ...namespace.slice(1)]);
  const groupKeyPrefix = JSON.stringify(namespace).slice(0, -1) + ",";
  async function groupIds(tx: StoreTransaction): Promise<string[]> {
    const index = await tx.get("authority", indexKey);
    if (index !== undefined) return JSON.parse(index);
    // Existing coordinators wrote the scoped group rows before there was a list index.
    const entries = (await tx.entries?.("authority")) ?? [];
    return entries
      .filter(({ key }) => key.startsWith(groupKeyPrefix))
      .map(({ key }) => JSON.parse(key)[4] as string);
  }
  const placement = (expectedGeneration?: number) =>
    o.placement.verify({
      scope: { tenantId: o.tenantId, teamId: o.teamId },
      sink: "database",
      targetCellId: o.cellId,
      targetRegion: o.region,
      ...(expectedGeneration === undefined ? {} : { expectedGeneration }),
    });
  const save = (tx: StoreTransaction, g: ChangeGroup) =>
    tx.put("authority", key(g.manifest.groupId), JSON.stringify(g));
  async function transact(
    id: string,
    work: (g: ChangeGroup, tx: StoreTransaction) => Promise<Result>,
    write = true,
  ): Promise<Result> {
    return o.store.transaction(async (tx) => {
      if (!(await placement()).ok) return denied("placement_denied");
      const raw = await tx.get("authority", key(id));
      if (!raw) return denied("unknown_group");
      const g: ChangeGroup = JSON.parse(raw);
      if (!(await placement(g.generation)).ok) return denied("placement_denied");
      const result = await work(g, tx);
      if (write) await save(tx, g);
      return result;
    });
  }
  const get = (id: string) => transact(id, async (g) => success(g), false);
  async function list() {
    return o.store.transaction(async (tx) => {
      if (!(await placement()).ok) return denied("placement_denied");
      const values: ChangeGroup[] = [];
      for (const id of await groupIds(tx)) {
        const value = await tx.get("authority", key(id));
        if (!value) continue;
        const group: ChangeGroup = JSON.parse(value);
        if ((await placement(group.generation)).ok) values.push(group);
      }
      return { ok: true as const, value: values };
    });
  }
  async function releaseAll(releases: (() => Promise<void>)[]) {
    const results = await Promise.allSettled(releases.reverse().map(async (release) => release()));
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  }
  async function reserved(id: string, work: (g: ChangeGroup) => Promise<Result>) {
    const found = await get(id);
    if (!found.ok) return found;
    const releases: (() => Promise<void>)[] = [];
    try {
      for (const repo of canonicalReservationOrder(found.value.manifest))
        releases.push(await o.acquire(repo));
      const locked = await get(id);
      return locked.ok ? await work(locked.value) : locked;
    } finally {
      await releaseAll(releases);
    }
  }
  async function authority(tx: StoreTransaction, r: ChangeGroupMember) {
    const key = o.scopeKey(r);
    const v = await o.readScope(tx, key, Date.now());
    // Human approval is valid in manual mode. Pin the P4 projection's entire fence,
    // including both switch generations, to reject even a switch turned on then off.
    return v && v.fence.scopeKey === key && !v.globalSwitchActive && !v.teamSwitchActive
      ? v.fence
      : undefined;
  }
  async function currentPolicy(tx: StoreTransaction, r: ChangeGroupMember) {
    const { forgeId, repoId, targetRef, headSha, artifactHash, runId } = r;
    if (runId !== undefined) {
      const change = await o.readRunChange?.(tx, runId);
      if (!change) return false;
      const pins = runPins(change);
      if (
        pins.repoId !== repoId ||
        pins.targetRef !== targetRef ||
        pins.headSha !== headSha ||
        pins.artifactHash !== artifactHash ||
        pins.expectedBaseSha !== r.expectedBaseSha
      )
        return false;
    }
    const live = await o.readMemberPolicy(tx, {
      forgeId,
      repoId,
      targetRef,
      headSha,
      artifactHash,
      ...(runId !== undefined && { runId }),
    });
    return live !== undefined && isDeepStrictEqual(canonicalPolicy(live), canonicalPolicy(r));
  }
  async function check(tx: StoreTransaction, g: ChangeGroup, r: ChangeGroupMember) {
    if (!(await currentPolicy(tx, r))) return "policy_changed";
    const view = await o.directory(tx, r);
    if (
      !hasQuorum(
        view,
        g.approvals.filter((v) => verifyGroupApproval(view, r, g.digest, v)),
        r.requiredApprovals,
      )
    )
      return "approval_required";
    if (!isDeepStrictEqual(journal(g, r).fence, await authority(tx, r))) return "authority_fenced";
    const h = await o.forge.readMemberHead(r);
    if (
      r.expectedBaseSha !== h.baseSha ||
      r.headSha !== h.headSha ||
      r.artifactHash !== h.artifactHash
    )
      return "member_drifted";
  }
  async function submitIn(tx: StoreTransaction, m: ChangeGroupManifest): Promise<Result> {
    const valid = validateChangeGroupManifest(m, o.atomic);
    if (!valid.ok) return valid;
    if (m.tenantId !== o.tenantId || m.teamId !== o.teamId || m.cellId !== o.cellId)
      return denied("placement_denied");
    const place = await placement();
    if (!place.ok) return denied(place.code);
    if (await tx.get("authority", key(m.groupId))) return denied("duplicate_group");
    const members: MemberJournal[] = [];
    for (const r of m.members) {
      if (!(await currentPolicy(tx, r))) return denied("policy_changed");
      const fence = await authority(tx, r);
      if (!fence) return denied("authority_fenced");
      members.push({ repoId: r.repoId, fence, status: "pending", receipts: [] });
    }
    const g: ChangeGroup = {
      manifest: m,
      digest: manifestDigest(m),
      generation: place.fence.generation,
      state: "awaiting_approval",
      approvals: [],
      members,
    };
    const ids = await groupIds(tx);
    await save(tx, g);
    await tx.put("authority", indexKey, JSON.stringify([...ids, m.groupId].sort()));
    return success(g);
  }
  function submit(input: ChangeGroupManifest): Promise<Result> {
    const m = structuredClone(input);
    return o.store.transaction((tx) => submitIn(tx, m));
  }
  function submitRuns(input: unknown): Promise<Result> {
    return o.store.transaction(async (tx) => {
      if (!(await placement()).ok) return denied("placement_denied");
      if (!isRecord(input) || typeof input.groupId !== "string" || !Array.isArray(input.runs))
        return denied("invalid_runs");
      if (!o.readRunChange) return denied("run_lookup_unavailable");
      const byRun = new Map<string, ChangeGroupMember>();
      const deps = new Map<string, string[]>();
      for (const entry of input.runs as unknown[]) {
        if (
          !isRecord(entry) ||
          typeof entry.runId !== "string" ||
          typeof entry.forgeId !== "string" ||
          !Array.isArray(entry.dependsOn) ||
          !entry.dependsOn.every((id) => typeof id === "string") ||
          byRun.has(entry.runId)
        )
          return denied("invalid_runs");
        const change = await o.readRunChange(tx, entry.runId);
        if (!change) return denied("unknown_run_change");
        const revision = { ...runPins(change), runId: entry.runId, forgeId: entry.forgeId };
        const policy = await o.readMemberPolicy(tx, revision);
        if (!policy) return denied("policy_changed");
        byRun.set(entry.runId, { ...policy, ...revision, dependsOn: [] });
        deps.set(entry.runId, entry.dependsOn);
      }
      const members: ChangeGroupMember[] = [];
      for (const [runId, member] of byRun) {
        const dependsOn: string[] = [];
        for (const dep of deps.get(runId) ?? []) {
          const repo = byRun.get(dep)?.repoId;
          if (!repo) return denied("unknown_dependency");
          dependsOn.push(repo);
        }
        members.push({ ...member, dependsOn });
      }
      return submitIn(tx, {
        ...scope,
        schemaVersion: "change-group/v1",
        groupId: input.groupId,
        mode: "ordered",
        members,
      });
    });
  }
  function approveGroup(id: string, input: GroupApproval) {
    const vote = structuredClone(input);
    return transact(id, async (g, tx) => {
      if (g.state !== "awaiting_approval") return denied("invalid_state");
      const r = g.manifest.members.find((r) => r.repoId === vote.repoId);
      if (r && !(await currentPolicy(tx, r))) return invalidate(g, "policy_changed");
      if (!r || !verifyGroupApproval(await o.directory(tx, r), r, g.digest, vote))
        return denied("invalid_approval");
      if (!g.approvals.some((v) => isDeepStrictEqual(v, vote))) g.approvals.push(vote);
      for (const member of g.manifest.members) {
        const view = await o.directory(tx, member);
        if (
          !hasQuorum(
            view,
            g.approvals.filter((v) => verifyGroupApproval(view, member, g.digest, v)),
            member.requiredApprovals,
          )
        )
          return success(g);
      }
      for (const member of g.manifest.members) {
        const reason = await check(tx, g, member);
        if (reason) return invalidate(g, reason);
      }
      g.state = "proceeding";
      return success(g);
    });
  }
  // The first transaction commits intents; the second holds the authority writer lock
  // across revalidation and conditional submission. A thrown/lost reply leaves the intents.
  async function batch(id: string, repos: readonly string[]) {
    let recovery = false;
    const started = await transact(id, async (g, tx) => {
      if (g.state !== "proceeding") return success(g);
      for (const repo of repos) {
        const member = g.manifest.members.find((r) => r.repoId === repo)!;
        const row = journal(g, member);
        if (row.status === "intent") recovery = true;
        if (row.status !== "pending") continue;
        const reason = await check(tx, g, member);
        if (reason) return invalidate(g, reason);
      }
      for (const row of g.members)
        if (repos.includes(row.repoId) && row.status === "pending") {
          const r = g.manifest.members.find((r) => r.repoId === row.repoId)!;
          row.intent = {
            effectKey: effect(g, r, "merge").effectKey,
            recordedAt: new Date().toISOString(),
          };
          row.status = "intent";
        }
      return success(g);
    });
    if (
      !started.ok ||
      started.value.state !== "proceeding" ||
      !started.value.members.some((r) => repos.includes(r.repoId) && r.status === "intent")
    )
      return started;
    return transact(id, async (g, tx) => {
      if (g.state !== "proceeding") return success(g);
      const effects = repos.map((repo) =>
        effect(g, g.manifest.members.find((r) => r.repoId === repo)!, "merge"),
      );
      if (!recovery) {
        for (const e of effects) {
          const reason = await check(tx, g, e.member);
          if (reason) {
            for (const e of effects) journal(g, e.member).status = "pending";
            return invalidate(g, reason);
          }
        }
      }
      if (g.manifest.mode === "atomic" && !validateChangeGroupManifest(g.manifest, o.atomic).ok)
        return denied("atomic_unsupported");
      const outcomes = await observe(g, effects, recovery);
      record(g, effects, outcomes);
      if (outcomes.some((r) => r.status !== "landed")) {
        if (recovery) partial(g, "merge_failed");
        else g.state = "reconciling";
      } else if (g.members.every((r) => r.status === "landed")) g.state = "succeeded";
      return success(g);
    });
  }
  async function observe(
    g: ChangeGroup,
    effects: MemberEffect[],
    reconcile: boolean,
  ): Promise<Receipt[]> {
    try {
      if (g.manifest.mode === "atomic") {
        const adapter = o.atomic;
        if (!adapter || adapter.backendId !== effects[0]?.member.atomicTransactionBackend)
          throw Error("atomic backend unavailable");
        const outcomes = await (reconcile ? adapter.reconcile(effects) : adapter.merge(effects));
        return effects.map((e) => receipt(outcomes.get(e.member.repoId)));
      }
      const e = effects[0]!;
      return [receipt(await (reconcile ? o.forge.reconcileMember(e) : o.forge.mergeMember(e)))];
    } catch (error) {
      if (!reconcile) throw error;
      return effects.map(() => unknown("reconciliation_unavailable"));
    }
  }
  function record(g: ChangeGroup, effects: MemberEffect[], results: Receipt[]) {
    for (const [i, res] of results.entries()) {
      const row = journal(g, effects[i]!.member);
      row.receipts.push(res);
      row.status = res.status;
    }
  }
  // A negative response is durable before the remote read. Even if reconciliation
  // discovers that it landed, restarting here cannot authorize a dependent write.
  function reconcileFailure(id: string) {
    return transact(id, async (g) => {
      if (g.state !== "reconciling") return success(g);
      const members = g.manifest.members.filter(
        (r) =>
          g.manifest.mode === "atomic" || ["unknown", "conflict"].includes(journal(g, r).status),
      );
      const effects = members.map((r) => effect(g, r, "merge"));
      record(g, effects, await observe(g, effects, true));
      partial(g, "merge_failed");
      return success(g);
    });
  }
  const resume = (id: string) =>
    reserved(id, async (g) => {
      if (g.state === "reconciling") return reconcileFailure(id);
      if (g.state !== "proceeding") return success(g);
      const order = topologicalMergeOrder(g.manifest);
      const batches = g.manifest.mode === "atomic" ? [order] : order.map((r) => [r]);
      for (const repos of batches) {
        const r = await batch(id, repos);
        if (r.ok && r.value.state === "reconciling") return reconcileFailure(id);
        if (!r.ok || r.value.state !== "proceeding") return r;
      }
      return get(id);
    });
  async function openRuns(id: string) {
    return reserved(id, async (snapshot) => {
      for (const repo of reverseCompensationOrder(snapshot.manifest)) {
        const result = await transact(id, async (g, tx) => {
          if (g.state !== "compensating") return denied("invalid_state");
          const member = g.manifest.members.find((r) => r.repoId === repo)!;
          const row = journal(g, member);
          const landed = row.receipts.at(-1);
          if (row.revert || landed?.status !== "landed") return success(g);
          if (!isDeepStrictEqual(row.fence, await authority(tx, member)))
            return denied("authority_fenced");
          const run = await o.forge.openRevertRun(
            effect(g, member, "open-revert"),
            landed.landedSha,
          );
          if (
            run.repoId !== repo ||
            run.groupId !== id ||
            !artifactHash(run.revertArtifactHash) ||
            !gitSha(run.currentLiveHeadSha) ||
            !principal(run.requester) ||
            !Array.isArray(run.contributors) ||
            !run.contributors.every(principal)
          )
            throw Error("invalid revert run");
          row.revert = { run, votes: [], status: "open" };
          return success(g);
        });
        if (!result.ok) return result;
      }
      return get(id);
    });
  }
  async function recordPartialDecision(
    id: string,
    digest: string,
    choice: "stop" | "compensate",
    actor: Actor,
  ) {
    const who = structuredClone(actor);
    const result = await transact(id, async (g, tx) => {
      if (
        g.state !== "partial_failed" ||
        g.partialDigest !== digest ||
        !["stop", "compensate"].includes(choice)
      )
        return denied("invalid_decision");
      if (!activeHuman(await o.directory(tx), who, "gates.operate")) return denied("forbidden");
      g.decision = { ...who, choice, partialDigest: digest, at: new Date().toISOString() };
      g.state = choice === "stop" ? "stopped_partial" : "compensating";
      return success(g);
    });
    return result.ok && choice === "compensate" ? openRuns(id) : result;
  }
  function approveRevert(id: string, input: RevertApproval) {
    const vote = structuredClone(input);
    return transact(id, async (g, tx) => {
      const r = g.manifest.members.find((r) => r.repoId === vote.repoId);
      const rev = r && journal(g, r).revert;
      if (g.state !== "compensating" || !r || rev?.status !== "open")
        return denied("invalid_state");
      const view = await o.directory(tx, r);
      if (!(await currentPolicy(tx, r))) return denied("policy_changed");
      if (!verifyRevertApproval(view, r, rev.run, (await o.forge.readMemberHead(r)).baseSha, vote))
        return denied("invalid_approval");
      if (!rev.votes.some((v) => isDeepStrictEqual(v, vote))) rev.votes.push(vote);
      return success(g);
    });
  }
  function executeCompensation(id: string) {
    return reserved(id, async (snapshot) => {
      for (const repo of reverseCompensationOrder(snapshot.manifest)) {
        let recovering = false;
        const perform = async (g: ChangeGroup, tx: StoreTransaction, prepare: boolean) => {
          if (g.state !== "compensating") return denied("invalid_state");
          const r = g.manifest.members.find((r) => r.repoId === repo)!;
          const row = journal(g, r);
          const landed = row.receipts.at(-1);
          if (landed?.status !== "landed") return success(g);
          const rev = row.revert;
          if (!rev) return denied("revert_run_required");
          if (rev.status === "landed") return success(g);
          if (prepare) recovering = rev.status === "intent";
          function handoff(outcome: Receipt, reason: string) {
            if (!rev) throw Error("missing revert");
            rev.receipt = outcome;
            rev.status = "handoff_required";
            g.state = "handoff_required";
            g.handoff = { repoId: repo, owners: r.owners, reason };
            return success(g);
          }
          if (recovering)
            return handoff(unknown("missing_revert_receipt"), "missing_revert_receipt");
          if (!isDeepStrictEqual(row.fence, await authority(tx, r))) {
            rev.status = "open";
            return denied("authority_fenced");
          }
          if (!(await currentPolicy(tx, r))) {
            rev.status = "open";
            return denied("policy_changed");
          }
          const view = await o.directory(tx, r);
          const current = (await o.forge.readMemberHead(r)).baseSha;
          if (current !== rev.run.currentLiveHeadSha)
            return handoff({ status: "conflict", reason: "stale_head" }, "stale_head");
          if (
            !hasQuorum(
              view,
              rev.votes.filter((v) => verifyRevertApproval(view, r, rev.run, current, v)),
              r.requiredApprovals,
            )
          ) {
            rev.status = "open";
            return denied("approval_required");
          }
          if (prepare) {
            rev.status = "intent";
            return success(g);
          }
          const outcome = receipt(
            await o.forge.applyRevert(effect(g, r, "apply-revert"), landed.landedSha, rev.run),
          );
          if (outcome.status !== "landed") return handoff(outcome, outcome.reason);
          rev.receipt = outcome;
          rev.status = "landed";
          return success(g);
        };
        for (const prepare of [true, false]) {
          const result = await transact(id, (g, tx) => perform(g, tx, prepare));
          if (!result.ok || result.value.state !== "compensating") return result;
        }
      }
      return transact(id, async (g) => {
        if (g.state !== "compensating") return denied("invalid_state");
        const unresolved = g.members.find((r) => r.status === "unknown");
        if (unresolved) {
          g.state = "handoff_required";
          g.handoff = {
            repoId: unresolved.repoId,
            owners: g.manifest.members.find((r) => r.repoId === unresolved.repoId)!.owners,
            reason: "unknown_merge",
          };
        } else g.state = "compensated";
        return success(g);
      });
    });
  }
  return {
    scope,
    submit,
    submitRuns,
    get,
    list,
    approveGroup,
    resume,
    recordPartialDecision,
    openRevertRuns: openRuns,
    approveRevert,
    executeCompensation,
  };
}
