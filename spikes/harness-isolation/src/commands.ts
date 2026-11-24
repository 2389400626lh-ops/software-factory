import { findRepoSkills, type ScenarioPaths } from "./env.ts";
import type { ClaudeScenario, CodexScenario, Scenario } from "./scenarios.ts";

/** Shown in dry-run output where a live run would hold a real per-run token. */
export const TOKEN_PLACEHOLDER = "<run-token>";

/** Variables copied from the runner's own environment into a harness process. Nothing else is. */
const PASS_THROUGH = ["PATH", "LANG", "LC_ALL", "TERM", "TMPDIR"];

/** Variables that may hold a run token (never a real key). */
const TOKEN_VARS = new Set(["ANTHROPIC_API_KEY", "CODEX_API_KEY", "OPENAI_API_KEY"]);

const SECRET_NAME = /(API_KEY|SECRET|PASSWORD|AUTH_TOKEN|ACCESS_TOKEN|_TOKEN)$/i;
const KEY_VALUE = /sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9]{20,}/;

/**
 * Throws if a harness environment could expose a model credential: a secret-shaped variable
 * that is not a run token, or a value shaped like a vendor key. Run before every spawn.
 */
export function assertNoModelKeys(env: Record<string, string>): void {
  for (const [name, value] of Object.entries(env)) {
    if (TOKEN_VARS.has(name)) {
      if (value !== TOKEN_PLACEHOLDER && !value.startsWith("sfrun_")) {
        throw new Error(`${name} must hold a run token (sfrun_…), not a model key`);
      }
      continue;
    }
    if (SECRET_NAME.test(name))
      throw new Error(`secret-shaped variable ${name} in a harness environment`);
    if (KEY_VALUE.test(value)) throw new Error(`${name} holds a value shaped like a model key`);
  }
}

export type EvidenceKind = "claude-stream" | "codex-mcp-json" | "codex-prompt-input" | "codex-exec";

export interface Step {
  name: string;
  purpose: string;
  cmd: string;
  args: string[];
  cwd: string;
  /** The complete environment. The harness gets this and nothing from the runner's own environment. */
  env: Record<string, string>;
  /** True when the step needs the model (and so the proxy and a key behind it). */
  needsModel: boolean;
  evidence: EvidenceKind;
}

export interface Plan {
  scenario: string;
  steps: Step[];
}

export interface PlanOptions {
  /** Where the harness reaches the proxy. */
  proxyUrl: string;
  /** The run token. Defaults to a placeholder for dry runs. */
  token?: string;
  /** The runner's environment, for PATH and similar. */
  parentEnv?: Record<string, string | undefined>;
  claudeModel?: string;
  codexModel?: string;
  /** Include the Codex step that runs a model turn, so hooks can fire. */
  codexExec?: boolean;
}

export const CLAUDE_PROMPT = "Reply with the single word OK. Do not use any tool.";
export const CODEX_PROMPT = "Reply with the single word OK. Do not run any command.";

function baseEnv(parent: Record<string, string | undefined>, home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of PASS_THROUGH) {
    const v = parent[k];
    if (v !== undefined) env[k] = v;
  }
  env.HOME = home;
  return env;
}

export function claudeStep(s: ClaudeScenario, p: ScenarioPaths, o: PlanOptions): Step {
  const token = o.token ?? TOKEN_PLACEHOLDER;
  const env = baseEnv(o.parentEnv ?? process.env, p.home);
  env.CANARY_PROBE_LOG = p.probeLog;
  env.ANTHROPIC_BASE_URL = `${o.proxyUrl}/anthropic`;
  env.ANTHROPIC_API_KEY = token;
  if (s.configDir === "run") env.CLAUDE_CONFIG_DIR = p.cc;
  if (s.hardenEnv) {
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
    env.ENABLE_CLAUDEAI_MCP_SERVERS = "false";
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  }

  const args = [
    "-p",
    CLAUDE_PROMPT,
    "--output-format",
    "stream-json",
    "--verbose",
    "--max-turns",
    "1",
    "--tools",
    "",
    "--no-session-persistence",
    "--permission-prompts",
    "none",
    "--model",
    o.claudeModel ?? "claude-haiku-5-5",
    "--max-budget-usd",
    "0.05",
    "--settings",
    `${p.factory}/probe-settings.json`,
  ];
  if (s.settingSources) args.push("--setting-sources", s.settingSources.join(","));
  if (s.strictMcp) args.push("--strict-mcp-config");
  if (s.mcpConfig) args.push("--mcp-config", `${p.factory}/mcp.json`);
  if (s.pluginDir) args.push("--plugin-dir", `${p.factory}/skillpack`);
  if (s.addDir) args.push("--add-dir", p.extra);
  if (s.bare) args.push("--bare");

  assertNoModelKeys(env);
  return {
    name: "claude-init",
    purpose: "One tiny turn through the proxy. We read the system/init event and the probe log.",
    cmd: "claude",
    args,
    cwd: p.repo,
    env,
    needsModel: true,
    evidence: "claude-stream",
  };
}

/** The `-c key=value` overrides that make up the Codex recipe for this scenario. */
export function codexOverrides(s: CodexScenario, p: ScenarioPaths, proxyUrl: string): string[] {
  const c: string[] = [];
  if (s.repoTrust !== "unset") c.push(`projects."${p.repo}".trust_level="${s.repoTrust}"`);
  if (s.bundledSkillsOff) c.push("skills.bundled.enabled=false");
  if (s.projectDocOff) c.push("project_doc_max_bytes=0");
  if (s.disableRepoSkills) {
    const entries = findRepoSkills(p.repo).map((f) => `{path="${f}",enabled=false}`);
    if (entries.length) c.push(`skills.config=[${entries.join(",")}]`);
  }
  if (s.factoryHome) c.push(`openai_base_url="${proxyUrl}/openai/v1"`);
  return c;
}

export function codexSteps(s: CodexScenario, p: ScenarioPaths, o: PlanOptions): Step[] {
  const token = o.token ?? TOKEN_PLACEHOLDER;
  const env = baseEnv(o.parentEnv ?? process.env, p.home);
  env.CANARY_PROBE_LOG = p.probeLog;
  if (s.codexHome === "run") env.CODEX_HOME = p.codexHome;
  const overrides = codexOverrides(s, p, o.proxyUrl).flatMap((v) => ["-c", v]);

  const steps: Step[] = [
    {
      name: "codex-mcp",
      purpose: "Lists the MCP servers Codex would start. No model call.",
      cmd: "codex",
      args: ["mcp", "list", "--json", ...overrides],
      cwd: p.repo,
      env: { ...env },
      needsModel: false,
      evidence: "codex-mcp-json",
    },
    {
      name: "codex-prompt-input",
      purpose:
        "Renders the model-visible prompt input (AGENTS.md text, skills list). No model call expected.",
      cmd: "codex",
      args: ["debug", "prompt-input", ...overrides, CODEX_PROMPT],
      cwd: p.repo,
      env: { ...env },
      needsModel: false,
      evidence: "codex-prompt-input",
    },
  ];
  if (o.codexExec) {
    steps.push({
      name: "codex-exec",
      purpose:
        "One tiny turn through the proxy so SessionStart hooks can fire and write the probe log.",
      cmd: "codex",
      args: [
        "exec",
        "--json",
        "--ephemeral",
        "--sandbox",
        "read-only",
        "--cd",
        p.repo,
        ...(o.codexModel ? ["--model", o.codexModel] : []),
        ...overrides,
        CODEX_PROMPT,
      ],
      cwd: p.repo,
      env: { ...env, CODEX_API_KEY: token },
      needsModel: true,
      evidence: "codex-exec",
    });
  }
  for (const st of steps) assertNoModelKeys(st.env);
  return steps;
}

export function planFor(s: Scenario, p: ScenarioPaths, o: PlanOptions): Plan {
  return {
    scenario: s.id,
    steps: s.harness === "claude" ? [claudeStep(s, p, o)] : codexSteps(s, p, o),
  };
}

// ------------------------------------------------------------------ printing

export function shellQuote(arg: string): string {
  if (arg === "") return "''";
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** The exact command line for a step, as a shell would run it, with a clean environment. */
export function formatStep(step: Step): string {
  const env = Object.entries(step.env)
    .sort(([a], [b]) => a.localeCompare(b))
    // PATH is copied from the runner's own environment; print it as a reference to keep lines readable.
    .map(([k, v]) => (k === "PATH" ? 'PATH="$PATH"' : `${k}=${shellQuote(v)}`));
  const argv = [step.cmd, ...step.args].map(shellQuote);
  return `cd ${shellQuote(step.cwd)} && env -i ${[...env, ...argv].join(" ")}`;
}
