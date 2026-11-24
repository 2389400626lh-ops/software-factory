/**
 * The scenarios in the isolation matrix. Each one turns on some of the isolation settings, so
 * the matrix shows what each setting changes on its own and what the full recipe does.
 */

export type SettingSource = "user" | "project" | "local";

export interface ClaudeScenario {
  harness: "claude";
  id: string;
  title: string;
  /** `dev` is the fake developer home built from canary/devhome; `throwaway` is an empty run-owned home. */
  home: "dev" | "throwaway";
  /** `run` sets CLAUDE_CONFIG_DIR to a run-owned directory the factory fills. */
  configDir: "default" | "run";
  /** `null` leaves out --setting-sources, which loads all three. */
  settingSources: SettingSource[] | null;
  mcpConfig: boolean;
  strictMcp: boolean;
  pluginDir: boolean;
  addDir: boolean;
  bare: boolean;
  /** CLAUDE_CODE_DISABLE_AUTO_MEMORY=1, ENABLE_CLAUDEAI_MCP_SERVERS=false, and no non-essential traffic. */
  hardenEnv: boolean;
  /** Fail the scenario when `system/init` lists skills, MCP servers or plugins we did not expect. */
  exact: boolean;
}

export interface CodexScenario {
  harness: "codex";
  id: string;
  title: string;
  home: "dev" | "throwaway";
  /** `run` sets CODEX_HOME to a run-owned directory. */
  codexHome: "default" | "run";
  repoTrust: "unset" | "trusted" | "untrusted";
  /** Add a `skills.config` entry that disables each skill found under the repo's .agents/skills. */
  disableRepoSkills: boolean;
  bundledSkillsOff: boolean;
  /** `-c project_doc_max_bytes=0`: stop Codex reading repo AGENTS.md files. */
  projectDocOff: boolean;
  /** The factory writes AGENTS.md, config.toml and skills into the run-owned home. */
  factoryHome: boolean;
  exact: boolean;
}

export type Scenario = ClaudeScenario | CodexScenario;

const claudeBase: Omit<ClaudeScenario, "id" | "title"> = {
  harness: "claude",
  home: "dev",
  configDir: "default",
  settingSources: null,
  mcpConfig: false,
  strictMcp: false,
  pluginDir: false,
  addDir: false,
  bare: false,
  hardenEnv: false,
  exact: false,
};

const claude = (id: string, title: string, over: Partial<ClaudeScenario>): ClaudeScenario => ({
  ...claudeBase,
  id,
  title,
  ...over,
});

const recipe: Partial<ClaudeScenario> = {
  home: "throwaway",
  configDir: "run",
  settingSources: ["user"],
  mcpConfig: true,
  strictMcp: true,
  pluginDir: true,
  hardenEnv: true,
  exact: true,
};

export const CLAUDE_SCENARIOS: readonly ClaudeScenario[] = [
  claude("claude.baseline", "No isolation: developer home, all setting sources (control)", {
    addDir: true,
  }),
  claude("claude.config-dir", "CLAUDE_CONFIG_DIR only (HOME stays the developer's)", {
    configDir: "run",
  }),
  claude("claude.setting-sources-user", "--setting-sources user only", {
    settingSources: ["user"],
    addDir: true,
  }),
  claude("claude.strict-mcp", "--strict-mcp-config --mcp-config only", {
    strictMcp: true,
    mcpConfig: true,
  }),
  claude("claude.plugin-dir", "--plugin-dir only", { pluginDir: true }),
  claude("claude.throwaway-home", "Throwaway HOME only", { home: "throwaway" }),
  claude("claude.bare", "--bare, with --mcp-config, --plugin-dir and --add-dir", {
    bare: true,
    mcpConfig: true,
    pluginDir: true,
    addDir: true,
  }),
  claude("claude.recipe", "The full recipe (what the factory runs)", recipe),
  claude("claude.recipe-add-dir", "The full recipe plus --add-dir", { ...recipe, addDir: true }),
  claude("claude.recipe-trusted-repo", "The recipe with repo setting sources on (a trusted repo)", {
    ...recipe,
    settingSources: ["user", "project", "local"],
  }),
];

const codexBase: Omit<CodexScenario, "id" | "title"> = {
  harness: "codex",
  home: "dev",
  codexHome: "default",
  repoTrust: "unset",
  disableRepoSkills: false,
  bundledSkillsOff: false,
  projectDocOff: false,
  factoryHome: false,
  exact: false,
};

const codex = (id: string, title: string, over: Partial<CodexScenario>): CodexScenario => ({
  ...codexBase,
  id,
  title,
  ...over,
});

export const CODEX_SCENARIOS: readonly CodexScenario[] = [
  codex("codex.baseline", "No isolation: developer home, project not trusted (control)", {}),
  codex("codex.trusted-repo", "Developer home, project trusted (shows what trust adds)", {
    repoTrust: "trusted",
  }),
  codex("codex.codex-home", "CODEX_HOME only (HOME stays the developer's)", {
    codexHome: "run",
    factoryHome: true,
  }),
  codex("codex.throwaway-home", "Throwaway HOME only", { home: "throwaway", factoryHome: true }),
  codex("codex.recipe", "The full recipe (what the factory runs)", {
    home: "throwaway",
    codexHome: "run",
    repoTrust: "untrusted",
    disableRepoSkills: true,
    bundledSkillsOff: true,
    projectDocOff: true,
    factoryHome: true,
    exact: true,
  }),
];

export const SCENARIOS: readonly Scenario[] = [...CLAUDE_SCENARIOS, ...CODEX_SCENARIOS];

export function findScenario(id: string): Scenario | undefined {
  return SCENARIOS.find((s) => s.id === id);
}
