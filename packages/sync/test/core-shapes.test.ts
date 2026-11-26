// Core can't import `@agentrail/sync` or `@agentrail/workflow` (both depend on it), so it declares
// the commit shapes itself (ADR-0013, "What changes in core and the store"). These checks hold the
// two declarations together: if either side changes a field, this file stops compiling.
import type * as core from "@agentrail/core";
import { engine } from "@agentrail/core";
import { openSqlite } from "@agentrail/store";
import type * as workflow from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import type * as sync from "../src/index.ts";
import { type CoreLog, type ReplicaCore, SYNC_LIMITS } from "../src/index.ts";
import { notes, sqliteOpen } from "./support.ts";

/** True only when the two types are the same type. */
type Same<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

const shapes = {
  commitRef: true satisfies Same<core.CommitRef, sync.CommitRef>,
  logCommit: true satisfies Same<core.LogCommit, sync.LogCommit>,
  commitStub: true satisfies Same<core.CommitStub, sync.CommitStub>,
  receipt: true satisfies Same<core.CommandReceipt, sync.CommandReceipt>,
  queueRow: true satisfies Same<core.QueueRow, sync.QueueRow>,
  queueChange: true satisfies Same<core.QueueChange, sync.QueueChange>,
  baseline: true satisfies Same<core.Baseline, sync.Baseline>,
  authorityChange: true satisfies Same<core.AuthorityChange, sync.AuthorityChange>,
  ingestResult: true satisfies Same<core.IngestResult, sync.IngestResult>,
  authority: true satisfies Same<core.CoordinatorAuthority, workflow.CoordinatorAuthority>,
  authorityState: true satisfies Same<core.AuthorityState, workflow.AuthorityState>,
  attempt: true satisfies Same<core.EffectAttempt, workflow.EffectAttempt>,
};

describe("core's commit shapes and the sync contract's", () => {
  it("are the same types, field for field", () => {
    expect(Object.values(shapes).every(Boolean)).toBe(true);
  });

  it("core's engine is what SourceLog and ReplicaLog are built over, and its limit is the contract's", async () => {
    const store = await openSqlite(sqliteOpen, ":memory:");
    try {
      const app = engine(store, "writer", notes);
      // The members P2-01b reads, with the contract's types.
      const source = app satisfies CoreLog;
      const replica = app satisfies ReplicaCore;
      expect(typeof source.commits).toBe("function");
      expect(typeof replica.ingestCommit).toBe("function");
      const { COMMIT_LIMITS } = await import("@agentrail/core");
      expect(COMMIT_LIMITS.commitBytes).toBe(SYNC_LIMITS.commitBytes);
    } finally {
      await store.close();
    }
  });
});
