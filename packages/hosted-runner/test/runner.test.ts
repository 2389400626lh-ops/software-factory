import { describe, expect, it, vi } from "vitest";
import { parseRunnerArgs, runRunner } from "../src/runner.ts";
import type { RunnerDeps } from "../src/types.ts";

const options = { url: "https://factory.example.test", token: "test-token-runner", once: true };
const job = {
  runId: "r_test",
  leaseId: "lease-1",
  revision: 1,
  title: "Test",
  repo: "acme/service",
};
const capabilities = { claude: true, codex: false, docker: false };

function fakeRunner(progress: () => Response, deliver: () => Response | Promise<Response>) {
  const reports: string[] = [];
  const logs: string[] = [];
  const timers = new Map<() => void, number>();
  const started = Promise.withResolvers<AbortSignal>();
  const deps: RunnerDeps = {
    capabilities,
    log: (line) => logs.push(line),
    scheduleLeaseTimer(callback, ms) {
      const timer = () => callback();
      timers.set(timer, ms);
      return () => timers.delete(timer);
    },
    fetch: async (input, init) => {
      const route = String(input).split("/").at(-1);
      if (route === "heartbeat") return Response.json({ workspaceName: "Test" });
      if (route === "claim") return Response.json({ job });
      if (route === "progress") return progress();
      if (route !== "report") throw Error("Unexpected route");
      reports.push(String(init?.body));
      return deliver();
    },
    async exec(_program, args, _cwd, signal) {
      if (args[0] === "remote") return "https://forge.example.test/acme/service.git";
      started.resolve(signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  };
  function fire(ms: number) {
    const timer = [...timers].find(([, delay]) => delay === ms);
    if (!timer) throw Error("No scheduled lease timer");
    timers.delete(timer[0]);
    timer[0]();
  }
  return { deps, logs, reports, timers, started: started.promise, fire };
}

describe("hosted runner loop", () => {
  it("discards a claim received after the laptop slept past the lease", async () => {
    const f = fakeRunner(
      () => Response.json({ ok: true }),
      () => Response.json({ ok: true }),
    );
    const beforeSleep = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => beforeSleep);
    try {
      await runRunner(options, {
        ...f.deps,
        fetch: async (input, init) => {
          if (String(input).endsWith("/claim"))
            clock.mockImplementation(() => beforeSleep + 300_000);
          if (!f.deps.fetch) throw Error("Missing fetch");
          return f.deps.fetch(input, init);
        },
      });
      expect(f.reports).toHaveLength(0);
      expect(f.timers.size).toBe(0);
      expect(f.logs.join("\n")).toContain("stale claim");
    } finally {
      clock.mockRestore();
    }
  });

  for (const status of [401, 403, 409]) {
    it(`aborts in-flight work and discards the report when renewal returns ${status}`, async () => {
      const f = fakeRunner(
        () => new Response(null, { status }),
        () => Response.json({ ok: true }),
      );
      const run = runRunner({ ...options, repoDir: "/tmp/ignored" }, f.deps);
      const signal = await f.started;
      f.fire(60_000);
      if (status === 409) await run;
      else await expect(run).rejects.toThrow(`HTTP ${status}`);
      expect(signal.aborted).toBe(true);
      expect(f.reports).toHaveLength(0);
      expect(f.timers.size).toBe(0);
    });
  }

  it("extends the deadline only on a confirmed renewal and aborts before the five-minute lease expires", async () => {
    let renewals = 0;
    const f = fakeRunner(
      () => (++renewals === 1 ? Response.json({ ok: true }) : new Response(null, { status: 503 })),
      () => Response.json({ ok: true }),
    );
    const run = runRunner({ ...options, repoDir: "/tmp/ignored" }, f.deps);
    const signal = await f.started;
    const deadline = () => {
      const timer = [...f.timers].find(([, delay]) => delay > 60_000);
      if (!timer) throw Error("Missing expiry timer");
      return timer;
    };
    const initial = deadline();
    f.fire(60_000);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const renewed = deadline();
    expect(renewed[0]).not.toBe(initial[0]);
    expect(renewed[1]).toBeLessThan(300_000);
    f.fire(60_000);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deadline()).toEqual(renewed);
    expect(signal.aborted).toBe(false);
    f.fire(renewed[1]);
    await run;
    expect(signal.aborted).toBe(true);
    expect(f.reports).toHaveLength(0);
    expect(f.timers.size).toBe(0);
  });

  it("replays the identical report after an ambiguous network failure and transient HTTP error", async () => {
    let attempts = 0;
    const f = fakeRunner(
      () => Response.json({ ok: true }),
      () => {
        if (++attempts === 1) throw Error("Connection reset");
        if (attempts === 2) return new Response(null, { status: 503 });
        return Response.json({ ok: true });
      },
    );
    await runRunner(options, f.deps);
    expect(f.reports).toHaveLength(3);
    expect(new Set(f.reports).size).toBe(1);
    expect(JSON.parse(f.reports[0] ?? "{}")).toMatchObject({
      leaseId: job.leaseId,
      outcome: "failed",
    });
    expect(f.timers.size).toBe(0);
  });

  it("renews through server verification and clears the timers after the prepared report settles", async () => {
    const started = Promise.withResolvers<void>();
    const verified = Promise.withResolvers<Response>();
    let renewals = 0;
    const f = fakeRunner(
      () => {
        renewals++;
        return Response.json({ ok: true });
      },
      () => {
        started.resolve();
        return verified.promise;
      },
    );
    const run = runRunner(
      { ...options, repoDir: "/tmp/ignored", checks: "skip" },
      {
        ...f.deps,
        exec: async (_program, args) => {
          if (args[0] === "remote") return "https://forge.example.test/acme/service.git";
          if (args[0] === "rev-parse" || args[0] === "write-tree") return "a".repeat(40);
          if (args[0] === "status") return " M README";
          if (args[0] === "diff" && args.includes("--binary"))
            return "diff --git a/README b/README";
          return "";
        },
      },
    );
    await started.promise;
    try {
      expect(JSON.parse(f.reports[0] ?? "{}").outcome).toBe("prepared");
      f.fire(60_000);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(renewals).toBe(1);
      expect(f.reports).toHaveLength(1);
    } finally {
      verified.resolve(Response.json({ ok: true }));
      await run;
    }
    expect(f.timers.size).toBe(0);
  });

  it("never assumes a conflict after a lost response means the report was recorded", async () => {
    let attempts = 0;
    const f = fakeRunner(
      () => Response.json({ ok: true }),
      () => {
        if (++attempts === 1) throw Error("Connection reset");
        return new Response(null, { status: 409 });
      },
    );
    await expect(runRunner(options, f.deps)).rejects.toThrow("HTTP 409");
    expect(f.reports).toHaveLength(2);
    expect(f.logs.join("\n")).toContain("409");
    expect(f.logs).not.toContain("r_test rev 1 failed.");
  });

  it("bounds transient report retries", async () => {
    const f = fakeRunner(
      () => Response.json({ ok: true }),
      () => new Response(null, { status: 503 }),
    );
    await expect(runRunner(options, f.deps)).rejects.toThrow("HTTP 503");
    expect(f.reports).toHaveLength(3);
  });

  it("parses CLI flags with environment variable fallbacks", () => {
    const parsed = parseRunnerArgs(["--once"], {
      FACTORY_URL: "https://factory.example.test",
      FACTORY_RUNNER_TOKEN: "sfr_test_token_value",
      FACTORY_REPO_DIR: "/tmp/repo",
      FACTORY_PREISOLATED: "1",
    });
    expect(parsed).toEqual({
      url: "https://factory.example.test",
      token: "sfr_test_token_value",
      repoDir: "/tmp/repo",
      agent: "auto",
      checks: "auto",
      isolation: "preisolated",
      once: true,
      dryRun: false,
      timeoutMs: 600_000,
      pollMs: 2000,
    });

    expect(() => parseRunnerArgs([], {})).toThrow(/Expected --url and --token/);

    const env = { FACTORY_URL: "https://factory.example.test", FACTORY_RUNNER_TOKEN: "sfr_t" };
    expect(parseRunnerArgs([], env)).not.toHaveProperty("baselineTolerance");
    expect(parseRunnerArgs(["--allow-baseline-failures"], env).baselineTolerance).toBe(true);
    expect(
      parseRunnerArgs([], { ...env, FACTORY_ALLOW_BASELINE_FAILURES: "1" }).baselineTolerance,
    ).toBe(true);
    expect(
      parseRunnerArgs([], { ...env, FACTORY_ALLOW_BASELINE_FAILURES: "0" }),
    ).not.toHaveProperty("baselineTolerance");
  });

  it("validates runner origin and poll interval", async () => {
    await expect(
      runRunner({ url: "http://remote.example.test", token: "sfr_test" }),
    ).rejects.toThrow(/HTTPS origin or loopback/);
    await expect(
      runRunner({ url: "https://factory.example.test/extra", token: "sfr_test" }),
    ).rejects.toThrow(/HTTPS origin or loopback/);
    await expect(
      runRunner({ url: "http://127.0.0.1:7347", token: "sfr_test", pollMs: 0 }),
    ).rejects.toThrow(/Invalid poll interval/);
  });

  it("exits cleanly when aborted while idle between polls", async () => {
    const controller = new AbortController();
    let claims = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/heartbeat")) {
        return new Response(JSON.stringify({ workspaceName: "Demo" }), { status: 200 });
      }
      if (url.endsWith("/claim")) {
        claims += 1;
        queueMicrotask(() => controller.abort());
        return new Response(JSON.stringify({ job: null }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as unknown as typeof fetch;

    await runRunner(
      { url: "http://127.0.0.1:7347", token: "sfr_test", pollMs: 60_000 },
      {
        fetch: fetchMock,
        capabilities: { claude: true, codex: false, docker: false, os: "linux" },
        signal: controller.signal,
        log: () => {},
      },
    );
    expect(claims).toBe(1);
  });

  it("flushes a shutdown failure report with a fresh drain signal when aborted mid-job", async () => {
    const controller = new AbortController();
    const reports: Array<{ body: Record<string, unknown>; aborted: boolean }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/heartbeat")) {
        return new Response(JSON.stringify({ workspaceName: "Demo" }), { status: 200 });
      }
      if (url.endsWith("/claim")) {
        return new Response(
          JSON.stringify({
            job: {
              runId: "r_drain",
              revision: 1,
              title: "Long job",
              repo: "acme/service",
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/report")) {
        reports.push({
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
          aborted: Boolean(init?.signal?.aborted),
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as unknown as typeof fetch;

    await runRunner(
      {
        url: "http://127.0.0.1:7347",
        token: "sfr_test",
        repoDir: "/tmp/ignored",
        shutdownGraceMs: 2000,
      },
      {
        fetch: fetchMock,
        capabilities: { claude: true, codex: false, docker: false, os: "linux" },
        signal: controller.signal,
        log: () => {},
        exec: (program, args, _cwd, signal) => {
          if (program === "git" && args[0] === "remote") {
            return Promise.resolve("https://github.com/acme/service.git\n");
          }
          return new Promise((_resolve, reject) => {
            controller.abort();
            if (signal.aborted) reject(new Error("aborted"));
            else signal.addEventListener("abort", () => reject(new Error("aborted")));
          });
        },
      },
    );

    expect(reports).toHaveLength(1);
    expect(reports[0]?.aborted).toBe(false);
    expect(reports[0]?.body).toEqual({
      runId: "r_drain",
      revision: 1,
      outcome: "failed",
      reasonCode: "timeout",
    });
  });
});
