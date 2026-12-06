import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ChangeGroup,
  type ChangeGroupManifest,
  type ChangeGroupMember,
  type CoordinatorOptions,
  createChangeGroupCoordinator,
  type GroupApproval,
  manifestDigest,
  type Receipt,
} from "@agentrail/change-groups";
import { directoryView } from "@agentrail/directory";
import { createPlacementGuard, createPlacementRegistry } from "@agentrail/residency";
import { openSqlite } from "@agentrail/store";

export const sha = (digit: string) => digit.repeat(40);
const hash = (digit: string) => "sha256:" + digit.repeat(64);
const person = (id: string) => ({ kind: "user" as const, id });
export function value(result: { ok: true; value: ChangeGroup } | { ok: false; error: string }) {
  if (!result.ok) throw Error(result.error);
  return result.value;
}
export async function groupFixture() {
  const { open } = process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node");
  const dir = await mkdtemp(join(tmpdir(), "group-"));
  const reopen = () => openSqlite(open, join(dir, "coordinator.sqlite"));
  let store = await reopen();
  const members: ChangeGroupMember[] = ["z", "a", "c"].map((repoId, i, ids) => ({
    repoId,
    dependsOn: i ? [ids[i - 1]!] : [],
    forgeId: "fixture",
    targetRef: "refs/heads/main",
    expectedBaseSha: sha("a"),
    headSha: sha("b"),
    artifactHash: hash("c"),
    owners: ["owners"],
    requester: person("author.user"),
    contributors: [person("author.user")],
    riskTier: "high",
    requiredApprovals: 1,
    channels: ["web"],
  }));
  const scope = { tenantId: "tenant", teamId: "team", cellId: "home" };
  const manifest: ChangeGroupManifest = {
    ...scope,
    schemaVersion: "change-group/v1",
    groupId: "group",
    mode: "ordered",
    members,
  };
  const registry = createPlacementRegistry();
  registry.set({
    ...scope,
    region: "eu",
    generation: 1,
    status: "active",
    allowedRegions: ["eu"],
    updatedAt: "2026-01-01",
  });
  const actor = (id = "review.user") => ({
    actor: person(id),
    proof: { kind: "github" as const, login: id, id: id === "review.user" ? 1 : 2 },
  });
  const directory = directoryView({
    owner: "operator.user",
    users: ["review.user", "operator.user"].map((id) => ({
      id,
      status: "active",
      roles: [id === "review.user" ? "approver" : "admin"],
      identities: [actor(id).proof],
    })),
    groups: [],
    bindings: [],
  });
  const calls = { merge: [] as string[], revert: [] as string[] },
    failure = { drop: "", merge: "" };
  const receipts = new Map<string, Receipt>(),
    bases = new Map<string, string>();
  const options: CoordinatorOptions = {
    ...scope,
    region: "eu",
    store,
    placement: createPlacementGuard(registry),
    directory: async () => directory,
    readMemberPolicy: async (_, key) => members.find((m) => m.repoId === key.repoId),
    scopeKey: (m) => m.repoId,
    readScope: async (_, scopeKey) => ({
      fence: {
        scopeKey,
        epoch: 1,
        transitionId: "initial",
        transitionSeq: 1,
        globalSwitchGen: 0,
        teamSwitchGen: 0,
        mode: "approve",
        policyDigest: hash("d"),
      },
      teamSwitchActive: false,
      globalSwitchActive: false,
      eligible: false,
      reasons: [],
      pendingAudits: 0,
    }),
    acquire: async () => async () => {},
    forge: {
      readMemberHead: async (m) => ({
        baseSha: bases.get(m.repoId) ?? m.expectedBaseSha,
        headSha: m.headSha,
        artifactHash: m.artifactHash,
      }),
      async mergeMember({ member, effectKey }) {
        calls.merge.push(member.repoId);
        const r: Receipt =
          member.repoId === failure.merge
            ? { status: "conflict", reason: "head moved" }
            : { status: "landed", landedSha: sha("d") };
        receipts.set(effectKey, r);
        if (r.status === "landed") bases.set(member.repoId, r.landedSha);
        if (member.repoId === failure.drop) throw Error("reply dropped");
        return r;
      },
      reconcileMember: async ({ effectKey }) =>
        receipts.get(effectKey) ?? { status: "unknown", reason: "no receipt" },
      openRevertRun: async ({ groupId, member }, landedSha) => ({
        groupId,
        repoId: member.repoId,
        currentLiveHeadSha: landedSha,
        revertArtifactHash: hash("e"),
        requester: person("operator.user"),
        contributors: [person("author.user")],
      }),
      async applyRevert({ member }, landed, run) {
        if (bases.get(member.repoId) !== landed || run.currentLiveHeadSha !== landed)
          return { status: "conflict", reason: "stale head" };
        calls.revert.push(member.repoId);
        bases.set(member.repoId, sha("f"));
        return { status: "landed", landedSha: sha("f") };
      },
    },
  };
  let coordinator = createChangeGroupCoordinator(options);
  const vote = (repoId: string): GroupApproval => ({
    ...actor(),
    manifestDigest: manifestDigest(manifest),
    repoId,
    channel: "web",
    riskTier: "high",
  });
  return {
    actor,
    calls,
    failure,
    vote,
    get coordinator() {
      return coordinator;
    },
    async prepare() {
      value(await coordinator.submit(manifest));
      for (const m of members) value(await coordinator.approveGroup("group", vote(m.repoId)));
    },
    async restart() {
      await store.close();
      store = await reopen();
      coordinator = createChangeGroupCoordinator({ ...options, store });
    },
    async cleanup() {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
