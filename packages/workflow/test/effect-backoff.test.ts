/**
 * P2-24: a `lookup` effect whose call failed in transport (a timeout, a 5xx, a reset connection)
 * may have landed, and may still be landing after the failure came back. Its retry looks first,
 * so it must not look too early: it is requested no sooner than `EffectAmbiguityMs` after the
 * failure, whatever the configured backoff. Core's own hold counts from the start of the call
 * (ADR-0018), which a call that took long to fail has mostly used up.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  EFFECT_AMBIGUITY_MS,
  type Effector,
  type EffectResult,
  type FactoryDocument,
} from "../src/index.ts";
import { REPO, setup } from "./fixture.ts";

/** A workflow whose second stage posts a comment (`lookup`), then marks it done (`idempotent`). */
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
        { id: "ready", kind: "effect", effector: "github.mark_ready" },
      ],
    },
  },
};

const transport = (code: string, message: string): EffectResult => ({
  ok: false,
  error: { code, message },
  retryable: true,
});

type World = Awaited<ReturnType<typeof world>>;

/**
 * A forge where the note's first call takes `takesMs` to fail with a transport error, having
 * landed: its write shows up `visibleInMs` after the failure. Lookups find only what is visible.
 */
async function world(options: {
  takesMs: number;
  visibleInMs: number;
  backoffMs?: number;
  readyFails?: number;
}) {
  const clock = { now: Date.parse("2026-11-25T10:00:00.000Z") };
  const mono = { now: 0 };
  const comments: { key: string; visibleAt: number }[] = [];
  const calls: { key: string; at: number }[] = [];
  let lost = false;
  let readyFails = options.readyFails ?? 0;
  const comment: Effector = {
    name: "github.comment",
    requiresApproval: false,
    guarantee: "lookup",
    async apply(request) {
      const key = request.idempotencyKey;
      if (request.stage.id === "note") calls.push({ key, at: clock.now });
      const url = `https://github.example/${REPO}/issues/42#c1`;
      if (comments.some((c) => c.key === key && c.visibleAt <= clock.now))
        return { ok: true, result: { id: 1, number: 42, url }, externalUrl: url };
      if (request.stage.id === "note" && !lost) {
        lost = true;
        // The request hangs, then the connection is reset; the forge had taken it.
        clock.now += options.takesMs;
        mono.now += options.takesMs;
        comments.push({ key, visibleAt: clock.now + options.visibleInMs });
        return transport("github_transport", "The request timed out.");
      }
      comments.push({ key, visibleAt: clock.now });
      return { ok: true, result: { id: 1, number: 42, url }, externalUrl: url };
    },
  };
  const ready: Effector = {
    name: "github.mark_ready",
    requiresApproval: false,
    guarantee: "idempotent",
    async apply() {
      if (readyFails-- > 0) return transport("github_unavailable", "502 from the forge");
      return { ok: true, result: { ready: true } };
    },
  };
  const t = await setup({
    docs: [noteFlow],
    clock,
    effectors: [comment, ready],
    core: { monotonic: () => mono.now },
    ...(options.backoffMs === undefined
      ? {}
      : { effectRetries: { max: 3, backoffMs: options.backoffMs } }),
  });
  const advance = async (ms: number) => {
    clock.now += ms;
    mono.now += ms;
    await t.drain();
  };
  const runId = await t.submit({ workflow: "acme.note", dedupeKey: "backoff" });
  const key = `${runId}:note:1:github.comment`;
  return {
    t,
    clock,
    advance,
    runId,
    key,
    noteCalls: () => calls.filter((c) => c.key === key),
    written: () => comments.filter((c) => c.key === key).length,
  };
}

/** When the note's retry timer is due, relative to the event that set it. */
async function retryDelay(w: World, key = w.key) {
  const set = (await w.t.events(w.runId)).find(
    (e) =>
      e.type === "timer.set" && (e.payload as { timerId: string }).timerId === `${key}:retry:1`,
  );
  if (!set) throw new Error("no retry timer");
  return Date.parse((set.payload as { fireAt: string }).fireAt) - Date.parse(set.occurredAt);
}

describe("a lookup effect backs off after a transport failure (P2-24)", () => {
  it("posts one comment when the call took 100 s to time out and landed 45 s after that", async () => {
    const w = await world({ takesMs: 100_000, visibleInMs: 45_000 });
    await w.t.drain();
    expect(w.written()).toBe(1);
    expect((await w.t.view(w.runId)).effects[w.key]).toMatchObject({
      status: "failed",
      retryable: true,
      error: { code: "github_transport" },
    });
    // 30 s after the failure (the configured backoff) the write isn't visible yet, and core's
    // hold, two minutes from the call's start, has only 20 s left: a retry then would look, find
    // nothing and post a second comment.
    expect(await retryDelay(w)).toBe(EFFECT_AMBIGUITY_MS);
    await w.advance(30_000);
    expect(w.noteCalls()).toHaveLength(1);
    await w.advance(89_999);
    expect(w.noteCalls()).toHaveLength(1);
    await w.advance(1);
    // Two minutes after the failure the retry looks, and finds the first call's comment.
    expect(w.noteCalls()).toHaveLength(2);
    expect(w.written()).toBe(1);
    const v = await w.t.view(w.runId);
    expect(v.effects[w.key]?.status).toBe("succeeded");
    expect(v.status).toBe("succeeded");
    expect((await w.t.checkLog()).matches).toBe(true);
  });

  it("waits the ambiguity window however short the backoff, and a longer backoff in full", () => {
    return fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 600_000 }),
        fc.integer({ min: 0, max: 200_000 }),
        async (backoffMs, takesMs) => {
          const w = await world({ takesMs, visibleInMs: EFFECT_AMBIGUITY_MS - 1, backoffMs });
          await w.t.drain();
          const delay = await retryDelay(w);
          expect(delay).toBe(Math.max(backoffMs, EFFECT_AMBIGUITY_MS));
          await w.advance(delay);
          // The retry looked only after the first call's write was visible: one comment.
          expect(w.noteCalls()).toHaveLength(2);
          expect(w.written()).toBe(1);
        },
      ),
      { numRuns: 20 },
    );
  });

  it("leaves an idempotent effect's backoff as configured: a repeat is safe at once", async () => {
    const w = await world({ takesMs: 0, visibleInMs: 0, readyFails: 1 });
    await w.t.drain();
    // The note's own retry.
    await w.advance(EFFECT_AMBIGUITY_MS);
    const ready = `${w.runId}:ready:1:github.mark_ready`;
    expect((await w.t.view(w.runId)).effects[ready]).toMatchObject({
      status: "failed",
      retryable: true,
    });
    expect(await retryDelay(w, ready)).toBe(30_000);
    await w.advance(30_000);
    expect((await w.t.view(w.runId)).status).toBe("succeeded");
  });
});
