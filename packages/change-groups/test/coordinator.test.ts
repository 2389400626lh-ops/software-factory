import type { Principal } from "@agentrail/contracts";
import { afterEach, expect, it } from "vitest";
import type { ChangeGroupManifest, Receipt } from "../src/index.ts";
import { fixture, hash, manifest, member, sha, value } from "./fixture.ts";

const cleanups: (() => Promise<void>)[] = [];
async function setup(m: ChangeGroupManifest = manifest) {
  const f = await fixture(m);
  cleanups.push(f.cleanup);
  return f;
}
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});
it("reserves canonically, lands in dependency order and survives SQLite reopen", async () => {
  const f = await setup();
  await f.prepare();
  expect(value(await f.coordinator.resume("group")).state).toBe("succeeded");
  expect(f.calls.acquire).toEqual(["a", "c", "z"]);
  expect(f.calls.merge).toEqual(["z", "a", "c"]);
  expect(f.calls.release).toEqual(["z", "c", "a"]);
  await f.restart();
  const state = value(await f.coordinator.resume("group"));
  expect(state.members.map((r) => r.receipts)).toEqual(
    Array(3).fill([{ status: "landed", landedSha: sha("d") }]),
  );
  expect(state.approvals.length).toBe(3);
  expect(f.calls.merge.length).toBe(3);
});
it("reconciles a lost merge reply against the durable intent before proceeding", async () => {
  const f = await setup();
  await f.prepare();
  f.failure.drop = "z";
  await expect(f.coordinator.resume("group")).rejects.toThrow("reply dropped");
  await f.restart();
  expect(
    value(await f.coordinator.get("group")).members.find((r) => r.repoId === "z")?.status,
  ).toBe("intent");
  expect(value(await f.coordinator.resume("group")).state).toBe("succeeded");
  expect(f.calls.reconcile).toEqual(["z"]);
  expect(f.calls.merge).toEqual(["z", "a", "c"]);
  expect(
    value(await f.coordinator.get("group")).members.find((r) => r.repoId === "z")?.receipts,
  ).toEqual([{ status: "landed", landedSha: sha("d") }]);
});
it("rejects out-of-scope groups and fenced placement generations", async () => {
  const f = await setup();
  expect((await f.coordinator.submit({ ...manifest, cellId: "foreign" })).ok).toBe(false);
  await f.prepare();
  f.location.generation++;
  expect((await f.coordinator.resume("group")).ok).toBe(false);
  expect(f.calls.merge).toEqual([]);
});
it("rechecks digests, identity, live role, exactly bound tier/channel, and distinct voters", async () => {
  const f = await setup({ ...manifest, members: [{ ...member("x"), requiredApprovals: 2 }] });
  value(await f.coordinator.submit(f.m));
  const v = f.vote("x");
  for (const invalid of [
    { ...v, manifestDigest: hash("0") },
    { ...v, riskTier: "low" as const },
    { ...v, channel: "slack" as const },
    f.vote("x", "request.user"),
    f.vote("x", "author.user"),
    f.vote("x", "reader.user"),
    { ...v, proof: f.actor("second.user").proof },
    ...["bot", "coordinator", "system"].map((kind) => ({
      ...v,
      actor: { ...v.actor, kind } as Principal,
    })),
  ])
    expect((await f.coordinator.approveGroup("group", invalid)).ok).toBe(false);
  for (let i = 0; i < 2; i++)
    expect(value(await f.coordinator.approveGroup("group", v)).state).toBe("awaiting_approval");
  f.users[0]!.status = "deactivated";
  expect((await f.coordinator.approveGroup("group", v)).ok).toBe(false);
  expect(value(await f.coordinator.approveGroup("group", f.vote("x", "second.user"))).state).toBe(
    "awaiting_approval",
  );
});
for (const field of ["baseSha", "headSha", "artifactHash"] as const)
  it("invalidates all approvals when an earlier member drifts: " + field, async () => {
    const f = await setup();
    value(await f.coordinator.submit(f.m));
    for (const r of f.m.members.slice(0, 2))
      value(await f.coordinator.approveGroup("group", f.vote(r.repoId)));
    f.heads.get("c")![field] = field === "artifactHash" ? hash("f") : sha("f");
    expect(await f.coordinator.approveGroup("group", f.vote("a"))).toEqual({
      ok: false,
      error: "member_drifted",
    });
    expect(value(await f.coordinator.resume("group")).state).toBe("invalidated");
    expect(f.calls.merge).toEqual([]);
  });
for (const reason of ["generation", "switch", "directory", "drift"])
  it("checks again at submission after proceed: " + reason, async () => {
    const f = await setup();
    await f.prepare();
    if (reason === "generation") f.switches.generation++;
    if (reason === "switch") f.switches.active = true;
    if (reason === "directory") f.users[0]!.status = "deactivated";
    if (reason === "drift") f.heads.get("z")!.baseSha = sha("f");
    expect((await f.coordinator.resume("group")).ok).toBe(false);
    expect(f.calls.merge).toEqual([]);
  });
it("releases an acquired prefix when a reservation fails", async () => {
  const f = await setup();
  await f.prepare();
  f.failure.acquire = "c";
  await expect(f.coordinator.resume("group")).rejects.toThrow("unavailable");
  expect(f.calls.release).toEqual(["a"]);
  expect(f.calls.merge).toEqual([]);
});
it("submits one transaction to the proved backend in atomic mode", async () => {
  const f = await setup({
    ...manifest,
    mode: "atomic",
    members: manifest.members.map((r) => ({ ...r, atomicTransactionBackend: "tx" })),
  });
  const transactions: string[][] = [];
  f.options.atomic = {
    backendId: "tx",
    covers: () => true,
    merge: async (effects) => {
      transactions.push(effects.map((e) => e.member.repoId));
      return new Map(
        effects.map((e) => [
          e.member.repoId,
          { status: "landed", landedSha: sha("d") } satisfies Receipt,
        ]),
      );
    },
    reconcile: async () => new Map(),
  };
  await f.prepare();
  expect(value(await f.coordinator.resume("group")).state).toBe("succeeded");
  expect(transactions).toEqual([["z", "a", "c"]]);
  expect(f.calls.merge).toEqual([]);
});
for (const decision of ["stop", "compensate"] as const)
  it("requires an authenticated decision after second-member conflict: " + decision, async () => {
    const f = await setup();
    await f.prepare();
    f.failure.merge = "a";
    const failed = value(await f.coordinator.resume("group"));
    expect(failed.state).toBe("partial_failed");
    expect(failed.members.map((m) => m.status)).toEqual(["skipped", "landed", "conflict"]);
    expect(f.calls.merge).toEqual(["z", "a"]);
    expect(f.calls.reconcile).toEqual(["a"]);
    await f.restart();
    const operator = f.actor("operator.user"),
      digest = failed.partialDigest!;
    const decide = (d: string, who = operator) =>
      f.coordinator.recordPartialDecision("group", d, decision, who);
    expect((await decide("stale")).ok).toBe(false);
    expect((await decide(digest, f.actor())).ok).toBe(false);
    for (const kind of ["bot", "coordinator", "system"])
      expect(
        (await decide(digest, { ...operator, actor: { ...operator.actor, kind } as Principal })).ok,
      ).toBe(false);
    f.users[1]!.status = "deactivated";
    expect((await decide(digest)).ok).toBe(false);
    f.users[1]!.status = "active";
    const chosen = value(await decide(digest));
    expect(chosen.decision).toMatchObject({
      actor: operator.actor,
      choice: decision,
      partialDigest: digest,
    });
    expect((await decide(digest)).ok).toBe(false);
    if (decision === "stop") {
      expect(chosen.state).toBe("stopped_partial");
      expect(f.calls.open).toEqual([]);
      return;
    }
    expect(f.calls.open).toEqual(["z"]);
    const run = chosen.members.find((m) => m.repoId === "z")!.revert!.run;
    const vote = { ...f.vote("z"), ...run };
    expect((await f.coordinator.executeCompensation("group")).ok).toBe(false);
    for (const invalid of [
      { ...vote, groupId: "other" },
      { ...vote, revertArtifactHash: hash("a") },
      { ...vote, currentLiveHeadSha: sha("1") },
      { ...vote, ...operator },
      { ...vote, ...f.actor("request.user") },
      { ...vote, ...f.actor("author.user") },
      ...["bot", "coordinator", "system"].map((kind) => ({
        ...vote,
        actor: { ...vote.actor, kind } as Principal,
      })),
    ])
      expect((await f.coordinator.approveRevert("group", invalid)).ok).toBe(false);
    f.heads.get("z")!.baseSha = sha("1");
    expect((await f.coordinator.approveRevert("group", vote)).ok).toBe(false);
    f.heads.get("z")!.baseSha = run.currentLiveHeadSha;
    f.users[0]!.status = "deactivated";
    expect((await f.coordinator.approveRevert("group", vote)).ok).toBe(false);
    f.users[0]!.status = "active";
    value(await f.coordinator.approveRevert("group", vote));
    expect(value(await f.coordinator.executeCompensation("group")).state).toBe("compensated");
    expect(f.calls.revert).toEqual(["z"]);
  });
for (const outcome of ["land", "conflict", "stale"])
  it("compensates confirmed commits in reverse order: " + outcome, async () => {
    const f = await setup();
    await f.prepare();
    f.failure.merge = "c";
    const failed = value(await f.coordinator.resume("group"));
    const chosen = value(
      await f.coordinator.recordPartialDecision(
        "group",
        failed.partialDigest!,
        "compensate",
        f.actor("operator.user"),
      ),
    );
    expect(f.calls.open).toEqual(["a", "z"]);
    for (const m of chosen.members)
      if (m.revert)
        value(await f.coordinator.approveRevert("group", { ...f.vote(m.repoId), ...m.revert.run }));
    if (outcome === "conflict") f.failure.revert = "z";
    if (outcome === "stale") f.heads.get("z")!.baseSha = sha("9");
    await f.restart();
    const state = value(await f.coordinator.executeCompensation("group"));
    expect(f.calls.revert).toEqual(outcome === "stale" ? ["a"] : ["a", "z"]);
    expect(state.state).toBe(outcome === "land" ? "compensated" : "handoff_required");
    if (outcome !== "land") {
      expect(state.handoff?.owners).toEqual(["z-owners"]);
      expect(state.members.find((m) => m.repoId === "z")?.revert?.receipt?.status).toBe("conflict");
    }
    expect(state.members.find((m) => m.repoId === "a")?.revert?.receipt).toEqual({
      status: "landed",
      landedSha: sha("f"),
    });
    expect(state.members.map((m) => m.receipts)).toEqual(failed.members.map((m) => m.receipts));
  });
it("stops all subsequent writes on unknown and retains both observations", async () => {
  const f = await setup();
  await f.prepare();
  f.failure.unknown = "a";
  const g = value(await f.coordinator.resume("group"));
  expect(g.state).toBe("partial_failed");
  expect(g.members.map((r) => r.status)).toEqual(["skipped", "landed", "unknown"]);
  expect(g.members.find((r) => r.repoId === "a")?.receipts.length).toBe(2);
  expect(f.calls.merge).toEqual(["z", "a"]);
});
it("refuses a submitted policy that omits a contributor or lowers risk", async () => {
  const f = await setup();
  for (const weaker of [{ contributors: [] }, { riskTier: "low" as const }])
    expect(
      await f.coordinator.submit({
        ...manifest,
        members: manifest.members.map((r) => ({ ...r, ...weaker })),
      }),
    ).toEqual({ ok: false, error: "policy_changed" });
});
it("preserves an unknown response followed by landed evidence and skips dependents", async () => {
  const f = await setup();
  await f.prepare();
  const merge = f.options.forge.mergeMember;
  f.options.forge.mergeMember = async (effect) => {
    const result = await merge(effect);
    return effect.member.repoId === "a" ? { status: "unknown", reason: "unconfirmed" } : result;
  };
  const g = value(await f.coordinator.resume("group"));
  expect(g.state).toBe("partial_failed");
  expect(g.members.find((r) => r.repoId === "a")?.receipts.map((r) => r.status)).toEqual([
    "unknown",
    "landed",
  ]);
  expect(f.calls.merge).toEqual(["z", "a"]);
});
it("enforces channel risk limits even when repository policy lists that channel", async () => {
  const f = await setup({
    ...manifest,
    members: [{ ...member("x"), channels: ["web", "slack", "teams", "mobile_push"] }],
  });
  value(await f.coordinator.submit(f.m));
  for (const channel of ["slack", "teams", "mobile_push"] as const)
    expect((await f.coordinator.approveGroup("group", { ...f.vote("x"), channel })).ok).toBe(false);
  expect(value(await f.coordinator.approveGroup("group", f.vote("x"))).state).toBe("proceeding");
});
