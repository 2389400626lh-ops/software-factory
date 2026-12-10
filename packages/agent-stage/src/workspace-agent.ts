/**
 * How a factory finds an agent: `.factory/agents/<name>.md`, else, for the default agents
 * (triage, plan, implement), the copy built into `factory`. `factory up`, `validate` and
 * `simulate` share it, so a configuration one of them accepts the others accept too.
 */
import type { LoadAgent } from "@agentrail/workflow";
import { loadAgent, parseAgent } from "./agent.ts";
import { DEFAULT_AGENT_FILES } from "./default-agents.gen.ts";
import { DEFAULT_AGENTS } from "./defaults.ts";

/** A default agent from the copy built into `factory` (no files on disk needed). */
async function embeddedAgent(name: keyof typeof DEFAULT_AGENT_FILES) {
  return parseAgent(new TextEncoder().encode(DEFAULT_AGENT_FILES[name]), {
    file: `builtin:agents/${name}.md`,
    name,
  });
}

/** Agents from `<factoryDir>/agents/`, else the defaults the factory ships. */
export function agentLoader(factoryDir: string): LoadAgent {
  return async (name) => {
    const own = await loadAgent(factoryDir, name);
    if (own.ok) return own;
    if (
      own.error.code === "agent_not_found" &&
      (DEFAULT_AGENTS as readonly string[]).includes(name)
    )
      return embeddedAgent(name as keyof typeof DEFAULT_AGENT_FILES);
    return {
      ok: false,
      error: {
        code: own.error.code,
        message: own.error.problems.map((p) => p.message).join("; ") || own.error.code,
      },
    };
  };
}
