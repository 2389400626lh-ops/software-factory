import type { StoreTransaction } from "@agentrail/store";
import type { CoordinatorAuthority, LogCommit } from "./commit.ts";
import type { Domain, Json, Views } from "./domain.ts";
import { engine } from "./engine.ts";

/** Reuse normal replica validation and projections inside the enclosing publication transaction. */
export async function replayPrefix<C extends Json, S extends Views>(
  tx: StoreTransaction,
  domain: Domain<C, S>,
  authority: CoordinatorAuthority,
  commits: Iterable<LogCommit> | AsyncIterable<LogCommit>,
  now: number,
) {
  const core = engine(
    { transaction: (f) => f(tx), close: async () => {} },
    "replay",
    domain,
    () => now,
    { role: "replica" },
  );
  const bound = await core.follow(authority);
  if (!bound.ok) throw new Error(bound.error);
  for await (const commit of commits) {
    const result = await core.ingestCommit(commit, authority.coordinator);
    if (!result.ok || !result.inserted)
      throw new Error("invalid replay: " + (!result.ok ? result.error : "duplicate"));
  }
  if (!(await core.baseline())) throw new Error("incomplete baseline");
}
