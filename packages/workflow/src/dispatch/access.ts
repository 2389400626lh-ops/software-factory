import { sha256Hex } from "../canonical.ts";
import type { Result } from "../contract.ts";
import { type AccessRecord, updateIn } from "../dispatch-records.ts";
import { errorText } from "../dispatch-request.ts";
import { remainingLoopBudget } from "../loop-reservation.ts";
import type { DispatchContext } from "./context.ts";
import type { Handover } from "./handover.ts";
import { confirmCapped } from "./lease.ts";
import type { Confirmed, WorkerGrant } from "./options.ts";
import { ok } from "./refusals.ts";
import { revokeLate } from "./revocations.ts";

/** `GitSessionRequest.id`'s grammar. */
const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * The id a lease's git session is opened with (P2-20 blocker 5): `gs:<leaseId>`, chosen here and
 * recorded before the open, so the node that may write the store can close a session whose open
 * answer it never saw (a timeout, a restart). A lease id too long for the id's grammar (a long
 * stage id and a large epoch) gives `gs:` and its SHA-256 instead.
 */
export const gitSessionIdOf = (leaseId: string): string => {
  const id = `gs:${leaseId}`;
  return SESSION_ID.test(id) ? id : `gs:${sha256Hex(leaseId)}`;
};

/**
 * Before an access operation of a handover (principle 5, P2-F27): writer authority and the
 * fence, checked in the transaction that records what the operation will open (`patch`: the
 * grant's id, ours and lease-scoped), so the node that may write the store can reconcile a
 * grant whose answer this node never saw. False: the handover ended (a lost authority ends it
 * so, and touches nothing).
 */
export async function before(
  context: DispatchContext,
  h: Handover,
  record: AccessRecord,
  patch?: (r: AccessRecord) => AccessRecord,
): Promise<boolean> {
  const checked = await h.step(() =>
    confirmCapped(
      context,
      record.fence,
      record.cap,
      patch
        ? async (tx) => {
            await updateIn(tx, record.leaseId, patch);
            return undefined;
          }
        : undefined,
    ),
  );
  if (!checked) return false;
  if (!checked.value.ok) {
    h.end(checked.value.error === "not-authority" ? "authority" : "stale");
    return false;
  }
  return true;
}

/**
 * Opens the lease's access under its handover (R1e), each grant only under writer authority and
 * the fence, checked just before it is asked for (`before`). The model token's id and the
 * data-plane grant's are ours, scoped to the lease, and recorded in that check, so one whose
 * answer was lost is revoked too; so is the git session's (`gs:<leaseId>`, P2-20 blocker 5),
 * unless the proxy picks its own (Phase 1's), which is recorded under writer authority when it
 * answers. On a failure the caller closes the lease, which revokes what the
 * record names. Each grant lapses at the lease's expiry as it stands when that grant is opened
 * (the session one TTL later). Undefined: the handover ended first, and a grant that arrives
 * after that is recorded and revoked when it does, by the node that may write the store then
 * (`revokeLate`).
 */
export async function openAccess(
  context: DispatchContext,
  record: AccessRecord,
  grant: WorkerGrant,
  h: Handover,
): Promise<Result<Confirmed> | undefined> {
  const { core, ttl, access } = context;
  const { request, leaseId, cap } = record;
  const opened: Confirmed = {};
  const failed = (step: string, error: { code: string; message: string }) => ({
    ok: false as const,
    error: { code: error.code, message: `${step}: ${error.message}` },
  });
  try {
    if (access.git && (access.git.enabledFor?.(grant) ?? true)) {
      const g = access.git;
      // Ours, scoped to the lease, and recorded before the open (P2-20 blocker 5): a session
      // whose open answer is lost is closed by it.
      const id = gitSessionIdOf(leaseId);
      if (
        !(await before(context, h, record, (r) => ({
          ...r,
          git: { sessionId: id, frozen: false },
        })))
      )
        return undefined;
      const step = await h.step(
        () =>
          g.proxy.open({
            id,
            runId: request.runId,
            stage: request.stage,
            repo: request.repo.slug,
            upstream: request.repo.cloneUrl,
            ...(request.loopBranch && { loopBranch: request.loopBranch }),
            pushRefs: request.pushRef ? [request.pushRef] : [],
            credential: (signal) => g.credential(request.repo.slug, signal),
            expiresAt: Math.min(h.expires + ttl, cap),
            maxExpiresAt: cap,
            reach: g.reach(request, grant),
          }),
        (r) =>
          r.ok
            ? revokeLate(context, leaseId, "git", (x) => ({
                ...x,
                git: { sessionId: r.value.id, frozen: false },
              }))
            : undefined,
      );
      if (!step) return undefined;
      if (!step.value.ok) return failed("open the git session", step.value.error);
      const session = step.value.value;
      opened.git = session;
      // A proxy that picks its own id (Phase 1's): the session it opened is that one.
      if (session.id !== id) {
        const noted = await core.leases.under((tx) =>
          updateIn(tx, leaseId, (r) => ({ ...r, git: { sessionId: session.id, frozen: false } })),
        );
        if (!noted.ok) {
          h.end("authority");
          return undefined;
        }
      }
    }
    if (request.stage.iteration !== undefined && access.model && !access.model.mintReserved)
      return failed("reserve model spend", {
        code: "budget_unavailable",
        message: "Loop model tokens require a reservation-aware proxy.",
      });
    if (access.model) {
      const m = access.model;
      const id = `mt:${leaseId}`;
      const view =
        request.stage.iteration === undefined
          ? undefined
          : await context.engine.view(request.runId);
      const config = view && context.engine.config(view.configDigest);
      const grant =
        view && config && remainingLoopBudget(view, config, context.clock())?.reservation;
      if (
        request.stage.iteration !== undefined &&
        (!grant ||
          view?.loop?.iteration !== request.stage.iteration ||
          grant.expiresAt <= context.clock())
      )
        return failed("reserve model spend", {
          code: "budget_exceeded",
          message: "Iteration reservation expired.",
        });
      const mint = (args: Parameters<typeof m.mint>[0]) =>
        grant && m.mintReserved ? m.mintReserved(args, grant) : m.mint(args);
      if (!(await before(context, h, record, (r) => ({ ...r, model: { id } })))) return undefined;
      const step = await h.step(
        () =>
          mint({
            id,
            runId: request.runId,
            leaseId,
            stage: request.stage,
            expiresAt: Math.min(h.expires, cap),
            cap,
          }),
        // Whatever it answered: a mint that answered failed may have minted.
        () => revokeLate(context, leaseId, "model"),
      );
      if (!step) return undefined;
      if (!step.value.ok) return failed("mint the model token", step.value.error);
      const { token, expiresAt } = step.value.value;
      opened.model = { id, token, expiresAt };
    }
    if (grant.relay && access.dataPlane) {
      const plane = access.dataPlane;
      const id = `dp:${leaseId}`;
      if (!(await before(context, h, record, (r) => ({ ...r, dataPlane: { grantId: id } }))))
        return undefined;
      const expiresAt = Math.min(h.expires, cap);
      const git = opened.git;
      const model = opened.model;
      const step = await h.step(
        () =>
          plane.installGrant({
            id,
            peerId: grant.key,
            expiresAt,
            // Without it factory-net fixes the grant's expiry, and no renewal could move it.
            maxExpiresAt: cap,
            ...(git ? { gitSessionId: git.id } : {}),
            ...(model ? { modelToken: model.token } : {}),
          }),
        // Whatever it answered: an install that answered failed may have landed.
        () => revokeLate(context, leaseId, "dataPlane"),
      );
      if (!step) return undefined;
      if (!step.value.ok) return failed("install the data-plane grant", step.value.error);
      opened.dataPlane = { grantId: id, expiresAt };
    }
  } catch (error) {
    return failed("open the lease's access", {
      code: "access_failed",
      message: errorText(error),
    });
  }
  return ok(opened);
}

/**
 * Moves each grant of a lease in handover that lags the lease as it stands (`h.expires`) to it
 * (the session one TTL later), within the cap (R1e), and the broker's deadline with them: every
 * move must be confirmed, or nothing is handed out, and what each grant was moved to is what
 * the assignment names. The broker says what it did (P2-F27): `renewed` with the deadline in
 * force, which counts in the time left; `no_token` when it holds none for the lease yet, which
 * the handover may pass; `ended` fails it. A grant whose adapter can't move it keeps the expiry
 * it was opened with. The lease's path reservation is checked with them (P2-F77, M2; P2-F81):
 * core holds the lease to the deadline its paths are confirmed for, so the lease never stands
 * past them, and a fresh claim's last renewal renewed them first: unless that heartbeat was
 * confirmed, nothing is handed out. The caller checked writer authority just before
 * (principle 5). Undefined: the handover ended.
 */
export async function follow(
  context: DispatchContext,
  h: Handover,
  record: AccessRecord,
  c: Confirmed,
): Promise<Result<Confirmed> | undefined> {
  const { ttl, access } = context;
  const until = Math.min(h.expires, record.cap);
  const session = Math.min(h.expires + ttl, record.cap);
  const next: Confirmed = { ...c };
  const moves: (() => Promise<string | undefined>)[] = [];
  const { git, model, dataPlane: plane, broker } = access;
  const s = c.git;
  const extend = git?.proxy.extend?.bind(git.proxy);
  if (s && s.expiresAt < session && extend)
    moves.push(async () => {
      const r = await extend(s.id, session);
      if (!r.ok) return `the git session: ${r.error.message}`;
      next.git = { ...s, expiresAt: r.value.expiresAt };
      return undefined;
    });
  const token = c.model;
  const renewToken = model?.renew?.bind(model);
  if (token && token.expiresAt < until && renewToken)
    moves.push(async () => {
      const r = await renewToken(token.id, until);
      if (!r.ok) return `the model token: ${r.error.message}`;
      next.model = { ...token, expiresAt: until };
      return undefined;
    });
  const dp = c.dataPlane;
  if (dp && dp.expiresAt < until && plane)
    moves.push(async () => {
      const r = await plane.renewGrant(dp.grantId, until);
      if (!r.ok) return `the data-plane grant: ${r.error.message}`;
      next.dataPlane = { ...dp, expiresAt: until };
      return undefined;
    });
  if (broker)
    moves.push(async () => {
      // The broker counts in epoch seconds: the deadline asked for is never past the lease's.
      const r = await broker.renewLease(record.runId, record.leaseId, Math.floor(until / 1000));
      if (r?.status === "no_token") {
        delete next.broker;
        return undefined;
      }
      if (r?.status === "renewed" && Number.isSafeInteger(r.expiresAt)) {
        next.broker = { expiresAt: r.expiresAt * 1000 };
        return undefined;
      }
      return r?.status === "ended"
        ? "the broker's lease has ended"
        : "the broker's lease deadline wasn't moved";
    });
  // Its path reservation (P2-F77, M2; P2-F81): the handover's last renewal renewed it before
  // the lease, and nothing is handed out on paths that heartbeat didn't confirm. A replayed
  // claim renews nothing: its lease stands where core's limit left it, within its paths.
  if (record.reservation) {
    if (h.pathsKept)
      next.paths = { expiresAt: Math.max(c.paths?.expiresAt ?? 0, h.pathsUntil ?? 0) };
    else moves.push(async () => "the path reservation wasn't renewed");
  }
  const results = await Promise.all(
    moves.map((move) =>
      h.step(async () => {
        try {
          return await move();
        } catch (error) {
          return errorText(error);
        }
      }),
    ),
  );
  if (results.some((r) => r === undefined)) return undefined;
  const failures = results.flatMap((r) => (r?.value === undefined ? [] : [r.value]));
  if (failures.length > 0)
    return {
      ok: false,
      error: { code: "access_failed", message: failures.join("; ") },
    };
  return ok(next);
}

/**
 * Moves every grant of a renewed lease later, within the cap, right after the renewal that
 * checked writer authority. Failures are reported only.
 */
export async function extendAccess(
  context: DispatchContext,
  record: AccessRecord,
  expiresAt: number,
) {
  const { ttl, access, onError } = context;
  const until = Math.min(expiresAt, record.cap);
  const steps: Promise<unknown>[] = [];
  if (record.git && access.git?.proxy.extend)
    steps.push(
      access.git.proxy.extend(record.git.sessionId, Math.min(expiresAt + ttl, record.cap)),
    );
  if (record.dataPlane && access.dataPlane)
    steps.push(access.dataPlane.renewGrant(record.dataPlane.grantId, until));
  if (record.model && access.model?.renew) steps.push(access.model.renew(record.model.id, until));
  const broker = access.broker;
  if (broker)
    steps.push(
      Promise.resolve()
        .then(() => broker.renewLease(record.runId, record.leaseId, Math.floor(until / 1000)))
        .then((r) =>
          r?.status === "ended"
            ? { ok: false, error: { code: "ended", message: "the broker's lease has ended" } }
            : undefined,
        ),
    );
  for (const r of await Promise.allSettled(steps)) {
    if (r.status === "rejected") onError(r.reason);
    else if (r.value && typeof r.value === "object" && "ok" in r.value && r.value.ok === false)
      onError(new Error(`${record.leaseId}: a grant wasn't extended: ${JSON.stringify(r.value)}`));
  }
}
