import { readFileSync, renameSync, writeFileSync } from "node:fs";
import type { CatalogFact, CoreSource } from "@agentrail/server";
import { type VerifyPullRequest, verifyRunIdFor } from "@agentrail/verify";
import {
  type Connection,
  type Head,
  type Page,
  reader,
  repository,
  type Throttle,
} from "./github.ts";

export { type Connection, repository } from "./github.ts";

interface Tracked {
  head: Head;
  runId: string;
  verifiedSha?: string;
  artifact?: { sha: string; hash: string };
  done: boolean;
  open: boolean;
  failures: number;
  retryAt: number;
}
interface RepoCursor {
  pages: Record<string, Page>;
  pulls: Record<number, Tracked>;
  resolutions: Record<string, CatalogFact & { key: string }>;
}
interface Cursor {
  version: 1;
  host: string;
  repos: Record<string, RepoCursor>;
  throttle: Throttle;
}
export interface PollOptions extends Connection {
  repos: readonly string[];
  cursorPath: string;
  verify: VerifyPullRequest;
  source: Pick<CoreSource, "append" | "hasRun">;
  /**
   * Records a merge or close and ends the run (`@agentrail/verify`'s `resolveRun`). Without it,
   * the poller appends `change.resolved` alone and the run keeps its status.
   */
  resolveRun?: (runId: string, payload: Record<string, unknown>) => Promise<void>;
  concurrency?: number;
  now?: () => number;
  onError: (message: string) => void;
}

export function createPoller(options: PollOptions) {
  const repos = [...new Set(options.repos.map(repository))];
  const max = options.concurrency ?? 2;
  if (!Number.isSafeInteger(max) || max < 1) throw Error("Invalid verification concurrency");
  let state: Cursor = {
    version: 1,
    host: options.host,
    repos: {},
    throttle: { until: 0, failures: 0 },
  };
  try {
    state = JSON.parse(readFileSync(options.cursorPath, "utf8"));
    if (state.version !== 1 || state.host !== options.host)
      throw Error("Incompatible intake cursor");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  function save() {
    const path = options.cursorPath;
    writeFileSync(`${path}.tmp`, JSON.stringify(state), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }
  const now = options.now ?? Date.now;
  const controller = new AbortController();
  const signal = controller.signal;
  const github = reader(options, state.throttle, now, signal);
  const busy = new Map<string, Promise<unknown>>();
  let scanning: Promise<void> | undefined;
  function start(repo: string, pr: Tracked, rerun?: string[]) {
    const head = pr.head;
    const work = (async () => {
      try {
        const result = await options.verify(
          { repo, number: head.number, headSha: head.sha },
          { signal, ...(rerun ? { rerun } : {}) },
        );
        if (!result.ok) throw Error("Verification failed");
        if (result.value.status === "verified" || result.value.reason === "already_verified")
          pr.verifiedSha = head.sha;
        if (result.value.status === "verified")
          pr.artifact = { sha: result.value.headSha, hash: result.value.artifactHash };
        if (head === pr.head || pr.verifiedSha === pr.head.sha) {
          pr.done = true;
          pr.failures = 0;
        }
        if (rerun && result.value.status === "skipped")
          return { ok: false as const, error: result.value.reason };
        return { ok: true as const };
      } catch {
        if (head === pr.head && !signal.aborted) {
          pr.retryAt = now() + 1000 * 2 ** Math.min(pr.failures++, 10);
          options.onError(`Verification failed for ${repo}#${head.number}`);
        }
        return { ok: false as const, error: "Verification failed" };
      }
    })().finally(() => {
      busy.delete(pr.runId);
      try {
        save();
      } catch {
        options.onError("Could not save intake cursor");
      }
      pump();
    });
    busy.set(pr.runId, work);
    return work;
  }
  function pump() {
    if (scanning || signal.aborted || state.throttle.until > now()) return;
    for (const repo of repos) {
      for (const pr of Object.values(state.repos[repo]?.pulls ?? {})) {
        if (busy.size >= max) return;
        if (pr.open && !pr.done && !busy.has(pr.runId) && pr.retryAt <= now()) start(repo, pr);
      }
    }
  }
  async function observe(repo: string, cursor: RepoCursor, pages: Record<string, Page>) {
    const open = new Set<number>();
    for (const page of Object.values(pages)) {
      for (const head of page.heads) {
        open.add(head.number);
        const pr = cursor.pulls[head.number];
        if (!pr) {
          cursor.pulls[head.number] = {
            head,
            runId: await verifyRunIdFor(options.host, repo, head.number),
            done: false,
            open: true,
            failures: 0,
            retryAt: 0,
          };
        } else if (!pr.open || pr.head.fingerprint !== head.fingerprint) {
          pr.done = pr.open && pr.verifiedSha === head.sha;
          pr.head = head;
          pr.failures = 0;
          pr.retryAt = 0;
        }
      }
    }
    cursor.pages = pages;
    for (const pr of Object.values(cursor.pulls)) pr.open = open.has(pr.head.number);
  }

  async function resolveMissing(repo: string, cursor: RepoCursor, pr: Tracked) {
    if (pr.verifiedSha || (await options.source.hasRun(pr.runId))) {
      const resolved = await github.resolution(repo, pr.head.number);
      if (!resolved) return; // The PR reopened during pagination.
      const { closedAt, ...payload } = resolved;
      const key = `resolve:${pr.runId}:${closedAt}:${payload.resolution}:${payload.headSha}`;
      cursor.resolutions[key] = {
        type: "change.resolved",
        typeVersion: 1,
        stream: `run:${pr.runId}`,
        actor: { kind: "system", component: "intake" },
        key,
        payload: {
          ...payload,
          artifactHash:
            pr.artifact?.sha === payload.headSha ? pr.artifact.hash : payload.artifactHash,
          runId: pr.runId,
          observedVia: "poll",
        },
      };
    }
    delete cursor.pulls[pr.head.number];
  }

  async function scan() {
    for (const repo of repos) {
      if (signal.aborted || state.throttle.until > now()) break;
      state.repos[repo] ??= { pages: {}, pulls: {}, resolutions: {} };
      const cursor = state.repos[repo];
      try {
        // Reconcile only complete listings. A partial page walk cannot establish a closure.
        await observe(repo, cursor, await github.list(repo, cursor.pages));
      } catch {
        if (!signal.aborted) options.onError(`Could not list open PRs for ${repo}`);
        continue;
      }
      for (const pr of Object.values(cursor.pulls)) {
        if (signal.aborted || state.throttle.until > now()) break;
        if (pr.open || busy.has(pr.runId)) continue;
        try {
          await resolveMissing(repo, cursor, pr);
        } catch {
          options.onError(`Could not resolve ${repo}#${pr.head.number}; will retry`);
        }
      }
    }
    // Record the exact command before appending. A crash after append replays the same receipt
    // even if GitHub's base revision or other PR metadata changes before the next scan.
    save();
    let delivered = false;
    for (const repo of repos) {
      const pending = state.repos[repo]?.resolutions;
      if (!pending) continue;
      for (const fact of Object.values(pending)) {
        if (signal.aborted) break;
        try {
          const payload = fact.payload as Record<string, unknown> & { runId: string };
          if (options.resolveRun) await options.resolveRun(payload.runId, payload);
          else await options.source.append([fact]);
          delete pending[fact.key];
          delivered = true;
        } catch {
          options.onError(`Could not append resolution for ${fact.stream}; will retry`);
        }
      }
    }
    if (delivered) save();
  }
  function poll() {
    scanning ??= scan().finally(() => {
      scanning = undefined;
      pump();
    });
    return scanning;
  }
  async function idle() {
    while (busy.size) await Promise.all(busy.values());
  }
  return {
    poll,
    idle,
    async close() {
      controller.abort();
      await scanning?.catch(() => options.onError("Could not save intake cursor"));
      await idle();
    },
    async rerun(id: string, gates: string[]) {
      for (const repo of repos) {
        const pr = Object.values(state.repos[repo]?.pulls ?? {}).find(
          (p) => p.runId === id && p.open,
        );
        if (!pr) continue;
        if (signal.aborted || busy.size >= max || busy.has(id) || state.throttle.until > now())
          return { ok: false as const, error: "Verifier is busy; retry later" };
        return start(repo, pr, gates);
      }
      return { ok: false as const, error: "No open pull request for this run" };
    },
  };
}
