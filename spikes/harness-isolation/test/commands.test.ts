import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertNoModelKeys,
  formatStep,
  planFor,
  shellQuote,
  TOKEN_PLACEHOLDER,
} from "../src/commands.ts";
import { buildScenario } from "../src/env.ts";
import { SCENARIOS } from "../src/scenarios.ts";

const noisyParent = {
  PATH: "/usr/bin:/bin",
  LANG: "en_US.UTF-8",
  // None of these may reach a harness.
  ANTHROPIC_API_KEY: "test-key-anthropic-REAL-0001",
  OPENAI_API_KEY: "test-key-openai-REAL-0002",
  GITHUB_TOKEN: "test-token-github",
  AWS_SECRET_ACCESS_KEY: "test-secret",
  HOME: "/Users/someone",
};

describe("environment hygiene", () => {
  it("accepts run tokens and refuses model keys", () => {
    expect(() => assertNoModelKeys({ ANTHROPIC_API_KEY: "sfrun_abc" })).not.toThrow();
    expect(() => assertNoModelKeys({ ANTHROPIC_API_KEY: TOKEN_PLACEHOLDER })).not.toThrow();
    expect(() => assertNoModelKeys({ ANTHROPIC_API_KEY: "sk-ant-api03-abcdefghij" })).toThrow();
    expect(() => assertNoModelKeys({ OPENAI_API_KEY: "test-key-openai-REAL-0002" })).toThrow();
    expect(() => assertNoModelKeys({ GITHUB_TOKEN: "x" })).toThrow();
    expect(() => assertNoModelKeys({ SOMETHING: "sk-abcdefghijklmnopqrstuvwxyz" })).toThrow();
    expect(() => assertNoModelKeys({ PATH: "/bin", HOME: "/h" })).not.toThrow();
  });
});

describe("plans", () => {
  let out: string;
  beforeEach(() => {
    out = mkdtempSync(join(tmpdir(), "sf-p0-04-cmd-"));
  });
  afterEach(() => {
    rmSync(out, { recursive: true, force: true });
  });

  it("never copy keys or other secrets from the runner's environment into a harness", () => {
    for (const s of SCENARIOS) {
      const p = buildScenario(s, out);
      const plan = planFor(s, p, {
        proxyUrl: "http://127.0.0.1:55610",
        parentEnv: noisyParent,
        codexExec: true,
      });
      for (const step of plan.steps) {
        const text = JSON.stringify(step);
        expect(text, `${s.id}/${step.name}`).not.toContain("REAL");
        expect(text).not.toContain("test-token-github");
        expect(step.env.GITHUB_TOKEN).toBeUndefined();
        expect(step.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
        // HOME comes from the scenario, not from the runner.
        expect(step.env.HOME).not.toBe("/Users/someone");
        expect(step.env.HOME).toBe(p.home);
        expect(Object.keys(step.env).sort()).toEqual(
          expect.arrayContaining(["CANARY_PROBE_LOG", "HOME", "PATH"]),
        );
      }
    }
  });

  it("builds the Claude recipe command from the plan's recipe", () => {
    const s = SCENARIOS.find((x) => x.id === "claude.recipe");
    expect(s?.harness).toBe("claude");
    const p = buildScenario(s as never, out);
    const [step] = planFor(s as never, p, {
      proxyUrl: "http://127.0.0.1:55610",
      parentEnv: noisyParent,
    }).steps;
    expect(step?.cmd).toBe("claude");
    const args = step?.args ?? [];
    const at = (flag: string) => args[args.indexOf(flag) + 1];
    expect(at("--setting-sources")).toBe("user");
    expect(args).toContain("--strict-mcp-config");
    expect(at("--mcp-config")).toBe(`${p.factory}/mcp.json`);
    expect(at("--plugin-dir")).toBe(`${p.factory}/skillpack`);
    expect(at("--settings")).toBe(`${p.factory}/probe-settings.json`);
    expect(args).not.toContain("--add-dir");
    expect(args).not.toContain("--bare");
    expect(step?.env.CLAUDE_CONFIG_DIR).toBe(p.cc);
    expect(step?.env.HOME).toBe(p.runhome);
    expect(step?.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:55610/anthropic");
    expect(step?.env.ANTHROPIC_API_KEY).toBe(TOKEN_PLACEHOLDER);
    expect(step?.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
    expect(step?.env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false");
    expect(step?.cwd).toBe(p.repo);
  });

  it("builds the Codex recipe overrides: untrusted project, no bundled skills, repo skills off, proxy", () => {
    const s = SCENARIOS.find((x) => x.id === "codex.recipe");
    const p = buildScenario(s as never, out);
    const steps = planFor(s as never, p, {
      proxyUrl: "http://127.0.0.1:55610",
      parentEnv: noisyParent,
      codexExec: true,
    }).steps;
    expect(steps.map((x) => x.name)).toEqual(["codex-mcp", "codex-prompt-input", "codex-exec"]);
    const joined = (steps[0]?.args ?? []).join("\n");
    expect(joined).toContain(`projects."${p.repo}".trust_level="untrusted"`);
    expect(joined).toContain("skills.bundled.enabled=false");
    expect(joined).toContain("project_doc_max_bytes=0");
    expect(joined).toContain("canary-repo-codex-skill/SKILL.md");
    expect(joined).toContain('openai_base_url="http://127.0.0.1:55610/openai/v1"');
    expect(steps[0]?.env.CODEX_HOME).toBe(p.codexHome);
    expect(steps[0]?.needsModel).toBe(false);
    expect(steps[2]?.needsModel).toBe(true);
    expect(steps[2]?.env.CODEX_API_KEY).toBe(TOKEN_PLACEHOLDER);
    expect(steps[1]?.env.CODEX_API_KEY).toBeUndefined();
  });

  it("prints a command a shell can run, with a clean environment", () => {
    const s = SCENARIOS.find((x) => x.id === "claude.baseline");
    const p = buildScenario(s as never, out);
    const [step] = planFor(s as never, p, {
      proxyUrl: "http://127.0.0.1:55610",
      parentEnv: noisyParent,
    }).steps;
    const line = formatStep(step as never);
    expect(line.startsWith(`cd ${p.repo} && env -i `)).toBe(true);
    expect(line).toContain("--tools ''");
    expect(line).toContain('PATH="$PATH"');
    expect(line).not.toContain("REAL");
  });

  it("quotes awkward arguments", () => {
    expect(shellQuote("plain-arg_1.2")).toBe("plain-arg_1.2");
    expect(shellQuote("")).toBe("''");
    expect(shellQuote("it's here")).toBe("'it'\\''s here'");
    expect(shellQuote('a "b"')).toBe(`'a "b"'`);
  });
});
