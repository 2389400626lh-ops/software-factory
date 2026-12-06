/**
 * Worktree Resource Manager & Repo Quick Commands HTTP routes.
 *
 * - GET  /api/v0/resources        — scans git worktrees, disk footprint, and CoW shared caches.
 * - POST /api/v0/resources/prune  — dry-run or live prune of stale git worktrees.
 * - GET  /api/v0/quick-commands   — returns `spec.quick_commands` from `.factory/factory.yaml`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import {
  API_ROUTES,
  type PruneResourcesRequest,
  type PruneResourcesResponse,
  type QuickCommandsResponse,
  type QuickCommandView,
  type ResourcesResponse,
  type SharedCache,
  validate,
} from "@agentrail/contracts";
import { pruneStaleWorktrees, scanWorktreesAndDisk } from "@agentrail/sandbox";
import type { Context, Hono } from "hono";
import { parse as parseYaml } from "yaml";
import type { error as errorFn, jsonBody as jsonBodyFn } from "./app.ts";
import { isRecord } from "./requests.ts";
import { denied, type ServerEnv } from "./team.ts";

export interface ResourceRoutesOptions {
  /** Absolute path to repository root (containing `.git` and optionally `.factory/`). */
  repoRoot?: string;
  /** Optional explicit `.factory/` directory (defaults to `<repoRoot>/.factory`). */
  factoryDir?: string;
  /** Optional map of active worktree paths → runId so live sandboxes are never pruned. */
  activePaths?: () => Map<string, string> | Promise<Map<string, string>>;
  /** Optional static quick commands override (useful for hosted demos or tests). */
  quickCommands?: QuickCommandView[];
  /** Age threshold in ms after which an inactive worktree is considered stale (default 24h). */
  staleAfterMs?: number;
  /** Clock override (epoch ms) for deterministic tests. */
  now?: () => number;
}

function resolveFactoryDir(opts: ResourceRoutesOptions): string | undefined {
  if (opts.factoryDir) {
    const abs = resolve(opts.factoryDir);
    if (abs.endsWith(`${sep}.factory`) || existsSync(join(abs, "factory.yaml"))) return abs;
    if (existsSync(join(abs, ".factory"))) return join(abs, ".factory");
    return abs;
  }
  if (opts.repoRoot) {
    const candidate = join(resolve(opts.repoRoot), ".factory");
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function resolveRepoRoot(opts: ResourceRoutesOptions): string | undefined {
  if (opts.repoRoot) return resolve(opts.repoRoot);
  if (opts.factoryDir) {
    const abs = resolve(opts.factoryDir);
    return abs.endsWith(`${sep}.factory`) ? dirname(abs) : abs;
  }
  return undefined;
}

function loadSharedCaches(factoryDir: string | undefined): SharedCache[] {
  if (!factoryDir) return [];
  const runnersDir = join(factoryDir, "runners");
  if (!existsSync(runnersDir) || !statSync(runnersDir).isDirectory()) return [];
  const byPath = new Map<string, SharedCache>();
  for (const file of readdirSync(runnersDir).sort()) {
    if (!/\.ya?ml$/i.test(file)) continue;
    const abs = join(runnersDir, file);
    if (!statSync(abs).isFile()) continue;
    try {
      const parsed = parseYaml(readFileSync(abs, "utf8"));
      const checked = validate("Runner", parsed);
      if (!checked.ok) continue;
      for (const cache of checked.value.spec.shared_caches ?? []) {
        if (!byPath.has(cache.path)) {
          byPath.set(cache.path, {
            path: cache.path,
            strategy: cache.strategy ?? "cow",
            read_only: cache.read_only ?? false,
          });
        }
      }
    } catch {
      // Ignore malformed runner files; Config Studio surfaces diagnostics.
    }
  }
  return [...byPath.values()];
}

function loadQuickCommands(
  factoryDir: string | undefined,
  fallback?: QuickCommandView[],
): QuickCommandView[] {
  if (factoryDir) {
    const file = join(factoryDir, "factory.yaml");
    if (existsSync(file) && statSync(file).isFile()) {
      try {
        const parsed = parseYaml(readFileSync(file, "utf8"));
        const checked = validate("Factory", parsed);
        if (checked.ok && checked.value.spec.quick_commands) {
          return checked.value.spec.quick_commands.map((cmd) => ({
            id: cmd.id,
            label: cmd.label,
            ...(cmd.description ? { description: cmd.description } : {}),
            ...(cmd.workflow ? { workflow: cmd.workflow } : {}),
            ...(cmd.title_template ? { titleTemplate: cmd.title_template } : {}),
            prompt: cmd.prompt,
            ...(cmd.risk_tier ? { riskTier: cmd.risk_tier } : {}),
            ...(cmd.labels && cmd.labels.length > 0 ? { labels: [...cmd.labels] } : {}),
          }));
        }
      } catch {
        // Fall through to fallback.
      }
    }
  }
  return fallback ? [...fallback] : [];
}

function mayPruneResources(c: Context<ServerEnv>, replica: boolean): Response | undefined {
  if (replica) return denied(c, "read_only_replica");
  const who = c.get("caller");
  if (!who) return undefined;
  if (!who.view.can(who.actor, "team_policy.manage") && !who.view.can(who.actor, "nodes.manage")) {
    return denied(c, "role_required", "nodes.manage");
  }
  return undefined;
}

export function resourceRoutes(
  app: Hono<ServerEnv>,
  opts: ResourceRoutesOptions | undefined,
  helpers: {
    error: typeof errorFn;
    jsonBody: typeof jsonBodyFn;
    replica: boolean;
  },
) {
  if (!opts) return;
  const { error, jsonBody, replica } = helpers;
  const factoryDir = resolveFactoryDir(opts);
  const repoRoot = resolveRepoRoot(opts);
  const clock = opts.now ?? (() => Date.now());

  app.on(["GET", "HEAD"], API_ROUTES.resources, async (c) => {
    const activeRunPaths = opts.activePaths ? await opts.activePaths() : new Map<string, string>();
    const sharedCaches = loadSharedCaches(factoryDir);
    const nowMs = clock();
    if (!repoRoot || !existsSync(repoRoot)) {
      const empty: ResourcesResponse = {
        scannedAt: new Date(nowMs).toISOString(),
        repoRoot: repoRoot ?? "",
        totalWorktrees: 0,
        staleWorktrees: 0,
        totalBytes: 0,
        reclaimableBytes: 0,
        sharedCaches: [],
        worktrees: [],
      };
      return c.json(empty);
    }
    const scan = await scanWorktreesAndDisk({
      repoRoot,
      activeRunPaths,
      sharedCaches,
      ...(opts.staleAfterMs !== undefined ? { staleAfterMs: opts.staleAfterMs } : {}),
      now: nowMs,
    });
    return c.json(scan);
  });

  app.post(API_ROUTES.resourcesPrune, async (c) => {
    const refused = mayPruneResources(c, replica);
    if (refused) return refused;
    if (!repoRoot || !existsSync(repoRoot)) {
      return error(c, 404, "repository root is not configured for resource pruning");
    }
    const parsed = await jsonBody(c);
    if (!parsed.ok) return parsed.response;
    if (!isRecord(parsed.value)) return error(c, 400, "body must be a JSON object");
    const req = parsed.value as Partial<PruneResourcesRequest>;
    if (req.dryRun !== undefined && typeof req.dryRun !== "boolean") {
      return error(c, 400, "dryRun must be a boolean");
    }
    if (
      req.paths !== undefined &&
      (!Array.isArray(req.paths) || req.paths.some((p) => typeof p !== "string"))
    ) {
      return error(c, 400, "paths must be an array of strings");
    }
    const activeRunPaths = opts.activePaths ? await opts.activePaths() : new Map<string, string>();
    const result = await pruneStaleWorktrees({
      repoRoot,
      activeRunPaths,
      dryRun: req.dryRun ?? false,
      ...(opts.staleAfterMs !== undefined ? { staleAfterMs: opts.staleAfterMs } : {}),
      now: clock(),
      ...(req.paths ? { targetPaths: req.paths } : {}),
    });
    const body: PruneResourcesResponse = result;
    return c.json(body);
  });

  app.on(["GET", "HEAD"], API_ROUTES.quickCommands, (c) => {
    const body: QuickCommandsResponse = {
      commands: loadQuickCommands(factoryDir, opts.quickCommands),
    };
    return c.json(body);
  });
}
