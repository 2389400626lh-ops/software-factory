// A domain shaped like the run domain's `lookup` effects (packages/workflow/src/domain.ts): a
// post is made by an outbox effect; a failure that may have landed is recorded, and a timer asks
// for the post again, in a new outbox row under the same effect key. Phase 1 ran this domain to
// write packages/store/test/fixtures/phase1-retry-store.json (phase1-retry.gen.ts): its engine
// read only an intent's `key` and `request`, so the rows it wrote say nothing about waiting.
import type { Command, Domain, Effect, Json } from "../src/index.ts";

export type Post =
  | { op: "post"; id: string; text: string }
  | { op: "result"; id: string; result: Json }
  | { op: "again"; id: string };
type Status = { text: string; status: "requested" | "failed" | "done"; tries: number };
type Views = { posts: { [id: string]: Status } };

/** How long a redelivery of a post waits, and how long after a failure its retry is due. */
export const AMBIGUITY_MS = 120_000;
export const RETRY_MS = 30_000;

const system = { kind: "system", component: "test" } as const;
const idOf = (payload: unknown) => (payload as { id: string }).id;

export const posts: Domain<Post, Views> = {
  projections: {
    posts: {
      initial: {},
      reduce(all, e) {
        const id = idOf(e.payload);
        const was = all[id];
        if (e.type === "post.requested") {
          const { text } = e.payload as { text: string };
          return { ...all, [id]: { text, status: "requested", tries: (was?.tries ?? 0) + 1 } };
        }
        if (!was || (e.type !== "post.failed" && e.type !== "post.done")) return all;
        return { ...all, [id]: { ...was, status: e.type === "post.done" ? "done" : "failed" } };
      },
    },
  },
  decide(command, state, now) {
    const b = command.body;
    if (b.op === "post")
      return [{ type: "post.requested", typeVersion: 1, payload: { id: b.id, text: b.text } }];
    const post = state.posts[b.id];
    if (b.op === "again")
      // The same post, asked for again: a new outbox row, the same effect.
      return post?.status === "failed"
        ? [{ type: "post.requested", typeVersion: 1, payload: { id: b.id, text: post.text } }]
        : [];
    if ((b.result as { ok?: boolean } | null)?.ok === true)
      return [{ type: "post.done", typeVersion: 1, payload: { id: b.id, result: b.result } }];
    return [
      { type: "post.failed", typeVersion: 1, payload: { id: b.id, result: b.result } },
      { type: "retry.set", typeVersion: 1, payload: { id: b.id, due: now + RETRY_MS } },
    ];
  },
  intents(e) {
    const id = idOf(e.payload);
    if (e.type === "post.requested") {
      const request = { id, text: (e.payload as { text: string }).text };
      const key = `${id}@${e.id}`;
      return { effects: [{ key, request, redeliverAfterMs: AMBIGUITY_MS, effectKey: id }] };
    }
    if (e.type !== "retry.set") return {};
    const event = { type: "retry.fired", typeVersion: 1, payload: { id } };
    return {
      timers: [{ key: `${id}:retry@${e.id}`, due: (e.payload as { due: number }).due, event }],
    };
  },
  completed: (effect, result) => ({
    key: `result:${effect.key}`,
    stream: effect.stream,
    actor: system,
    body: { op: "result", id: idOf(effect.request), result: result ?? null },
  }),
  fired: (e) =>
    e.type === "retry.fired"
      ? {
          key: `fired:${e.id}`,
          stream: e.stream,
          actor: system,
          body: { op: "again", id: idOf(e.payload) },
        }
      : undefined,
  accepts: (e) => e.typeVersion === 1 && /^(post|retry)\./.test(e.type),
};

export function post(key: string, id: string, text: string): Command<Post> {
  return {
    key,
    stream: "wall",
    actor: { kind: "user", id: "test-user" },
    body: { op: "post", id, text },
  };
}

/** A write the forge took: which post, and its clock when the call arrived. */
export type Written = { id: string; at: number };

/**
 * A forge that takes a write when the call arrives and shows it to a search `visibleAfterMs`
 * later. `written`: what it holds already.
 */
export function forge(clock: () => number, written: Written[] = [], visibleAfterMs = 45_000) {
  const write = (id: string) => written.push({ id, at: clock() });
  return {
    written,
    /** A call whose write lands and whose reply never arrives: a transport error. */
    async lost(effect: Readonly<Effect>): Promise<Json> {
      write(idOf(effect.request));
      return { ok: false, error: "transport: the connection was reset before a reply" };
    },
    /** A `lookup` effector: it searches for the post, and writes only when it finds none. */
    async lookup(effect: Readonly<Effect>): Promise<Json> {
      const id = idOf(effect.request);
      const found = written.some((w) => w.id === id && w.at + visibleAfterMs <= clock());
      if (!found) write(id);
      return { ok: true, found };
    },
  };
}
