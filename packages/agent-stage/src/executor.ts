/**
 * `AgentStageExecutor`: one attempt of one agent stage (workflow contract).
 *
 * 1. Check the request (outputs, push ref, harness, provider) before touching anything.
 * 2. Read the inputs and fetch the agent's skills, outside the sandbox.
 * 3. Open a git proxy session, then create the sandbox with egress only to the proxies.
 * 4. Clone through the session URL at the base commit; work on the push ref's branch. Run the
 *    runner's `setup` commands there and exclude what they leave from git.
 * 5. Write the run-owned harness config and skills; start or resume the harness session.
 * 6. Run turns, forwarding events, renewing the lease, watching the budget and the clock.
 * 7. Collect the outputs (follow-up turns for missing or invalid ones), store them, and for a
 *    `git/change` commit, push through the session and confirm the push with the proxy.
 * 8. Always close the session and destroy the sandbox.
 *
 * No credential enters the sandbox: git goes through the session URL, models through the model
 * proxy with a placeholder key. Every env given to the sandbox is checked for credentials.
 */
import type { EvidenceRef, Usage } from "@agentrail/contracts";
import {
  type HarnessDriver,
  type HarnessEvent,
  type HarnessKind,
  type HarnessSession,
  type IsolatedLayout,
  isolatedLayout,
  type PriceTable,
  type ResumeBundle,
  type SessionSpec,
  type TurnResult,
} from "@agentrail/harness";
import {
  type EgressPolicy,
  type Sandbox,
  SandboxError,
  type SandboxSpec,
} from "@agentrail/sandbox";
import type {
  AgentStageExecutor,
  AgentStageHooks,
  AgentStageOutcome,
  AgentStageRequest,
  BlobStore,
  GitProxy,
  GitPushRecord,
  GitSession,
  ProducedArtifact,
  Result,
} from "@agentrail/workflow";
import { type CommandResult, runCommand } from "./commands.ts";
import { within } from "./deadline.ts";
import { fail, messageOf, ok, type StageError, type Step } from "./errors.ts";
import {
  type Checkout,
  changedPaths,
  checkout,
  commitAll,
  type Git,
  gitIn,
  head,
  push,
  REPO_DIR,
  remoteTip,
  type SetupDirectories,
  SIGN_OFF_HOOK,
} from "./git.ts";
import { defaultHarnessModel } from "./harnesses.ts";
import { gitChangeHash, questionIdFor, sha256Ref } from "./hash.ts";
import {
  checkQuestion,
  checkTasks,
  checkTriage,
  MAX_OUTPUT_BYTES,
  NO_OP_FILE,
  type PlannedOutput,
  planOutputs,
  QUESTION_FILE,
  type QuestionOutput,
  storedTasks,
  triageJson,
} from "./outputs.ts";
import { permissionPolicy } from "./permissions.ts";
import {
  commitMessage,
  followUpPrompt,
  initialPrompt,
  MAX_INPUT_CHARS,
  type PromptContext,
  type PromptInput,
  questionFollowUpPrompt,
  resumePrompt,
} from "./prompt.ts";
import { loadAttemptResources } from "./resources.ts";
import { archiveState, restoreState } from "./resume-state.ts";
import {
  type ChosenProvider,
  chooseProvider,
  DEFAULT_TTL_MS,
  defaultEgress,
  type EgressInput,
  egressAllowlist,
  modelBindings,
  type SandboxEntry,
  SETUP_MARGIN_MS,
  sandboxSpec,
  sandboxTtl,
} from "./sandbox-spec.ts";
import { createSecretGuard, redactDeep, sessionUrlSecrets } from "./secrets.ts";
import { liveGuidance, startPreview } from "./session.ts";
import {
  DEFAULT_SETUP_MS,
  excludeSetupFiles,
  SETUP_FAILED,
  SETUP_GRACE_MS,
  SETUP_OUTPUT_LIMIT,
  seconds,
  setupFailure,
  setupStep,
} from "./setup.ts";
import { signOffHistory } from "./sign-off.ts";
import { type FetchedSkill, fetchSkills, renderSkills, type SkillFetcher } from "./skills.ts";

/**
 * Scrub the strings rendered from a typed request, keeping its object fields and arrays.
 * Only work-item parameters have client-defined keys, which are rendered as data too.
 */
export function redactPromptStrings<T>(
  value: T,
  redact: (text: string) => string,
  params?: Readonly<Record<string, unknown>>,
): T {
  function walk(item: unknown, redactKeys: boolean): unknown {
    if (typeof item === "string") return redact(item);
    if (Array.isArray(item)) return item.map((entry) => walk(entry, redactKeys));
    if (item === null || typeof item !== "object") return item;
    const freeForm = redactKeys || item === params;
    return Object.fromEntries(
      Object.entries(item).map(([key, entry]) => [
        freeForm ? redact(key) : key,
        walk(entry, freeForm),
      ]),
    );
  }
  return walk(value, false) as T;
}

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

export const DEFAULT_BOT_IDENTITY = {
  name: "agentrail-factory[bot]",
  email: "factory-bot@agentrail.invalid",
};
const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
const TRANSCRIPT_MEDIA_TYPE = "application/x-ndjson";
const RUN_DIR = "run";
const MIN_HEARTBEAT_MS = 10;
const IO_BOUND_MS = 120_000;
const CLEANUP_BOUND_MS = 60_000;
const CANCEL_PROVISION_GRACE_MS = 5_000;
const DEFAULT_WALL_MS = DEFAULT_TTL_MS - SETUP_MARGIN_MS;
const wallMs = (request: AgentStageRequest) =>
  request.limits?.maxMinutes === undefined
    ? DEFAULT_WALL_MS
    : Math.max(0, Math.ceil(request.limits.maxMinutes * 60_000));

class AttemptTimeout extends Error {
  readonly code: string;

  constructor(code: string, step: string) {
    super(`Timed out during ${step}`);
    this.code = code;
  }
}

type Progress = { stage: AgentStageRequest["stage"]; step: string; usage?: () => Usage };
const activeAttempts = new Map<string, Progress>();
const requestProgress = new WeakMap<AgentStageRequest, Progress>();

/** In-process diagnostics. The step names are factory-owned and contain no dependency output. */
export function agentAttemptProgress(runId: string) {
  const active = activeAttempts.get(runId);
  return active && { stage: active.stage, step: active.step };
}

type StopReason = "canceled" | "deadline";

const INFRA_ERRORS = new Set([
  "harness_crashed",
  "harness_stalled",
  "spawn_failed",
  "no_terminal_event",
  "rate_limited",
  "api_error",
  "turn_timeout",
  "malformed_output",
]);

/** The model id the harness takes: the part after the vendor, unless it is a wildcard. */
export function harnessModel(selector: string | undefined): string | undefined {
  if (!selector) return undefined;
  const model = selector.includes("/") ? selector.slice(selector.indexOf("/") + 1) : selector;
  return model.includes("*") ? undefined : model;
}

/** Where a harness's model API lives on the model proxy (packages/model-proxy routes). */
export function modelBaseUrl(harness: HarnessKind, proxyUrl: string): string {
  const base = proxyUrl.replace(/\/+$/, "");
  return harness === "codex" ? `${base}/openai/v1` : `${base}/anthropic`;
}

/** Keep one renewal loop around the entire worker operation, including its outer network lane. */
export function leasedExecutor(
  run: AgentStageExecutor["run"],
  marginMs = SETUP_MARGIN_MS,
): AgentStageExecutor {
  return {
    async run(request, hooks) {
      const lost = new AbortController();
      const watchdog = new AbortController();
      const progress: Progress = { stage: request.stage, step: "prepare sandbox network lane" };
      requestProgress.set(request, progress);
      activeAttempts.set(request.runId, progress);
      const startedAt = Date.now();
      const signal = AbortSignal.any([hooks.signal, lost.signal, watchdog.signal]);
      let pending: Promise<void> | undefined;
      function renew() {
        if (signal.aborted) return;
        pending ??= within(
          CLEANUP_BOUND_MS,
          () => hooks.heartbeat(),
          () => new AttemptTimeout("lease_timeout", "renew lease"),
        )
          .then(
            (alive) => {
              if (!alive) lost.abort();
            },
            () => lost.abort(),
          )
          .finally(() => {
            pending = undefined;
          });
        return pending;
      }
      const timer = setInterval(renew, Math.max(MIN_HEARTBEAT_MS, hooks.heartbeatMs));
      try {
        if (hooks.signal.aborted) return { kind: "canceled", usage: { costUsd: 0 } };
        let outcome: AgentStageOutcome;
        try {
          outcome = await within(
            wallMs(request) + marginMs,
            async () => {
              const result = await run(request, { ...hooks, signal });
              progress.step = "renew lease before reporting outcome";
              await renew();
              return result;
            },
            () => {
              const error = new AttemptTimeout("attempt_timeout", progress.step);
              watchdog.abort(error);
              return error;
            },
          );
        } catch (error) {
          if (!(error instanceof AttemptTimeout) || error.code !== "attempt_timeout") throw error;
          return {
            kind: "failed",
            error: { code: error.code, message: error.message },
            retryable: true,
            usage: progress.usage?.() ?? { costUsd: 0, activeMs: Date.now() - startedAt },
          };
        }
        if (lost.signal.aborted && outcome.kind !== "canceled") {
          const notes = [...(outcome.notes ?? [])];
          if (outcome.kind === "failed" && outcome.error.code === "push_refused")
            notes.push(outcome.error.message);
          return { kind: "canceled", usage: outcome.usage, ...(notes.length ? { notes } : {}) };
        }
        return outcome;
      } finally {
        clearInterval(timer);
        requestProgress.delete(request);
        if (activeAttempts.get(request.runId) === progress) activeAttempts.delete(request.runId);
      }
    },
  };
}

export function createAgentStageExecutor(deps: AgentStageDeps): AgentStageExecutor {
  return leasedExecutor(
    (request, hooks) => runAgentAttempt(deps, request, hooks),
    deps.timeouts?.attemptMarginMs,
  );
}

/** Run inside a leasedExecutor. factory up also owns a lane outside the attempt. */
export async function runAgentAttempt(
  deps: AgentStageDeps,
  request: AgentStageRequest,
  hooks: AgentStageHooks,
): Promise<AgentStageOutcome> {
  const attempt = new Attempt(deps, request, hooks, requestProgress.get(request));
  let outcome: AgentStageOutcome;
  let audit: Step<void>;
  try {
    try {
      outcome = await attempt.run();
    } catch (error) {
      outcome = attempt.halt.signal.aborted
        ? await attempt.stopped()
        : attempt.failed({ code: "internal_error", message: messageOf(error), retryable: false });
    }
    const timeout = attempt.timeout;
    if (timeout) {
      outcome = attempt.failed({ code: timeout.code, message: timeout.message, retryable: true });
    }
  } finally {
    audit = await attempt.dispose();
    attempt.setStep("close sandbox network lane");
  }
  if (!audit.ok) {
    const error = { code: audit.error.code, message: attempt.guard.redact(audit.error.message) };
    if (error.code === "push_refused" || outcome.kind !== "failed") {
      outcome = {
        kind: "failed",
        error,
        retryable: audit.error.retryable,
        usage: outcome.usage,
        ...("transcript" in outcome && outcome.transcript
          ? { transcript: outcome.transcript }
          : {}),
      };
    } else {
      attempt.notes.push(error.message);
    }
  }
  return attempt.notes.length ? { ...outcome, notes: attempt.notes } : outcome;
}

class Attempt {
  readonly deps: AgentStageDeps;
  readonly request: AgentStageRequest;
  readonly hooks: AgentStageHooks;
  readonly clock: () => number;
  readonly startedAt: number;
  readonly guard = createSecretGuard();
  /** Aborted on cancel and on a lost lease: everything stops, nothing more is pushed or stored. */
  readonly halt = new AbortController();
  reason: StopReason | undefined;
  readonly events: HarnessEvent[] = [];
  transcriptBytes = 0;
  transcriptFull = false;
  readonly notes: string[] = [];
  readonly progress: Progress;
  readonly provisioning = new Set<Promise<unknown>>();
  readonly blobs: BlobStore;
  timeout: AttemptTimeout | undefined;
  budgetTimer: ReturnType<typeof setTimeout> | undefined;
  abortListener: (() => void) | undefined;

  // Set as the attempt goes.
  outputs: PlannedOutput[] = [];
  gitSession: GitSession | undefined;
  sandbox: Sandbox | undefined;
  root = "";
  git: Git | undefined;
  checkedOut: Checkout | undefined;
  session: HarnessSession | undefined;
  /** Stops the runner setup command that is running now. */
  setupStop: AbortController | undefined;
  /** True from the first setup command until what setup left is excluded from git. */
  setupPending = false;
  /** Set when setup's files are excluded by directory: what the commit needs to stay exact. */
  setupDirectories: SetupDirectories | undefined;
  configDir = "";
  /**
   * The harness's MCP servers: the lane's (`deps.mcpServers`), or, for a request whose profile
   * was resolved at the coordinator, its archive's (`loadAttemptResources`).
   */
  mcpServers: Readonly<Record<string, string>> | undefined;
  baseUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  summary: string | undefined;
  guiding?: ReturnType<typeof liveGuidance>;
  closePreview?: () => Promise<void>;

  constructor(
    deps: AgentStageDeps,
    request: AgentStageRequest,
    hooks: AgentStageHooks,
    progress?: Progress,
  ) {
    this.deps = deps;
    this.request = request;
    this.hooks = hooks;
    this.clock = deps.clock ?? Date.now;
    this.startedAt = this.clock();
    this.progress = progress ?? { stage: request.stage, step: "validate request" };
    this.progress.usage = () => this.usage();
    this.blobs = {
      get: (hash) => this.wait("blob_store_timeout", "read blob", () => deps.blobs.get(hash)),
      put: (bytes, type) =>
        this.wait("blob_store_timeout", "store blob", () => deps.blobs.put(bytes, type)),
    };
  }

  // ─── Lifecycle ──────────────────────────────────────────────────────────────────────────────

  setStep(step: string): void {
    this.progress.step = step;
  }

  wait<T>(
    code: string,
    operation: string,
    work: () => Promise<T>,
    ms = this.deps.timeouts?.ioMs ?? IO_BOUND_MS,
  ): Promise<T> {
    const step = this.progress.step;
    const expire = () => {
      const timeout = new AttemptTimeout(
        code,
        step === operation ? step : `${step} (${operation})`,
      );
      this.timeout ??= timeout;
      this.halt.abort(timeout);
      this.interrupt();
      return timeout;
    };
    return within(ms, work, expire, this.halt.signal).catch((error: unknown) => {
      if (error instanceof SandboxError && error.code === "timeout") throw expire();
      throw error;
    });
  }

  interrupt(): void {
    this.setupStop?.abort();
    if (this.session)
      void Promise.resolve()
        .then(() => this.session?.interrupt())
        .catch(() => {});
  }

  startWatching(): void {
    const onAbort = () => {
      this.reason = "canceled";
      this.halt.abort(this.hooks.signal.reason);
      this.interrupt();
    };
    this.abortListener = onAbort;
    if (this.hooks.signal.aborted) onAbort();
    else this.hooks.signal.addEventListener("abort", onAbort, { once: true });

    if (this.request.limits.maxMinutes !== undefined) {
      this.budgetTimer = setTimeout(
        () => {
          if (this.reason) return;
          this.reason = "deadline";
          this.interrupt();
        },
        Math.min(wallMs(this.request), 2_147_483_647),
      );
    }
  }

  async cleanup<T>(
    operation: string,
    work: () => Promise<T>,
    code = "cleanup_timeout",
    ms = this.deps.timeouts?.cleanupMs ?? CLEANUP_BOUND_MS,
  ): Promise<Step<T>> {
    this.setStep(`cleanup (${operation})`);
    try {
      const result = await within(
        ms,
        work,
        () => new AttemptTimeout(code, `cleanup (${operation})`),
      );
      return ok(result);
    } catch (error) {
      if (error instanceof AttemptTimeout) return fail(error.code, error.message, true);
      if (error instanceof SandboxError && error.code === "timeout")
        return fail(code, `Timed out during cleanup (${operation})`, true);
      // Provider cleanup failures are existing best-effort behavior. Avoid leaking their inputs.
      this.notes.push(`Could not ${operation} during cleanup.`);
      return fail("cleanup_failed", `Could not ${operation} during cleanup.`, true);
    }
  }

  async dispose(): Promise<Step<void>> {
    this.setStep("cleanup");
    clearTimeout(this.budgetTimer);
    this.guiding?.close();
    if (this.closePreview) await this.cleanup("close preview", this.closePreview);
    if (this.abortListener) this.hooks.signal.removeEventListener("abort", this.abortListener);
    // During shutdown, briefly join provisioning so the caller can close the provider and
    // proxy after in-flight allocations are revoked. The finalizers still handle late arrivals.
    if (this.reason === "canceled" && this.provisioning.size > 0) {
      const settled = await this.cleanup(
        "release canceled provisioning",
        () => Promise.allSettled(this.provisioning),
        "cleanup_timeout",
        Math.min(this.deps.timeouts?.cleanupMs ?? CLEANUP_BOUND_MS, CANCEL_PROVISION_GRACE_MS),
      );
      if (!settled.ok) this.notes.push(settled.error.message);
    }
    const session = this.session;
    const box = this.sandbox;
    const git = this.gitSession;
    const harness = session
      ? await this.cleanup("close harness session", () => session.close())
      : ok(undefined);
    const sandbox = box
      ? await this.cleanup("destroy sandbox", () => box.destroy())
      : ok(undefined);
    // After stopping the box it can no longer push. Closing the git session deletes its records.
    const audit = await this.refusedPushes(true);
    const closed = git
      ? await this.cleanup(
          "close git session",
          () => this.deps.gitProxy.close(git.id),
          "git_proxy_timeout",
        )
      : ok(undefined);
    if (!audit.ok && audit.error.code === "push_refused") return audit;
    if (!harness.ok && harness.error.code !== "cleanup_failed") return harness;
    if (!sandbox.ok && sandbox.error.code !== "cleanup_failed") return sandbox;
    if (!audit.ok) return audit;
    if (!closed.ok && closed.error.code !== "cleanup_failed") return closed;
    return ok(undefined);
  }

  provision<T>(create: () => Promise<T>, release: (value: T) => unknown): Promise<T> {
    const pending = Promise.resolve()
      .then(() => {
        this.halt.signal.throwIfAborted();
        return create();
      })
      .then(async (value) => {
        if (this.halt.signal.aborted) {
          await release(value);
          this.halt.signal.throwIfAborted();
        }
        return value;
      });
    this.provisioning.add(pending);
    const forget = () => this.provisioning.delete(pending);
    void pending.then(forget, forget);
    return pending;
  }

  /** If creation completes after cancellation, release the handle without resuming the attempt. */
  adopt<T>(value: T, release: () => Promise<unknown>): T {
    if (this.halt.signal.aborted) {
      void Promise.resolve()
        .then(release)
        .catch(() => {});
      this.halt.signal.throwIfAborted();
    }
    return value;
  }

  /** Prevent a phase that completes after cancellation from making any new workspace calls. */
  forWork(box: Sandbox): Sandbox {
    return {
      ...box,
      id: box.id,
      expose: (port) => box.expose(port),
      stop: () => box.stop(),
      destroy: () => box.destroy(),
      exec: (argv, options) =>
        this.wait("sandbox_timeout", "start sandbox command", async () => {
          const process = await box.exec(argv, options);
          return this.adopt(process, () => process.kill("SIGKILL"));
        }),
      files: {
        read: (path, maxBytes) =>
          this.wait("sandbox_timeout", "read sandbox file", () => box.files.read(path, maxBytes)),
        list: (path, maxBytes) =>
          this.wait("sandbox_timeout", "list sandbox files", () => box.files.list(path, maxBytes)),
        write: (path, data) =>
          this.wait("sandbox_timeout", "write sandbox file", () => box.files.write(path, data)),
        putTar: (path, chunks) =>
          this.wait("sandbox_timeout", "write sandbox archive", () =>
            box.files.putTar(path, chunks),
          ),
        getTar: (path) => box.files.getTar(path),
      },
    };
  }

  usage(): Usage {
    const activeMs = Math.max(0, this.clock() - this.startedAt);
    if (!this.session) return { costUsd: 0, inputTokens: 0, outputTokens: 0, activeMs };
    const total = this.session.usage();
    return {
      costUsd: Math.max(0, (total.cost.usd ?? 0) - this.baseUsage.costUsd),
      inputTokens: Math.max(0, total.usage.inputTokens - this.baseUsage.inputTokens),
      outputTokens: Math.max(0, total.usage.outputTokens - this.baseUsage.outputTokens),
      activeMs,
    };
  }

  // ─── Outcomes ───────────────────────────────────────────────────────────────────────────────

  async transcript(): Promise<EvidenceRef | undefined> {
    if (this.events.length === 0 || this.halt.signal.aborted) return undefined;
    this.setStep("store transcript");
    try {
      const jsonl = this.events.map((e) => JSON.stringify(e)).join("\n");
      const hash = await this.blobs.put(`${jsonl}\n`, TRANSCRIPT_MEDIA_TYPE);
      return {
        hash,
        kind: "transcript",
        label: `${this.request.stage.id} attempt ${this.request.stage.attempt}`,
        mediaType: TRANSCRIPT_MEDIA_TYPE,
      };
    } catch {
      // The transcript is evidence, not the result: an outcome without it beats none.
      return undefined;
    }
  }

  /** The session's resume bundle with its state archived, when the session can be exported. */
  async resumeBundle(): Promise<ResumeBundle | undefined> {
    if (!this.session || !this.sandbox || this.halt.signal.aborted) return undefined;
    this.setStep("archive harness state");
    const exported = this.session.exportSession();
    if (!exported.ok) return undefined;
    const archived = await archiveState(
      this.forWork(this.sandbox),
      this.configDir,
      exported.value,
      this.blobs,
      this.guard.redact,
    );
    return archived.ok ? archived.value : undefined;
  }

  failed(error: StageError, withResume?: ResumeBundle): AgentStageOutcome {
    return {
      kind: "failed",
      error: { code: error.code, message: this.guard.redact(error.message) },
      retryable: error.retryable,
      usage: this.usage(),
      ...(withResume ? { resume: withResume } : {}),
    };
  }

  async failedWithEvidence(error: StageError, resume = false): Promise<AgentStageOutcome> {
    const bundle = resume ? await this.resumeBundle() : undefined;
    const transcript = await this.transcript();
    const outcome = this.failed(error, bundle);
    return transcript && outcome.kind === "failed" ? { ...outcome, transcript } : outcome;
  }

  async stopped(): Promise<AgentStageOutcome> {
    if (this.reason === "deadline") return this.budgetExceeded();
    return { kind: "canceled", usage: this.usage() };
  }

  async budgetExceeded(): Promise<AgentStageOutcome> {
    const saved = await this.saveWork();
    if (this.halt.signal.aborted) return { kind: "canceled", usage: this.usage() };
    if (!saved.ok) return this.failedWithEvidence(saved.error);
    const resume = await this.resumeBundle();
    const transcript = await this.transcript();
    return {
      kind: "budget_exceeded",
      usage: this.usage(),
      ...(resume ? { resume } : {}),
      ...(transcript ? { transcript } : {}),
    };
  }

  // ─── The attempt ────────────────────────────────────────────────────────────────────────────

  async run(): Promise<AgentStageOutcome> {
    const { request, deps } = this;
    if (this.hooks.signal.aborted) return { kind: "canceled", usage: this.usage() };

    // 1. Everything that can be checked without I/O.
    this.setStep("validate request");
    const planned = this.plan();
    if (!planned.ok) return this.failed(planned.error);
    const { factory, provider } = planned.value;

    this.startWatching();

    // 2. Inputs and skills, outside the sandbox.
    this.setStep("load inputs");
    const inputs = await this.loadInputs();
    if (!inputs.ok) return this.failed(inputs.error);
    this.setStep("fetch skills");
    const skills = await fetchSkills(
      request.agent.meta.skills ?? [],
      {
        fetch: (skill) =>
          this.wait("skill_fetch_timeout", "fetch skills", () =>
            deps.skills.fetch(skill, this.halt.signal),
          ),
      },
      this.halt.signal,
    );
    if (this.reason) return this.stopped();
    if (!skills.ok) return this.failed(skills.error);
    // The resolved profile (ADR-0019 §7): its archive checked against the request's hash, its
    // skills beside the agent's, and its MCP servers, before git opens or any sandbox is made.
    let attemptSkills: readonly FetchedSkill[] = skills.value;
    this.mcpServers = deps.mcpServers;
    if (request.resources) {
      this.setStep("load profile resources");
      const resources = await loadAttemptResources(
        request,
        this.blobs,
        skills.value,
        deps.mcpServers,
      );
      if (this.reason) return this.stopped();
      if (!resources.ok) return this.failed(resources.error);
      attemptSkills = resources.value.skills;
      this.mcpServers = resources.value.mcpServers;
    }

    // 3. The git session, then the sandbox with egress only to the proxies.
    const ttlMs = sandboxTtl(request.runner.spec, request.limits.maxMinutes);
    this.setStep("open git session");
    const opened = await this.openGitSession(provider.reach, ttlMs);
    if (this.reason) return this.stopped();
    if (!opened.ok) return this.failed(opened.error);
    const modelProxyUrl = provider.entry.modelProxyUrl ?? deps.modelProxyUrl;
    const allow = egressAllowlist(
      [modelProxyUrl, opened.value.remoteUrl, ...Object.values(this.mcpServers ?? {})],
      request.runner.spec,
    );
    const egress = (deps.egress ?? defaultEgress)({
      allow,
      providerType: provider.type,
      isolation: provider.isolation,
      capabilities: provider.entry.provider.capabilities(),
    });
    if (!egress.ok) return this.failed(egress.error);
    const bindings = modelBindings({
      runId: request.runId,
      modelProxyUrl,
      network: egress.value,
      isolation: provider.isolation,
      capabilities: provider.entry.provider.capabilities(),
      providerType: provider.type,
    });
    if (!bindings.ok) return this.failed(bindings.error);
    this.setStep("create sandbox");
    const created = await this.createSandbox(provider, ttlMs, egress.value, bindings.value);
    if (this.reason) return this.stopped();
    if (!created.ok) return this.failed(created.error);
    const sandbox = created.value;

    // 4. The workspace and the checkout.
    this.setStep("prepare workspace");
    const prepared = await this.wait("sandbox_timeout", "prepare workspace", () =>
      this.prepareWorkspace(sandbox, provider.entry, opened.value),
    );
    if (this.reason) return this.stopped();
    if (!prepared.ok) return this.failed(prepared.error);
    const setup = await this.runSetup(sandbox, prepared.value);
    if (this.reason) return this.stopped();
    if (!setup.ok) return this.failed(setup.error);

    const preview = request.runner.spec.preview;
    if (preview) {
      if (!provider.entry.provider.capabilities().exposedPorts) {
        this.notes.push("This sandbox provider can't expose ports, so the run has no preview.");
      } else if (!this.hooks.session?.preview || !this.sandbox) {
        this.notes.push("This worker has no preview listener for its connection mode.");
      } else {
        this.closePreview = startPreview({
          sandbox: this.sandbox,
          preview,
          session: this.hooks.session,
          signal: this.halt.signal,
          cwd: REPO_DIR,
          env: prepared.value,
          note: (message) => this.notes.push(message),
        });
      }
    }

    // 5. The driver, the run-owned harness config and skills, and the session.
    this.setStep("build harness driver");
    const driver = await this.buildDriver(factory, sandbox);
    if (this.reason) return this.stopped();
    if (!driver.ok) return this.failed(driver.error);
    const kind = driver.value.harness;
    if (kind === "codex" && !driver.value.capabilities().approvals.toolAllowlist) {
      const tools = request.agent.meta.tools;
      if (tools?.allow !== undefined)
        this.notes.push("Codex has no per-tool rules. The agent's tools.allow was not enforced.");
      if (tools?.deny?.length)
        this.notes.push("Codex has no per-tool rules. The agent's tools.deny was not enforced.");
    }
    this.setStep("configure harness");
    const configured = await this.wait("sandbox_timeout", "configure harness", () =>
      this.configureHarness(sandbox, kind, attemptSkills),
    );
    if (!configured.ok) return this.failed(configured.error);
    const spec = this.sessionSpec(prepared.value, configured.value, kind, modelProxyUrl);
    if (!spec.ok) return this.failed(spec.error);
    this.setStep("start harness session");
    const started = await this.startSession(driver.value, spec.value);
    if (this.reason) return this.stopped();
    if (!started.ok) return this.failed(started.error);

    // Scrub the source strings before fencing, marking agent-written lines, or cutting a
    // briefing title to length. A registered credential still refuses the turn.
    let knownCredential = false;
    const untrusted = redactPromptStrings(
      {
        workItem: request.workItem,
        ...(request.context && { context: request.context }),
        ...(request.feedback && { feedback: request.feedback }),
        ...(request.answer && { answer: request.answer }),
      },
      (text) => {
        if (this.guard.leaks(text)) knownCredential = true;
        return this.guard.redact(text);
      },
      request.workItem.params,
    );
    const context: PromptContext = {
      request,
      outputs: this.outputs,
      inputs: inputs.value,
      branch: branchName(request),
      start: this.checkedOut?.start ?? request.repo.baseSha,
      ...(this.checkedOut?.continued ? { continued: this.checkedOut.continued } : {}),
    };
    const render = started.value.resumed ? resumePrompt : initialPrompt;
    // A resumed turn omits the original issue and pack. Refuse only a credential this turn
    // would actually send, including one in trusted instructions (checked again in runTurn).
    if (knownCredential && this.guard.leaks(render(context)))
      return this.failed({
        code: "secret_in_prompt",
        message: "the prompt would carry a credential into the sandbox",
        retryable: false,
      });
    if (this.session && this.hooks.session)
      this.guiding = liveGuidance(
        this.hooks.session,
        this.session,
        driver.value.capabilities(),
        // runTurn refuses a message carrying a registered credential.
        (message) => (this.guard.leaks(message) ? message : this.guard.redact(message)),
      );
    const basePrompt = render({
      ...context,
      request: { ...request, ...untrusted },
    });
    const prompt =
      preview && this.closePreview
        ? `${basePrompt}

## Preview
Preview port: ${preview.port}. Bind the application to 127.0.0.1.`
        : basePrompt;

    // 6–7. Turns, outputs, push.
    return this.turns(prompt);
  }

  plan(): Step<{ factory: HarnessFactory; provider: ChosenProvider }> {
    const { request, deps } = this;
    const outputs = planOutputs(request.outputs);
    if (!outputs.ok) return outputs;
    this.outputs = outputs.value;
    const wantsChange = outputs.value.some((o) => o.kind === "change");
    if (wantsChange && request.permissions !== "workspace_write") {
      return fail(
        "invalid_request",
        "a stage that outputs a git/change needs workspace_write",
        false,
      );
    }
    if (wantsChange && !request.pushRef) {
      return fail("invalid_request", "a stage that outputs a git/change needs a pushRef", false);
    }
    if (request.pushRef !== undefined) {
      const prefix = `refs/heads/factory/${request.runId}/`;
      if (!request.pushRef.startsWith(prefix) || request.pushRef.length === prefix.length) {
        return fail("invalid_request", `pushRef ${request.pushRef} is not under ${prefix}`, false);
      }
      if (request.permissions !== "workspace_write") {
        return fail("invalid_request", "a read-only stage can't have a pushRef", false);
      }
    }
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(request.repo.baseSha)) {
      return fail(
        "invalid_request",
        `baseSha ${request.repo.baseSha} is not a full commit id`,
        false,
      );
    }
    const factory = deps.harnesses[request.harness];
    if (!factory) {
      return fail(
        "harness_unknown",
        `no harness driver for ${request.harness} on this worker`,
        false,
      );
    }
    const provider = chooseProvider(
      request.pool.name,
      request.pool.spec,
      request.runner.spec,
      deps.sandboxes,
    );
    if (!provider.ok) return provider;
    const leaked = this.guard.checkEnv(provider.value.entry.env);
    if (leaked.length > 0) {
      return fail(
        "secret_in_env",
        `the ${provider.value.type} sandbox env sets ${leaked.join(", ")}; credentials stay outside the box`,
        false,
      );
    }
    return ok({ factory, provider: provider.value });
  }

  async loadInputs(): Promise<Step<PromptInput[]>> {
    const out: PromptInput[] = [];
    for (const artifact of this.request.inputs) {
      if (artifact.git || artifact.type === "git/change") {
        out.push({ artifact });
        continue;
      }
      let stored: Awaited<ReturnType<BlobStore["get"]>>;
      try {
        stored = await this.blobs.get(artifact.hash);
      } catch (error) {
        return fail(
          "blob_store_failed",
          `can't read input ${artifact.name}: ${messageOf(error)}`,
          true,
        );
      }
      if (!stored)
        return fail(
          "input_missing",
          `input ${artifact.name} (${artifact.hash}) is not stored`,
          false,
        );
      const media = stored.mediaType.toLowerCase();
      if (media.startsWith("text/") || media.includes("json") || media.includes("markdown")) {
        const text = new TextDecoder().decode(stored.content);
        out.push(
          text.length > MAX_INPUT_CHARS
            ? { artifact, text: text.slice(0, MAX_INPUT_CHARS), truncated: true }
            : { artifact, text },
        );
      } else {
        out.push({ artifact });
      }
    }
    return ok(out);
  }

  async openGitSession(reach: "loopback" | "docker", ttlMs: number): Promise<Step<GitSession>> {
    const { request, deps } = this;
    const credential = async (signal: AbortSignal) => {
      const got = await this.wait("git_proxy_timeout", "resolve git credential", () =>
        deps.gitCredential(request.repo.slug, AbortSignal.any([signal, this.halt.signal])),
      );
      if (got.ok) this.guard.addCredential(got.value.token);
      return got;
    };
    let opened: Result<GitSession>;
    try {
      opened = await this.wait("git_proxy_timeout", "open git session", () =>
        this.provision(
          () =>
            deps.gitProxy.open({
              runId: request.runId,
              stage: request.stage,
              repo: request.repo.slug,
              upstream: request.repo.cloneUrl,
              pushRefs: request.pushRef ? [request.pushRef] : [],
              credential,
              expiresAt: this.clock() + ttlMs,
              reach,
            }),
          (result) => result.ok && deps.gitProxy.close(result.value.id),
        ),
      );
    } catch (error) {
      return fail("git_proxy_failed", `can't open a git session: ${messageOf(error)}`, true);
    }
    if (!opened.ok) {
      return fail(
        "git_proxy_failed",
        `can't open a git session: ${opened.error.code}: ${opened.error.message}`,
        true,
      );
    }
    const session = opened.value;
    this.gitSession = session;
    for (const secret of sessionUrlSecrets(session.remoteUrl)) this.guard.addRedaction(secret);
    return ok(session);
  }

  async createSandbox(
    provider: ChosenProvider,
    ttlMs: number,
    network: EgressPolicy | undefined,
    secretBindings?: SandboxSpec["secretBindings"],
  ): Promise<Step<Sandbox>> {
    const { request } = this;
    const entry = provider.entry;
    const spec = sandboxSpec({
      providerType: provider.type,
      runner: request.runner.spec,
      ttlMs,
      network,
      ...(secretBindings ? { secretBindings } : {}),
      labels: {
        "io.agentrail.run": request.runId,
        "io.agentrail.stage": request.stage.id,
        "io.agentrail.attempt": String(request.stage.attempt),
      },
    });
    const preview = request.runner.spec.preview;
    if (preview && this.hooks.session?.preview && entry.provider.capabilities().exposedPorts)
      spec.ports = [preview.port];
    try {
      const box = await this.wait("sandbox_timeout", "create sandbox", () =>
        this.provision(
          () => entry.provider.create(spec),
          (created) => created.destroy(),
        ),
      );
      this.sandbox = box;
      return ok(this.forWork(box));
    } catch (error) {
      const code = (error as { code?: string })?.code;
      const config = code === "invalid" || code === "unsupported";
      return fail(
        config ? "sandbox_unsupported" : "sandbox_failed",
        `can't create the sandbox: ${messageOf(error)}`,
        !config,
      );
    }
  }

  async prepareWorkspace(
    sandbox: Sandbox,
    entry: SandboxEntry,
    session: GitSession,
  ): Promise<Step<Record<string, string>>> {
    const { request } = this;
    const pwd = await runCommand(sandbox, ["sh", "-c", "pwd -P"], {
      env: { ...entry.env },
      signal: this.halt.signal,
    });
    const root = pwd.stdout.trim();
    if (pwd.code !== 0 || !root.startsWith("/")) {
      return fail(
        "sandbox_failed",
        `can't find the sandbox workspace: ${pwd.error ?? pwd.stderr.trim()}`,
        true,
      );
    }
    this.root = root;
    const runDir = `${root}/${RUN_DIR}`;
    const home = `${runDir}/home`;
    const env: Record<string, string> = {
      ...entry.env,
      HOME: home,
      TMPDIR: `${runDir}/tmp`,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: `${home}/.gitconfig`,
      GIT_TERMINAL_PROMPT: "0",
    };
    const leaked = this.guard.checkEnv(env);
    if (leaked.length > 0) {
      return fail(
        "secret_in_env",
        `the sandbox env sets ${leaked.join(", ")}; credentials stay outside the box`,
        false,
      );
    }
    const mkdir = await runCommand(
      sandbox,
      ["mkdir", "-p", REPO_DIR, `${RUN_DIR}/home`, `${RUN_DIR}/tmp`, `${RUN_DIR}/hooks`],
      {
        env,
        signal: this.halt.signal,
      },
    );
    if (mkdir.code !== 0)
      return fail(
        "sandbox_failed",
        `can't prepare the workspace: ${mkdir.error ?? mkdir.stderr.trim()}`,
        true,
      );
    const identity = this.deps.botIdentity ?? DEFAULT_BOT_IDENTITY;
    const gitconfig = [
      "[user]",
      `\tname = ${identity.name}`,
      `\temail = ${identity.email}`,
      "[core]",
      // The agent's git runs only the factory's hooks: the DCO sign-off (SIGN_OFF_HOOK).
      `\thooksPath = ${runDir}/hooks`,
      "[safe]",
      "\tdirectory = *",
      "[advice]",
      "\tdetachedHead = false",
      "",
    ].join("\n");
    try {
      await sandbox.files.write(`${RUN_DIR}/home/.gitconfig`, new TextEncoder().encode(gitconfig));
      await sandbox.files.write(
        `${RUN_DIR}/hooks/commit-msg`,
        new TextEncoder().encode(SIGN_OFF_HOOK),
      );
    } catch (error) {
      return fail("sandbox_failed", `can't write the git config: ${messageOf(error)}`, true);
    }
    const hookMode = await runCommand(sandbox, ["chmod", "755", `${RUN_DIR}/hooks/commit-msg`], {
      env,
      signal: this.halt.signal,
    });
    if (hookMode.code !== 0)
      return fail(
        "sandbox_failed",
        `can't install the commit-msg hook: ${hookMode.error ?? hookMode.stderr.trim()}`,
        true,
      );
    const git = gitIn(sandbox, {
      env,
      signal: this.halt.signal,
      redact: (t) => this.guard.redact(t),
    });
    const boundedGit: Git = (args, stdin, options) =>
      this.wait("sandbox_timeout", "run sandbox git command", () => git(args, stdin, options));
    this.git = boundedGit;
    const checked = await checkout(sandbox, boundedGit, {
      remoteUrl: session.remoteUrl,
      baseRef: request.repo.baseRef,
      baseSha: request.repo.baseSha,
      ...(request.pushRef ? { pushRef: request.pushRef } : {}),
      branch: branchName(request),
    });
    if (!checked.ok) return checked;
    this.checkedOut = checked.value;
    return ok(env);
  }

  /**
   * The runner's `setup` commands, in order, in the checkout: the sandbox has no network to
   * install dependencies with, so this is what lets the agent run the repository's tests before
   * it pushes. Each runs with `/bin/sh -c` in the environment the harness is started from (the
   * sandbox's, with the throwaway HOME), and nothing of the harness exists yet.
   *
   * Two limits apply to a command. The sandbox stops it at `setupMs`, which leaves its output
   * to report. If the sandbox does not (a stream that never closes), `wait` ends the attempt a
   * little later, naming the command.
   */
  async runSetup(sandbox: Sandbox, env: Readonly<Record<string, string>>): Promise<Step<void>> {
    const commands = this.request.runner.spec.setup ?? [];
    if (commands.length === 0) return ok(undefined);
    const runner = this.request.runner.name;
    const total = commands.length;
    const limitMs = Math.min(
      Math.max(1, this.deps.timeouts?.setupMs ?? DEFAULT_SETUP_MS),
      2_147_483_647,
    );
    const started = this.clock();
    const took = () => seconds(this.clock() - started);
    const commandCount = `${total} command${total === 1 ? "" : "s"}`;
    this.setupPending = true;
    for (const [index, command] of commands.entries()) {
      if (this.reason) return ok(undefined);
      const step = setupStep(index, total);
      this.setStep(step);
      // The wall-clock limit and a cancel end the command, not only the attempt.
      const stop = new AbortController();
      this.setupStop = stop;
      let result: CommandResult;
      try {
        result = await this.wait(
          SETUP_FAILED,
          step,
          () =>
            runCommand(sandbox, ["/bin/sh", "-c", command], {
              cwd: REPO_DIR,
              env,
              signal: AbortSignal.any([this.halt.signal, stop.signal]),
              timeoutMs: limitMs,
              outputLimit: SETUP_OUTPUT_LIMIT,
              keep: "tail",
            }),
          limitMs + Math.min(limitMs, SETUP_GRACE_MS),
        );
      } finally {
        this.setupStop = undefined;
      }
      if (this.reason) return ok(undefined);
      const error = setupFailure({
        runner,
        index,
        total,
        result,
        timeoutMs: limitMs,
        redact: (text) => this.guard.redact(text),
      });
      if (error) {
        this.notes.push(
          `Runner setup stopped at command ${index + 1} of ${total} after ${took()}.`,
        );
        return { ok: false, error };
      }
    }
    this.setStep("exclude runner setup files");
    const git = this.git;
    if (!git) return fail("internal_error", "no checkout", false);
    const excluded = await excludeSetupFiles(sandbox, git, {
      runner,
      start: this.checkedOut?.start ?? this.request.repo.baseSha,
    });
    if (this.reason) return ok(undefined);
    if (!excluded.ok) {
      this.notes.push(`Runner setup ran ${commandCount} in ${took()}, then failed its checks.`);
      return excluded;
    }
    this.setupPending = false;
    this.setupDirectories = excluded.value.directories;
    const count = excluded.value.excluded;
    const left =
      count > 0
        ? ` It left ${count} untracked path${count === 1 ? "" : "s"}, excluded from the change.`
        : "";
    this.notes.push(`Runner setup ran ${commandCount} in ${took()}.${left}`);
    return ok(undefined);
  }

  async configureHarness(
    sandbox: Sandbox,
    kind: HarnessKind,
    skills: readonly FetchedSkill[],
  ): Promise<Step<IsolatedLayout>> {
    const layout = isolatedLayout(kind, {
      runDir: `${this.root}/${RUN_DIR}`,
      cwd: `${this.root}/${REPO_DIR}`,
      ...(this.mcpServers ? { mcpServers: this.mcpServers } : {}),
    });
    this.configDir = this.relative(layout.configDir);
    try {
      for (const file of layout.files) {
        if (this.guard.leaks(file.content)) {
          return fail(
            "secret_in_files",
            `${file.path} would carry a credential into the sandbox`,
            false,
          );
        }
        await sandbox.files.write(this.relative(file.path), new TextEncoder().encode(file.content));
      }
      for (const dir of [layout.configDir, layout.skillsDir]) {
        await sandbox.files.write(`${this.relative(dir)}/.keep`, new Uint8Array());
      }
      for (const { files } of skills) {
        if (files.some((f) => this.guard.leaks(new TextDecoder().decode(f.content)))) {
          return fail(
            "secret_in_files",
            "a skill would carry a credential into the sandbox",
            false,
          );
        }
      }
      await renderSkills(sandbox, this.relative(layout.skillsDir), skills);
    } catch (error) {
      return fail("sandbox_failed", `can't write the harness config: ${messageOf(error)}`, true);
    }
    return ok(layout);
  }

  relative(path: string): string {
    return path.startsWith(`${this.root}/`) ? path.slice(this.root.length + 1) : path;
  }

  async buildDriver(factory: HarnessFactory, sandbox: Sandbox): Promise<Step<HarnessDriver>> {
    let built: Result<HarnessDriver>;
    try {
      built = await this.wait("harness_timeout", "build harness driver", () =>
        factory({
          sandbox,
          root: this.root,
          harness: this.request.harness,
          signal: this.halt.signal,
        }),
      );
    } catch (error) {
      return fail(
        "harness_failed",
        `can't build the ${this.request.harness} driver: ${messageOf(error)}`,
        true,
      );
    }
    if (!built.ok) return fail(built.error.code, built.error.message, true);
    return ok(built.value);
  }

  sessionSpec(
    baseEnv: Record<string, string>,
    layout: IsolatedLayout,
    kind: HarnessKind,
    modelProxyUrl: string,
  ): Step<SessionSpec> {
    const { request, deps } = this;
    const env = { ...baseEnv, ...layout.env };
    const leaked = this.guard.checkEnv(env);
    if (leaked.length > 0) {
      return fail(
        "secret_in_env",
        `the harness env sets ${leaked.join(", ")}; credentials stay outside the box`,
        false,
      );
    }
    const maxTurns = minDefined(request.limits.maxTurns, request.agent.meta.max_turns);
    const model = harnessModel(request.model ?? defaultHarnessModel(request.harness));
    const limits: NonNullable<SessionSpec["limits"]> = {
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      ...(request.limits.maxCostUsd !== undefined
        ? { maxBudgetUsd: request.limits.maxCostUsd }
        : {}),
      ...(deps.idleTimeoutMs !== undefined ? { idleTimeoutMs: deps.idleTimeoutMs } : {}),
    };
    return ok({
      runId: request.runId,
      stageId: request.stage.id,
      cwd: `${this.root}/${REPO_DIR}`,
      env,
      ...(model ? { model } : {}),
      modelProxy: { baseUrl: modelBaseUrl(kind, modelProxyUrl) },
      permissions: permissionPolicy(request.agent.meta, request.permissions),
      isolation: layout.isolation,
      limits,
      ...(deps.priceTable ? { priceTable: deps.priceTable } : {}),
    });
  }

  async startSession(
    driver: HarnessDriver,
    spec: SessionSpec,
  ): Promise<Step<{ resumed: boolean }>> {
    const bundle = this.request.resume;
    if (bundle) {
      const resumed = await this.wait("harness_timeout", "resume harness session", () =>
        this.provision(
          () => driver.resume(bundle, spec),
          (result) => result.ok && result.value.close(),
        ),
      );
      if (resumed.ok) {
        this.session = resumed.value;
        this.baseUsage = {
          inputTokens: bundle.usage.inputTokens,
          outputTokens: bundle.usage.outputTokens,
          costUsd: bundle.cost.usd ?? 0,
        };
        const exported = resumed.value.exportSession();
        if (exported.ok && this.sandbox) {
          const restored = await restoreState(
            this.forWork(this.sandbox),
            this.configDir,
            bundle,
            exported.value.stateFiles,
            this.blobs,
          );
          if (!restored.ok) return restored;
        }
        return ok({ resumed: true });
      }
      // Another harness or driver now: start fresh with the whole prompt, which has the answer.
      if (resumed.error.code !== "resume_mismatch") {
        return fail(resumed.error.code, resumed.error.message, resumed.error.retryable);
      }
    }
    const started = await this.wait("harness_timeout", "start harness session", () =>
      this.provision(
        () => driver.start(spec),
        (result) => result.ok && result.value.close(),
      ),
    );
    if (!started.ok)
      return fail(started.error.code, started.error.message, started.error.retryable);
    this.session = started.value;
    return ok({ resumed: false });
  }

  forward(event: HarnessEvent): void {
    if (this.halt.signal.aborted || this.transcriptFull) return;
    // Every event's decoded keys and values are redacted, always: a credential JSON escapes (a
    // quote, a backslash) isn't in the event's serialized text as written, so a check of that
    // text alone would pass it through (P2-R1c 5). redactDeep then checks the serialized result,
    // for each secret raw and JSON-escaped, and withholds the payload if one survives.
    const clean = redactDeep(event, (t) => this.guard.redact(t));
    this.transcriptBytes += Buffer.byteLength(JSON.stringify(clean)) + 1;
    if (this.transcriptBytes > MAX_TRANSCRIPT_BYTES) {
      this.transcriptFull = true;
      this.interrupt();
      return;
    }
    this.events.push(clean);
    if (event.type === "session.started") this.guiding?.sessionStarted();
    try {
      this.hooks.onEvent?.(clean);
    } catch {
      // A slow or broken listener must not stop the attempt.
    }
  }

  async runTurn(prompt: string, started: () => void): Promise<Step<TurnResult>> {
    const session = this.session;
    if (!session) return fail("internal_error", "no harness session", false);
    if (this.guard.leaks(prompt)) {
      return fail(
        "secret_in_prompt",
        "the prompt would carry a credential into the sandbox",
        false,
      );
    }
    const sent = session.sendTurn({ prompt });
    if (!sent.ok) return fail(sent.error.code, sent.error.message, sent.error.retryable);
    started();
    const pump = (async () => {
      for await (const event of sent.value.events) this.forward(event);
    })();
    // A stop that came while the turn was being sent still interrupts it.
    if (this.reason) this.interrupt();
    const [result] = await Promise.all([sent.value.result, pump]);
    return ok(result);
  }

  async turns(firstPrompt: string): Promise<AgentStageOutcome> {
    const { request } = this;
    const maxFollowUps = this.deps.maxFollowUps ?? 2;
    const maxTurns = minDefined(request.limits.maxTurns, request.agent.meta.max_turns);
    let prompt = firstPrompt;
    let guide: ReturnType<NonNullable<typeof this.guiding>["next"]>;
    let followUps = 0;
    let questionFollowUps = 0;
    let sent = 0;
    const canFollow = (turns: number) =>
      (maxTurns === undefined || turns < maxTurns) &&
      (request.limits.maxCostUsd === undefined || this.usage().costUsd < request.limits.maxCostUsd);
    for (;;) {
      this.setStep(`turn ${sent + 1}`);
      const turn = await this.wait(
        "turn_timeout",
        this.progress.step,
        () =>
          this.runTurn(guide?.prompt ?? prompt, () => {
            if (guide) this.guiding?.delivered(guide.delivery);
            this.guiding?.begin(canFollow(sent + 1));
          }),
        this.deps.timeouts?.turnMs ?? wallMs(request) + 30_000,
      );
      const requested = this.guiding?.end();
      guide = undefined;
      sent += 1;
      if (this.reason) return this.stopped();
      if (this.transcriptFull)
        return this.failedWithEvidence({
          code: "transcript_too_large",
          message: `the transcript is larger than ${MAX_TRANSCRIPT_BYTES} bytes`,
          retryable: false,
        });
      if (!turn.ok) return this.failedWithEvidence(turn.error);
      const result = turn.value;
      if (result.status === "interrupted" && requested) {
        if (!canFollow(sent)) return this.budgetExceeded();
        guide = this.guiding?.next(requested);
        if (guide) continue;
      }
      if (result.status === "interrupted") {
        return this.failedWithEvidence(
          { code: "harness_interrupted", message: "the harness stopped the turn", retryable: true },
          true,
        );
      }
      if (result.status === "failed") {
        const error = result.error;
        if (error?.code === "budget_exceeded" || error?.code === "max_turns")
          return this.budgetExceeded();
        const code = error?.code ?? "harness_error";
        return this.failedWithEvidence(
          {
            code,
            message: error?.message ?? "the turn failed",
            retryable: (error?.retryable ?? false) || INFRA_ERRORS.has(code),
          },
          true,
        );
      }
      if (result.result !== undefined)
        this.summary = this.guard.redact(result.result.trim()).slice(0, 4000);
      guide = canFollow(sent) ? this.guiding?.next() : undefined;
      if (guide) continue;
      if (result.question) {
        const options = questionOptions(this.events, result.question.questionId);
        return this.question({ ...result.question, ...(options ? { options } : {}) });
      }

      this.setStep("collect outputs");
      const collected = await this.wait("sandbox_timeout", "collect outputs", () => this.collect());
      if (!collected.ok) return this.failedWithEvidence(collected.error, true);
      guide = canFollow(sent) ? this.guiding?.next() : undefined;
      if (guide) continue;
      if (collected.value.question) {
        const asked = collected.value.question;
        return this.question({
          questionId: questionIdFor({
            runId: request.runId,
            stage: request.stage,
            question: asked.question,
          }),
          text: asked.question,
          ...(asked.options ? { options: asked.options } : {}),
        });
      }
      if (collected.value.questionProblems && collected.value.questionProblems.length > 0) {
        const overBudget =
          request.limits.maxCostUsd !== undefined &&
          this.usage().costUsd >= request.limits.maxCostUsd;
        if (overBudget) return this.budgetExceeded();
        if (
          questionFollowUps >= Math.min(1, maxFollowUps) ||
          followUps >= maxFollowUps ||
          (maxTurns !== undefined && sent >= maxTurns)
        ) {
          return this.failedWithEvidence(
            {
              code: "question_invalid",
              message: `the agent wrote an invalid question in ${QUESTION_FILE}: ${collected.value.questionProblems.join("; ")}`,
              retryable: false,
            },
            true,
          );
        }
        questionFollowUps += 1;
        followUps += 1;
        prompt = questionFollowUpPrompt(collected.value.questionProblems);
        continue;
      }
      if (collected.value.problems.length === 0) return this.finish(collected.value);

      const overBudget =
        request.limits.maxCostUsd !== undefined &&
        this.usage().costUsd >= request.limits.maxCostUsd;
      if (overBudget) return this.budgetExceeded();
      if (followUps >= maxFollowUps || (maxTurns !== undefined && sent >= maxTurns)) {
        return this.failedWithEvidence(
          {
            code: "output_invalid",
            message: `the agent did not produce its outputs: ${collected.value.problems.join("; ")}`,
            retryable: false,
          },
          true,
        );
      }
      followUps += 1;
      prompt = followUpPrompt(collected.value.problems, this.outputs);
    }
  }

  // ─── Outputs ────────────────────────────────────────────────────────────────────────────────

  async readOutput(path: string, maxBytes = MAX_OUTPUT_BYTES): Promise<Uint8Array | undefined> {
    const sandbox = this.sandbox;
    if (!sandbox) return undefined;
    try {
      return await this.forWork(sandbox).files.read(`${REPO_DIR}/${path}`, maxBytes + 1);
    } catch {
      return undefined;
    }
  }

  async collect(): Promise<Step<Collected>> {
    const problems: string[] = [];
    const contents: Collected["contents"] = [];
    const credentialProblem = "contains a credential. Remove the credential and rewrite the file";
    // The text fields from checkTriage, checkQuestion and the SpawnTask schema used by checkTasks.
    // Keys, triage class/risk/profile/duplicateOf, task id/dependsOn/params/labels and question
    // options are protected. The question file has no id field, and SpawnTask has no workflow field.
    const proseFields = {
      triage: ["summary", "question"],
      tasks: ["title", "body"],
      question: ["question"],
    } as const;
    const jsonRecord = (value: unknown): Record<string, unknown> | undefined =>
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
    const redactProse = (
      record: Record<string, unknown> | undefined,
      fields: readonly string[],
    ) => {
      if (!record) return;
      for (const field of fields) {
        const text = record[field];
        if (typeof text === "string" && Object.hasOwn(record, field))
          record[field] = this.guard.redact(text);
      }
    };
    const parseStructured = (
      text: string,
      format: keyof typeof proseFields,
    ): { ok: true; value: unknown } | { ok: false; problem: string } => {
      try {
        const value: unknown = JSON.parse(text);
        const record = jsonRecord(value);
        if (format === "tasks") {
          if (Array.isArray(record?.tasks)) {
            for (const task of record.tasks) redactProse(jsonRecord(task), proseFields.tasks);
          }
        } else {
          redactProse(record, proseFields[format]);
        }
        // JSON escapes can hide credentials until decoding. Once prose is clean, any change
        // to keys, other values, or the serialized structure requires a correction.
        let changed = false;
        redactDeep(value, (part) => {
          const redacted = this.guard.redact(part);
          changed ||= redacted !== part;
          return redacted;
        });
        return changed ? { ok: false, problem: credentialProblem } : { ok: true, value };
      } catch (error) {
        if (this.guard.redact(text) !== text) return { ok: false, problem: credentialProblem };
        return { ok: false, problem: `is not valid JSON (${this.guard.redact(messageOf(error))})` };
      }
    };
    // Precedence: question.json > no-op.md > stage outputs.
    const questionBytes = await this.readOutput(QUESTION_FILE);
    if (questionBytes !== undefined) {
      if (questionBytes.byteLength > MAX_OUTPUT_BYTES) {
        return ok({
          problems: [],
          contents: [],
          questionProblems: [`\`${QUESTION_FILE}\` is larger than ${MAX_OUTPUT_BYTES} bytes.`],
        });
      }
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(questionBytes);
      } catch {
        return ok({
          problems: [],
          contents: [],
          questionProblems: [`\`${QUESTION_FILE}\` is not UTF-8 text.`],
        });
      }
      const parsed = parseStructured(text, "question");
      if (!parsed.ok) {
        return ok({
          problems: [],
          contents: [],
          questionProblems: [`\`${QUESTION_FILE}\` ${parsed.problem}.`],
        });
      }
      const checked = checkQuestion(parsed.value);
      if (!checked.ok) {
        return ok({
          problems: [],
          contents: [],
          questionProblems: checked.problems.map((p) => `\`${QUESTION_FILE}\`: ${p}.`),
        });
      }
      return ok({ problems: [], contents: [], question: checked.value });
    }
    const noOpBytes = await this.readOutput(NO_OP_FILE);
    if (noOpBytes && noOpBytes.byteLength > MAX_OUTPUT_BYTES) {
      return ok({
        problems: [`\`${NO_OP_FILE}\` is larger than ${MAX_OUTPUT_BYTES} bytes.`],
        contents,
      });
    }
    const noOp = noOpBytes ? this.guard.redact(new TextDecoder().decode(noOpBytes)).trim() : "";
    const responding = this.outputs.some((o) => o.type === "text/review_response");
    if (noOp && !responding) return ok({ problems: [], contents: [], noOp: noOp.slice(0, 4000) });
    for (const output of this.outputs) {
      if (output.kind === "change") {
        const git = this.git;
        if (!git) return fail("internal_error", "no checkout", false);
        const changed = await changedPaths(git, this.setupDirectories);
        if (!changed.ok) return changed;
        const current = await head(git);
        if (!current.ok) return current;
        // A redelivery can find the first attempt's completed change already at its ref.
        // Feedback and answered questions still require work beyond that checkpoint.
        const baseline =
          this.request.resume || this.request.feedback || this.request.answer
            ? this.checkedOut?.start
            : this.request.repo.baseSha;
        if (
          changed.value.length === 0 &&
          current.value === baseline &&
          !(responding && current.value !== this.request.repo.baseSha)
        ) {
          problems.push(
            `\`${output.name}\`: you made no changes to the repository. Make the change, or write why nothing needs doing to \`${NO_OP_FILE}\`.`,
          );
        }
        continue;
      }
      const file = output.file as string;
      const maxBytes = output.maxBytes ?? MAX_OUTPUT_BYTES;
      const bytes = await this.readOutput(file, maxBytes);
      if (!bytes) {
        problems.push(`\`${output.name}\`: \`${file}\` is missing.`);
        continue;
      }
      if (bytes.byteLength > maxBytes) {
        problems.push(`\`${output.name}\`: \`${file}\` is larger than ${maxBytes} bytes.`);
        continue;
      }
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        problems.push(`\`${output.name}\`: \`${file}\` is not UTF-8 text.`);
        continue;
      }
      if (output.kind !== "triage" && output.format !== "tasks") {
        const redacted = this.guard.redact(text);
        if (redacted.trim() === "") {
          problems.push(`\`${output.name}\`: \`${file}\` is empty.`);
          continue;
        }
        contents.push({ output, content: redacted });
        continue;
      }
      const parsed = parseStructured(text, output.kind === "triage" ? "triage" : "tasks");
      if (!parsed.ok) {
        problems.push(`\`${output.name}\`: \`${file}\` ${parsed.problem}.`);
        continue;
      }
      if (output.kind === "triage") {
        const checked = checkTriage(parsed.value);
        if (!checked.ok) {
          problems.push(...checked.problems.map((p) => `\`${output.name}\`: ${p}.`));
          continue;
        }
        contents.push({ output, content: triageJson(checked.value) });
      } else {
        // A spawn stage's task list (P2-40b, P2-49): checked whole before it is submitted, so a
        // list the coordinator would refuse is fixed in the follow-up turn instead.
        const checked = checkTasks(parsed.value);
        if (!checked.ok) {
          problems.push(...checked.problems.map((p) => `\`${output.name}\`: ${p}.`));
          continue;
        }
        // The limit holds for the bytes the artifact stores, which the coordinator reads, not
        // only for the file as written (P2-F81): a list too large as stored is fixed in the
        // follow-up turn, never submitted for the coordinator to find unreadable.
        const stored = storedTasks(checked.value);
        if (!stored.ok) {
          problems.push(...stored.problems.map((p) => `\`${output.name}\`: ${p}.`));
          continue;
        }
        contents.push({ output, content: stored.value });
      }
    }
    return ok({ problems, contents });
  }

  /** Any push the proxy refused in this session fails the attempt: the agent tried to push elsewhere. */
  async refusedPushes(cleaning = false): Promise<Step<void>> {
    const session = this.gitSession;
    if (!session) return ok(undefined);
    let records: Awaited<ReturnType<GitProxy["pushes"]>>;
    try {
      const read = () => this.deps.gitProxy.pushes(session.id);
      if (cleaning) {
        const audited = await this.cleanup(
          "read git proxy push records",
          read,
          "git_proxy_timeout",
        );
        if (!audited.ok) return audited;
        records = audited.value;
      } else {
        records = await this.wait("git_proxy_timeout", "read push records", read);
      }
    } catch (error) {
      return fail("git_proxy_failed", `can't read the session's pushes: ${messageOf(error)}`, true);
    }
    if (!records.ok)
      return fail(
        "git_proxy_failed",
        `can't read the session's pushes: ${records.error.message}`,
        true,
      );
    let count = 0;
    const sample: GitPushRecord[] = [];
    let last: GitPushRecord | undefined;
    // Every distinct reason is named (a small, fixed set of codes, each at most 40 characters),
    // so the run's record says every kind of push the agent tried even when examples are capped.
    const reasons = new Set<string>();
    for (const record of records.value) {
      if (record.accepted) continue;
      count++;
      if (record.reason && reasons.size < 16) reasons.add(record.reason.slice(0, 40));
      if (sample.length < 3 && !sample.some((r) => r.reason === record.reason)) sample.push(record);
      else last = record;
    }
    if (count) {
      // factory-net's final record reports how many updates exceeded its evidence budget.
      if (last) sample.push(last);
      const details = sample.map((r) => {
        const reason = r.reason ? ` (${r.reason.slice(0, 120)})` : "";
        return `a push to ${r.ref.slice(0, 180)}${reason}`;
      });
      const more =
        count > sample.length ? `, plus ${count - sample.length} more refusal records` : "";
      const why = reasons.size ? `. Reasons: ${[...reasons].sort().join(", ")}` : "";
      return fail(
        "push_refused",
        `the git proxy refused ${details.join(", ")}${more}${why}`,
        false,
      );
    }
    return ok(undefined);
  }

  /**
   * Commits what the agent left, makes every commit pass the DCO rule (`signOffHistory`), pushes
   * to `pushRef` and confirms the push with the proxy.
   */
  async pushChange(message: string): Promise<Step<{ headSha: string } | undefined>> {
    this.setStep("push");

    const { request } = this;
    const git = this.git;
    const session = this.gitSession;
    if (!git || !session || !request.pushRef) return ok(undefined);
    const identity = this.deps.botIdentity ?? DEFAULT_BOT_IDENTITY;
    const committed = await commitAll(git, {
      base: this.checkedOut?.start ?? request.repo.baseSha,
      message,
      identity,
      ...(this.setupDirectories ? { setup: this.setupDirectories } : {}),
    });
    if (!committed.ok) return committed;
    if (committed.value === request.repo.baseSha) return ok(undefined);
    const expected = this.checkedOut?.continued;
    // The DCO rule CI enforces on the pull request, on exactly what is about to be pushed.
    const signed = await signOffHistory(git, {
      base: request.repo.baseSha,
      head: committed.value,
      identity,
      ...(expected ? { pushed: expected } : {}),
    });
    if (!signed.ok) return signed;
    if (signed.value.added > 0) {
      const count = signed.value.added;
      this.notes.push(
        `Added the factory's Signed-off-by to ${count} commit${count === 1 ? "" : "s"} the agent made without one.`,
      );
    }
    const headSha = signed.value.head;
    if (headSha === expected) {
      // An up-to-date push creates no receive-pack record in this new session.
      const current = await remoteTip(git, session.remoteUrl, request.pushRef);
      if (!current.ok) return current;
      if (current.value !== expected)
        return fail("push_unconfirmed", "the previous push moved", true);
      const refused = await this.refusedPushes();
      return refused.ok ? ok({ headSha }) : refused;
    }
    const pushed = await push(git, {
      remoteUrl: session.remoteUrl,
      ref: request.pushRef,
      expected,
    });
    const refused = await this.refusedPushes();
    if (!refused.ok) return refused;
    if (pushed.code !== 0) {
      return fail(
        "push_failed",
        `git push failed: ${pushed.error ?? (pushed.stderr.trim() || `exit ${pushed.code}`)}`,
        true,
      );
    }
    const records = await this.wait("git_proxy_timeout", "confirm push", () =>
      this.deps.gitProxy.pushes(session.id),
    );
    if (!records.ok)
      return fail(
        "git_proxy_failed",
        `can't read the session's pushes: ${records.error.message}`,
        true,
      );
    const last = [...records.value].reverse().find((r) => r.ref === request.pushRef);
    if (!last?.accepted || last.newSha !== headSha) {
      return fail(
        "push_unconfirmed",
        `the git proxy has no accepted push of ${headSha} to ${request.pushRef}${last ? ` (last: ${last.newSha})` : ""}`,
        true,
      );
    }
    return ok({ headSha });
  }

  /** Before the box goes away mid-work (a question, a budget stop): push what the agent has. */
  async saveWork(): Promise<Step<void>> {
    if (
      this.request.permissions !== "workspace_write" ||
      !this.request.pushRef ||
      this.halt.signal.aborted
    ) {
      return ok(undefined);
    }
    // Stopped during runner setup: the agent has done nothing yet, and what setup left is not
    // excluded from git, so committing now would push setup's files.
    if (this.setupPending) return ok(undefined);
    const saved = await this.pushChange(
      `factory: work in progress\n\nFactory-Run: ${this.request.runId}\nFactory-Stage: ${this.request.stage.id} (attempt ${this.request.stage.attempt})\n`,
    );
    return saved.ok ? ok(undefined) : saved;
  }

  async question(asked: {
    questionId: string;
    text: string;
    options?: string[];
  }): Promise<AgentStageOutcome> {
    const refused = await this.refusedPushes();
    if (!refused.ok) return this.failedWithEvidence(refused.error);
    const saved = await this.saveWork();
    if (this.halt.signal.aborted) return { kind: "canceled", usage: this.usage() };
    if (!saved.ok) return this.failedWithEvidence(saved.error);
    const baseResume = await this.resumeBundle();
    if (!baseResume) {
      return this.failedWithEvidence({
        code: "resume_unavailable",
        message: "the agent asked a question but its session can't be exported",
        retryable: true,
      });
    }
    const question = this.guard.redact(asked.text);
    const options = asked.options?.map((o) => this.guard.redact(o));
    const resume: ResumeBundle = {
      ...baseResume,
      pendingQuestion: {
        questionId: asked.questionId,
        text: question,
        ...(options ? { options } : {}),
      },
    };
    const transcript = await this.transcript();
    return {
      kind: "question",
      questionId: asked.questionId,
      question,
      ...(options ? { options } : {}),
      usage: this.usage(),
      resume,
      ...(transcript ? { transcript } : {}),
    };
  }

  async finish(collected: Collected): Promise<AgentStageOutcome> {
    const { request } = this;
    if (this.reason) return this.stopped();
    const refused = await this.refusedPushes();
    if (!refused.ok) return this.failedWithEvidence(refused.error);
    if (collected.noOp !== undefined) {
      const transcript = await this.transcript();
      return {
        kind: "no_op",
        reason: collected.noOp,
        usage: this.usage(),
        ...(transcript ? { transcript } : {}),
      };
    }
    this.setStep("store outputs");
    const artifacts: ProducedArtifact[] = [];
    for (const { output, content } of collected.contents) {
      const bytes = new TextEncoder().encode(content);
      let hash: string;
      try {
        hash = await this.blobs.put(bytes, output.mediaType as string);
      } catch (error) {
        return this.failedWithEvidence({
          code: "blob_store_failed",
          message: `can't store ${output.name}: ${messageOf(error)}`,
          retryable: true,
        });
      }
      if (hash !== sha256Ref(bytes)) {
        return this.failedWithEvidence({
          code: "blob_store_failed",
          message: `the blob store returned ${hash} for ${output.name}, not its SHA-256`,
          retryable: false,
        });
      }
      artifacts.push({
        name: output.name,
        type: output.type,
        hash,
        ...(output.mediaType ? { mediaType: output.mediaType } : {}),
        sizeBytes: bytes.byteLength,
      });
    }
    const change = this.outputs.find((o) => o.kind === "change");
    if (change && request.pushRef) {
      const pushed = await this.pushChange(commitMessage(request, this.summary, this.guard.redact));
      if (this.halt.signal.aborted) return { kind: "canceled", usage: this.usage() };
      if (!pushed.ok) return this.failedWithEvidence(pushed.error, true);
      if (!pushed.value) {
        return this.failedWithEvidence({
          code: "output_invalid",
          message: "the change has no commits",
          retryable: false,
        });
      }
      const git = {
        repo: request.repo.slug,
        ref: request.pushRef,
        baseRef: request.repo.baseRef,
        baseSha: request.repo.baseSha,
        headSha: pushed.value.headSha,
      };
      artifacts.push({ name: change.name, type: change.type, hash: gitChangeHash(git), git });
    }
    // Ordered as the stage listed its outputs.
    artifacts.sort(
      (a, b) =>
        this.outputs.findIndex((o) => o.name === a.name) -
        this.outputs.findIndex((o) => o.name === b.name),
    );
    const resume = await this.resumeBundle();
    const transcript = await this.transcript();
    return {
      kind: "submitted",
      artifacts,
      usage: this.usage(),
      ...(this.summary ? { summary: this.summary } : {}),
      ...(transcript ? { transcript } : {}),
      ...(resume ? { resume } : {}),
    };
  }
}

type Collected = {
  problems: string[];
  contents: { output: PlannedOutput; content: string }[];
  noOp?: string;
  question?: QuestionOutput;
  questionProblems?: string[];
};

function branchName(request: AgentStageRequest): string {
  return request.pushRef
    ? request.pushRef.replace(/^refs\/heads\//, "")
    : `factory/${request.runId}/${request.stage.id}`;
}

function minDefined(...values: (number | undefined)[]): number | undefined {
  const defined = values.filter((v): v is number => v !== undefined);
  return defined.length > 0 ? Math.min(...defined) : undefined;
}

/** The ask tool's `options`, when the agent gave a list of strings. */
function questionOptions(
  events: readonly HarnessEvent[],
  questionId: string,
): string[] | undefined {
  const call = events.find((e) => e.type === "tool.started" && e.callId === questionId);
  if (call?.type !== "tool.started") return undefined;
  const input = call.input as { options?: unknown } | null;
  const options = input?.options;
  if (!Array.isArray(options) || options.length === 0) return undefined;
  if (!options.every((o) => typeof o === "string")) return undefined;
  return options as string[];
}
