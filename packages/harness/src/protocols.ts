/**
 * What an exec driver needs to know about one harness: how to build its
 * command line and env for a turn, how to read its output, and what it can do.
 *
 * Flags come from the Claude Code CLI reference and headless docs, and the
 * Codex non-interactive docs and CLI reference. None of them has been checked
 * against a live run yet (Phase 0 makes none); ADR-0001 lists the live checks.
 */

import type { HarnessCapabilities } from "./capabilities.ts";
import { MODEL_PROXY_PLACEHOLDER_KEY, type SessionSpec } from "./driver.ts";
import type { HarnessKind } from "./events.ts";
import { createClaudeStreamJsonMapper } from "./mappers/claude.ts";
import { createCodexExecJsonMapper } from "./mappers/codex.ts";
import type { ProtocolMapper } from "./turn.ts";

export interface InvocationInput {
  readonly spec: SessionSpec;
  readonly prompt: string;
  /** The native session to continue, if any. */
  readonly resumeSessionId?: string;
}

export interface Invocation {
  /** Arguments after the executable. */
  readonly args: readonly string[];
  /** Env vars added on top of `spec.env`. Never a real credential. */
  readonly env: Readonly<Record<string, string>>;
  /** The prompt goes on stdin, so a prompt starting with `-` can't be read as a flag. */
  readonly stdin: string;
}

export interface ExecProtocol {
  readonly harness: HarnessKind;
  readonly driverId: string;
  /** Executable name inside the sandbox. */
  readonly binary: string;
  readonly capabilities: HarnessCapabilities;
  invocation(input: InvocationInput): Invocation;
  createMapper(spec: SessionSpec): ProtocolMapper;
  /** Files holding the native session, relative to the config dir. */
  stateFiles(sessionId: string, spec: SessionSpec): readonly string[];
}

export interface ClaudeCodeProtocolOptions {
  /** Pass `--include-partial-messages` for token deltas. Default true. */
  readonly partialMessages?: boolean;
}

export const CLAUDE_CODE_EXEC_CAPABILITIES: HarnessCapabilities = {
  harness: "claude-code",
  driver: "claude-code-exec",
  transport: "exec-jsonl",
  verified: "recorded",
  turns: {
    supportsInterrupt: true,
    interruptMechanism: "signal",
    supportsSteering: false,
    supportsQueuedTurns: false,
    processPerTurn: true,
    terminalStatusQuality: "strong",
  },
  sessions: {
    supportsResume: true,
    exposesNativeSessionId: true,
    resumeAcrossSandboxes: "native-state-files",
    supportsFork: true,
  },
  streaming: { assistantText: "delta", reasoning: "delta", toolOutput: "final" },
  tools: {
    emitsToolStarted: true,
    emitsToolCompleted: true,
    exposesToolCallIds: true,
    supportsMcp: true,
    fileChanges: "derived",
    commandExitCodes: "none",
  },
  approvals: {
    enforcement: "native",
    liveCallback: false,
    reportsDenials: true,
    toolAllowlist: true,
  },
  usage: { tokens: "per-turn", costUsd: "reported", cacheTokens: true, reasoningTokens: true },
  planning: { emitsPlan: true, questions: "mcp-tool" },
};

export function claudeCodeProtocol(options: ClaudeCodeProtocolOptions = {}): ExecProtocol {
  const partial = options.partialMessages ?? true;
  return {
    harness: "claude-code",
    driverId: "claude-code-exec",
    binary: "claude",
    capabilities: partial
      ? CLAUDE_CODE_EXEC_CAPABILITIES
      : {
          ...CLAUDE_CODE_EXEC_CAPABILITIES,
          streaming: { assistantText: "message", reasoning: "message", toolOutput: "final" },
        },
    invocation({ spec, prompt, resumeSessionId }) {
      const args: string[] = ["-p", "--output-format", "stream-json", "--verbose"];
      if (partial) args.push("--include-partial-messages");
      if (spec.model) args.push("--model", spec.model);
      const policy = spec.permissions;
      if (policy.mode === "allowlist") {
        // dontAsk: anything that would prompt is denied. Never blocks.
        args.push("--permission-mode", "dontAsk");
        if (policy.allowTools.length > 0) args.push("--allowedTools", ...policy.allowTools);
      } else {
        args.push("--permission-mode", "bypassPermissions");
      }
      if (policy.denyTools.length > 0) args.push("--disallowedTools", ...policy.denyTools);
      if (spec.limits?.maxTurns !== undefined)
        args.push("--max-turns", String(spec.limits.maxTurns));
      if (spec.limits?.maxBudgetUsd !== undefined) {
        args.push("--max-budget-usd", String(spec.limits.maxBudgetUsd));
      }
      const iso = spec.isolation;
      if (iso?.mcpConfigPath) args.push("--strict-mcp-config", "--mcp-config", iso.mcpConfigPath);
      if (iso?.configDir) args.push("--setting-sources", "user");
      for (const dir of iso?.pluginDirs ?? []) args.push("--plugin-dir", dir);
      if (resumeSessionId) args.push("--resume", resumeSessionId);

      const env: Record<string, string> = {
        DISABLE_AUTOUPDATER: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      };
      if (iso?.configDir) env.CLAUDE_CONFIG_DIR = iso.configDir;
      if (spec.modelProxy) {
        env.ANTHROPIC_BASE_URL = spec.modelProxy.baseUrl;
        env.ANTHROPIC_API_KEY = MODEL_PROXY_PLACEHOLDER_KEY;
      }
      return { args, env, stdin: prompt };
    },
    createMapper(spec) {
      return createClaudeStreamJsonMapper(spec.askTool ? { askTool: spec.askTool } : {});
    },
    stateFiles(sessionId, spec) {
      // Claude Code keeps each session as projects/<cwd with non-alphanumerics as "-">/<id>.jsonl.
      return [`projects/${spec.cwd.replace(/[^A-Za-z0-9]/g, "-")}/${sessionId}.jsonl`];
    },
  };
}

export const CODEX_EXEC_CAPABILITIES: HarnessCapabilities = {
  harness: "codex",
  driver: "codex-exec",
  transport: "exec-jsonl",
  verified: "docs",
  turns: {
    supportsInterrupt: true,
    interruptMechanism: "signal",
    supportsSteering: false,
    supportsQueuedTurns: false,
    processPerTurn: true,
    terminalStatusQuality: "strong",
  },
  sessions: {
    supportsResume: true,
    exposesNativeSessionId: true,
    resumeAcrossSandboxes: "native-state-files",
    supportsFork: false,
  },
  streaming: { assistantText: "message", reasoning: "message", toolOutput: "final" },
  tools: {
    emitsToolStarted: true,
    emitsToolCompleted: true,
    exposesToolCallIds: true,
    supportsMcp: true,
    fileChanges: "native",
    commandExitCodes: "native",
  },
  approvals: {
    enforcement: "native",
    liveCallback: false,
    reportsDenials: true,
    toolAllowlist: false,
  },
  usage: { tokens: "per-turn", costUsd: "estimated", cacheTokens: true, reasoningTokens: true },
  planning: { emitsPlan: true, questions: "mcp-tool" },
};

export function codexProtocol(): ExecProtocol {
  return {
    harness: "codex",
    driverId: "codex-exec",
    binary: "codex",
    capabilities: CODEX_EXEC_CAPABILITIES,
    invocation({ spec, prompt, resumeSessionId }) {
      const args: string[] = ["exec", "--json", "--skip-git-repo-check"];
      if (spec.model) args.push("--model", spec.model);
      // Codex has no tool allowlist. allowlist mode keeps its own sandbox on;
      // sandbox-boundary hands the boundary to our sandbox. Approvals never prompt.
      args.push(
        "--sandbox",
        spec.permissions.mode === "allowlist" ? "workspace-write" : "danger-full-access",
      );
      args.push("-c", 'approval_policy="never"');
      if (spec.modelProxy) {
        args.push(
          "-c",
          'model_provider="factory"',
          "-c",
          'model_providers.factory.name="factory"',
          "-c",
          `model_providers.factory.base_url=${JSON.stringify(spec.modelProxy.baseUrl)}`,
          "-c",
          'model_providers.factory.env_key="OPENAI_API_KEY"',
          "-c",
          'model_providers.factory.wire_api="responses"',
        );
      }
      if (resumeSessionId) args.push("resume", resumeSessionId);
      args.push("-");
      const env: Record<string, string> = {};
      if (spec.isolation?.configDir) env.CODEX_HOME = spec.isolation.configDir;
      if (spec.modelProxy) env.OPENAI_API_KEY = MODEL_PROXY_PLACEHOLDER_KEY;
      return { args, env, stdin: prompt };
    },
    createMapper(spec) {
      return createCodexExecJsonMapper(spec.askTool ? { askTool: spec.askTool } : {});
    },
    stateFiles(sessionId) {
      // Codex writes sessions/YYYY/MM/DD/rollout-<timestamp>-<id>.jsonl; the date is not known here.
      return [`sessions/**/rollout-*-${sessionId}.jsonl`];
    },
  };
}
