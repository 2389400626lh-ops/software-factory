/**
 * The capability matrix: what a driver can and cannot do, stated up front so
 * the coordinator decides by policy instead of finding out mid-run.
 *
 * Adapted from T3 Code's `OrchestrationV2ProviderCapabilities`
 * (packages/contracts/src/orchestrationV2.ts, commit f9b19a7). We keep the
 * groups a factory stage needs (turns, sessions, streaming, tools, approvals,
 * usage, planning) and drop the chat-UX ones (rollback snapshots, handoff
 * summaries, subagent thread ids). A missing capability is stated as `false`
 * or `"none"`, never left out.
 */

import type { HarnessKind } from "./events.ts";

export type Fidelity = "native" | "derived" | "none";

export interface HarnessCapabilities {
  readonly harness: HarnessKind;
  /** Driver id, e.g. `claude-code-exec`. */
  readonly driver: string;
  /** How the driver talks to the harness. */
  readonly transport: "exec-jsonl" | "http-sse" | "json-rpc" | "in-memory";
  /** How much of this matrix was checked against a live harness, as opposed to docs and recordings. */
  readonly verified: "live" | "recorded" | "docs";

  readonly turns: {
    readonly supportsInterrupt: boolean;
    /** `signal`: SIGINT then SIGTERM then SIGKILL. `protocol`: an interrupt request on the wire. */
    readonly interruptMechanism: "signal" | "protocol" | "none";
    /** Can a message be injected into a running turn. */
    readonly supportsSteering: boolean;
    /** Can a second turn be queued while one runs. */
    readonly supportsQueuedTurns: boolean;
    /** One OS process per turn (exec drivers) or one long-lived process per session. */
    readonly processPerTurn: boolean;
    /** How reliably the harness says a turn ended. `strong`: always an explicit terminal event. */
    readonly terminalStatusQuality: "strong" | "weak" | "none";
  };

  readonly sessions: {
    readonly supportsResume: boolean;
    /** The harness's session id is visible in the stream. */
    readonly exposesNativeSessionId: boolean;
    /**
     * What it takes to resume in a fresh sandbox (§5.4 questions mid-run).
     * `native-state-files`: the harness keeps the session in files under its
     * config dir; the sandbox layer must carry them over. `server-side`: the
     * state lives outside the box. `none`: resume needs the same box.
     */
    readonly resumeAcrossSandboxes: "native-state-files" | "server-side" | "none";
    readonly supportsFork: boolean;
  };

  readonly streaming: {
    /** `delta`: token deltas. `message`: whole messages only. */
    readonly assistantText: "delta" | "message" | "none";
    readonly reasoning: "delta" | "message" | "none";
    /** Tool output arrives only when the call ends (`final`) or as it runs (`delta`). */
    readonly toolOutput: "delta" | "final" | "none";
  };

  readonly tools: {
    readonly emitsToolStarted: boolean;
    readonly emitsToolCompleted: boolean;
    readonly exposesToolCallIds: boolean;
    readonly supportsMcp: boolean;
    /** `native`: the harness reports file changes. `derived`: we infer them from edit tools. */
    readonly fileChanges: Fidelity;
    readonly commandExitCodes: Fidelity;
  };

  readonly approvals: {
    /**
     * `native`: the harness enforces the policy from flags we pass at spawn.
     * `whole-tool`: native flags can restrict entire tools only.
     * `driver`: the driver answers each request through a live callback.
     */
    readonly enforcement: "native" | "whole-tool" | "driver";
    /** The driver can answer a permission request while the turn runs. */
    readonly liveCallback: boolean;
    /** Denials show up in the stream (so `permission.requested` events are possible). */
    readonly reportsDenials: boolean;
    /** The harness accepts a tool allowlist. Without it, only the sandbox bounds the agent. */
    readonly toolAllowlist: boolean;
  };

  readonly usage: {
    readonly tokens: "per-turn" | "per-step" | "none";
    readonly costUsd: "reported" | "estimated" | "none";
    readonly cacheTokens: boolean;
    readonly reasoningTokens: boolean;
  };

  readonly planning: {
    readonly emitsPlan: boolean;
    /** How the agent asks a question: through our `ask` MCP tool, natively, or not at all. */
    readonly questions: "mcp-tool" | "native" | "none";
  };
}

/** Flattens a capability object into `group.flag → value` rows, for tables and diffs. */
export function capabilityRows(
  caps: HarnessCapabilities,
): readonly (readonly [string, string | boolean])[] {
  const rows: [string, string | boolean][] = [];
  for (const [group, value] of Object.entries(caps)) {
    if (value !== null && typeof value === "object") {
      for (const [flag, v] of Object.entries(value as Record<string, string | boolean>)) {
        rows.push([`${group}.${flag}`, v]);
      }
    } else {
      rows.push([group, value as string]);
    }
  }
  return rows;
}

/** Renders a Markdown table comparing drivers, one column per driver. */
export function capabilityMatrixMarkdown(drivers: readonly HarnessCapabilities[]): string {
  const keys = drivers.length === 0 ? [] : capabilityRows(drivers[0] as HarnessCapabilities);
  const byDriver = drivers.map((d) => new Map(capabilityRows(d)));
  const header = `| capability | ${drivers.map((d) => d.driver).join(" | ")} |`;
  const rule = `| --- | ${drivers.map(() => "---").join(" | ")} |`;
  const lines = keys.map(
    ([key]) => `| ${key} | ${byDriver.map((m) => String(m.get(key) ?? "—")).join(" | ")} |`,
  );
  return [header, rule, ...lines].join("\n");
}
