import { setTimeout as delay } from "node:timers/promises";
import type { Sandbox } from "@agentrail/sandbox";
import {
  attemptPreview,
  type Instant,
  instant,
  leaseDeadline,
  type PreviewPublisher,
  type ReviewAssignment,
  type ReviewRunner,
  type WorkerClocks,
  type WorkerService,
} from "@agentrail/workflow";
import { runCommand } from "./commands.ts";

/** Only the fetcher sees the expiring proxy URL. The mount driver owns the detached checkout
 * outside the reviewed app and removes it and every scratch volume on destroy. */
export interface ReviewSandbox {
  fetchDetached(
    remote: string,
    sha: string,
    signal: AbortSignal,
  ): Promise<{ checkout: string; headSha: string }>;
  mount(
    input: {
      checkout: string;
      readOnly: true;
      scratch: readonly ["build", "cache", "tmp"];
      runner: ReviewRunner;
      reviewId: string;
    },
    signal: AbortSignal,
  ): Promise<void>;
  setup(commands: readonly string[], signal: AbortSignal): Promise<void>;
  start(command: string, signal: AbortSignal): Promise<void>;
  ready(port: number, path: string, signal: AbortSignal): Promise<void>;
  publish(port: number, signal: AbortSignal): Promise<void>;
  withdraw(): Promise<void>;
  destroy(): Promise<void>;
}
export async function runReviewPreview(
  a: ReviewAssignment,
  box: ReviewSandbox,
  signal: AbortSignal,
) {
  try {
    signal.throwIfAborted();
    const checkout = await box.fetchDetached(a.fetch.remoteUrl, a.target.headSha, signal);
    if (checkout.headSha !== a.target.headSha)
      throw Error("The detached checkout differs from the requested head.");
    await box.mount(
      {
        checkout: checkout.checkout,
        reviewId: a.reviewId,
        readOnly: true,
        scratch: ["build", "cache", "tmp"],
        runner: a.runner,
      },
      signal,
    );
    await box.setup(a.runner.setup ?? [], signal);
    await box.start(a.runner.preview.command, signal);
    await box.ready(a.runner.preview.port, a.runner.preview.ready_path ?? "/", signal);
    signal.throwIfAborted();
    await box.publish(a.runner.preview.port, signal);
    if (!signal.aborted)
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
  } finally {
    try {
      await box.withdraw();
    } finally {
      await box.destroy();
    }
  }
}

/** Fetch in a fresh private sandbox. Its "checkout" directory must be newly created for
 * this review, and only that directory is subsequently mounted into the app. */
export async function fetchDetachedReview(
  box: Sandbox,
  remote: string,
  sha: string,
  signal: AbortSignal,
) {
  if (
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha) ||
    !["https:", "http:"].includes(new URL(remote).protocol)
  )
    throw Error("Invalid review fetch target.");
  const env = {
    PATH: "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "http:https",
  };
  async function checked(argv: string[]) {
    const r = await runCommand(box, argv, { signal, env, timeoutMs: 60000, outputLimit: 256 });
    if (r.code !== 0) throw Error("Review fetch failed.");
    return r.stdout.trim();
  }
  await checked(["mkdir", "checkout"]);
  const git = ["git", "-C", "checkout", "-c", "core.hooksPath=/dev/null"];
  await checked([
    ...git,
    "init",
    "--template=",
    ...(sha.length === 64 ? ["--object-format=sha256"] : []),
  ]);
  await checked([...git, "fetch", "--no-tags", "--depth=1", "--", remote, sha]);
  await checked([...git, "checkout", "--detach", sha]);
  const headSha = await checked([...git, "rev-parse", "--verify", "HEAD"]);
  if (headSha !== sha) throw Error("Review head mismatch.");
  // FETCH_HEAD contains a credential-bearing fetch URL. Drop the entire private object store.
  await checked(["rm", "-rf", "--", "checkout/.git"]);
  return { checkout: "checkout", headSha };
}

/** Owns the review's local deadline independently of a blocked readiness probe or heartbeat.
 * Both send timestamps come from the claim transport, including time spent retrying that key. */
export async function runReviewLease(
  a: ReviewAssignment,
  box: Omit<ReviewSandbox, "publish" | "withdraw"> & { expose(port: number): Promise<URL> },
  options: {
    firstSend: Instant;
    answerSend: Instant;
    clocks: WorkerClocks;
    signal: AbortSignal;
    service: WorkerService;
    publish: PreviewPublisher;
    onError(error: unknown): void;
  },
) {
  const { lease } = a;
  const { service } = options;
  const worker = lease.fence.holder;
  const deadline = leaseDeadline(lease, options.firstSend, options.answerSend);
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, options.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let renewals = 0;
  const now = () => instant(options.clocks);
  const alive = () => !signal.aborted && !deadline.passed(now());
  const gate = attemptPreview({
    publish: options.publish,
    service,
    worker,
    lease,
    signal,
    alive,
    renewal: () => renewals,
    onError: options.onError,
  });
  function arm() {
    clearTimeout(timer);
    const left = deadline.left(now());
    if (left <= 0) stop.abort();
    else timer = setTimeout(arm, Math.min(left, 1000));
  }
  arm();
  const beat = async () => {
    while (!signal.aborted) {
      await delay(lease.heartbeatMs, undefined, { signal });
      const seq = deadline.sent(now());
      const result = await service.renew(worker, lease.fence);
      renewals++;
      if (!result.ok || !deadline.renewed(seq, now(), result.value.ttlMs)) break;
      arm();
      gate.renewed();
    }
  };
  void beat()
    .catch(() => {})
    .finally(() => stop.abort());
  try {
    await runReviewPreview(
      a,
      {
        fetchDetached: (...args) => box.fetchDetached(...args),
        mount: (...args) => box.mount(...args),
        setup: (...args) => box.setup(...args),
        start: (...args) => box.start(...args),
        ready: (...args) => box.ready(...args),
        destroy: () => box.destroy(),
        withdraw: () => gate.close(),
        publish: async (port) => {
          const result = await gate.preview(port, await box.expose(port));
          if (!result.ok) throw Error("Review ingress unavailable.");
        },
      },
      signal,
    );
  } catch (error) {
    if (alive()) await gate.previewFailed(a.runner.preview.port, "Review setup failed.");
    throw error;
  } finally {
    stop.abort();
    clearTimeout(timer);
    await service.release(worker, lease.fence, "shutdown");
  }
}
