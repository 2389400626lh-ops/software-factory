import type { Effector, EffectResult } from "@agentrail/workflow";
import { type Context, type EffectorsOptions, fail } from "./github.ts";
import { merge } from "./merge.ts";
import { comment, markReady, openPull, revert } from "./pulls.ts";

export type { EffectorsOptions } from "./github.ts";

type Handler = (context: Context) => Promise<EffectResult>;

export function createEffectors(options: EffectorsOptions): Effector[] {
  const pending = new Map<string, Promise<EffectResult>>();
  function register(name: string, requiresApproval: boolean, run: Handler): Effector {
    return {
      name,
      requiresApproval,
      async apply(request, signal) {
        try {
          if (request.effect !== name)
            return fail("invalid_effect", "The request names a different effector");
          if (!/^[^\s<>]+$/.test(request.idempotencyKey) || request.idempotencyKey.includes("--"))
            return fail("invalid_key", "The idempotency key cannot be used in a GitHub marker");
          const slug = request.change?.git.repo ?? request.workItem.repo;
          const [owner, repo] = slug?.split("/") ?? [];
          if (
            !slug ||
            !owner ||
            !repo ||
            !/^[\w.-]+\/[\w.-]+$/.test(slug) ||
            owner === "." ||
            owner === ".." ||
            repo === "." ||
            repo === ".." ||
            owner.toLowerCase() !== options.owner.toLowerCase()
          )
            return fail(
              "invalid_repo",
              "The effect requires a repository belonging to the configured owner",
            );

          const marker = `<!-- factory:effect ${request.idempotencyKey} -->`;
          const delivery =
            name === "github.comment" && request.params.mode === "update_in_place"
              ? `status:${request.runId}`
              : request.idempotencyKey;
          const key = JSON.stringify([name, slug.toLowerCase(), delivery]);
          // Serialize overlapping deliveries. Each delivery still reconciles through GitHub.
          const previous = pending.get(key);
          const execution = (async () => {
            await previous;
            if (signal.aborted) return fail("effect_aborted", "The effect was cancelled", true);
            return run({
              options,
              request,
              signal,
              owner,
              repo,
              slug,
              path: `repos/${slug}`,
              marker,
            });
          })().catch(() =>
            fail("effector_failed", "The effector could not complete the GitHub operation"),
          );
          pending.set(key, execution);
          try {
            return await execution;
          } finally {
            if (pending.get(key) === execution) pending.delete(key);
          }
        } catch {
          return fail("effector_failed", "The effector could not complete the GitHub operation");
        }
      },
    };
  }

  return [
    register("github.open_pull_request", false, openPull),
    register("github.comment", false, comment),
    register("github.mark_ready", false, markReady),
    register("github.merge_pull_request", true, merge),
    register("github.revert", false, revert),
  ];
}
