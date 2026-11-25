import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type ChildLike,
  type EngineStatus,
  type Spawn,
  superviseEngine,
} from "../src/supervisor.ts";

/** A manual clock for the supervisor's timers. */
function fakeClock() {
  let now = 0;
  let next = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimer(fn: () => void, ms: number) {
      const id = next++;
      timers.set(id, { at: now + ms, fn });
      return () => timers.delete(id);
    },
    advance(ms: number) {
      const end = now + ms;
      while (true) {
        const due = [...timers.entries()]
          .filter(([, t]) => t.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
    pending: () => timers.size,
  };
}

interface FakeChild extends ChildLike {
  args: string[];
  signals: string[];
  print(text: string): void;
  printErr(text: string): void;
  exit(code: number | null, signal?: string | null): void;
}

function fakeSpawner() {
  const children: FakeChild[] = [];
  let pid = 100;
  const spawn: Spawn = (_command, args) => {
    const out: ((t: string) => void)[] = [];
    const err: ((t: string) => void)[] = [];
    const exit: ((c: number | null, s: string | null) => void)[] = [];
    const child: FakeChild = {
      pid: pid++,
      args,
      signals: [],
      onStdout: (l) => out.push(l),
      onStderr: (l) => err.push(l),
      onExit: (l) => exit.push(l),
      kill(signal) {
        child.signals.push(signal);
      },
      print: (t) => {
        for (const l of out) l(t);
      },
      printErr: (t) => {
        for (const l of err) l(t);
      },
      exit: (code, signal = null) => {
        for (const l of exit) l(code, signal);
      },
    };
    children.push(child);
    return child;
  };
  return { spawn, children };
}

function setup(extra: Partial<Parameters<typeof superviseEngine>[0]> = {}) {
  const clock = fakeClock();
  const { spawn, children } = fakeSpawner();
  const statuses: EngineStatus[] = [];
  const logs: string[] = [];
  const sup = superviseEngine({
    command: ["factory"],
    args: ["--demo"],
    spawn,
    now: clock.now,
    setTimer: clock.setTimer,
    onStatus: (s) => statuses.push(s),
    log: (l) => logs.push(l),
    ...extra,
  });
  const last = () => statuses[statuses.length - 1] as EngineStatus;
  return { clock, children, statuses, logs, sup, last };
}

describe("superviseEngine", () => {
  it("starts on port 0 and learns the URL from the serving line, even split across chunks", () => {
    const { children, sup, last, logs } = setup();
    sup.start();
    expect(children[0]?.args).toEqual(["up", "--port", "0", "--demo"]);
    expect(last().state).toBe("starting");
    children[0]?.print("factory up: serving http://127.0");
    children[0]?.print(".0.1:51234\n  store:   in memory\n");
    expect(last()).toMatchObject({ state: "running", url: "http://127.0.0.1:51234", pid: 100 });
    expect(logs).toContain("[engine]   store:   in memory");
  });

  it("restarts a crashed engine on the same port, with growing backoff", () => {
    const { children, sup, last, clock } = setup();
    sup.start();
    children[0]?.print("factory up: serving http://127.0.0.1:51234\n");
    children[0]?.exit(1);
    expect(last()).toMatchObject({ state: "restarting", retryInMs: 1000, restarts: 1 });
    expect(last().lastExit).toMatchObject({ code: 1, signal: null });
    clock.advance(999);
    expect(children).toHaveLength(1);
    clock.advance(1);
    expect(children[1]?.args).toEqual(["up", "--port", "51234", "--demo"]);
    children[1]?.exit(1);
    expect(last().retryInMs).toBe(2000);
    clock.advance(2000);
    children[2]?.exit(null, "SIGKILL");
    expect(last().retryInMs).toBe(4000);
    expect(last().restarts).toBe(3);
  });

  it("caps the backoff and resets it after a stable run", () => {
    const { children, sup, last, clock } = setup({ maxBackoffMs: 3000, stableMs: 60_000 });
    sup.start();
    for (let i = 0; i < 4; i++) {
      children[i]?.exit(1);
      clock.advance(last().retryInMs ?? 0);
    }
    expect(last().state).toBe("starting");
    children[4]?.exit(1);
    expect(last().retryInMs).toBe(3000);
    clock.advance(3000);
    children[5]?.print("factory up: serving http://127.0.0.1:5000\n");
    clock.advance(60_000);
    children[5]?.exit(1);
    expect(last().retryInMs).toBe(1000);
  });

  it("takes any free port when its old one was taken", () => {
    const { children, sup, clock } = setup();
    sup.start();
    children[0]?.print("factory up: serving http://127.0.0.1:51234\n");
    children[0]?.exit(1);
    clock.advance(1000);
    children[1]?.printErr(
      "factory up: port 51234 on 127.0.0.1 is already in use. Stop whatever is using it\n",
    );
    children[1]?.exit(1);
    clock.advance(2000);
    expect(children[2]?.args).toEqual(["up", "--port", "0", "--demo"]);
  });

  it("kills a start that never says it is serving, then restarts", () => {
    const { children, sup, last, clock } = setup({ startTimeoutMs: 20_000 });
    sup.start();
    clock.advance(20_000);
    expect(children[0]?.signals).toEqual(["SIGKILL"]);
    children[0]?.exit(null, "SIGKILL");
    expect(last().state).toBe("restarting");
  });

  it("stops with SIGTERM, escalates to SIGKILL, and does not restart", async () => {
    const { children, sup, last, clock } = setup({ killTimeoutMs: 5000 });
    sup.start();
    children[0]?.print("factory up: serving http://127.0.0.1:51234\n");
    const stopped = sup.stop();
    expect(children[0]?.signals).toEqual(["SIGTERM"]);
    expect(last().state).toBe("stopping");
    clock.advance(5000);
    expect(children[0]?.signals).toEqual(["SIGTERM", "SIGKILL"]);
    children[0]?.exit(null, "SIGKILL");
    await stopped;
    expect(last().state).toBe("stopped");
    clock.advance(60_000);
    expect(children).toHaveLength(1);
  });

  it("stop during a backoff cancels the restart", async () => {
    const { children, sup, last, clock } = setup();
    sup.start();
    children[0]?.exit(1);
    await sup.stop();
    expect(last().state).toBe("stopped");
    clock.advance(60_000);
    expect(children).toHaveLength(1);
  });

  it("restart() stops and starts at once, without backoff", async () => {
    const { children, sup, last } = setup();
    sup.start();
    children[0]?.print("factory up: serving http://127.0.0.1:51234\n");
    const restarting = sup.restart();
    children[0]?.exit(0, null);
    await restarting;
    expect(children).toHaveLength(2);
    expect(children[1]?.args).toEqual(["up", "--port", "51234", "--demo"]);
    expect(last()).toMatchObject({ state: "starting", restarts: 0 });
  });

  it("a spawn that throws is retried like a crash", () => {
    const clock = fakeClock();
    const statuses: EngineStatus[] = [];
    let calls = 0;
    const sup = superviseEngine({
      command: ["missing"],
      spawn: () => {
        calls++;
        throw new Error("ENOENT");
      },
      now: clock.now,
      setTimer: clock.setTimer,
      onStatus: (s) => statuses.push(s),
    });
    sup.start();
    expect(statuses.at(-1)?.state).toBe("restarting");
    clock.advance(1000);
    expect(calls).toBe(2);
  });
});

// The real child process, through node:child_process on whichever runtime runs the tests.
describe("superviseEngine with a real process", () => {
  it("starts, restarts after a crash, and stops", async () => {
    const fixture = join(import.meta.dirname, "fixtures", "fake-up.mjs");
    const dir = mkdtempSync(join(tmpdir(), "sf-p1-16-sup-"));
    const statuses: EngineStatus[] = [];
    const logs: string[] = [];
    const sup = superviseEngine({
      command: [process.execPath, fixture],
      args: ["--crash-after-ms", "150", "--crash-marker", join(dir, "crashed")],
      minBackoffMs: 20,
      onStatus: (s) => statuses.push(s),
      log: (l) => logs.push(l),
    });
    const waitFor = (pred: () => boolean, ms = 5000) =>
      new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + ms;
        const tick = () =>
          pred()
            ? resolve()
            : Date.now() > deadline
              ? reject(new Error(`timed out; logs:\n${logs.join("\n")}`))
              : setTimeout(tick, 10);
        tick();
      });
    sup.start();
    await waitFor(() => statuses.some((s) => s.state === "running"));
    const first = statuses.find((s) => s.state === "running");
    expect(first?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    await waitFor(() => statuses.filter((s) => s.state === "running").length >= 2);
    const second = statuses.filter((s) => s.state === "running")[1];
    expect(second?.url).toBe(first?.url);
    await sup.stop();
    rmSync(dir, { recursive: true, force: true });
    expect(sup.status.state).toBe("stopped");
    expect(logs.some((l) => l.includes("[engine:err] fake-up: crashing"))).toBe(true);
  });
});
