/**
 * The coordinator's live sessions with a fanout (ADR-0020 §5, P2-F78 for review finding M6): a run
 * with several live agent leases (one per running branch) is joinable while any of them is live,
 * and its stream carries every branch's events, each naming its stage and branch. Ending one
 * branch's lease ends neither the run's lookup nor its stream.
 */
import type { SessionEvent } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { liveSessions } from "../src/up-wave4-sessions.ts";

const branch = (b: string) => ({
  runId: "r_1",
  stage: { id: "implement", attempt: 1, branch: b },
  leaseId: `l_${b}`,
});
const A = branch("a");
const B = branch("b");
const text = (t: string) => [{ type: "text", text: t } as never];

/** Reads up to `n` events, stopping early if the stream ends. */
async function drain(reader: { read(): Promise<unknown> }, n: number) {
  const out: SessionEvent[] = [];
  for (let i = 0; i < n; i++) {
    const { value, done } = (await reader.read()) as { done: boolean; value: SessionEvent };
    if (done) break;
    out.push(value);
  }
  return out;
}

describe("a fanout's live sessions", () => {
  it("keeps every live lease of a run: ending one branch leaves the other joinable", () => {
    const s = liveSessions(() => 0);
    s.ring.open(A);
    s.ring.open(B);
    expect(s.activeLeases("r_1")).toEqual(["l_a", "l_b"]);
    s.ring.end("l_b");
    // The survivor is still the run's live lease before it emits anything.
    expect(s.activeLeases("r_1")).toEqual(["l_a"]);
    expect(s.activeLease("r_1")).toBe("l_a");
    expect(s.session("r_1", new AbortController().signal)).toBeDefined();
    s.ring.end("l_a");
    expect(s.activeLeases("r_1")).toEqual([]);
    expect(s.session("r_1", new AbortController().signal)).toBeUndefined();
  });

  it("joins both branches, ends the selected one, and still sees the survivor", async () => {
    const s = liveSessions(() => 0);
    s.ring.open(A);
    s.ring.open(B);
    s.ring.append(B, text("b one"));
    const stream = s.session("r_1", new AbortController().signal);
    if (!stream) throw Error("no live session for a running fanout");
    const reader = stream.getReader();
    s.ring.end("l_b");
    s.ring.append(A, text("a one"));
    const seen = await drain(reader, 2);
    expect(seen.map((e) => [e.stage.branch, e.leaseId, e.seq])).toEqual([
      ["b", "l_b", 1],
      ["a", "l_a", 1],
    ]);
    s.ring.end("l_a");
    expect((await reader.read()).done).toBe(true);
  });

  it("a branch leased after the stream opened joins it, and the stream ends with the last", async () => {
    const s = liveSessions(() => 0);
    s.ring.open(A);
    const stream = s.session("r_1", new AbortController().signal);
    if (!stream) throw Error("no live session");
    const reader = stream.getReader();
    s.ring.open(B);
    s.ring.append(B, text("b one"));
    s.ring.end("l_a");
    s.ring.append(B, text("b two"));
    // Another run's lease is never joined.
    s.ring.open({ ...A, runId: "r_2", leaseId: "l_other" });
    s.ring.append({ ...A, runId: "r_2", leaseId: "l_other" }, text("other"));
    s.ring.end("l_b");
    const seen = await drain(reader, 5);
    expect(seen.map((e) => [e.leaseId, e.seq])).toEqual([
      ["l_b", 1],
      ["l_b", 2],
    ]);
  });

  it("sends each live branch's retained tail when a person joins", async () => {
    let t = 0;
    const s = liveSessions(() => t);
    s.ring.open(A);
    s.ring.open(B);
    t = 1_000;
    s.ring.append(A, text("a one"));
    t = 2_000;
    s.ring.append(B, text("b one"));
    t = 3_000;
    s.ring.append(A, text("a two"));
    const stream = s.session("r_1", new AbortController().signal);
    if (!stream) throw Error("no live session");
    const reader = stream.getReader();
    const seen = await drain(reader, 3);
    expect(seen.map((e) => [e.leaseId, e.seq])).toEqual([
      ["l_a", 1],
      ["l_b", 1],
      ["l_a", 2],
    ]);
    await reader.cancel();
  });
});
