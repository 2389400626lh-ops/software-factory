import { expect, it } from "vitest";
import { conformance } from "./check-fixture.ts";
import { groupFixture, sha, value } from "./group-fixture.ts";

it("reconciles the landed SHA after restart before compensating a partial group", async () => {
  const f = await groupFixture();
  try {
    await f.prepare();
    f.failure.drop = "z";
    await expect(f.coordinator.resume("group")).rejects.toThrow("reply dropped");
    await f.restart();
    expect(
      value(await f.coordinator.get("group")).members.find((m) => m.repoId === "z")?.status,
    ).toBe("intent");
    f.failure.merge = "a";
    const failed = value(await f.coordinator.resume("group"));
    expect(failed.state).toBe("partial_failed");
    expect(failed.members.find((m) => m.repoId === "z")?.receipts).toEqual([
      { status: "landed", landedSha: sha("d") },
    ]);
    expect(f.calls.merge).toEqual(["z", "a"]);
    expect(failed.members.find((m) => m.repoId === "c")?.status).toBe("skipped");
    const chosen = value(
      await f.coordinator.recordPartialDecision(
        "group",
        failed.partialDigest!,
        "compensate",
        f.actor("operator.user"),
      ),
    );
    const run = chosen.members.find((m) => m.repoId === "z")!.revert!.run;
    const vote = { ...f.vote("z"), ...run };
    expect(
      (
        await f.coordinator.approveRevert("group", {
          ...vote,
          actor: { kind: "bot", id: "test-bot" },
        })
      ).ok,
    ).toBe(false);
    expect(
      (await f.coordinator.approveRevert("group", { ...vote, currentLiveHeadSha: sha("1") })).ok,
    ).toBe(false);
    expect(f.calls.revert).toEqual([]);
    value(await f.coordinator.approveRevert("group", vote));
    expect(value(await f.coordinator.executeCompensation("group")).state).toBe("compensated");
    expect(f.calls.revert).toEqual(["z"]);
    expect(f.calls.merge).toEqual(["z", "a"]);
  } finally {
    await f.cleanup();
  }
});

conformance(
  "temporal",
  "replays v1 under the upgraded registry and recovers a receipt after worker SIGKILL",
);
conformance(
  "change-groups",
  "recovers a landed SHA and compensates confirmed members in reverse order",
);
conformance(
  "solo-absence",
  "boots a SQLite solo installation and recovers a disconnected peer without enterprise services",
);
