/** Shared fakes for the gate tests. Not a test file. */
import type { EventEnvelope } from "@agentrail/contracts";
import type {
  Change,
  ChangeFile,
  ChangeReader,
  Clock,
  Enforcement,
  EvidenceSink,
  GateCache,
  GateContext,
  GateEvaluator,
  GateEventDraft,
  GateKind,
  GateOutcome,
  GatePassDeps,
  GatePassInput,
  GateSpec,
  GateTier,
  ResolvedGate,
  VerifierProvider,
  VerifierWorkspace,
} from "../src/index.ts";
import { createMemoryGateCache, sha256Hex } from "../src/index.ts";

export const sha = (char: string) => `sha256:${char.repeat(64)}`;
export const ARTIFACT = sha("a");
export const BASE_SHA = "b".repeat(40);
export const HEAD_SHA = "c".repeat(40);
export const START = Date.parse("2026-11-24T10:00:00.000Z");

export function file(path: string, added = 1, removed = 0, extra: Partial<ChangeFile> = {}) {
  return { path, status: "modified", added, removed, binary: false, ...extra } satisfies ChangeFile;
}

export function makeChange(overrides: Partial<Change> = {}): Change {
  return {
    artifactHash: ARTIFACT,
    repo: { slug: "acme/web", url: "https://git.example.test/acme/web.git" },
    base: { ref: "main", sha: BASE_SHA },
    head: { ref: "factory/r_8f2c/fix", sha: HEAD_SHA },
    files: [file("src/export.ts", 31, 6), file("src/export.test.ts", 7, 0)],
    author: { login: "factory-bot[bot]", kind: "bot" },
    labels: ["factory"],
    ...overrides,
  };
}

/** A reader over in-memory files, keyed "base:path" or "head:path". */
export function fakeReader(files: Record<string, string> = {}, patch = ""): ChangeReader {
  return {
    patch: async () => patch,
    readFile: async (rev, path) => {
      const text = files[`${rev}:${path}`];
      return text === undefined ? null : new TextEncoder().encode(text);
    },
  };
}

export function fakeEvidence(): EvidenceSink & { stored: string[] } {
  const stored: string[] = [];
  return {
    stored,
    async put(input) {
      const text =
        typeof input.content === "string" ? input.content : new TextDecoder().decode(input.content);
      stored.push(text);
      return {
        hash: `sha256:${await sha256Hex(text)}`,
        kind: input.kind,
        label: input.label,
        mediaType: input.mediaType,
      };
    },
  };
}

let digestCounter = 0;
/** A resolved gate with a digest that is unique per call unless one is given. */
export function gate(
  name: string,
  spec: GateSpec | { kind: GateKind; enforcement: Enforcement; [field: string]: unknown },
  options: { timeoutMs?: number; digest?: string } = {},
): ResolvedGate {
  digestCounter++;
  return {
    name,
    spec: spec as GateSpec,
    definitionDigest: options.digest ?? `sha256:${digestCounter.toString(16).padStart(64, "0")}`,
    timeoutMs: options.timeoutMs ?? 60_000,
  };
}

/** The context an evaluator gets, for testing one evaluator on its own. */
export function contextFor(
  resolved: ResolvedGate,
  change: Change = makeChange(),
  extras: Partial<GateContext> = {},
): GateContext {
  return {
    gate: resolved,
    change,
    reader: fakeReader(),
    evidence: fakeEvidence(),
    signal: new AbortController().signal,
    ...extras,
  };
}

/** Lets pending promise callbacks and zero-delay timers run. */
export const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A clock whose timers fire only when the test advances it. */
export function manualClock(start = START) {
  let now = start;
  const timers: Array<{ at: number; callback: () => void; live: boolean }> = [];
  const clock: Clock = {
    now: () => now,
    setTimer(callback, ms) {
      const timer = { at: now + ms, callback, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
  };
  return {
    clock,
    /** Timers that are set and not cancelled or fired. */
    pending: () => timers.filter((t) => t.live).length,
    advance(ms: number) {
      now += ms;
      for (const timer of timers) {
        if (timer.live && timer.at <= now) {
          timer.live = false;
          timer.callback();
        }
      }
    },
  };
}

export type Step =
  | GateOutcome
  /** Throw from evaluate(). */
  | "throw"
  /** Wait until the gate's signal aborts, then reject, as a well-behaved evaluator does. */
  | "hang"
  /** Never settle, even when aborted. */
  | "stuck"
  | ((ctx: GateContext, call: number) => GateOutcome | Promise<GateOutcome>);

export type FakeEvaluator = GateEvaluator & { calls: GateContext[] };

/**
 * An evaluator that plays a script: one step per call, the last step repeating. The kind
 * doubles as the evaluator's identity, so give each fake its own.
 */
export function fakeEvaluator(
  kind: GateKind,
  tier: GateTier,
  steps: Step[] = [pass()],
  extra: Record<string, unknown> = {},
): FakeEvaluator {
  const calls: GateContext[] = [];
  return {
    kinds: [kind],
    tier,
    calls,
    ...extra,
    async evaluate(ctx) {
      calls.push(ctx);
      const step = steps[Math.min(calls.length, steps.length) - 1] ?? pass();
      if (step === "throw") throw new Error("evaluator exploded");
      if (step === "hang" || step === "stuck") {
        return new Promise<GateOutcome>((_resolve, reject) => {
          if (step === "hang") {
            ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true });
          }
        });
      }
      return typeof step === "function" ? step(ctx, calls.length) : structuredClone(step);
    },
  };
}

export const pass = (summary = "ok"): GateOutcome => ({ result: "pass", summary });
export const fail = (summary = "broken", extra: Partial<GateOutcome> = {}): GateOutcome => ({
  result: "fail",
  summary,
  ...extra,
});
export const inconclusive = (summary = "can't tell"): GateOutcome => ({
  result: "inconclusive",
  summary,
});
export const errored = (summary = "gate infrastructure broke"): GateOutcome => ({
  result: "error",
  summary,
});

export type FakeWorkspace = VerifierWorkspace & { disposed: number; runner: string | undefined };

/** A VerifierProvider that records what it made and whether each sandbox was disposed. */
export function fakeVerifier(
  options: {
    fail?: (call: number) => boolean;
    disposeThrows?: boolean;
    delay?: Promise<void>;
  } = {},
) {
  const workspaces: FakeWorkspace[] = [];
  const signals: AbortSignal[] = [];
  let calls = 0;
  const provider: VerifierProvider = async (_change, { runner, signal }) => {
    calls++;
    signals.push(signal);
    if (options.fail?.(calls)) throw new Error("the verifier died");
    await options.delay;
    const workspace: FakeWorkspace = {
      disposed: 0,
      runner,
      exec: async () => ({ code: 0, reason: "exit", stdout: "", stderr: "", durationMs: 1 }),
      readFile: async () => null,
      async dispose() {
        workspace.disposed++;
        if (options.disposeThrows) throw new Error("docker rm failed");
      },
    };
    workspaces.push(workspace);
    return workspace;
  };
  return { provider, workspaces, signals, calls: () => calls };
}

export type Harness = {
  deps: GatePassDeps;
  events: GateEventDraft[];
  cache: GateCache;
  input(gates: ResolvedGate[], overrides?: Partial<GatePassInput>): GatePassInput;
};

/** Everything `runGatePass` needs, with events collected in `events`. */
export function harness(
  evaluators: GateEvaluator[],
  overrides: Partial<GatePassDeps> = {},
): Harness {
  const events: GateEventDraft[] = [];
  const cache = overrides.cache ?? createMemoryGateCache();
  let passes = 0;
  return {
    events,
    cache,
    deps: {
      evaluators,
      reader: fakeReader(),
      evidence: fakeEvidence(),
      cache,
      clock: { now: () => START },
      emit: (event) => {
        events.push(event);
      },
      ...overrides,
    },
    input(gates, inputOverrides = {}) {
      passes++;
      return {
        runId: "r_8f2c",
        stage: { id: "implement", attempt: 1 },
        passId: `gp_${passes}`,
        trigger: "submit",
        change: makeChange(),
        gates,
        ...inputOverrides,
      };
    },
  };
}

/** The envelope a store would append for a draft: the draft plus id, node, seq and hlc. */
export function envelopeOf(draft: GateEventDraft, seq: number): EventEnvelope {
  return {
    id: `coord-a:${seq}`,
    node: "coord-a",
    seq,
    hlc: `${String(START + seq).padStart(16, "0")}-0000000000-coord-a`,
    ...draft,
  };
}

export const typesOf = (events: GateEventDraft[]) => events.map((event) => event.type);
