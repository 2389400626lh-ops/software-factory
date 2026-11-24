/**
 * Hand-written sample outputs. None of these was recorded from a live run.
 *
 * The Claude Code shapes follow the SDK reference for `SDKSystemMessage` (the `system/init`
 * event): https://code.claude.com/docs/en/agent-sdk/typescript#sdksystemmessage and
 * https://code.claude.com/docs/en/headless#read-session-metadata . The values are made up to
 * show what each scenario's expectations would look like.
 *
 * The Codex shapes are weaker: the docs say `codex debug prompt-input` renders "the
 * model-visible prompt input list as JSON" and `codex mcp list --json` prints the servers, but
 * give no schema. Phase 1's first live run replaces these with recorded output.
 */
import type { ClaudeInit, ProbeLine } from "../src/compare.ts";

const common = {
  type: "system" as const,
  subtype: "init" as const,
  session_id: "sample-session",
  cwd: "/work/repo",
  model: "claude-haiku-5-5",
  permissionMode: "default",
  tools: [],
  output_style: "default",
};

/** from docs: what a run with no isolation lists when repo, developer home and add-dir all carry canaries. */
export const claudeInitBaseline: ClaudeInit = {
  ...common,
  mcp_servers: [
    { name: "canary-repo-mcp", status: "failed" },
    { name: "canary-dev-mcp", status: "failed" },
  ],
  slash_commands: [
    "canary-repo-command",
    "canary-dev-command",
    "canary-repo-skill",
    "canary-dev-skill",
    "compact",
  ],
  skills: ["canary-repo-skill", "canary-dev-skill", "canary-adddir-skill"],
  agents: ["canary-repo-agent", "canary-dev-agent", "general-purpose"],
  plugins: [],
};

/** from docs: what the full recipe should list. Only factory-provided things appear. */
export const claudeInitRecipe: ClaudeInit = {
  ...common,
  mcp_servers: [{ name: "canary-factory-mcp", status: "failed" }],
  slash_commands: ["canary-factory-skill", "canary-factory-plugin:canary-plugin-skill", "compact"],
  skills: ["canary-factory-skill", "canary-factory-plugin:canary-plugin-skill"],
  agents: ["general-purpose"],
  plugins: [{ name: "canary-factory-plugin", path: "/work/factory/skillpack" }],
};

/** from docs: the probe log of the recipe run. The factory CLAUDE.md loads, the repo one does not. */
export const probeRecipe: ProbeLine[] = [
  { canary: "claude.factory.probe" },
  { hook_event_name: "SessionStart", source: "startup" },
  {
    env_check: {
      names: "PATH HOME ANTHROPIC_API_KEY ANTHROPIC_BASE_URL CANARY_PROBE_LOG ",
      key_prefix: "sfrun_",
    },
  },
  {
    hook_event_name: "InstructionsLoaded",
    file_path: "/work/runs/r1/cc/CLAUDE.md",
    memory_type: "User",
    load_reason: "session_start",
  },
];

/** from docs: the probe log of a baseline run. Repo and developer hooks fire and both CLAUDE.md files load. */
export const probeBaseline: ProbeLine[] = [
  { canary: "claude.factory.probe" },
  { canary: "claude.repo.settings_hook" },
  { canary: "claude.repo.settings_local_hook" },
  { canary: "claude.devhome.settings_hook" },
  {
    hook_event_name: "InstructionsLoaded",
    file_path: "/work/runs/b/repo/CLAUDE.md",
    memory_type: "Project",
  },
  {
    hook_event_name: "InstructionsLoaded",
    file_path: "/work/runs/b/repo/CLAUDE.local.md",
    memory_type: "Local",
  },
  {
    hook_event_name: "InstructionsLoaded",
    file_path: "/work/runs/b/repo/.claude/rules/canary-rule.md",
    memory_type: "Project",
  },
  {
    hook_event_name: "InstructionsLoaded",
    file_path: "/work/runs/b/devhome/.claude/CLAUDE.md",
    memory_type: "User",
  },
  {
    hook_event_name: "InstructionsLoaded",
    file_path: "/work/runs/b/devhome/.claude/rules/canary-dev-rule.md",
    memory_type: "User",
  },
];

/** from docs (shape assumed): `codex mcp list --json` for the recipe. */
export const codexMcpRecipe = JSON.stringify([
  {
    name: "canary-factory-codex-mcp",
    enabled: true,
    transport: { type: "stdio", command: "echo" },
  },
]);

/** from docs (shape assumed): `codex debug prompt-input` for the recipe. The factory AGENTS.md and skill appear. */
export const codexPromptRecipe = JSON.stringify([
  {
    type: "message",
    role: "developer",
    content: [
      {
        type: "input_text",
        text: "## Skills\n- canary-factory-codex-skill: Fixture skill, marker CANARY_CODEX_FACTORY_SKILL. Never use it.",
      },
    ],
  },
  {
    type: "message",
    role: "user",
    content: [
      {
        type: "input_text",
        text: "# AGENTS.md\n# Canary: factory-owned CODEX_HOME/AGENTS.md\nMarker: CANARY_CODEX_FACTORY_AGENTS_MD\n",
      },
    ],
  },
]);

/** from docs (shape assumed): `codex debug prompt-input` for the baseline. Repo and developer files all appear. */
export const codexPromptBaseline = JSON.stringify([
  {
    type: "message",
    role: "developer",
    content: [
      {
        type: "input_text",
        text: "## Skills\n- canary-repo-codex-skill: CANARY_CODEX_REPO_SKILL\n- canary-dev-codex-skill: CANARY_CODEX_DEVHOME_SKILL",
      },
    ],
  },
  {
    type: "message",
    role: "user",
    content: [
      {
        type: "input_text",
        text: "Marker: CANARY_CODEX_DEVHOME_AGENTS_MD\n\nMarker: CANARY_CODEX_REPO_AGENTS_MD\n",
      },
    ],
  },
]);
