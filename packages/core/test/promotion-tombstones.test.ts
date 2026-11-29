import type { ArtifactTombstonedV2Payload } from "@agentrail/contracts";
import { expect, it } from "vitest";
import { engine, promoteIn, resumeIn, tombstoneKey } from "../src/index.ts";
import { coordinator, notes, replica, sync, withPair } from "./notes.ts";

it("accounts for a quarantine whose reference was itself orphaned", () =>
  withPair("sqlite", async (a, b) => {
    const at = 1000,
      by = { kind: "user" as const, id: "test-owner" },
      actor = { kind: "system", component: "retention" };
    const source = coordinator(a, () => at),
      follower = await replica(b, () => at);
    await source.baseline();
    await sync(source, follower);
    const target = { node: "new", key: "test-new" };
    const frozen = (await follower.head())!;
    await b.transaction((tx) =>
      promoteIn(tx, {
        target,
        epoch: 2,
        adopted: frozen,
        missing: [],
        now: at,
        fence: {
          operator: by,
          at: new Date(at).toISOString(),
          confirmed: ["old_coordinator_stopped"],
        },
      }),
    );
    const core = engine(b, "workflow", notes, () => at, {
      identity: { coordinator: target.node, key: target.key },
    });
    const expiry: ArtifactTombstonedV2Payload = {
      refEvent: "writer:98",
      sha256: "sha256:" + "a".repeat(64),
      reason: "retention",
      policy: { class: "transcripts", maxAgeDays: 7 },
      tombstonedAt: new Date(at).toISOString(),
    };
    const stream = "run:r_abc";
    const event = { stream, type: "artifact.tombstoned", typeVersion: 2, payload: expiry, actor };
    await b.transaction((tx) =>
      tx.put("orphan", "test-tail", JSON.stringify({ tombstones: [event] })),
    );
    await expect(b.transaction((tx) => resumeIn(tx, target, by, [], at))).rejects.toThrow(
      "tombstones",
    );
    await core.reconcileTombstones([{ stream, expiry }]);
    expect(
      await b.transaction((tx) => tx.get("authority", "tombstone:2:" + tombstoneKey(event))),
    ).toBe("not_applicable");
    await b.transaction((tx) => resumeIn(tx, target, by, [], at));
    expect((await core.authority()).state).toBe("coordinator");
  }));
