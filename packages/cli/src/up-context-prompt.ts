/**
 * Context pack and intent briefing wiring for agent stages in `factory up` (P2-42).
 *
 * Bridges `@agentrail/context`'s `ContextService` (`context.attach(engine.core.handle)` in
 * `up-agents.ts`) to `@agentrail/agent-stage`'s `ContextPromptProvider` so each agent attempt
 * gets:
 * - a deterministic context pack assembled within the task profile's token budget (and filtered
 *   to `profile.spec.context.include` when specified), never trimming the issue text or stage
 *   instructions;
 * - an intent briefing from other live runs' path reservations in the same repository, naming
 *   only paths, holder ids, and optional visible run titles (never private content).
 *
 * Without a context service (solo mode with nothing configured, or a replica where context prompt
 * injection is disabled), `wireContextPrompt` returns `undefined`, leaving prompts byte-identical
 * to before.
 */
import {
  assemblePack,
  type ContextService,
  type ContextView,
  holderKey,
  PACK_LIMITS,
  PATH_LIMITS,
  parsePathGlob,
  validId,
  validRepository,
  validRunId,
} from "@agentrail/context";
import type {
  ContextBudget,
  ContextRecordKind,
  ContextReservationHolder,
} from "@agentrail/contracts";
import type { AgentStageRequest } from "@agentrail/workflow";
import {
  CONTEXT_SECTION_OVERHEAD_TOKENS,
  type ContextPromptProvider,
  type PromptAttemptContext,
  type PromptBriefingEntry,
  type PromptContextPack,
  type PromptIntentBriefing,
} from "../../agent-stage/src/context.ts";

/** Default context pack budget when a stage has no task profile. */
export const DEFAULT_CONTEXT_BUDGET_TOKENS = 4000;

type IncludeKind = NonNullable<ContextBudget["include"]>[number];

const INCLUDE_TO_KIND: Record<IncludeKind, ContextRecordKind> = {
  decisions: "decision",
  specs: "spec",
  conventions: "convention",
  runbooks: "runbook",
  notes: "note",
  related_runs: "run_summary",
};

export type WireContextPromptOptions = {
  /**
   * The team context service (`context.attach(engine.core.handle)` in `up-agents.ts`).
   * Omit (or pass `undefined`) when no context service is configured.
   */
  service?: ContextService | undefined;
  /**
   * Set `false` to disable prompt context injection (for example on a replica).
   * Defaults to `true` when `service` is provided.
   */
  enabled?: boolean;
  /** Default token budget when `request.profile` is absent. Default `4000`. */
  defaultBudgetTokens?: number;
  /** Clock for checking live path reservations. Default `Date.now`. */
  clock?: () => number;
  /**
   * Optional lookup for another run's visible title (for example from `engine.view(runId)` when
   * the run belongs to the same repository and the reader may see it). Return `undefined` if the
   * title is unavailable or not visible to this reader. Never return private content.
   */
  runTitle?: (
    runId: string,
    repository: string,
  ) => Promise<string | undefined> | string | undefined;
  /**
   * Optional resolver for this attempt's declared paths (for example from a partitioned fanout).
   * Merged with any live reservations this attempt already holds and valid `workItem.params.paths`.
   */
  pathsFor?: (
    request: AgentStageRequest,
  ) => Promise<readonly string[] | undefined> | readonly string[] | undefined;
  /**
   * Optional resolver for seed context record ids linked to this work item.
   * Merged with valid `workItem.params.contextSeeds` / `workItem.params.seeds`.
   */
  seedsFor?: (
    request: AgentStageRequest,
  ) => Promise<readonly string[] | undefined> | readonly string[] | undefined;
  /** Warning sink for non-fatal context read errors. */
  onWarning?: (message: string) => void;
};

function filterViewByKinds(
  view: ContextView,
  allowed: ReadonlySet<ContextRecordKind>,
): ContextView {
  return {
    get position() {
      return view.position;
    },
    get event() {
      return view.event;
    },
    get: (id) => view.get(id),
    revision: (id, revision) => view.revision(id, revision),
    history: (id) => view.history(id),
    records: () => view.records().filter((r) => allowed.has(r.kind)),
    count: () => view.records().filter((r) => allowed.has(r.kind)).length,
    outgoing: (id) => view.outgoing(id),
    incoming: (id) => view.incoming(id),
    reservations: (query) => view.reservations(query),
    conflicts: (query) => view.conflicts(query),
  };
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function collectValidPaths(lists: readonly (readonly string[] | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const raw of list) {
      if (out.length >= PATH_LIMITS.perList) return out;
      if (seen.has(raw) || !parsePathGlob(raw).ok) continue;
      seen.add(raw);
      out.push(raw);
    }
  }
  return out;
}

function collectValidSeeds(lists: readonly (readonly string[] | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const raw of list) {
      if (out.length >= PACK_LIMITS.seeds) return out;
      if (seen.has(raw) || !validId(raw)) continue;
      seen.add(raw);
      out.push(raw);
    }
  }
  return out;
}

type GroupedHolder = {
  holder: ContextReservationHolder;
  paths: string[];
  expiresAt: string;
};

function groupByHolder(
  entries: readonly {
    holder: ContextReservationHolder;
    paths: readonly string[];
    expiresAt: string;
  }[],
): GroupedHolder[] {
  const byKey = new Map<
    string,
    { holder: ContextReservationHolder; paths: Set<string>; expiresAt: string }
  >();
  for (const entry of entries) {
    const key = holderKey(entry.holder);
    const existing = byKey.get(key);
    if (existing) {
      for (const path of entry.paths) existing.paths.add(path);
      if (Date.parse(entry.expiresAt) > Date.parse(existing.expiresAt)) {
        existing.expiresAt = entry.expiresAt;
      }
    } else {
      byKey.set(key, {
        holder: entry.holder,
        paths: new Set(entry.paths),
        expiresAt: entry.expiresAt,
      });
    }
  }
  return [...byKey.values()].map(({ holder, paths, expiresAt }) => ({
    holder,
    paths: [...paths],
    expiresAt,
  }));
}

/**
 * Wires `@agentrail/context`'s `ContextService` into a `ContextPromptProvider` suitable for
 * `AgentStageDeps` / `laneExecutor`'s `deps` in `packages/cli/src/up-agents.ts`.
 *
 * Returns `undefined` when no context service is configured or `enabled` is `false`.
 */
export function wireContextPrompt(
  options: WireContextPromptOptions,
): ContextPromptProvider | undefined {
  const { service } = options;
  if (!service || options.enabled === false) return undefined;
  const clock = options.clock ?? Date.now;
  const defaultBudgetTokens = options.defaultBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS;

  return async (
    request: AgentStageRequest,
    signal?: AbortSignal,
  ): Promise<PromptAttemptContext | undefined> => {
    if (signal?.aborted) return undefined;
    try {
      const view = await service.view();
      if (signal?.aborted) return undefined;

      const now = clock();
      const repository = validRepository(request.repo.slug) ? request.repo.slug : undefined;
      const holder: ContextReservationHolder | undefined = validRunId(request.runId)
        ? {
            kind: "run",
            runId: request.runId,
            ...(request.stage.branch !== undefined && /^b[1-9][0-9]*$/.test(request.stage.branch)
              ? { branch: request.stage.branch }
              : {}),
          }
        : undefined;

      // 1. Gather this attempt's declared paths (explicit resolver, work item params, and own live
      //    reservations in this repository).
      const resolvedPaths = options.pathsFor ? await options.pathsFor(request) : undefined;
      if (signal?.aborted) return undefined;
      const ownHeldPaths =
        repository && holder
          ? view
              .reservations({ now, repository })
              .filter((r) => holderKey(r.holder) === holderKey(holder))
              .flatMap((r) => r.paths)
          : undefined;
      const ownPaths = collectValidPaths([
        resolvedPaths,
        stringList(request.workItem.params?.paths),
        ownHeldPaths,
      ]);

      // 2. Gather linked seed record ids.
      const resolvedSeeds = options.seedsFor ? await options.seedsFor(request) : undefined;
      if (signal?.aborted) return undefined;
      const seeds = collectValidSeeds([
        resolvedSeeds,
        stringList(request.workItem.params?.contextSeeds),
        stringList(request.workItem.params?.seeds),
      ]);

      // 3. Build the context pack within the task profile's token budget (accounting for the
      //    `# Context` wrapper and fence so the whole section fits inside the profile budget).
      const budgetTokens = request.profile?.spec.context.budget_tokens ?? defaultBudgetTokens;
      const packBudget = Math.max(0, budgetTokens - CONTEXT_SECTION_OVERHEAD_TOKENS);
      let pack: PromptContextPack | undefined;
      if (packBudget > 0) {
        const include = request.profile?.spec.context.include;
        const packView =
          include && include.length > 0
            ? filterViewByKinds(view, new Set(include.map((k) => INCLUDE_TO_KIND[k])))
            : view;
        const text = request.workItem.title.slice(0, PACK_LIMITS.text);
        const assembled = assemblePack(packView, {
          budget: { tokens: packBudget },
          ...(repository ? { repository } : {}),
          ...(repository && ownPaths.length > 0 ? { paths: ownPaths } : {}),
          ...(seeds.length > 0 ? { seeds } : {}),
          ...(text ? { text } : {}),
        });
        if (assembled.ok && assembled.pack.items.length > 0) {
          pack = {
            asOf: assembled.pack.asOf,
            budget: { tokens: budgetTokens, used: assembled.pack.budget.used },
            items: assembled.pack.items,
            omittedCount: assembled.pack.omittedCount,
          };
        }
      }

      // 4. Build the intent briefing from other live reservations in the same repository.
      //    Never reads or exposes private content (no reservation purpose, bodies, or artifacts).
      let briefing: PromptIntentBriefing | undefined;
      if (repository) {
        const hasOwnPaths = ownPaths.length > 0;
        const grouped: GroupedHolder[] = hasOwnPaths
          ? groupByHolder(
              view
                .conflicts({
                  repository,
                  paths: ownPaths,
                  now,
                  ...(holder ? { holder } : {}),
                })
                .map((conflict) => ({
                  holder: conflict.holder,
                  paths: conflict.paths.map((overlap) => overlap.theirs),
                  expiresAt: conflict.expiresAt,
                })),
            )
          : groupByHolder(
              view
                .reservations({ now, repository })
                .filter((r) => !holder || holderKey(r.holder) !== holderKey(holder))
                .map((r) => ({
                  holder: r.holder,
                  paths: r.paths,
                  expiresAt: r.expiresAt,
                })),
            );

        if (grouped.length > 0) {
          const entries: PromptBriefingEntry[] = [];
          for (const group of grouped) {
            if (signal?.aborted) return undefined;
            let title: string | undefined;
            if (group.holder.kind === "run" && options.runTitle) {
              try {
                title = await options.runTitle(group.holder.runId, repository);
              } catch {
                title = undefined;
              }
            }
            entries.push({
              holder: group.holder,
              paths: group.paths,
              expiresAt: group.expiresAt,
              ...(title ? { title } : {}),
              overlaps: hasOwnPaths,
            });
          }
          briefing = {
            repository,
            ...(hasOwnPaths ? { ownPaths } : {}),
            entries,
          };
        }
      }

      if (!pack && !briefing) return undefined;
      return {
        ...(pack ? { pack } : {}),
        ...(briefing ? { briefing } : {}),
      };
    } catch (error) {
      if (!signal?.aborted) {
        options.onWarning?.(
          `context prompt: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return undefined;
    }
  };
}
