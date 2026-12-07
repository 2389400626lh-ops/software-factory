import { describe, expect, it, vi } from "vitest";
import { parseRunnerArgs, runRunner } from "../src/runner.ts";

describe("hosted runner loop", () => {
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
