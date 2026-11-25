import { fileURLToPath } from "node:url";

/** The agents the factory ships. `factory init` copies them into `.factory/agents/`. */
export const DEFAULT_AGENTS = ["triage", "plan", "implement"] as const;

/**
 * The directory that holds the default agents' `agents/` folder, so
 * `loadAgent(defaultAgentsFactoryDir(), "triage")` reads the shipped file.
 */
export function defaultAgentsFactoryDir(): string {
  return fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
}
