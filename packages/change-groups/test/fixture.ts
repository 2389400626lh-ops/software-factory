import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Principal, Role, User } from "@agentrail/contracts";
import { directoryView } from "@agentrail/directory";
import { createPlacementGuard } from "@agentrail/residency";
import { openSqlite } from "@agentrail/store";
import {
  type Actor,
  type ChangeGroup,
  type ChangeGroupManifest,
  type ChangeGroupMember,
  type CoordinatorOptions,
  createChangeGroupCoordinator,
  type GroupApproval,
  manifestDigest,
  type Receipt,
} from "../src/index.ts";

export const sha = (digit: string) => digit.repeat(40);
export const hash = (digit: string) => "sha256:" + digit.repeat(64);
export const person = (id: string): Principal => ({ kind: "user", id });
export function member(repoId: string, dependsOn: string[] = []): ChangeGroupMember {
  return {
    repoId,
    dependsOn,
    forgeId: "forge",
    targetRef: "refs/heads/main",
    expectedBaseSha: sha("a"),
    headSha: sha("b"),
    artifactHash: hash("c"),
    owners: [repoId + "-owners"],
    requester: person("request.user"),
    contributors: [person("author.user")],
    riskTier: "high",
    requiredApprovals: 1,
    channels: ["web"],
  };
}
export const manifest: ChangeGroupManifest = {
  schemaVersion: "change-group/v1",
  tenantId: "tenant",
  teamId: "team",
  cellId: "cell",
  groupId: "group",
  mode: "ordered",
  members: [member("c", ["a"]), member("z"), member("a", ["z"])],
};
export function value(result: { ok: true; value: ChangeGroup } | { ok: false; error: string }) {
  if (!result.ok) throw Error(result.error);
  return result.value;
}
export async function fixture(m = manifest) {
  const dir = await mkdtemp(join(tmpdir(), "change-groups-"));
  const path = join(dir, "store");
  const { open } = process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node");
  let store = await openSqlite(open, path);
  const users: User[] = [
    "review.user",
    "operator.user",
    "request.user",
    "author.user",
    "reader.user",
    "second.user",
  ].map((id, i) => ({
    id,
    status: "active",
    roles: [(["approver", "admin", "admin", "approver", "viewer", "approver"] as Role[])[i]!],
    identities: [{ kind: "github", id: i + 1, login: "user" + i }],
  }));
  function actor(id = "review.user"): Actor {
    return { actor: person(id), proof: users.find((u) => u.id === id)!.identities[0]! };
  }
  const calls = {
    acquire: [] as string[],
    release: [] as string[],
    merge: [] as string[],
    reconcile: [] as string[],
    open: [] as string[],
    revert: [] as string[],
  };
  const heads = new Map(
    m.members.map((r) => [
      r.repoId,
      { baseSha: r.expectedBaseSha, headSha: r.headSha, artifactHash: r.artifactHash },
    ]),
  );
  const remote = new Map<string, Receipt>();
  const failure = { merge: "", unknown: "", drop: "", revert: "", acquire: "" };
  const switches = { generation: 0, active: false };
  const location = { cellId: m.cellId, generation: 1 };
  const options: CoordinatorOptions = {
    tenantId: m.tenantId,
    teamId: m.teamId,
    cellId: m.cellId,
    region: "home",
    store,
    placement: createPlacementGuard({
      lookup: () => ({
        ...location,
        tenantId: m.tenantId,
        teamId: m.teamId,
        region: "home",
        allowedRegions: ["home"],
        status: "active",
        updatedAt: "2026-01-01T00:00:00Z",
      }),
    }),
    directory: async () =>
      directoryView({ owner: "operator.user", users, groups: [], bindings: [] }),
    readMemberPolicy: async (_tx, key) =>
      m.members.find(
        (r) =>
          r.repoId === key.repoId &&
          r.forgeId === key.forgeId &&
          r.headSha === key.headSha &&
          r.artifactHash === key.artifactHash &&
          r.targetRef === key.targetRef,
      ),
    scopeKey: (r) => r.repoId,
    readScope: async (_tx, key) => ({
      fence: {
        scopeKey: key,
        epoch: 1,
        transitionId: "initial",
        transitionSeq: 1,
        globalSwitchGen: switches.generation,
        teamSwitchGen: 0,
        mode: "approve",
        policyDigest: hash("d"),
      },
      teamSwitchActive: false,
      globalSwitchActive: switches.active,
      eligible: false,
      reasons: [],
      pendingAudits: 0,
    }),
    acquire: async (repo) => {
      calls.acquire.push(repo);
      if (repo === failure.acquire) throw Error("unavailable");
      return async () => {
        calls.release.push(repo);
      };
    },
    forge: {
      readMemberHead: async (r) => ({ ...heads.get(r.repoId)! }),
      mergeMember: async ({ member: r, effectKey }) => {
        calls.merge.push(r.repoId);
        const live = heads.get(r.repoId)!;
        const res: Receipt =
          r.repoId === failure.merge ||
          live.baseSha !== r.expectedBaseSha ||
          live.headSha !== r.headSha ||
          live.artifactHash !== r.artifactHash
            ? { status: "conflict", reason: "precondition" }
            : r.repoId === failure.unknown
              ? { status: "unknown", reason: "no_reply" }
              : { status: "landed", landedSha: sha("d") };
        remote.set(effectKey, res);
        if (res.status === "landed") live.baseSha = res.landedSha;
        if (r.repoId === failure.drop) throw Error("reply dropped");
        return res;
      },
      reconcileMember: async (e) => {
        calls.reconcile.push(e.member.repoId);
        return remote.get(e.effectKey) ?? { status: "unknown", reason: "missing" };
      },
      openRevertRun: async ({ groupId, member: r }, landed) => {
        calls.open.push(r.repoId);
        if (landed !== sha("d")) throw Error("wrong landed commit");
        return {
          groupId,
          repoId: r.repoId,
          revertArtifactHash: hash("e"),
          currentLiveHeadSha: heads.get(r.repoId)!.baseSha,
          requester: person("operator.user"),
          contributors: [person("author.user")],
        };
      },
      applyRevert: async ({ member: r }, landed, run) => {
        calls.revert.push(r.repoId);
        if (
          landed !== sha("d") ||
          run.currentLiveHeadSha !== heads.get(r.repoId)!.baseSha ||
          r.repoId === failure.revert
        )
          return { status: "conflict", reason: "revert conflict" };
        heads.get(r.repoId)!.baseSha = sha("f");
        return { status: "landed", landedSha: sha("f") };
      },
    },
  };
  let coordinator = createChangeGroupCoordinator(options);
  const vote = (repoId: string, id = "review.user"): GroupApproval => ({
    ...actor(id),
    manifestDigest: manifestDigest(m),
    repoId,
    channel: "web",
    riskTier: "high",
  });
  return {
    m,
    options,
    actor,
    users,
    calls,
    heads,
    failure,
    switches,
    location,
    vote,
    get coordinator() {
      return coordinator;
    },
    async prepare() {
      value(await coordinator.submit(m));
      for (const r of m.members) value(await coordinator.approveGroup(m.groupId, vote(r.repoId)));
    },
    async restart() {
      await store.close();
      store = await openSqlite(open, path);
      options.store = store;
      coordinator = createChangeGroupCoordinator(options);
    },
    async cleanup() {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
