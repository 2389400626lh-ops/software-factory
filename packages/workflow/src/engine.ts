/**
 * The workflow engine: the run domain on a core engine, plus what the domain reads synchronously
 * while deciding (a run's pinned configuration, the JSON content of its artifacts, the stats of
 * its change), loaded from the blob store before each command. Everything else in the package
 * (the scheduler, the coordinator, simulate) talks to the log through this.
 */
import type { Actor, Principal, Sha256 } from "@agentrail/contracts";
import { type Command, type EngineOptions, engine, type Fence, type Json } from "@agentrail/core";
import type { EventStore } from "@agentrail/store";
import { canonical } from "./canonical.ts";
import type { ChangeStats } from "./cel.ts";
import { type CompiledWorkflow, configBytes, parseConfig } from "./compile.ts";
import type {
  BlobStore,
  BudgetPolicy,
  Effector,
  GitChange,
  ProducedArtifact,
  Result,
} from "./contract.ts";
import {
  type Decision,
  type DomainDeps,
  decideRun,
  type EngineApprovalPolicies,
  type RunCommand,
} from "./decide.ts";
import { runDomain, SYSTEM } from "./domain.ts";
import { currentChange, type RunView } from "./state.ts";

export type WorkflowEngineOptions = {
  store: EventStore;
  /** This writer's stable origin id (`engine(store, nodeId, …)`). */
  node: string;
  blobs: BlobStore;
  approvals: EngineApprovalPolicies;
  budget: BudgetPolicy;
  /**
   * The installed effectors (only `name`, `requiresApproval` and `guarantee` are read here). A
   * `lookup` effector's redeliveries wait `EffectAmbiguityMs` (ADR-0018); undeclared is `lookup`.
   */
  effectors: readonly Pick<Effector, "name" | "requiresApproval" | "guarantee">[];
  identity: DomainDeps["identity"];
  /** The paths and size of a change, for the risk rules and approval resolvers. */
  describeChange?: (change: GitChange) => Promise<ChangeStats | undefined>;
  waitMs?: number;
  effectRetries?: DomainDeps["effectRetries"];
  clock?: () => number;
  /**
   * The core engine's own options (P2-01a): this process's monotonic clock, which a redelivery's
   * wait is measured on (default `performance.now`), and the team-mode identity and role.
   */
  core?: EngineOptions;
};

const MAX_JSON_BYTES = 256 * 1024;

export const runStream = (runId: string) => `run:${runId}`;
export const runIdOfStream = (stream: string) =>
  stream.startsWith("run:") ? stream.slice(4) : undefined;

export function userActor(p: Principal): Actor {
  return p.kind === "user"
    ? { kind: "user", id: p.id }
    : { kind: "system", component: `${p.kind}:${p.id}` };
}

/** A change as the contract describes it, from its recorded manifest. */
export function gitChangeOf(
  view: RunView,
  hash?: string,
): (ProducedArtifact & { git: GitChange }) | undefined {
  const a = hash === undefined ? currentChange(view) : view.versions.find((v) => v.hash === hash);
  if (!a?.git) return undefined;
  return {
    name: a.name,
    type: a.type,
    hash: a.hash,
    ...(a.mediaType === undefined ? {} : { mediaType: a.mediaType }),
    git: {
      repo: a.git.repo,
      ref: `refs/heads/${a.git.branch ?? ""}`,
      baseRef: a.git.baseRef ?? "",
      baseSha: a.git.baseCommit ?? "",
      headSha: a.git.commit,
    },
  };
}

export function workflowEngine(options: WorkflowEngineOptions) {
  const clock = options.clock ?? Date.now;
  const configs = new Map<string, CompiledWorkflow>();
  const contents = new Map<string, unknown>();
  const stats = new Map<string, ChangeStats>();
  const deps: DomainDeps = {
    configs,
    contents: { get: (h) => contents.get(h), stats: (h) => stats.get(h) },
    approvals: options.approvals,
    budget: options.budget,
    effectors: {
      requiresApproval: (name) => options.effectors.find((e) => e.name === name)?.requiresApproval,
      guarantee: (name) => options.effectors.find((e) => e.name === name)?.guarantee,
    },
    identity: options.identity,
    ...(options.waitMs === undefined ? {} : { waitMs: options.waitMs }),
    ...(options.effectRetries === undefined ? {} : { effectRetries: options.effectRetries }),
  };
  const domain = runDomain(deps);
  const core = engine(options.store, options.node, domain, clock, options.core);

  async function view(runId: string): Promise<RunView | null> {
    return (await core.projections(runStream(runId))).run as unknown as RunView | null;
  }

  /** Stores a compiled workflow's configuration under its digest and caches it. */
  async function register(config: CompiledWorkflow): Promise<Result<void>> {
    const { configDigest: _digest, ...rest } = config;
    const hash = await options.blobs.put(configBytes(rest), "application/json");
    if (hash !== config.configDigest)
      return {
        ok: false,
        error: {
          code: "config_digest",
          message: `stored config hashed to ${hash}, not ${config.configDigest}`,
        },
      };
    configs.set(config.configDigest, config);
    return { ok: true, value: undefined };
  }

  async function loadConfig(digest: string): Promise<boolean> {
    if (configs.has(digest)) return true;
    const blob = await options.blobs.get(digest);
    const parsed = blob ? parseConfig(blob.content, digest) : undefined;
    if (parsed) configs.set(digest, parsed);
    return parsed !== undefined;
  }

  /** Loads the JSON content of artifacts CEL and the decider read (triage results). */
  async function learn(
    artifacts: readonly { hash: string; type: string; mediaType?: string; sizeBytes?: number }[],
  ) {
    for (const a of artifacts) {
      if (contents.has(a.hash)) continue;
      const json = a.type === "factory/triage" || a.mediaType === "application/json";
      if (!json || (a.sizeBytes ?? 0) > MAX_JSON_BYTES) continue;
      const blob = await options.blobs.get(a.hash);
      if (!blob || blob.content.byteLength > MAX_JSON_BYTES) continue;
      try {
        contents.set(a.hash, JSON.parse(new TextDecoder().decode(blob.content)));
      } catch {
        // Not JSON: the decider treats it as unreadable.
      }
    }
  }

  async function describe(
    change: (ProducedArtifact & { git: GitChange }) | undefined,
  ): Promise<ChangeStats | undefined> {
    if (!change) return undefined;
    const known = stats.get(change.hash);
    if (known || !options.describeChange) return known;
    const found = await options.describeChange(change.git);
    if (found) stats.set(change.hash, found);
    return found;
  }

  /** Makes sure the decider has what this run's next decision reads. */
  async function prepare(runId: string): Promise<RunView | null> {
    const v = await view(runId);
    if (!v) return v;
    await loadConfig(v.configDigest);
    await learn(Object.values(v.artifacts));
    await describe(gitChangeOf(v));
    return v;
  }

  /**
   * `request`: for a worker's report, the digest of what the worker sent (`{ worker, fence,
   * report }`, ADR-0014). The receipt keeps it, so a retry of the same bytes gets the first
   * answer even after the lease ended, whatever command it would be built into now.
   */
  async function handle(command: Command<Json>, fence?: Fence, request?: { digest: Sha256 }) {
    // An agent stage's outcome comes only from the worker holding the attempt's lease.
    if (fence === undefined && (command.body as { type?: unknown }).type === "agent_outcome")
      return { ok: false, error: "stale-fence" } as const;
    const runId = runIdOfStream(command.stream);
    if (runId !== undefined) await prepare(runId);
    return fence ? core.handleWorker(command, fence, request) : core.handle(command);
  }

  return {
    core,
    deps,
    options,
    clock,
    view,
    register,
    loadConfig,
    learn,
    describe,
    prepare,
    handle,
    config: (digest: string) => configs.get(digest),
    async active(): Promise<string[]> {
      return ((await core.projections("")).active as string[] | null) ?? [];
    },
    /** What the decider would do with `body` now, without recording anything. */
    async preview(runId: string, body: RunCommand, actor: Actor): Promise<Decision> {
      const v = await prepare(runId);
      return decideRun(body, v, runStream(runId), actor, clock(), deps);
    },
    /** Records gate.* events for a pass, as the gate pass runner reports them. */
    async recordGateEvents(
      runId: string,
      facts: readonly { key: string; type: string; payload: unknown }[],
    ): Promise<Result<void>> {
      for (const fact of facts) {
        const passId = (fact.payload as { passId?: unknown }).passId;
        if (typeof passId !== "string")
          return {
            ok: false,
            error: { code: "invalid_event", message: `${fact.type} has no passId` },
          };
        const result = await handle({
          key: `gate:${fact.key}`,
          stream: runStream(runId),
          actor: SYSTEM.verifier,
          body: {
            type: "gate_events",
            passId,
            events: [{ type: fact.type, payload: JSON.parse(canonical(fact.payload)) as Json }],
          } as Json,
        });
        if (!result.ok)
          return {
            ok: false,
            error: { code: "append_failed", message: `${fact.key}: ${result.error}` },
          };
      }
      return { ok: true, value: undefined };
    },
  };
}

export type WorkflowEngine = ReturnType<typeof workflowEngine>;
