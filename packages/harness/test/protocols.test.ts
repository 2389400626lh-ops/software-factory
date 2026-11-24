import { describe, expect, it } from "vitest";
import {
  CLAUDE_CODE_EXEC_CAPABILITIES,
  CODEX_EXEC_CAPABILITIES,
  capabilityMatrixMarkdown,
  capabilityRows,
  claudeCodeProtocol,
  codexProtocol,
  findRawCredentials,
  type SessionSpec,
} from "../src/index.ts";

const base: SessionSpec = {
  runId: "r",
  stageId: "s",
  cwd: "/workspace/repo",
  env: {},
  permissions: {
    mode: "sandbox-boundary",
    allowTools: [],
    denyTools: ["Bash(git push *)"],
    onDenied: "continue",
  },
  limits: { maxTurns: 40, maxBudgetUsd: 2.5 },
  isolation: {
    configDir: "/run/claude",
    mcpConfigPath: "/run/mcp.json",
    pluginDirs: ["/run/p1", "/run/p2"],
  },
};

describe("Claude Code invocation", () => {
  it("sandbox-boundary mode, deny rules, limits and isolation flags", () => {
    const inv = claudeCodeProtocol({ partialMessages: false }).invocation({
      spec: base,
      prompt: "-starts with a dash",
    });
    expect(inv.args).not.toContain("--include-partial-messages");
    expect(inv.args).toEqual(
      expect.arrayContaining([
        "--permission-mode",
        "bypassPermissions",
        "--disallowedTools",
        "Bash(git push *)",
      ]),
    );
    expect(inv.args.join(" ")).toContain("--max-turns 40 --max-budget-usd 2.5");
    expect(inv.args.join(" ")).toContain(
      "--strict-mcp-config --mcp-config /run/mcp.json --setting-sources user",
    );
    expect(inv.args.join(" ")).toContain("--plugin-dir /run/p1 --plugin-dir /run/p2");
    expect(inv.stdin).toBe("-starts with a dash");
    // No model proxy: no key of any kind goes in.
    expect(inv.env).toEqual({
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CONFIG_DIR: "/run/claude",
    });
  });

  it("names the native session file for the resume bundle", () => {
    expect(claudeCodeProtocol().stateFiles("abc", base)).toEqual([
      "projects/-workspace-repo/abc.jsonl",
    ]);
  });
});

describe("Codex invocation", () => {
  it("sandbox-boundary maps to danger-full-access; the proxy becomes a model provider", () => {
    const inv = codexProtocol().invocation({
      spec: { ...base, modelProxy: { baseUrl: "http://proxy:1/v1" } },
      prompt: "p",
      resumeSessionId: "t1",
    });
    expect(inv.args).toEqual(expect.arrayContaining(["--sandbox", "danger-full-access"]));
    expect(inv.args).toEqual(
      expect.arrayContaining(["-c", 'model_providers.factory.base_url="http://proxy:1/v1"']),
    );
    expect(inv.args.slice(-3)).toEqual(["resume", "t1", "-"]);
    expect(findRawCredentials(inv.env)).toEqual([]);
  });
});

describe("capability matrix", () => {
  it("both exec drivers state every capability, and the table renders them side by side", () => {
    const claude = capabilityRows(CLAUDE_CODE_EXEC_CAPABILITIES).map(([k]) => k);
    const codex = capabilityRows(CODEX_EXEC_CAPABILITIES).map(([k]) => k);
    expect(codex).toEqual(claude);
    const table = capabilityMatrixMarkdown([
      CLAUDE_CODE_EXEC_CAPABILITIES,
      CODEX_EXEC_CAPABILITIES,
    ]);
    expect(table.split("\n")).toHaveLength(claude.length + 2);
    expect(table).toContain("| approvals.toolAllowlist | true | false |");
  });
});
