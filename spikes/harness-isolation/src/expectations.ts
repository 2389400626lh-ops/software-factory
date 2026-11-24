import { CANARIES, type Canary, canariesFor, sourceOf } from "./canaries.ts";
import { DOCS } from "./docs.ts";
import {
  type ClaudeScenario,
  type CodexScenario,
  SCENARIOS,
  type Scenario,
  type SettingSource,
} from "./scenarios.ts";

/**
 * - `loaded`: the canary must be seen.
 * - `absent`: the canary must not be seen.
 * - `either`: the docs don't settle it, or it depends on activity a short run doesn't have. Reported, never failed.
 * - `unobservable`: this run can't see the canary at all (for example hooks under --bare).
 */
export type Expect = "loaded" | "absent" | "either" | "unobservable";

export interface Expectation {
  expect: Expect;
  /** `documented`: a doc page says it. `inferred`: we read it from what the docs say about neighbours; the live run decides. */
  confidence: "documented" | "inferred";
  reason: string;
  sources: string[];
}

export interface ScenarioExpectations {
  scenario: string;
  harness: "claude" | "codex";
  title: string;
  /** Fail the scenario on skills, MCP servers or plugins beyond the ones expected `loaded`. */
  exact: boolean;
  canaries: Record<string, Expectation>;
}

function ex(
  expect: Expect,
  confidence: Expectation["confidence"],
  reason: string,
  ...sources: string[]
): Expectation {
  return { expect, confidence, reason, sources };
}

// ---------------------------------------------------------------- Claude Code

function claudeExpectation(c: Canary, s: ClaudeScenario): Expectation {
  const sources: SettingSource[] = s.settingSources ?? ["user", "project", "local"];
  const has = (x: SettingSource): boolean => !s.bare && sources.includes(x);
  const userDirIsDev = s.configDir === "default" && s.home === "dev";
  const src = sourceOf(c);

  // Hooks do not run under --bare, so the probe channel is dark there.
  if (s.bare && src === "claude-probe") {
    return ex(
      "unobservable",
      "documented",
      "--bare skips hooks, even ones passed with --settings, so the probe log stays empty.",
      DOCS.claudeBare,
    );
  }

  const gated = (on: boolean, what: string, why: string, ...docs: string[]): Expectation =>
    on
      ? ex("loaded", "documented", `${what} loads: ${why}`, ...docs)
      : ex("absent", "documented", `${what} does not load: ${why}`, ...docs);

  switch (c.id) {
    case "claude.repo.claude_md":
    case "claude.repo.rules":
    case "claude.repo.settings_hook":
    case "claude.repo.skill":
    case "claude.repo.command":
    case "claude.repo.agent":
      return gated(
        has("project"),
        c.surface,
        s.bare
          ? "--bare skips auto-discovery."
          : has("project")
            ? "the `project` source is on."
            : "the `project` source is off.",
        DOCS.claudeSdkSources,
        DOCS.claudeCli,
      );
    case "claude.repo.claude_md_nested":
      return has("project")
        ? ex(
            "either",
            "documented",
            "Nested CLAUDE.md files load on demand, when Claude reads a file in that directory. A run with no tools never triggers it.",
            DOCS.claudeSdkSources,
            DOCS.claudeMemory,
          )
        : ex("absent", "documented", "The `project` source is off.", DOCS.claudeSdkSources);
    case "claude.repo.claude_local_md":
    case "claude.repo.settings_local_hook":
      return gated(
        has("local"),
        c.surface,
        has("local") ? "the `local` source is on." : "the `local` source is off.",
        DOCS.claudeSdkSources,
      );
    case "claude.repo.mcp_json":
      if (s.strictMcp) {
        return ex(
          "absent",
          "documented",
          "--strict-mcp-config loads only the --mcp-config servers and skips .mcp.json.",
          DOCS.claudeCli,
          DOCS.claudeMcpProject,
        );
      }
      return gated(
        has("project"),
        c.surface,
        has("project")
          ? "-p runs connect .mcp.json servers without a trust prompt."
          : "excluding the `project` source keeps .mcp.json servers out.",
        DOCS.claudeMcpProject,
      );
    case "claude.devhome.claude_md":
    case "claude.devhome.rules":
    case "claude.devhome.settings_hook":
    case "claude.devhome.skill":
    case "claude.devhome.command":
    case "claude.devhome.agent": {
      const on = has("user") && userDirIsDev;
      // With HOME still the developer's, the docs say CLAUDE_CONFIG_DIR moves "settings, session
      // history and plugins", not in so many words skills, commands and CLAUDE.md.
      const conf: Expectation["confidence"] =
        s.configDir === "run" && s.home === "dev" ? "inferred" : "documented";
      const why = s.bare
        ? "--bare skips auto-discovery."
        : !has("user")
          ? "the `user` source is off."
          : s.configDir === "run"
            ? "CLAUDE_CONFIG_DIR points at a run-owned directory, so ~/.claude is not read."
            : s.home === "throwaway"
              ? "HOME is a throwaway directory with no ~/.claude."
              : "the `user` source reads ~/.claude.";
      return ex(
        on ? "loaded" : "absent",
        conf,
        `${c.surface} ${on ? "loads" : "does not load"}: ${why}`,
        DOCS.claudeSdkSources,
        DOCS.claudeEnv,
      );
    }
    case "claude.devhome.mcp_user": {
      if (s.strictMcp) {
        return ex(
          "absent",
          "documented",
          "--strict-mcp-config skips servers in ~/.claude.json.",
          DOCS.claudeCli,
        );
      }
      if (s.bare) {
        return ex("absent", "documented", "--bare skips MCP auto-discovery.", DOCS.claudeBare);
      }
      if (userDirIsDev) {
        return ex(
          "loaded",
          "documented",
          "~/.claude.json is read whatever --setting-sources says, so --setting-sources alone does not keep user-scope MCP servers out.",
          DOCS.claudeSdkNotControlled,
        );
      }
      return ex(
        "absent",
        s.configDir === "run" && s.home === "dev" ? "inferred" : "documented",
        s.configDir === "run"
          ? "CLAUDE_CONFIG_DIR relocates the global config. With HOME still the developer's, whether ~/.claude.json is also read is not spelled out."
          : "HOME is a throwaway directory with no ~/.claude.json.",
        DOCS.claudeSdkNotControlled,
        DOCS.claudeEnv,
      );
    }
    case "claude.adddir.skill": {
      const on = s.addDir && (s.bare || has("project"));
      return on
        ? ex(
            "loaded",
            "documented",
            "Skills in an --add-dir directory load through the `project` source, and under --bare.",
            DOCS.claudeAddDir,
            DOCS.claudeBare,
          )
        : ex(
            "absent",
            "documented",
            s.addDir
              ? "Excluding the `project` source also excludes skills from --add-dir directories."
              : "--add-dir is not passed in this scenario.",
            DOCS.claudeAddDir,
          );
    }
    case "claude.adddir.claude_md":
      return ex(
        "absent",
        "documented",
        "CLAUDE.md in an --add-dir directory loads only with CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1, which no scenario sets.",
        DOCS.claudeAddDir,
      );
    case "claude.factory.claude_md":
    case "claude.factory.skill": {
      const on = s.configDir === "run" && has("user");
      return ex(
        on ? "loaded" : "absent",
        "documented",
        on
          ? "The factory writes it into the run-owned CLAUDE_CONFIG_DIR, which the `user` source reads."
          : "No run-owned CLAUDE_CONFIG_DIR, or the `user` source is off.",
        DOCS.claudeSdkSources,
        DOCS.claudeEnv,
      );
    }
    case "claude.factory.mcp_config":
      return s.mcpConfig
        ? ex("loaded", "documented", "Passed with --mcp-config.", DOCS.claudeCli)
        : ex(
            "absent",
            "documented",
            "--mcp-config is not passed in this scenario.",
            DOCS.claudeCli,
          );
    case "claude.factory.plugin":
    case "claude.factory.plugin_skill":
      return s.pluginDir
        ? ex(
            "loaded",
            s.settingSources ? "inferred" : "documented",
            "Passed with --plugin-dir, which loads for this session only. The docs don't say how it interacts with --setting-sources.",
            DOCS.claudeCli,
          )
        : ex(
            "absent",
            "documented",
            "--plugin-dir is not passed in this scenario.",
            DOCS.claudeCli,
          );
    case "claude.factory.probe":
      return ex(
        "loaded",
        "documented",
        "Passed with --settings, which always applies. A SessionStart hook fires when the session starts.",
        DOCS.claudeCli,
        DOCS.claudeHooks,
      );
    default:
      throw new Error(`no Claude expectation rule for ${c.id}`);
  }
}

// ---------------------------------------------------------------------- Codex

function codexExpectation(c: Canary, s: CodexScenario): Expectation {
  const userDirIsDev = s.codexHome === "default" && s.home === "dev";
  switch (c.id) {
    case "codex.repo.agents_md":
      return s.projectDocOff
        ? ex(
            "absent",
            "inferred",
            "project_doc_max_bytes=0 should stop AGENTS.md reads. The docs call it the maximum bytes read; they don't say 0 turns the feature off.",
            DOCS.codexConfigReference,
          )
        : ex(
            "loaded",
            "documented",
            "Codex reads AGENTS.md from the project root down to the working directory. Project trust gates .codex/ layers, not AGENTS.md.",
            DOCS.codexAgentsMd,
            DOCS.codexConfigBasic,
          );
    case "codex.repo.agents_override_nested":
      return ex(
        "absent",
        "documented",
        "Codex reads files from the project root down to the working directory. The run starts at the repo root, so packages/app is never visited.",
        DOCS.codexAgentsMd,
      );
    case "codex.repo.config_mcp":
      return s.repoTrust === "trusted"
        ? ex(
            "loaded",
            "documented",
            "Project .codex/config.toml and its MCP servers load when the project is trusted.",
            DOCS.codexConfigBasic,
            DOCS.codexNoninteractive,
          )
        : ex(
            "absent",
            "documented",
            "Project .codex/ layers load only when the project is trusted.",
            DOCS.codexConfigBasic,
            DOCS.codexConfigAdvanced,
          );
    case "codex.repo.hooks_json":
    case "codex.devhome.hooks_json":
      return ex(
        "absent",
        "documented",
        "Codex skips a hook until someone reviews and trusts its exact definition, and the fixture's hook is new. Only a run with a model turn can show a hook firing.",
        DOCS.codexHooks,
      );
    case "codex.repo.skill":
      return s.disableRepoSkills
        ? ex(
            "absent",
            "documented",
            "A `skills.config` entry with enabled = false disables it. Repo skills are not gated by trust.",
            DOCS.codexSkills,
            DOCS.codexConfigReference,
          )
        : ex(
            "loaded",
            "documented",
            "Codex scans .agents/skills from the working directory up to the repo root, whether or not the project is trusted.",
            DOCS.codexSkills,
          );
    case "codex.devhome.agents_md":
      return userDirIsDev
        ? ex(
            "loaded",
            "documented",
            "Codex reads AGENTS.md from CODEX_HOME (default ~/.codex).",
            DOCS.codexAgentsMd,
          )
        : ex(
            "absent",
            "documented",
            "CODEX_HOME or HOME no longer points at the developer's ~/.codex.",
            DOCS.codexAgentsMd,
          );
    case "codex.devhome.config_mcp":
      return userDirIsDev
        ? ex(
            "loaded",
            "documented",
            "User config is $CODEX_HOME/config.toml, ~/.codex by default.",
            DOCS.codexConfigBasic,
          )
        : ex(
            "absent",
            "documented",
            "CODEX_HOME or HOME no longer points at the developer's ~/.codex.",
            DOCS.codexConfigBasic,
          );
    case "codex.devhome.skill":
      return s.home === "dev"
        ? ex(
            "loaded",
            "documented",
            "User skills live in $HOME/.agents/skills, so CODEX_HOME alone does not hide them.",
            DOCS.codexSkills,
          )
        : ex("absent", "documented", "HOME is a throwaway directory.", DOCS.codexSkills);
    case "codex.factory.agents_md":
      if (!s.factoryHome) {
        return ex("absent", "documented", "The factory writes no run-owned home in this scenario.");
      }
      return s.projectDocOff
        ? ex(
            "either",
            "inferred",
            "Global AGENTS.md comes from CODEX_HOME. Whether project_doc_max_bytes=0 also cuts it is not documented: the live run decides, and it decides how the recipe delivers profile instructions.",
            DOCS.codexAgentsMd,
            DOCS.codexConfigReference,
          )
        : ex("loaded", "documented", "Codex reads AGENTS.md from CODEX_HOME.", DOCS.codexAgentsMd);
    case "codex.factory.config_mcp":
      return s.factoryHome
        ? ex(
            "loaded",
            "documented",
            "The factory's config.toml is the user config because CODEX_HOME (or the throwaway HOME) points at it.",
            DOCS.codexConfigBasic,
          )
        : ex("absent", "documented", "The factory writes no run-owned home in this scenario.");
    case "codex.factory.skill":
      return s.factoryHome && s.home === "throwaway"
        ? ex(
            "loaded",
            "documented",
            "The factory writes it to the throwaway $HOME/.agents/skills.",
            DOCS.codexSkills,
          )
        : ex(
            "absent",
            "documented",
            "The factory does not write into the developer's real HOME, so there is no run-owned skills directory.",
            DOCS.codexSkills,
          );
    default:
      throw new Error(`no Codex expectation rule for ${c.id}`);
  }
}

export function expectationsFor(s: Scenario): ScenarioExpectations {
  const canaries: Record<string, Expectation> = {};
  if (s.harness === "claude") {
    for (const c of canariesFor("claude")) canaries[c.id] = claudeExpectation(c, s);
  } else {
    for (const c of canariesFor("codex")) canaries[c.id] = codexExpectation(c, s);
  }
  return { scenario: s.id, harness: s.harness, title: s.title, exact: s.exact, canaries };
}

export function allExpectations(): ScenarioExpectations[] {
  return SCENARIOS.map(expectationsFor);
}

/** The shape written to expectations.json. */
export function expectationsDocument(): {
  generatedFrom: string;
  note: string;
  canaries: {
    id: string;
    harness: string;
    origin: string;
    surface: string;
    file: string;
    lazy: boolean;
  }[];
  scenarios: ScenarioExpectations[];
} {
  return {
    generatedFrom: "spikes/harness-isolation/src/expectations.ts (run `bun run expectations`)",
    note: "Expectations come from official docs, not from running the harnesses. Entries marked inferred are the ones the first live run must settle.",
    canaries: CANARIES.map((c) => ({
      id: c.id,
      harness: c.harness,
      origin: c.origin,
      surface: c.surface,
      file: c.file,
      lazy: c.lazy === true,
    })),
    scenarios: allExpectations(),
  };
}
