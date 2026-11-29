import { type Sandbox, SandboxError } from "@agentrail/sandbox";
import { within } from "./deadline.ts";
import { fail, ok, type Step } from "./errors.ts";
import type { Attempt } from "./executor-attempt.ts";
import { AttemptTimeout, CLEANUP_BOUND_MS, wallMs } from "./executor-lease.ts";

const IO_BOUND_MS = 120_000;
const CANCEL_PROVISION_GRACE_MS = 5_000;

export function setStep(this: Attempt, step: string): void {
  this.progress.step = step;
}

export function wait<T>(
  this: Attempt,
  code: string,
  operation: string,
  work: () => Promise<T>,
  ms = this.deps.timeouts?.ioMs ?? IO_BOUND_MS,
): Promise<T> {
  const step = this.progress.step;
  const expire = () => {
    const timeout = new AttemptTimeout(code, step === operation ? step : `${step} (${operation})`);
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

export function interrupt(this: Attempt): void {
  this.setupStop?.abort();
  if (this.session)
    void Promise.resolve()
      .then(() => this.session?.interrupt())
      .catch(() => {});
}

export function startWatching(this: Attempt): void {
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

export async function cleanup<T>(
  this: Attempt,
  operation: string,
  work: () => Promise<T>,
  code = "cleanup_timeout",
  ms = this.deps.timeouts?.cleanupMs ?? CLEANUP_BOUND_MS,
): Promise<Step<T>> {
  this.setStep(`cleanup (${operation})`);
  try {
    const result = await within(ms, work, () => new AttemptTimeout(code, `cleanup (${operation})`));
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

export async function dispose(this: Attempt): Promise<Step<void>> {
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
  const sandbox = box ? await this.cleanup("destroy sandbox", () => box.destroy()) : ok(undefined);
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

export function provision<T>(
  this: Attempt,
  create: () => Promise<T>,
  release: (value: T) => unknown,
): Promise<T> {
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
export function adopt<T>(this: Attempt, value: T, release: () => Promise<unknown>): T {
  if (this.halt.signal.aborted) {
    void Promise.resolve()
      .then(release)
      .catch(() => {});
    this.halt.signal.throwIfAborted();
  }
  return value;
}

/** Prevent a phase that completes after cancellation from making any new workspace calls. */
export function forWork(this: Attempt, box: Sandbox): Sandbox {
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
        this.wait("sandbox_timeout", "write sandbox archive", () => box.files.putTar(path, chunks)),
      getTar: (path) => box.files.getTar(path),
    },
  };
}
