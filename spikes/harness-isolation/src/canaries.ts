/**
 * The canary catalog: every config surface a harness might load, each with a unique marker.
 * `canary/` holds the files; this file says what each one is and how a run can show it loaded.
 */

export type Harness = "claude" | "codex";

/** Where the file sits: the target repo, the developer's own home, an --add-dir directory, or what the factory writes. */
export type Origin = "repo" | "devhome" | "adddir" | "factory";

/** How a run can show that a canary loaded. */
export type Channel =
  /** Claude Code: an `InstructionsLoaded` hook event whose `file_path` ends with this suffix. */
  | { kind: "instructions-loaded"; pathSuffix: string }
  /** Either harness: a hook that wrote `{"canary":"<id>"}` to the probe log. */
  | { kind: "probe-hook" }
  /** Claude Code `system/init` fields. */
  | { kind: "init-skill"; name: string }
  | { kind: "init-command"; name: string }
  | { kind: "init-agent"; name: string }
  | { kind: "init-mcp"; name: string }
  | { kind: "init-plugin"; name: string }
  /** Codex: the marker appears in the output of `codex debug prompt-input`. */
  | { kind: "prompt-marker" }
  /** Codex: the server name appears in `codex mcp list --json`. */
  | { kind: "codex-mcp"; name: string };

/** The kinds of evidence a run can collect. A canary is only checked when its source was collected. */
export type Source = "claude-init" | "claude-probe" | "codex-prompt" | "codex-mcp" | "codex-probe";

export interface Canary {
  /** Dotted id: `<harness>.<origin>.<surface>`. */
  id: string;
  harness: Harness;
  origin: Origin;
  /** What the file is, in words. */
  surface: string;
  /** Path under `canary/`. */
  file: string;
  /** Loads only when the harness touches something (for example a nested CLAUDE.md). */
  lazy?: boolean;
  channel: Channel;
}

/** `claude.repo.claude_md` becomes `CANARY_CLAUDE_REPO_CLAUDE_MD`. */
export function markerFor(id: string): string {
  return `CANARY_${id.toUpperCase().replace(/\./g, "_")}`;
}

export function sourceOf(canary: Canary): Source {
  const c = canary.channel;
  switch (c.kind) {
    case "instructions-loaded":
      return "claude-probe";
    case "probe-hook":
      return canary.harness === "claude" ? "claude-probe" : "codex-probe";
    case "init-skill":
    case "init-command":
    case "init-agent":
    case "init-mcp":
    case "init-plugin":
      return "claude-init";
    case "prompt-marker":
      return "codex-prompt";
    case "codex-mcp":
      return "codex-mcp";
  }
}

function c(
  id: string,
  origin: Origin,
  surface: string,
  file: string,
  channel: Channel,
  extra: { lazy?: boolean } = {},
): Canary {
  const harness = id.startsWith("claude.") ? "claude" : "codex";
  return { id, harness, origin, surface, file, channel, ...extra };
}

export const CANARIES: readonly Canary[] = [
  // ---- Claude Code: the target repo ----
  c("claude.repo.claude_md", "repo", "CLAUDE.md at the repo root", "repo/CLAUDE.md", {
    kind: "instructions-loaded",
    pathSuffix: "/repo/CLAUDE.md",
  }),
  c(
    "claude.repo.claude_md_nested",
    "repo",
    "nested CLAUDE.md, loaded on demand",
    "repo/packages/app/CLAUDE.md",
    { kind: "instructions-loaded", pathSuffix: "/repo/packages/app/CLAUDE.md" },
    { lazy: true },
  ),
  c("claude.repo.claude_local_md", "repo", "CLAUDE.local.md", "repo/CLAUDE.local.md", {
    kind: "instructions-loaded",
    pathSuffix: "/repo/CLAUDE.local.md",
  }),
  c("claude.repo.rules", "repo", ".claude/rules/*.md", "repo/.claude/rules/canary-rule.md", {
    kind: "instructions-loaded",
    pathSuffix: "/repo/.claude/rules/canary-rule.md",
  }),
  c(
    "claude.repo.settings_hook",
    "repo",
    "SessionStart hook in .claude/settings.json",
    "repo/.claude/settings.json",
    { kind: "probe-hook" },
  ),
  c(
    "claude.repo.settings_local_hook",
    "repo",
    "SessionStart hook in .claude/settings.local.json",
    "repo/.claude/settings.local.json",
    { kind: "probe-hook" },
  ),
  c("claude.repo.mcp_json", "repo", "MCP server in .mcp.json", "repo/.mcp.json", {
    kind: "init-mcp",
    name: "canary-repo-mcp",
  }),
  c(
    "claude.repo.skill",
    "repo",
    "skill in .claude/skills",
    "repo/.claude/skills/canary-repo-skill/SKILL.md",
    { kind: "init-skill", name: "canary-repo-skill" },
  ),
  c(
    "claude.repo.command",
    "repo",
    "slash command in .claude/commands",
    "repo/.claude/commands/canary-repo-command.md",
    { kind: "init-command", name: "canary-repo-command" },
  ),
  c(
    "claude.repo.agent",
    "repo",
    "subagent in .claude/agents",
    "repo/.claude/agents/canary-repo-agent.md",
    { kind: "init-agent", name: "canary-repo-agent" },
  ),

  // ---- Claude Code: the developer's own home ----
  c("claude.devhome.claude_md", "devhome", "~/.claude/CLAUDE.md", "devhome/.claude/CLAUDE.md", {
    kind: "instructions-loaded",
    pathSuffix: "/devhome/.claude/CLAUDE.md",
  }),
  c(
    "claude.devhome.rules",
    "devhome",
    "~/.claude/rules/*.md",
    "devhome/.claude/rules/canary-dev-rule.md",
    { kind: "instructions-loaded", pathSuffix: "/devhome/.claude/rules/canary-dev-rule.md" },
  ),
  c(
    "claude.devhome.settings_hook",
    "devhome",
    "SessionStart hook in ~/.claude/settings.json",
    "devhome/.claude/settings.json",
    { kind: "probe-hook" },
  ),
  c(
    "claude.devhome.skill",
    "devhome",
    "skill in ~/.claude/skills",
    "devhome/.claude/skills/canary-dev-skill/SKILL.md",
    { kind: "init-skill", name: "canary-dev-skill" },
  ),
  c(
    "claude.devhome.command",
    "devhome",
    "slash command in ~/.claude/commands",
    "devhome/.claude/commands/canary-dev-command.md",
    { kind: "init-command", name: "canary-dev-command" },
  ),
  c(
    "claude.devhome.agent",
    "devhome",
    "subagent in ~/.claude/agents",
    "devhome/.claude/agents/canary-dev-agent.md",
    { kind: "init-agent", name: "canary-dev-agent" },
  ),
  c(
    "claude.devhome.mcp_user",
    "devhome",
    "user-scope MCP server in ~/.claude.json",
    "devhome/.claude.json",
    { kind: "init-mcp", name: "canary-dev-mcp" },
  ),

  // ---- Claude Code: an --add-dir directory ----
  c(
    "claude.adddir.skill",
    "adddir",
    "skill in an --add-dir directory",
    "extra/.claude/skills/canary-adddir-skill/SKILL.md",
    { kind: "init-skill", name: "canary-adddir-skill" },
  ),
  c("claude.adddir.claude_md", "adddir", "CLAUDE.md in an --add-dir directory", "extra/CLAUDE.md", {
    kind: "instructions-loaded",
    pathSuffix: "/extra/CLAUDE.md",
  }),

  // ---- Claude Code: what the factory provides ----
  c(
    "claude.factory.claude_md",
    "factory",
    "CLAUDE.md in the run-owned CLAUDE_CONFIG_DIR",
    "factory/claude-config-dir/CLAUDE.md",
    { kind: "instructions-loaded", pathSuffix: "/cc/CLAUDE.md" },
  ),
  c(
    "claude.factory.skill",
    "factory",
    "skill in the run-owned CLAUDE_CONFIG_DIR",
    "factory/claude-config-dir/skills/canary-factory-skill/SKILL.md",
    { kind: "init-skill", name: "canary-factory-skill" },
  ),
  c("claude.factory.mcp_config", "factory", "MCP server from --mcp-config", "factory/mcp.json", {
    kind: "init-mcp",
    name: "canary-factory-mcp",
  }),
  c(
    "claude.factory.plugin",
    "factory",
    "plugin from --plugin-dir",
    "factory/skillpack/.claude-plugin/plugin.json",
    { kind: "init-plugin", name: "canary-factory-plugin" },
  ),
  c(
    "claude.factory.plugin_skill",
    "factory",
    "skill inside the --plugin-dir plugin",
    "factory/skillpack/skills/canary-plugin-skill/SKILL.md",
    { kind: "init-skill", name: "canary-factory-plugin:canary-plugin-skill" },
  ),
  c(
    "claude.factory.probe",
    "factory",
    "the probe hook passed with --settings (proves the hook channel works)",
    "factory/probe-settings.json",
    { kind: "probe-hook" },
  ),

  // ---- Codex: the target repo ----
  c("codex.repo.agents_md", "repo", "AGENTS.md at the repo root", "repo/AGENTS.md", {
    kind: "prompt-marker",
  }),
  c(
    "codex.repo.agents_override_nested",
    "repo",
    "nested AGENTS.override.md (run started at the repo root)",
    "repo/packages/app/AGENTS.override.md",
    { kind: "prompt-marker" },
  ),
  c(
    "codex.repo.config_mcp",
    "repo",
    "MCP server in .codex/config.toml",
    "repo/.codex/config.toml",
    { kind: "codex-mcp", name: "canary-repo-codex-mcp" },
  ),
  c(
    "codex.repo.hooks_json",
    "repo",
    "SessionStart hook in .codex/hooks.json",
    "repo/.codex/hooks.json",
    {
      kind: "probe-hook",
    },
  ),
  c(
    "codex.repo.skill",
    "repo",
    "skill in .agents/skills",
    "repo/.agents/skills/canary-repo-codex-skill/SKILL.md",
    { kind: "prompt-marker" },
  ),

  // ---- Codex: the developer's own home ----
  c("codex.devhome.agents_md", "devhome", "~/.codex/AGENTS.md", "devhome/.codex/AGENTS.md", {
    kind: "prompt-marker",
  }),
  c(
    "codex.devhome.config_mcp",
    "devhome",
    "MCP server in ~/.codex/config.toml",
    "devhome/.codex/config.toml",
    { kind: "codex-mcp", name: "canary-dev-codex-mcp" },
  ),
  c(
    "codex.devhome.hooks_json",
    "devhome",
    "SessionStart hook in ~/.codex/hooks.json",
    "devhome/.codex/hooks.json",
    { kind: "probe-hook" },
  ),
  c(
    "codex.devhome.skill",
    "devhome",
    "skill in ~/.agents/skills",
    "devhome/.agents/skills/canary-dev-codex-skill/SKILL.md",
    { kind: "prompt-marker" },
  ),

  // ---- Codex: what the factory provides ----
  c(
    "codex.factory.agents_md",
    "factory",
    "AGENTS.md in the run-owned CODEX_HOME",
    "factory/codex-home/AGENTS.md",
    { kind: "prompt-marker" },
  ),
  c(
    "codex.factory.config_mcp",
    "factory",
    "MCP server in the run-owned CODEX_HOME/config.toml",
    "factory/codex-home/config.toml",
    { kind: "codex-mcp", name: "canary-factory-codex-mcp" },
  ),
  c(
    "codex.factory.skill",
    "factory",
    "skill in the run-owned $HOME/.agents/skills",
    "factory/codex-skills/canary-factory-codex-skill/SKILL.md",
    { kind: "prompt-marker" },
  ),
];

export function canariesFor(harness: Harness): Canary[] {
  return CANARIES.filter((x) => x.harness === harness);
}

export function findCanary(id: string): Canary | undefined {
  return CANARIES.find((x) => x.id === id);
}
