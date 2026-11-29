/** Synthetic GitHub delivery faults over the existing agent forge's REST and GraphQL shapes. */
import type { AgentForge } from "../agent-forge.ts";
import type { ForgeFetch } from "../serve-workers/support.ts";
import { BOT, DONE, SLUG } from "../serve-workers/support.ts";

export type ForgeEffect =
  | "open_pull_request"
  | "comment"
  | "check_run"
  | "mark_ready"
  | "merge_pull_request"
  | "revert"
  | "issue_status"
  | "issue_status_edit"
  | "review_response"
  | "intake_rejection";

function match(url: URL, method: string, body: string): ForgeEffect | undefined {
  if (method === "POST" && url.pathname.endsWith("/check-runs")) return "check_run";
  if (method === "POST" && url.pathname.endsWith("/pulls")) return "open_pull_request";
  if (method === "POST" && /\/issues\/\d+\/comments$/.test(url.pathname)) {
    if (body.includes(DONE)) return "comment";
    if (body.includes("<!-- factory:status") && body.includes("<!-- factory:revision 1 -->"))
      return "issue_status";
    if (body.includes(":review-response-")) return "review_response";
    if (body.includes("<!-- factory:effect intake:")) return "intake_rejection";
  }
  if (method === "PATCH" && body.includes("<!-- factory:revision 2 -->"))
    return "issue_status_edit";
  if (method === "POST" && url.pathname === "/graphql") {
    if (body.includes("mutation EffectMarkReady")) return "mark_ready";
    if (body.includes("mutation EffectRevert")) return "revert";
  }
  if (method === "PUT" && url.pathname.endsWith("/merge")) return "merge_pull_request";
}

export function forgeEffects() {
  type When = "before commit" | "after commit";
  const counts = new Map<ForgeEffect, number>();
  const gates = new Map<ForgeEffect, ReturnType<typeof gate>>();
  const closed = new Set<number>();
  const revertPulls: { number: number; body: string; url: string; headSha: string }[] = [];
  const mergedAt = new Date(0).toISOString();
  const createdAt = new Date(1000).toISOString();
  let refuseComments: number | undefined;
  let checksUnavailable = false;
  let refusedChecks = 0;
  function gate(when: When) {
    const entered = Promise.withResolvers<void>();
    const committed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<"answer" | "drop">();
    return { when, entered, committed, release };
  }

  return {
    count: (effect: ForgeEffect) => counts.get(effect) ?? 0,
    closePull(number: number) {
      closed.add(number);
    },
    revertPulls,
    hold(effect: ForgeEffect, when: When) {
      const next = gate(when);
      gates.set(effect, next);
      return {
        entered: next.entered.promise,
        committed: next.committed.promise,
        drop: () => next.release.resolve("drop"),
        async release() {
          next.release.resolve("answer");
          await next.committed.promise;
        },
      };
    },
    refuseCommentLookup(status?: number) {
      refuseComments = status;
    },
    refuseCheckCreation(value: boolean) {
      checksUnavailable = value;
    },
    refusedCheckCreations: () => refusedChecks,
    intercept(next: ForgeFetch, forge: AgentForge) {
      async function apply(url: URL, init: RequestInit, effect: ForgeEffect | undefined) {
        if (effect === "revert") {
          const input = JSON.parse(String(init.body)).variables.input;
          const original = forge.pulls.find((pull) => `PR_${pull.number}` === input.pullRequestId);
          if (!original?.merged || !original.mergeSha || input.draft !== true)
            return Response.json({ errors: [{ message: "Revert needs a merged source PR" }] });
          const number = 1000 + revertPulls.length;
          const url = `https://github.example/${SLUG}/pull/${number}`;
          revertPulls.push({ number, url, body: input.body, headSha: original.mergeSha });
          return Response.json({
            data: {
              revertPullRequest: {
                revertPullRequest: {
                  number,
                  url,
                  headRefOid: original.mergeSha,
                  isDraft: true,
                },
              },
            },
          });
        }
        const response = await next(url, init);
        if (!response.ok) return response;
        if (init.method === "GET" && url.pathname.endsWith("/pulls")) {
          const rows = (await response.json()) as { number: number; state: string }[];
          const originals = rows.map((row) => ({
            ...row,
            state: closed.has(row.number) ? "closed" : row.state,
            created_at: mergedAt,
          }));
          const reverts = url.searchParams.has("head")
            ? []
            : revertPulls.toReversed().map((pull) => ({
                number: pull.number,
                html_url: pull.url,
                body: pull.body,
                user: { login: BOT },
                head: { sha: pull.headSha },
                state: "open",
                created_at: createdAt,
              }));
          const pulls = [...reverts, ...originals];
          const state = url.searchParams.get("state") ?? "open";
          return Response.json(
            state === "all" ? pulls : pulls.filter((pull) => pull.state === state),
            {
              headers: response.headers,
            },
          );
        }
        if (url.pathname === "/graphql" && String(init.body).includes("query EffectPullRequest")) {
          const result = (await response.json()) as {
            data?: {
              repository?: {
                pullRequest?: {
                  number: number;
                  merged?: boolean;
                  mergedAt?: string | null;
                  state?: string;
                };
              };
            };
          };
          const pull = result.data?.repository?.pullRequest;
          if (pull) {
            pull.mergedAt = pull.merged ? mergedAt : null;
            if (closed.has(pull.number)) pull.state = "CLOSED";
          }
          return Response.json(result, { headers: response.headers });
        }
        return response;
      }
      return async (...[url, init]: Parameters<ForgeFetch>) => {
        const method = init.method ?? "GET";
        const body = typeof init.body === "string" ? init.body : "";
        if (checksUnavailable && method === "POST" && url.pathname.endsWith("/check-runs")) {
          refusedChecks++;
          return Response.json({ message: "Synthetic check-run outage" }, { status: 503 });
        }
        if (refuseComments && method === "GET" && /\/issues\/\d+\/comments$/.test(url.pathname))
          return Response.json({ message: "Synthetic lookup refusal" }, { status: refuseComments });
        const effect = match(url, method, body);
        const held = effect && gates.get(effect);
        if (effect && held) {
          gates.delete(effect);
          held.entered.resolve();
          if (held.when === "before commit" && (await held.release.promise) === "drop")
            return undefined;
        }
        const response = await apply(url, init, effect);
        if (effect && response.ok) counts.set(effect, (counts.get(effect) ?? 0) + 1);
        if (held) {
          held.committed.resolve();
          if ((await held.release.promise) === "drop") return undefined;
        }
        return response;
      };
    },
  };
}
