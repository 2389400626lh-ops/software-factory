/**
 * How a verify-only run ends: a merge or a close becomes `change.resolved` plus the run's final
 * status change (merged → succeeded, closed → rejected), recorded once whoever reports it.
 */
import { type FactoryEvent, validate } from "@agentrail/contracts";
import { projectLedger } from "@agentrail/ledger";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  baseConfigLoader,
  createPullRequestVerifier,
  memoryVerifyLog,
  resolvePullRequest,
  runStateOf,
  verifyRunIdFor,
} from "../src/index.ts";
import {
  type FixtureRepo,
  factoryFiles,
  fakeGitHub,
  fakePull,
  fixtureRepo,
  parseFactoryDir,
  SLUG,
} from "./support.ts";

let repo: FixtureRepo;
let base: string;
beforeEach(async () => {
  repo = await fixtureRepo();
  base = await repo.commit(factoryFiles());
});
afterEach(async () => {
  await repo.dispose();
});

/** Verifies PR #7 once, so there is a run waiting on a merge. */
async function verifiedRun() {
  const head = await repo.commit({ "src/app.txt": "two\n" });
  const gh = await fakeGitHub(repo, [
    await fakePull(repo, { number: 7, base, head, labels: ["factory:verify"] }),
  ]);
  const log = memoryVerifyLog("test");
  const verify = createPullRequestVerifier({
    github: gh.client(),
    loadConfig: baseConfigLoader(parseFactoryDir),
    log,
    verifier: { isolation: "local" },
  });
  try {
    const result = await verify(
      { repo: SLUG, number: 7, headSha: head },
      { signal: AbortSignal.timeout(60_000) },
    );
    if (!result.ok || result.value.status !== "verified") throw new Error("not verified");
    return { log, head, artifactHash: result.value.artifactHash };
  } finally {
    await gh.close();
  }
}

const lastStatus = (events: readonly FactoryEvent[]) => runStateOf(events).status;

describe("resolvePullRequest", () => {
  it("ends a merged PR's run as succeeded, once, with valid events and an accepted ledger entry", async () => {
    const { log, head, artifactHash } = await verifiedRun();
    const runId = await verifyRunIdFor("github.com", SLUG, 7);
    expect(lastStatus(log.events)).toBe("awaiting_approval");

    const merged = {
      repo: SLUG,
      number: 7,
      resolution: "merged" as const,
      headSha: head,
      artifactHash,
      observedVia: "poll" as const,
    };
    const first = await resolvePullRequest(log, merged);
    expect(first).toEqual({ ok: true, value: { status: "resolved", runId, to: "succeeded" } });
    const count = log.events.length;
    expect(log.events.slice(-2).map((e) => e.type)).toEqual([
      "change.resolved",
      "run.status_changed",
    ]);
    for (const e of log.events) expect(validate("Event", e).ok).toBe(true);
    expect(lastStatus(log.events)).toBe("succeeded");

    // Reported again (a webhook after the poller, a retry): nothing new.
    const again = await resolvePullRequest(log, merged);
    expect(again.ok).toBe(true);
    expect(log.events.length).toBe(count);

    const [entry] = projectLedger(log.events);
    expect(entry?.outcome.value).toBe("accepted_untouched");
  });

  it("ends a closed PR's run as rejected", async () => {
    const { log, head } = await verifiedRun();
    const out = await resolvePullRequest(log, {
      repo: SLUG,
      number: 7,
      resolution: "closed",
      headSha: head,
      observedVia: "poll",
    });
    expect(out.ok && out.value.status === "resolved" && out.value.to).toBe("rejected");
    expect(lastStatus(log.events)).toBe("rejected");
    for (const e of log.events) expect(validate("Event", e).ok).toBe(true);
  });

  it("does nothing for a PR the factory never verified", async () => {
    const log = memoryVerifyLog("test");
    const out = await resolvePullRequest(log, {
      repo: SLUG,
      number: 99,
      resolution: "merged",
      headSha: "a".repeat(40),
      observedVia: "poll",
    });
    expect(out.ok && out.value.status).toBe("no_run");
    expect(log.events).toEqual([]);
  });
});
