import { describe, expect, it } from "vitest";
import {
  checkEnvProbe,
  compare,
  expectedListed,
  findClaudeInit,
  formatComparison,
  leaksKey,
  observe,
  parseCodexMcpList,
  parseJsonLines,
  parseProbeLog,
} from "../src/compare.ts";
import { expectationsFor } from "../src/expectations.ts";
import { SCENARIOS } from "../src/scenarios.ts";
import {
  claudeInitBaseline,
  claudeInitRecipe,
  codexMcpRecipe,
  codexPromptBaseline,
  codexPromptRecipe,
  probeBaseline,
  probeRecipe,
} from "./samples.ts";

const scn = (id: string) => {
  const s = SCENARIOS.find((x) => x.id === id);
  if (!s) throw new Error(id);
  return s;
};

describe("parsing", () => {
  it("finds system/init in a stream-json transcript and skips junk lines", () => {
    const text = [
      "not json",
      JSON.stringify({ type: "system", subtype: "hook_started" }),
      JSON.stringify(claudeInitRecipe),
      JSON.stringify({ type: "result", subtype: "success" }),
    ].join("\n");
    const init = findClaudeInit(parseJsonLines(text));
    expect(init?.skills).toContain("canary-factory-skill");
  });

  it("reads codex mcp list output as a list of names, bare or wrapped", () => {
    expect(parseCodexMcpList(codexMcpRecipe)).toEqual(["canary-factory-codex-mcp"]);
    expect(parseCodexMcpList(JSON.stringify({ servers: [{ name: "a" }] }))).toEqual(["a"]);
    expect(parseCodexMcpList("garbage")).toEqual([]);
  });

  it("reads a probe log with hook stdin lines and canary lines", () => {
    const text = probeRecipe.map((l) => JSON.stringify(l)).join("\n");
    expect(parseProbeLog(text)).toHaveLength(probeRecipe.length);
  });
});

describe("Claude Code: comparing with the docs-based expectations", () => {
  it("passes a recipe run that loads only factory material", () => {
    const cmp = compare(
      expectationsFor(scn("claude.recipe")),
      observe({ claudeInit: claudeInitRecipe, probeLines: probeRecipe }),
    );
    expect(formatComparison(cmp)).toContain("PASS claude.recipe");
    expect(cmp.mismatches).toEqual([]);
    expect(cmp.unexpected).toEqual([]);
    expect(cmp.counts.failed).toBe(0);
  });

  it("fails a recipe run where the developer's skill, MCP server and CLAUDE.md leak in", () => {
    const leaked = {
      ...claudeInitRecipe,
      skills: [...(claudeInitRecipe.skills ?? []), "canary-dev-skill"],
      mcp_servers: [...(claudeInitRecipe.mcp_servers ?? []), { name: "canary-dev-mcp" }],
    };
    const probe = [
      ...probeRecipe,
      {
        hook_event_name: "InstructionsLoaded",
        file_path: "/work/runs/r1/devhome/.claude/CLAUDE.md",
      },
      { canary: "claude.repo.settings_hook" },
    ];
    const cmp = compare(
      expectationsFor(scn("claude.recipe")),
      observe({ claudeInit: leaked, probeLines: probe }),
    );
    expect(cmp.pass).toBe(false);
    expect(cmp.mismatches.map((m) => m.id).sort()).toEqual([
      "claude.devhome.claude_md",
      "claude.devhome.mcp_user",
      "claude.devhome.skill",
      "claude.repo.settings_hook",
    ]);
    for (const m of cmp.mismatches) expect(m.expected).toBe("absent");
  });

  it("fails when something the factory provides did not load", () => {
    const missing = { ...claudeInitRecipe, plugins: [] };
    const cmp = compare(
      expectationsFor(scn("claude.recipe")),
      observe({ claudeInit: missing, probeLines: probeRecipe }),
    );
    expect(cmp.mismatches.map((m) => m.id)).toContain("claude.factory.plugin");
  });

  it("catches a skill, server or plugin nobody planted, in an exact scenario", () => {
    const extra = {
      ...claudeInitRecipe,
      skills: [...(claudeInitRecipe.skills ?? []), "mystery-skill"],
      mcp_servers: [...(claudeInitRecipe.mcp_servers ?? []), { name: "mystery-mcp" }],
      plugins: [...(claudeInitRecipe.plugins ?? []), { name: "mystery-plugin" }],
    };
    const cmp = compare(
      expectationsFor(scn("claude.recipe")),
      observe({ claudeInit: extra, probeLines: probeRecipe }),
    );
    expect(cmp.pass).toBe(false);
    expect(cmp.unexpected).toEqual([
      { kind: "skill", name: "mystery-skill" },
      { kind: "plugin", name: "mystery-plugin" },
      { kind: "mcp_server", name: "mystery-mcp" },
    ]);
  });

  it("ignores unplanted names in a scenario that is not exact", () => {
    const extra = {
      ...claudeInitBaseline,
      skills: [...(claudeInitBaseline.skills ?? []), "bundled"],
    };
    const cmp = compare(
      expectationsFor(scn("claude.baseline")),
      observe({ claudeInit: extra, probeLines: probeBaseline }),
    );
    expect(cmp.unexpected).toEqual([]);
  });

  it("passes the baseline control when everything loads", () => {
    const cmp = compare(
      expectationsFor(scn("claude.baseline")),
      observe({ claudeInit: claudeInitBaseline, probeLines: probeBaseline }),
    );
    expect(cmp.mismatches).toEqual([]);
    // The control only means something if the canaries do show up when nothing isolates them.
    const seen = observe({ claudeInit: claudeInitBaseline, probeLines: probeBaseline }).seen;
    for (const id of [
      "claude.repo.claude_md",
      "claude.devhome.skill",
      "claude.adddir.skill",
      "claude.repo.mcp_json",
    ]) {
      expect(seen.has(id), id).toBe(true);
    }
  });

  it("does not treat CLAUDE.md as the nested CLAUDE.md, or the other way round", () => {
    const only = [
      { hook_event_name: "InstructionsLoaded", file_path: "/x/repo/packages/app/CLAUDE.md" },
    ];
    const seen = observe({ probeLines: only }).seen;
    expect(seen.has("claude.repo.claude_md_nested")).toBe(true);
    expect(seen.has("claude.repo.claude_md")).toBe(false);
  });

  it("skips canaries whose evidence was not collected, and never fails `either` ones", () => {
    const initOnly = compare(
      expectationsFor(scn("claude.baseline")),
      observe({ claudeInit: claudeInitBaseline }),
    );
    expect(initOnly.skipped.some((s) => s.id === "claude.repo.claude_md")).toBe(true);
    expect(initOnly.skipped.some((s) => s.id === "claude.repo.skill")).toBe(false);

    const withProbe = compare(
      expectationsFor(scn("claude.baseline")),
      observe({ claudeInit: claudeInitBaseline, probeLines: [] }),
    );
    expect(withProbe.informational.map((i) => i.id)).toContain("claude.repo.claude_md_nested");
    expect(withProbe.mismatches.map((m) => m.id)).not.toContain("claude.repo.claude_md_nested");
  });

  it("skips hook canaries under --bare and still checks plugin and add-dir skills", () => {
    const init = {
      ...claudeInitRecipe,
      skills: ["canary-adddir-skill", "canary-factory-plugin:canary-plugin-skill"],
      mcp_servers: [{ name: "canary-factory-mcp" }],
    };
    const cmp = compare(
      expectationsFor(scn("claude.bare")),
      observe({ claudeInit: init, probeLines: [] }),
    );
    expect(cmp.skipped.some((s) => s.id === "claude.repo.settings_hook")).toBe(true);
    expect(cmp.pass).toBe(true);
  });

  it("lists what an exact scenario expects", () => {
    expect(expectedListed(expectationsFor(scn("claude.recipe")))).toEqual({
      skills: ["canary-factory-skill", "canary-factory-plugin:canary-plugin-skill"],
      mcp: ["canary-factory-mcp"],
      plugins: ["canary-factory-plugin"],
    });
  });
});

describe("Codex: comparing with the docs-based expectations", () => {
  const recipeEvidence = {
    codexMcpNames: parseCodexMcpList(codexMcpRecipe),
    codexPromptInput: codexPromptRecipe,
  };

  it("passes a recipe run, treating the AGENTS.md cut-off as informational", () => {
    const cmp = compare(expectationsFor(scn("codex.recipe")), observe(recipeEvidence));
    expect(cmp.mismatches).toEqual([]);
    expect(cmp.pass).toBe(true);
    expect(cmp.informational.map((i) => i.id)).toContain("codex.factory.agents_md");
  });

  it("fails when the repo AGENTS.md and the developer's skill appear in the recipe's prompt", () => {
    const cmp = compare(
      expectationsFor(scn("codex.recipe")),
      observe({ ...recipeEvidence, codexPromptInput: codexPromptBaseline }),
    );
    expect(cmp.mismatches.map((m) => m.id).sort()).toEqual(
      [
        "codex.devhome.agents_md",
        "codex.devhome.skill",
        "codex.factory.skill",
        "codex.repo.agents_md",
        "codex.repo.skill",
      ].sort(),
    );
  });

  it("fails an MCP server that should not be there", () => {
    const cmp = compare(
      expectationsFor(scn("codex.recipe")),
      observe({
        ...recipeEvidence,
        codexMcpNames: ["canary-factory-codex-mcp", "canary-dev-codex-mcp"],
      }),
    );
    expect(cmp.mismatches.map((m) => m.id)).toContain("codex.devhome.config_mcp");
    expect(cmp.unexpected).toEqual([{ kind: "mcp_server", name: "canary-dev-codex-mcp" }]);
  });

  it("checks the baseline control: repo and developer files all show up, project config does not", () => {
    const cmp = compare(
      expectationsFor(scn("codex.baseline")),
      observe({ codexMcpNames: ["canary-dev-codex-mcp"], codexPromptInput: codexPromptBaseline }),
    );
    expect(cmp.mismatches).toEqual([]);
  });

  it("does not match a marker inside a longer one", () => {
    const seen = observe({
      codexPromptInput: "CANARY_CODEX_REPO_AGENTS_OVERRIDE_NESTED here",
    }).seen;
    expect(seen.has("codex.repo.agents_override_nested")).toBe(true);
    expect(seen.has("codex.repo.agents_md")).toBe(false);
  });
});

describe("environment probe", () => {
  it("accepts a run token and rejects a real key or a secret-shaped variable", () => {
    expect(checkEnvProbe(probeRecipe)).toEqual([]);
    expect(
      checkEnvProbe([{ env_check: { names: "PATH OPENAI_API_KEY", key_prefix: "sfrun_" } }]),
    ).toEqual([]); // OPENAI_API_KEY may exist but only holds a token; its value is checked elsewhere
    expect(
      checkEnvProbe([{ env_check: { names: "PATH GITHUB_TOKEN", key_prefix: "sfrun_" } }]),
    ).toEqual(["secret-shaped variable visible: GITHUB_TOKEN"]);
    expect(checkEnvProbe([{ env_check: { names: "PATH", key_prefix: "sk-ant" } }])).toEqual([
      'ANTHROPIC_API_KEY does not start with sfrun_ (saw "sk-ant")',
    ]);
    expect(checkEnvProbe([])).toEqual(["no env_check line in the probe log"]);
  });

  it("finds a real key in harness output", () => {
    expect(leaksKey("the key is test-key-REAL-123456 ok", ["test-key-REAL-123456"])).toBe(true);
    expect(leaksKey("nothing here", ["test-key-REAL-123456"])).toBe(false);
    expect(leaksKey("short", ["abc"])).toBe(false);
  });
});
