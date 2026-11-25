/**
 * The tool policy for one attempt, from the agent's `tools` and the stage's
 * resolved permissions. The harness enforces it natively and never prompts
 * (packages/harness/src/permission.ts).
 */
import type { Agent, Permissions } from "@agentrail/contracts";
import type { PermissionPolicy } from "@agentrail/harness";
import { OUTPUT_DIR } from "./git.ts";

/** The factory's question tool, as the harness sees it. */
export const ASK_TOOL = "mcp__factory__ask";

/** What a read-only agent may use when it lists no tools. */
export const READ_ONLY_TOOLS: readonly string[] = ["Read", "Glob", "Grep"];

/** Rules that let any agent write its outputs and ask its question, and nothing more. */
export function outputRules(): string[] {
  return [`Write(./${OUTPUT_DIR}/**)`, `Edit(./${OUTPUT_DIR}/**)`, ASK_TOOL];
}

/**
 * - `read_only`: an allowlist, the agent's `tools.allow` or the read tools, plus the output rules.
 * - `workspace_write` with `tools.allow`: the same allowlist.
 * - `workspace_write` without: every tool but `tools.deny`; the sandbox is the boundary (no
 *   credentials, egress only to the proxies, a throwaway file system).
 *
 * `tools.deny` always applies, and deny rules win.
 */
export function permissionPolicy(agent: Agent, permissions: Permissions): PermissionPolicy {
  const deny = [...(agent.tools?.deny ?? [])];
  const allow = agent.tools?.allow;
  if (permissions === "workspace_write" && allow === undefined) {
    return { mode: "sandbox-boundary", allowTools: [], denyTools: deny, onDenied: "continue" };
  }
  const base = allow ?? READ_ONLY_TOOLS;
  return {
    mode: "allowlist",
    allowTools: [...new Set([...base, ...outputRules()])],
    denyTools: deny,
    onDenied: "continue",
  };
}
