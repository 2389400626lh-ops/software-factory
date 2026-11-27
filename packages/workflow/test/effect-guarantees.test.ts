/**
 * ADR-0018's effect rules (problem 5), on a fake forge that models what makes them necessary: a
 * call that commits at the provider some time after it was made, a reply lost after the write,
 * and lookups that fail. Each "restart" is a second engine and scheduler on the same store, with
 * its own monotonic clock, as a new coordinator process would have.
 */
import { describe, expect, it } from "vitest";
import {
  createScheduler,
  type Effector,
  type EffectRequest,
  type EffectResult,
  type FactoryDocument,
  guaranteeOf,
  scriptedEffectors,
} from "../src/index.ts";
import { owner, REPO, requester, setup } from "./fixture.ts";

type Item = { key: string; effect: string; number: number; visibleAt: number };

/**
 * GitHub as these effects see it. `lookup` effectors look for their key before writing, as the
 * real ones look for their marker; a write becomes visible to lookups at `visibleAt`. The merge is
 * idempotent at the forge: a second merge of the same pull request finds the first.
 */
function fakeForge(clock: { now: number }) {
  const items: Item[] = [];
  const calls: { effect: string; key: string }[] = [];
  const failures = new Map<string, number>();
  const refusals = new Map<string, number>();
  let crash: ((request: EffectRequest) => boolean) | undefined;
  let lost: { when: (request: EffectRequest) => boolean; visibleInMs: number } | undefined;
  let next = 100;
  const url = (n: number) => `https://github.example/${REPO}/pull/${n}`;
  const result = (item: Item, headSha = "a".repeat(40)): EffectResult => ({
    ok: true,
    result:
      item.effect === "github.comment"
        ? { id: item.number, number: 42, url: `${url(42)}#c${item.number}` }
        : item.effect === "github.merge_pull_request"
          ? { number: 100, url: url(100), headSha, status: "merged", mergeSha: "c".repeat(40) }
          : { number: item.number, url: url(item.number), headSha },
    externalUrl: url(item.number),
  });
  function effector(name: string, guarantee: "lookup" | "idempotent"): Effector {
    const merge = name === "github.merge_pull_request";
    return {
      name,
      requiresApproval: merge,
      guarantee,
      async apply(request) {
        calls.push({ effect: name, key: request.idempotencyKey });
        // Refused before it reads anything (a token revoked, a 403): a plain refusal, which
        // says nothing about an earlier call (P2-F33's `linear_refused`, as GitHub would).
        const refusing = refusals.get(name) ?? 0;
        if (refusing > 0) {
          refusals.set(name, refusing - 1);
          return {
            ok: false,
            error: { code: "github_refused", message: "403 from the forge: the token can't read" },
            retryable: false,
          };
        }
        const failing = failures.get(name) ?? 0;
        if (failing > 0) {
          failures.set(name, failing - 1);
          return {
            ok: false,
            error: { code: "github_unavailable", message: "502 from the forge" },
            retryable: true,
          };
        }
        // Idempotent at the receiver: one merge per pull request, whatever the key.
        const earlier = items.find(
          (i) =>
            (merge ? i.effect === name : i.key === request.idempotencyKey) &&
            i.visibleAt <= clock.now,
        );
        const head = request.change?.git.headSha;
        if (earlier) return result(earlier, head);
        const item: Item = {
          key: request.idempotencyKey,
          effect: name,
          number: next++,
          visibleAt: clock.now,
        };
        items.push(item);
        // The coordinator dies after the forge took the call, before it records the result.
        if (crash?.(request)) {
          crash = undefined;
          return new Promise<EffectResult>(() => {});
        }
        // The forge took the call, but the connection dropped before its answer: a transport
        // error, and a write that shows up only later.
        if (lost?.when(request)) {
          item.visibleAt = clock.now + lost.visibleInMs;
          lost = undefined;
          return {
            ok: false,
            error: { code: "github_unavailable", message: "The connection was reset." },
            retryable: true,
          };
        }
        return result(item, head);
      },
    };
  }
  return {
    items,
    calls,
    effectors: [
      effector("github.open_pull_request", "lookup"),
      effector("github.comment", "lookup"),
      effector("github.mark_ready", "idempotent"),
      effector("github.merge_pull_request", "idempotent"),
      effector("github.revert", "lookup"),
    ],
    /** The next `n` calls of `effect` fail before they write anything, as a failed lookup. */
    failLookups(effect: string, n: number) {
      failures.set(effect, n);
    },
    /** The next `n` calls of `effect` are refused before they read or write anything. */
    refuseNext(effect: string, n: number) {
      refusals.set(effect, n);
    },
    crashOn(predicate: (request: EffectRequest) => boolean) {
      crash = predicate;
    },
    /** The next matching call lands, visible `visibleInMs` later, and answers a transport error. */
    loseReplyOn(when: (request: EffectRequest) => boolean, visibleInMs: number) {
      lost = { when, visibleInMs };
    },
    /** The forge commits the write for `key` only at `at` (a slow provider). */
    commitAt(key: string, at: number) {
      for (const item of items) if (item.key === key) item.visibleAt = at;
    },
    written: (effect: string, key?: string) =>
      items.filter((i) => i.effect === effect && (key === undefined || i.key === key)).length,
  };
}

/** A workflow whose second stage posts a comment, an outbox `lookup` effect. */
const noteFlow: FactoryDocument = {
  file: ".factory/workflows/note.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.note", version: 1 },
    spec: {
      artifacts: { triage: { type: "factory/triage" } },
      stages: [
        { id: "triage", kind: "agent", agent: "triager", outputs: ["triage"] },
        { id: "note", kind: "effect", effector: "github.comment", with: { body: "Triaged." } },
      ],
    },
  },
};

/** The first process: a fake monotonic clock, ticked until `ready`, then abandoned (it "died"). */
async function firstProcess(docs: FactoryDocument[] = []) {
  const clock = { now: Date.parse("2026-11-25T10:00:00.000Z") };
  const mono = { now: 0 };
  const forge = fakeForge(clock);
  const t = await setup({
    docs,
    clock,
    effectors: forge.effectors,
    core: { monotonic: () => mono.now },
  });
  /** Time passes for this process: on the wall clock and on its own monotonic one. */
  const advance = async (ms: number) => {
    clock.now += ms;
    mono.now += ms;
    await t.drain();
  };
  return { t, clock, forge, advance };
}

/** A new coordinator process on the same store: a new incarnation, its own monotonic clock. */
async function restart(first: Awaited<ReturnType<typeof firstProcess>>) {
  const mono = { now: 0 };
  const t = await setup({
    store: first.t.store,
    blobs: first.t.blobs,
    clock: first.clock,
    effectors: first.forge.effectors,
    core: { monotonic: () => mono.now },
  });
  const advance = (ms: number) => {
    first.clock.now += ms;
    mono.now += ms;
  };
  return { t, mono, advance };
}

describe("lookup effects wait on the delivering process's own clock (ADR-0018)", () => {
  it("gets one comment when the provider commits it 30 s after a restart", async () => {
    const first = await firstProcess([noteFlow]);
    const { t, forge } = first;
    forge.crashOn((r) => r.stage.id === "note");
    const runId = await t.submit({ workflow: "acme.note", dedupeKey: "note-1" });
    void t.scheduler.tick().catch(() => {});
    // Drive the first process until its delivery of the note is in flight at the forge.
    for (
      let i = 0;
      i < 50 && forge.written("github.comment", `${runId}:note:1:github.comment`) === 0;
      i++
    ) {
      void t.scheduler.tick().catch(() => {});
      await new Promise((r) => setTimeout(r, 2));
    }
    const key = `${runId}:note:1:github.comment`;
    expect(forge.written("github.comment", key)).toBe(1);
    // The process dies. Its row's visibility runs out; the forge commits the comment only 30 s
    // after the new process starts.
    first.clock.now += 300_001;
    const next = await restart(first);
    forge.commitAt(key, first.clock.now + 30_000);
    await next.t.drain();
    expect(forge.written("github.comment", key)).toBe(1);
    // The wait counts on the new process's monotonic clock, from its start.
    next.advance(30_000);
    await next.t.drain();
    expect(
      (await next.t.engine.core.attempts(`${key}@${(await rowCause(next.t, key)) ?? ""}`)).length,
    ).toBe(1);
    next.advance(90_000);
    await next.t.drain();
    expect(forge.written("github.comment", key)).toBe(1);
    const v = await next.t.view(runId);
    expect(v.effects[key]?.status).toBe("succeeded");
    // Both deliveries are on the timeline: effect.started once per attempt.
    const started = (await next.t.events(runId)).filter(
      (e) =>
        e.type === "effect.started" &&
        (e.payload as { idempotencyKey: string }).idempotencyKey === key,
    );
    expect(started).toHaveLength(2);
  });

  it("names the duplicate a commit later than the wait can still cause", async () => {
    const first = await firstProcess([noteFlow]);
    const { t, forge } = first;
    forge.crashOn((r) => r.stage.id === "note");
    const runId = await t.submit({ workflow: "acme.note", dedupeKey: "note-2" });
    const key = `${runId}:note:1:github.comment`;
    for (let i = 0; i < 50 && forge.written("github.comment", key) === 0; i++) {
      void t.scheduler.tick().catch(() => {});
      await new Promise((r) => setTimeout(r, 2));
    }
    first.clock.now += 300_001;
    const next = await restart(first);
    // GitHub takes the first call 150 s after the restart: later than the two-minute wait.
    forge.commitAt(key, first.clock.now + 150_000);
    next.advance(120_000);
    await next.t.drain();
    // The redelivery looked at 120 s, found nothing and posted again: two comments. This is
    // the limit ADR-0018 states for lookup effects, not a bug this test hides.
    expect(forge.written("github.comment", key)).toBe(2);
  });

  it("gets one comment when the call fails with a transport error before its write is visible, though the retry is a new outbox row", async () => {
    const first = await firstProcess([noteFlow]);
    const { t, forge, advance } = first;
    // The comment lands at the forge and shows up 45 s later; the factory sees a reset.
    forge.loseReplyOn((r) => r.stage.id === "note", 45_000);
    const runId = await t.submit({ workflow: "acme.note", dedupeKey: "note-3" });
    await t.drain();
    const key = `${runId}:note:1:github.comment`;
    const calls = () => forge.calls.filter((c) => c.key === key).length;
    const requests = async () =>
      (await t.events(runId)).filter(
        (e) =>
          e.type === "effect.requested" &&
          (e.payload as { idempotencyKey: string }).idempotencyKey === key,
      ).length;
    expect(forge.written("github.comment", key)).toBe(1);
    expect((await t.view(runId)).effects[key]).toMatchObject({ status: "failed", retryable: true });
    // The first call may have landed, so its retry is requested only two minutes after the
    // failure (P2-24), whatever the 30 s backoff says: a new row, which was never attempted
    // itself, and which core holds for two minutes from the first row's call as well. At 30 s
    // its lookup would find nothing and post a second comment.
    await advance(30_000);
    expect(await requests()).toBe(1);
    expect(calls()).toBe(1);
    await advance(89_999);
    expect(await requests()).toBe(1);
    expect(calls()).toBe(1);
    await advance(1);
    expect(await requests()).toBe(2);
    expect(calls()).toBe(2);
    expect(forge.written("github.comment", key)).toBe(1);
    expect((await t.view(runId)).effects[key]?.status).toBe("succeeded");
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("holds the retry's row from a new process's start when the first call was an earlier process's", async () => {
    const first = await firstProcess([noteFlow]);
    const { t, forge, advance } = first;
    forge.loseReplyOn((r) => r.stage.id === "note", 45_000);
    const runId = await t.submit({ workflow: "acme.note", dedupeKey: "note-4" });
    await t.drain();
    const key = `${runId}:note:1:github.comment`;
    const calls = () => forge.calls.filter((c) => c.key === key).length;
    // The coordinator restarts while the retry waits out the two minutes after the failure.
    await advance(30_000);
    expect(calls()).toBe(1);
    const next = await restart(first);
    next.advance(119_999);
    await next.t.drain();
    expect(calls()).toBe(1);
    next.advance(1);
    await next.t.drain();
    expect(calls()).toBe(2);
    expect(forge.written("github.comment", key)).toBe(1);
    expect((await next.t.view(runId)).effects[key]?.status).toBe("succeeded");
  });

  it("redelivers an idempotent merge at once after a restart, and it merges once", async () => {
    const first = await firstProcess();
    const { t, forge } = first;
    forge.crashOn((r) => r.effect === "github.merge_pull_request");
    const runId = await t.submit();
    await t.drain();
    expect((await t.decide(runId, "approve")).ok).toBe(true);
    for (let i = 0; i < 100 && forge.written("github.merge_pull_request") === 0; i++) {
      void t.scheduler.tick().catch(() => {});
      await new Promise((r) => setTimeout(r, 2));
    }
    expect(forge.written("github.merge_pull_request")).toBe(1);
    first.clock.now += 300_001;
    const next = await restart(first);
    // No wait: the monotonic clock hasn't moved.
    await next.t.drain();
    expect(forge.written("github.merge_pull_request")).toBe(1);
    expect(forge.calls.filter((c) => c.effect === "github.merge_pull_request")).toHaveLength(2);
    const v = await next.t.view(runId);
    expect(v.merged).toBeDefined();
  });
});

describe("an outcome a lookup can't settle goes to a person (ADR-0018)", () => {
  it("blocks the run after three failed lookups, and retry re-requests it under the same key, across restarts", async () => {
    const first = await firstProcess();
    const { t, forge } = first;
    forge.failLookups("github.open_pull_request", 3);
    const runId = await t.submit();
    await t.drain();
    // Each retry is requested two minutes after the failure before it (the 30 s and 60 s
    // backoffs are shorter than the ambiguity window), and looks then: at 120 s and at 240 s.
    for (const ms of [30_000, 90_000, 60_000, 60_000]) await first.advance(ms);
    const key = `${runId}:open_pr:1:github.open_pull_request`;
    expect(forge.calls.filter((c) => c.key === key)).toHaveLength(3);
    let v = await t.view(runId);
    expect(v.status).toBe("blocked");
    expect(v.current).toMatchObject({ kind: "blocked", reason: "outcome_unknown", effect: key });
    const blocked = (await t.events(runId)).filter((e) => e.type === "run.status_changed").at(-1)
      ?.payload as { reason?: string; blocked?: { effect?: string } };
    expect(blocked).toMatchObject({ reason: "outcome_unknown", blocked: { effect: key } });
    const failed = (await t.events(runId)).filter((e) => e.type === "effect.failed");
    expect(failed.map((e) => (e.payload as { error: { code: string } }).error.code)).toEqual([
      "github_unavailable",
      "github_unavailable",
      "outcome_unknown",
    ]);
    expect(forge.written("github.open_pull_request")).toBe(0);

    // The block survives a restart.
    const next = await restart(first);
    v = await next.t.view(runId);
    expect(v.current).toMatchObject({ kind: "blocked", reason: "outcome_unknown", effect: key });
    // Retry names the effect; it is requested again under the same idempotency key.
    const retried = await next.t.coordinator.act(
      runId,
      { kind: "retry", effect: key },
      owner,
      "retry-effect-1",
    );
    expect(retried).toEqual({ ok: true, value: undefined });
    const requested = (await next.t.events(runId)).filter((e) => e.type === "effect.requested");
    expect(requested.at(-1)?.payload).toMatchObject({ idempotencyKey: key });

    // The retry survives a restart too, and its key lands once.
    const third = await restart(first);
    const before = (await third.t.events(runId)).length;
    expect(
      await third.t.coordinator.act(runId, { kind: "retry", effect: key }, owner, "retry-effect-1"),
    ).toEqual({ ok: true, value: undefined });
    expect((await third.t.events(runId)).length).toBe(before);
    // The retried effect's row waits out the earlier tries, from this process's start.
    await third.t.drain();
    expect(forge.calls.filter((c) => c.key === key)).toHaveLength(3);
    third.advance(120_000);
    await third.t.drain();
    v = await third.t.view(runId);
    expect(v.effects[key]?.status).toBe("succeeded");
    expect(v.current).toMatchObject({ kind: "approval", stage: { id: "review" } });
    expect(forge.written("github.open_pull_request", key)).toBe(1);
    expect((await third.t.checkLog()).matches).toBe(true);
  });

  it("resolves a plain retry of a run blocked as outcome_unknown to the stored effect (H4)", async () => {
    const first = await firstProcess();
    const { t, forge } = first;
    forge.failLookups("github.open_pull_request", 3);
    const runId = await t.submit();
    await t.drain();
    // Each try comes two minutes after the failure before it (P2-F16, P2-24).
    for (const ms of [30_000, 90_000, 60_000, 60_000]) await first.advance(ms);
    const key = `${runId}:open_pr:1:github.open_pull_request`;
    expect((await t.view(runId)).current).toMatchObject({ reason: "outcome_unknown", effect: key });
    // A person presses retry without naming the effect: the same key, not a new attempt.
    expect(await t.coordinator.act(runId, { kind: "retry" }, owner, "plain-retry-1")).toEqual({
      ok: true,
      value: undefined,
    });
    const requested = (await t.events(runId)).filter((e) => e.type === "effect.requested");
    expect(requested.at(-1)?.payload).toMatchObject({ idempotencyKey: key });
    // The retried row is held two minutes from the effect's last try, like any redelivery.
    await first.advance(120_000);
    const v = await t.view(runId);
    expect(v.effects[key]?.status).toBe("succeeded");
    expect(v.attempts.open_pr).toBe(1);
    expect(Object.keys(v.effects).some((k) => k.includes(":open_pr:2:"))).toBe(false);
    expect(forge.written("github.open_pull_request")).toBe(1);
    expect(v.current).toMatchObject({ kind: "approval", stage: { id: "review" } });
  });

  it("gives a retried effect three more tries before it blocks again", async () => {
    const first = await firstProcess();
    const { t, forge } = first;
    forge.failLookups("github.open_pull_request", 5);
    const runId = await t.submit();
    await t.drain();
    const waits = [30_000, 90_000, 60_000, 60_000];
    for (const ms of waits) await first.advance(ms);
    const key = `${runId}:open_pr:1:github.open_pull_request`;
    expect((await t.view(runId)).current).toMatchObject({ reason: "outcome_unknown" });
    expect((await t.act(runId, { kind: "retry", effect: key }, owner)).ok).toBe(true);
    await t.drain();
    // Two more failures are retried; the third try after the retry succeeds.
    expect((await t.view(runId)).status).toBe("running");
    for (const ms of [120_000, ...waits]) await first.advance(ms);
    expect(forge.calls.filter((c) => c.key === key)).toHaveLength(6);
    expect((await t.view(runId)).current).toMatchObject({ kind: "approval" });
    expect(forge.written("github.open_pull_request", key)).toBe(1);
  });

  it("records an effect nobody waits on as outcome_unknown for the Inbox, without blocking", async () => {
    const first = await firstProcess();
    const { t, forge, advance } = first;
    // The issue status comment after triage is an outbox effect the run doesn't wait for.
    forge.failLookups("github.comment", 1);
    const runId = await t.submit();
    await t.drain();
    const failed = (await t.events(runId)).find((e) => e.type === "effect.failed");
    expect(failed?.payload).toMatchObject({
      effect: "github.comment",
      retryable: false,
      error: { code: "outcome_unknown" },
    });
    const v = await t.view(runId);
    expect(v.status).toBe("awaiting_approval");
    // A person may still retry it by its key.
    if (!failed) throw new Error("no failed effect");
    const key = (failed.payload as { idempotencyKey: string }).idempotencyKey;
    expect((await t.act(runId, { kind: "retry", effect: key }, owner)).ok).toBe(true);
    await t.drain();
    // The retry's row looks two minutes after the first try, which may have landed.
    expect((await t.view(runId)).effects[key]?.status).toBe("requested");
    await advance(120_000);
    expect((await t.view(runId)).effects[key]?.status).toBe("succeeded");
  });

  it("blocks outcome_unknown when a lookup is refused after an earlier try may have landed (P2-F38)", async () => {
    const first = await firstProcess();
    const { t, forge } = first;
    // The first try lands at the forge, and its answer is lost: it may have landed.
    forge.loseReplyOn((r) => r.effect === "github.open_pull_request", 0);
    const runId = await t.submit();
    await t.drain();
    const key = `${runId}:open_pr:1:github.open_pull_request`;
    expect(forge.written("github.open_pull_request", key)).toBe(1);
    // The retry is refused before it can look: that says nothing about the first try.
    forge.refuseNext("github.open_pull_request", 1);
    await first.advance(120_000);
    expect(forge.calls.filter((c) => c.key === key)).toHaveLength(2);
    let v = await t.view(runId);
    expect(v.status).toBe("blocked");
    expect(v.current).toMatchObject({ kind: "blocked", reason: "outcome_unknown", effect: key });
    const blocked = (await t.events(runId)).filter((e) => e.type === "run.status_changed").at(-1)
      ?.payload as { reason?: string; blocked?: { effect?: string } };
    expect(blocked).toMatchObject({ reason: "outcome_unknown", blocked: { effect: key } });
    const failed = (await t.events(runId)).filter((e) => e.type === "effect.failed");
    expect(failed.map((e) => (e.payload as { error: { code: string } }).error.code)).toEqual([
      "github_unavailable",
      "outcome_unknown",
    ]);
    expect(
      (failed.at(-1)?.payload as { error: { message: string } } | undefined)?.error.message,
    ).toContain("403 from the forge");
    // A person checks and retries: its lookup finds the first try's pull request.
    expect((await t.act(runId, { kind: "retry", effect: key }, owner)).ok).toBe(true);
    await first.advance(120_000);
    v = await t.view(runId);
    expect(v.effects[key]?.status).toBe("succeeded");
    expect(v.current).toMatchObject({ kind: "approval", stage: { id: "review" } });
    expect(forge.written("github.open_pull_request", key)).toBe(1);
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("blocks outcome_unknown when a redelivery of the same try is refused after a crash", async () => {
    const first = await firstProcess();
    const { t, forge } = first;
    // The forge takes the first delivery of the pull request, and the process dies before it
    // records the answer. The new process redelivers the same try, and that delivery is refused
    // before it can look: the first may have landed, so it is no plain failure.
    forge.crashOn((r) => r.effect === "github.open_pull_request");
    const runId = await t.submit();
    const key = `${runId}:open_pr:1:github.open_pull_request`;
    void t.scheduler.tick().catch(() => {});
    for (let i = 0; i < 50 && forge.written("github.open_pull_request", key) === 0; i++) {
      void t.scheduler.tick().catch(() => {});
      await new Promise((r) => setTimeout(r, 2));
    }
    expect(forge.written("github.open_pull_request", key)).toBe(1);
    first.clock.now += 300_001;
    forge.refuseNext("github.open_pull_request", 1);
    const next = await restart(first);
    await next.t.drain();
    next.advance(120_000);
    await next.t.drain();
    const events = await next.t.events(runId);
    const ofKey = (type: string) =>
      events.filter(
        (e) => e.type === type && (e.payload as { idempotencyKey?: string }).idempotencyKey === key,
      );
    expect(ofKey("effect.started").length).toBeGreaterThanOrEqual(2);
    const v = await next.t.view(runId);
    expect(v.status).toBe("blocked");
    expect(v.current).toMatchObject({ kind: "blocked", reason: "outcome_unknown", effect: key });
    expect(forge.written("github.open_pull_request", key)).toBe(1);
    expect((await next.t.checkLog()).matches).toBe(true);
  });

  it("fails the run when a lookup's first try is refused, as before (P2-F38)", async () => {
    const first = await firstProcess();
    const { t, forge } = first;
    forge.refuseNext("github.open_pull_request", 1);
    const runId = await t.submit();
    await t.drain();
    const v = await t.view(runId);
    expect(v.status).toBe("failed");
    const failed = (await t.events(runId)).filter((e) => e.type === "effect.failed");
    expect(failed.map((e) => e.payload)).toEqual([
      expect.objectContaining({ error: expect.objectContaining({ code: "github_refused" }) }),
    ]);
    expect(
      (await t.events(runId)).some(
        (e) =>
          e.type === "run.status_changed" &&
          (e.payload as { reason?: string }).reason === "outcome_unknown",
      ),
    ).toBe(false);
    expect(forge.written("github.open_pull_request")).toBe(0);
  });

  it("fails the run when an idempotent effect is refused after a failed try, as before (P2-F38)", async () => {
    const readyFlow: FactoryDocument = {
      file: ".factory/workflows/ready.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "acme.ready", version: 1 },
        spec: {
          artifacts: { triage: { type: "factory/triage" } },
          stages: [
            { id: "triage", kind: "agent", agent: "triager", outputs: ["triage"] },
            { id: "ready", kind: "effect", effector: "github.mark_ready", with: {} },
          ],
        },
      },
    };
    const first = await firstProcess([readyFlow]);
    const { t, forge } = first;
    forge.failLookups("github.mark_ready", 1);
    const runId = await t.submit({ workflow: "acme.ready", dedupeKey: "ready-1" });
    await t.drain();
    expect(forge.calls.filter((c) => c.effect === "github.mark_ready")).toHaveLength(1);
    forge.refuseNext("github.mark_ready", 1);
    await first.advance(30_000);
    expect(forge.calls.filter((c) => c.effect === "github.mark_ready")).toHaveLength(2);
    expect((await t.view(runId)).status).toBe("failed");
    const failed = (await t.events(runId)).filter((e) => e.type === "effect.failed");
    expect(failed.map((e) => (e.payload as { error: { code: string } }).error.code)).toEqual([
      "github_unavailable",
      "github_refused",
    ]);
  });

  it("refuses a retry of an effect whose outcome is known", async () => {
    const first = await firstProcess();
    const runId = await first.t.submit();
    await first.t.drain();
    const key = `${runId}:open_pr:1:github.open_pull_request`;
    const r = await first.t.act(runId, { kind: "retry", effect: key }, requester);
    expect(r).toMatchObject({ ok: false, error: { code: "not_applicable" } });
  });
});

describe("a store this coordinator may not write", () => {
  it("dispatches nothing, fires nothing and settles, rather than spinning", async () => {
    const clock = { now: Date.parse("2026-11-25T10:00:00.000Z") };
    const forge = fakeForge(clock);
    forge.failLookups("github.open_pull_request", 1);
    const first = await setup({
      clock,
      effectors: forge.effectors,
      core: { identity: { coordinator: "mini", key: "test-key-mini" } },
    });
    const runId = await first.submit();
    await first.drain();
    // A retry of the pull request is due in 30 s.
    const calls = forge.calls.length;
    const events = (await first.events()).length;
    // The same store under another coordinator's identity: a copied store is not a second
    // coordinator. Core refuses its dispatch, timers and lease grants.
    const other = await setup({
      store: first.store,
      blobs: first.blobs,
      clock,
      effectors: forge.effectors,
      core: { identity: { coordinator: "laptop", key: "test-key-laptop" } },
    });
    expect((await other.engine.core.authority()).state).toBe("replica");
    clock.now += 31_000;
    expect(await other.engine.core.dispatch(async () => null)).toEqual({
      status: "idle",
      refused: "not-authority",
    });
    expect(await other.scheduler.tick()).toBe(false);
    await other.drain();
    expect(forge.calls.length).toBe(calls);
    expect((await other.events()).length).toBe(events);
    expect((await other.view(runId)).current.kind).toBe("effect");
  });
});

describe("an effector passed without its declaration (M6)", () => {
  it("is refused at startup when it requires approval; without approval it reads as lookup", async () => {
    const scripted = scriptedEffectors();
    const undeclared = scripted.map(({ guarantee: _g, ...rest }) => rest) as Effector[];
    // As a composition root that drops the declarations would pass them.
    await expect(setup({ effectors: undeclared })).rejects.toThrow(
      /github\.merge_pull_request requires approval, so it must declare its guarantee/,
    );
    // The engine alone (no scheduler) reads an undeclared approval effector cautiously.
    const t = await setup();
    const deps = {
      effectors: {
        requiresApproval: (name: string) => name === "custom.deploy",
        guarantee: () => undefined,
      },
    };
    expect(guaranteeOf(deps, "custom.deploy")).toBe("lookup");
    expect(guaranteeOf(deps, "custom.note")).toBe("lookup");
    expect(guaranteeOf(t.engine.deps, "github.merge_pull_request")).toBe("idempotent");
  });

  it("keeps a declared merge's checks_pending wait, past the three tries a lookup gets", async () => {
    // As `factory up` passes the engine its effectors: names, approval needs and guarantees.
    const scripted = scriptedEffectors();
    const shapes = scripted.map((e) => ({ ...e }) as Effector);
    const t = await setup({ effectors: shapes });
    t.engine.deps.mergeChecksPollMs = 10_000;
    t.engine.deps.mergeChecksMs = 55_000;
    const merge = shapes.find((e) => e.name === "github.merge_pull_request");
    if (!merge) throw new Error("no merge effector");
    let pending = 4;
    const apply = merge.apply.bind(merge);
    (merge as { apply: Effector["apply"] }).apply = async (req, signal) =>
      pending-- > 0
        ? {
            ok: false,
            error: { code: "checks_pending", message: "Required checks still pending." },
            retryable: true,
          }
        : apply(req, signal);
    const runId = await t.submit();
    await t.drain();
    expect((await t.decide(runId, "approve")).ok).toBe(true);
    await t.drain();
    // Four pending answers, more than the three tries a lookup gets: still waiting, not blocked.
    for (let i = 0; i < 4; i++) {
      expect((await t.view(runId)).status).toBe("applying");
      t.clock.now += 10_000;
      await t.drain();
    }
    const v = await t.view(runId);
    expect(v.current.kind).not.toBe("blocked");
    expect(v.merged).toBeDefined();
    const failed = (await t.events(runId)).filter((e) => e.type === "effect.failed");
    expect(failed.map((e) => (e.payload as { error: { code: string } }).error.code)).not.toContain(
      "outcome_unknown",
    );
  });
});

describe("startup", () => {
  it("refuses an effector declared lookup that requires approval", async () => {
    const t = await setup();
    const bad: Effector = {
      name: "github.merge_pull_request",
      requiresApproval: true,
      guarantee: "lookup",
      apply: async () => ({ ok: true, result: {} }),
    };
    expect(() =>
      createScheduler({
        engine: t.engine,
        executor: t.executor,
        gates: t.gates,
        effectors: [bad],
        resolveRepo: async () => ({ ok: false, error: { code: "x", message: "x" } }),
        workerId: "w",
      }),
    ).toThrow(/must be idempotent/);
  });
});

/** The event id that enqueued `key`'s current outbox row. */
async function rowCause(t: Awaited<ReturnType<typeof setup>>, key: string) {
  const events = await t.events();
  return events
    .filter(
      (e) =>
        e.type === "effect.requested" &&
        (e.payload as { idempotencyKey: string }).idempotencyKey === key,
    )
    .at(-1)?.id;
}
