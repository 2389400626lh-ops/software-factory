import type { HarnessDriver, PriceTable } from "@agentrail/harness";
import type { EgressPolicy, Sandbox } from "@agentrail/sandbox";
import type { BlobStore, GitProxy, Result } from "@agentrail/workflow";
import type { Step } from "./errors.ts";
import type { EgressInput, SandboxEntry } from "./sandbox-spec.ts";
import type { SkillFetcher } from "./skills.ts";

export type HarnessFactoryContext = {
  sandbox: Sandbox;
  /** The workspace root's absolute path inside the sandbox. */
  root: string;
  /** The harness the stage resolved to, such as `claude-code`. */
  harness: string;
  signal: AbortSignal;
};

/** Builds the harness driver for one sandbox (`execHarness` for the exec drivers). */
export type HarnessFactory = (context: HarnessFactoryContext) => Promise<Result<HarnessDriver>>;

export type AgentStageDeps = {
  /** Sandbox providers by the pool provider `type` they serve (`docker`, `ssh`, `local`). */
  sandboxes: Readonly<Record<string, SandboxEntry>>;
  gitProxy: GitProxy;
  /**
   * The upstream credential for a repository, handed to the git proxy, which fetches it when it
   * needs it. It never reaches the sandbox.
   */
  gitCredential(
    repo: string,
    signal: AbortSignal,
  ): Promise<Result<{ token: string; expiresAt: number }>>;
  blobs: BlobStore;
  /** The model proxy's base URL as the sandbox sees it (no path). Per provider: `SandboxEntry.modelProxyUrl`. */
  modelProxyUrl: string;
  /** Harness drivers by harness name (`claude-code`, `codex`). */
  harnesses: Readonly<Record<string, HarnessFactory>>;
  /** Fetches git-catalog skills (`createGitSkillFetcher`). */
  skills: SkillFetcher;
  clock?: () => number;
  /** Who the factory's commits are by. */
  botIdentity?: { name: string; email: string };
  /** Kill a turn after this long without output. Default 300 000 ms. */
  idleTimeoutMs?: number;
  /** MCP servers the harness may use, by name, as URLs the sandbox can reach. Default: none. */
  mcpServers?: Readonly<Record<string, string>>;
  /** Decides the sandbox's network policy. Default: `defaultEgress`. */
  egress?: (input: EgressInput) => Step<EgressPolicy | undefined>;
  /** Prices for harnesses that report no cost (Codex). */
  priceTable?: PriceTable;
  /** Follow-up turns for missing or invalid outputs. Default 2. */
  maxFollowUps?: number;
  timeouts?: {
    /** An individual dependency call, or workspace/output phase. Default 120 s. */
    ioMs?: number;
    /** Harness result and event stream. Defaults to the wall limit plus 30 s. */
    turnMs?: number;
    /** One of the runner's `setup` commands. Default 600 s. */
    setupMs?: number;
    /** An individual cleanup operation. Default 60 s. */
    cleanupMs?: number;
    /** Setup and cleanup allowance above the wall limit. */
    attemptMarginMs?: number;
  };
};
