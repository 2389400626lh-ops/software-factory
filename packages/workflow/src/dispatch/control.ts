import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type {
  Actor,
  ArtifactManifest,
  DirectoryAuthentication,
  Principal,
  StageInstance,
} from "@agentrail/contracts";
import type { Fence, Json } from "@agentrail/core";
import { canonical, digestOf, hashBytes } from "../canonical.ts";
import type {
  BlobStore,
  ControlCommand,
  ControlPoll,
  ControlRef,
  ControlReply,
  ControlView,
  EndControl,
  Result,
  Take,
  WorkerRefusal,
} from "../contract.ts";
import type { ControlHold, ControlOperation } from "../decide/control.ts";
import { SYSTEM } from "../domain.ts";
import { runStream, userActor } from "../engine.ts";
import type { DispatchContext } from "./context.ts";
import { current, live, own } from "./lease.ts";
import { grantNow } from "./matching.ts";
import { ok, refuse, writer } from "./refusals.ts";
import { workerSecretGuard } from "./worker-data.ts";

export type ControlCaller = { actor: Principal; proof: DirectoryAuthentication };
type BlobRef = { sha256: string; sizeBytes: number; mediaType: string };
export type AuditArtifact = {
  artifactId: string;
  runId: string;
  stage: StageInstance;
  slot: "control_transcript";
  kind: "control/transcript";
  sensitivity: "restricted";
  blob: BlobRef;
  manifestBlob: BlobRef;
};
/** Both operations are idempotent and fenced by the provider. Suspension drains active streams;
 * restoration rejects stale holds. The provider's git grant stays under the attempt lease. */
export type ControlLane = "model" | "mcp_gateway" | "factory_mcp";
export interface ControlRuntime {
  supports(leaseId: string): boolean;
  suspend(
    fence: Fence,
    ref: ControlRef,
    lanes: readonly ["model", "mcp_gateway", "factory_mcp"],
  ): Promise<void>;
  restore(fence: Fence, ref: ControlRef): Promise<void>;
  terminate(fence: Fence): Promise<void>;
  audit: {
    stage(
      runId: string,
      stage: StageInstance,
      bytes: string,
      createdAt: string,
    ): Promise<AuditArtifact>;
    read(digest: string): Promise<string>;
  };
}
function view(h: ControlHold): ControlView | undefined {
  if (h.state === "closed") return;
  const { controlId, leaseId, holder, state, expiresAt, maxExpiresAt } = h;
  return { controlId, leaseId, holder, state, expiresAt, maxExpiresAt };
}
export function controlService(ctx: DispatchContext) {
  let runtime: ControlRuntime | undefined;
  const { engine, clock } = ctx;
  const streams = new Map<string, Set<() => Promise<void>>>();
  /** Call from each authenticated lane before forwarding. Drain closes a stream and waits
   * for the upstream to stop writing. The run projection also denies entry after restart. */
  async function enterCredentialLane(
    leaseId: string,
    lane: ControlLane,
    drain: () => Promise<void>,
  ) {
    const key = JSON.stringify([leaseId, lane]);
    const readers = streams.get(key) ?? new Set();
    streams.set(key, readers);
    let revoked = false;
    const stop = async () => {
      revoked = true;
      await drain();
    };
    readers.add(stop);
    const leave = () => {
      readers.delete(stop);
      if (!readers.size && streams.get(key) === readers) streams.delete(key);
    };
    try {
      const rec = await ctx.records.get(leaseId);
      const h = rec && (await engine.view(rec.runId))?.control;
      if (
        !rec ||
        rec.closed ||
        !(await live(ctx, rec.fence)).live ||
        revoked ||
        (h?.leaseId === leaseId &&
          (h.state !== "closed" ||
            !h.restored ||
            h.disposition !== "resume" ||
            h.reason === "failed" ||
            h.reason === "lease_lost"))
      ) {
        leave();
        return;
      }
      return leave;
    } catch (e) {
      leave();
      throw e;
    }
  }
  const unsupported = () => refuse("not_allowed", "This attempt has no isolated control provider.");
  const conflict = () =>
    refuse("stale_fence", "The control session no longer accepts that operation.");
  async function record(
    runId: string,
    actor: Actor,
    ref: ControlRef,
    key: string,
    operation: ControlOperation,
    artifact?: AuditArtifact,
  ) {
    const r = await engine.handle({
      stream: runStream(runId),
      actor,
      key: `ctrl:${digestOf([runId, actor, key])}`,
      body: {
        type: "control",
        ref,
        operation,
        ...(artifact ? { artifact } : {}),
      } as unknown as Json,
    });
    if (!r.ok || !r.ids.length) return conflict();
    return ok(r.ids);
  }
  async function holder(runId: string, c: ControlCaller, controlId: string) {
    const { run, directory } = await engine.runAndDirectory(runId);
    const h = run?.control;
    if (
      !h ||
      h.controlId !== controlId ||
      h.holder.id !== c.actor.id ||
      c.actor.kind !== "user" ||
      directory?.mode !== "team"
    )
      return;
    if (
      !directory.canActAs?.(c.proof, c.actor, "runs.act_any") &&
      !directory.canActAs?.(c.proof, c.actor, "runs.act_own", { requester: run.workItem.requester })
    )
      return;
    return h;
  }
  async function sandbox(runId: string, c: ControlCaller) {
    if (!runtime) return;
    const { run, directory } = await engine.runAndDirectory(runId);
    if (!run || directory?.mode !== "team" || !directory.canActAs?.(c.proof, c.actor, "read"))
      return;
    const cur = run.current;
    if (cur.kind !== "agent" || !cur.lease) return;
    const id = cur.lease.leaseId;
    const rec = await ctx.records.get(id);
    if (
      !rec ||
      rec.runId !== runId ||
      rec.closed ||
      rec.handingBack ||
      !runtime.supports(id) ||
      !ctx.welcomed.get(rec.worker)?.hello.commandControl ||
      rec.request.pool.spec.providers.every((p) => p.isolation === "direct") ||
      !(await live(ctx, rec.fence)).live
    )
      return;
    const control = run.control?.leaseId === id && view(run.control);
    return { leaseId: id, commandControl: true as const, ...(control && { control }) };
  }
  async function take(runId: string, c: ControlCaller, b: Take) {
    const rec = await ctx.records.get(b.leaseId);
    if (
      !runtime ||
      !rec ||
      !runtime.supports(b.leaseId) ||
      rec.request.pool.spec.providers.every((p) => p.isolation === "direct") ||
      !ctx.welcomed.get(rec.worker)?.hello.commandControl
    )
      return unsupported();
    const access = await engine.runAndDirectory(runId);
    if (
      !access.run ||
      access.directory?.mode !== "team" ||
      (!access.directory.canActAs?.(c.proof, c.actor, "runs.act_any") &&
        !access.directory.canActAs?.(c.proof, c.actor, "runs.act_own", {
          requester: access.run.workItem.requester,
        }))
    )
      return refuse("not_allowed", "Run steering authority is required.");
    if (rec.runId !== runId || rec.closed || rec.handingBack || ctx.reporting.has(b.leaseId))
      return conflict();
    const ref = {
      leaseId: b.leaseId,
      controlId: `c_${digestOf([runId, c.actor.id, b.key]).slice(7, 39)}`,
    };
    const taking = record(runId, userActor(c.actor), ref, `take:${b.key}`, {
      op: "take",
      proof: c.proof,
      holder: c.actor,
      cap: rec.cap,
    });
    ctx.reporting.set(rec.leaseId, taking);
    const r = await taking.finally(() => {
      if (ctx.reporting.get(rec.leaseId) === taking) ctx.reporting.delete(rec.leaseId);
    });
    if (!r.ok) return r;
    const h = await holder(runId, c, ref.controlId);
    const v = h && view(h);
    return v ? ok(v) : conflict();
  }
  async function heartbeat(runId: string, c: ControlCaller, b: ControlRef) {
    const r = await record(
      runId,
      userActor(c.actor),
      { leaseId: b.leaseId, controlId: b.controlId },
      randomUUID(),
      { op: "heartbeat", proof: c.proof },
    );
    if (!r.ok) return r;
    const h = await holder(runId, c, b.controlId);
    const v = h && view(h);
    return v ? ok(v) : conflict();
  }
  async function command(runId: string, c: ControlCaller, b: ControlCommand) {
    const h = await holder(runId, c, b.controlId);
    if (!runtime || !h || h.leaseId !== b.leaseId || h.state !== "held" || clock() >= h.expiresAt)
      return conflict();
    if (
      !b.command.trim() ||
      Buffer.byteLength(b.command) > 4096 ||
      b.command.includes("\0") ||
      b.command.includes("\x1b") ||
      workerSecretGuard(ctx, b.command).redact(b.command) !== b.command
    )
      return refuse("invalid_report", "Command refused.");
    const bytes = canonical({
      controlId: b.controlId,
      leaseId: b.leaseId,
      holder: c.actor,
      command: b.command,
      key: b.key,
    });
    const artifact = await runtime.audit
      .stage(runId, h.stage, bytes, h.createdAt)
      .catch(() => undefined);
    if (artifact?.blob.sha256 !== hashBytes(bytes)) {
      const rec = await ctx.records.get(h.leaseId);
      return rec
        ? auditFailure(runId, { leaseId: h.leaseId, controlId: h.controlId }, rec.fence)
        : conflict();
    }
    const r = await record(
      runId,
      userActor(c.actor),
      { leaseId: b.leaseId, controlId: b.controlId },
      `command:${b.key}`,
      { op: "command", proof: c.proof, digest: artifact.blob.sha256 },
      artifact,
    );
    if (!r.ok) return r;
    const [id] = r.value;
    const e = id && (await ctx.store.transaction((tx) => tx.event(id)));
    return e?.type === "session.command_admitted"
      ? ok({ seq: (e.payload as { seq: number }).seq })
      : conflict();
  }
  async function release(runId: string, c: ControlCaller, b: EndControl) {
    const r = await record(
      runId,
      userActor(c.actor),
      { leaseId: b.leaseId, controlId: b.controlId },
      `end:${b.key}`,
      { op: "close", reason: b.disposition, proof: c.proof },
    );
    return r.ok ? ok({ accepted: true as const }) : r;
  }
  async function auditFailure(runId: string, ref: ControlRef, fence: Fence) {
    await record(runId, SYSTEM.scheduler, ref, `audit-failed:${ref.controlId}`, {
      op: "close",
      reason: "failed",
    });
    await runtime?.terminate(fence);
    return refuse("unavailable", "Control audit recording failed.");
  }
  async function workerState(worker: string, fence: Fence) {
    const owned = await own(ctx, worker, fence);
    if (
      !owned.ok ||
      !owned.value ||
      owned.value.closed ||
      owned.value.handingBack ||
      !(await live(ctx, fence)).live
    )
      return;
    const rec = owned.value;
    const { run, directory } = await engine.runAndDirectory(rec.runId);
    if (!current(run, rec) || directory?.mode !== "team") return;
    const h = run?.control;
    return { rec, h: h?.leaseId === rec.leaseId ? h : undefined };
  }
  async function poll(
    worker: string,
    fence: Fence,
    after: number,
    waitMs: number,
    signal: AbortSignal,
  ): Promise<Result<ControlPoll, WorkerRefusal>> {
    if (!runtime) return unsupported();
    const end = ctx.mono() + Math.min(30_000, waitMs);
    do {
      const st = await workerState(worker, fence);
      if (!st) return conflict();
      const h = st.h;
      if (h) {
        const { runId } = st.rec;
        const ref = { controlId: h.controlId, leaseId: h.leaseId };
        const allowed = await holder(runId, { actor: h.holder, proof: h.proof }, h.controlId);
        if (h.state !== "closing" && h.state !== "closed" && (clock() >= h.expiresAt || !allowed)) {
          const reason = allowed ? "expired" : "revoked";
          const closed = await record(
            runId,
            SYSTEM.scheduler,
            ref,
            `expire:${h.controlId}:${h.expiresAt}`,
            {
              op: "close",
              reason,
            },
          );
          if (!closed.ok) return closed;
          continue;
        }
        if (after > h.cursor) return conflict();
        // The first poll past the release directive acknowledges that its fresh turn resumed.
        if (
          h.state === "closed" &&
          after === h.cursor &&
          h.disposition === "resume" &&
          !h.resumed &&
          h.reason !== "failed" &&
          h.reason !== "lease_lost"
        ) {
          const ack = await record(runId, SYSTEM.scheduler, ref, `resumed:${h.controlId}`, {
            op: "resumed",
          });
          if (!ack.ok) return ack;
        }
        if (after < h.cursor) {
          const grant = await grantNow(ctx, worker);
          if (!grant.ok) return grant;
          const currentHold = (await workerState(worker, fence))?.h;
          if (
            currentHold?.controlId !== h.controlId ||
            currentHold.cursor !== h.cursor ||
            currentHold.state !== h.state
          )
            continue;
          const base = { cursor: h.cursor, expiresAt: h.expiresAt, maxExpiresAt: h.maxExpiresAt };
          if (h.state === "pausing") return ok({ ...base, directive: { ...ref, op: "pause" } });
          if (h.state === "closing") return ok({ ...base, directive: { ...ref, op: "quiesce" } });
          if (h.state === "closed") {
            if (h.reason === "failed" || h.reason === "lease_lost") return conflict();
            if (h.disposition === "resume" && !h.restored) {
              try {
                await runtime.restore(fence, ref);
              } catch {
                await runtime.terminate(fence);
                return conflict();
              }
              const restored = await record(
                runId,
                SYSTEM.scheduler,
                ref,
                `restore:${h.controlId}`,
                { op: "restored" },
              );
              if (!restored.ok) return restored;
            }
            return ok({ ...base, directive: { ...ref, op: h.disposition ?? "resume" } });
          }
          if (h.pending) {
            if (h.pending.dispatched) {
              await record(runId, SYSTEM.scheduler, ref, `ambiguous:${h.controlId}:${h.seq}`, {
                op: "close",
                reason: "failed",
              });
              continue;
            }
            const bytes = await runtime.audit.read(h.pending.digest).catch(() => undefined);
            if (bytes === undefined || hashBytes(bytes) !== h.pending.digest)
              return auditFailure(runId, ref, fence);
            const cmd = JSON.parse(bytes) as { command: string };
            const sent = await record(runId, SYSTEM.scheduler, ref, randomUUID(), {
              op: "dispatch",
              seq: h.seq,
            });
            if (!sent.ok) return sent;
            return ok({
              ...base,
              directive: { ...ref, op: "exec", seq: h.seq, command: cmd.command },
            });
          }
        }
      }
      if (ctx.mono() >= end || signal.aborted)
        return ok({
          cursor: h?.cursor ?? after,
          directive: null,
          ...(h ? { expiresAt: h.expiresAt, maxExpiresAt: h.maxExpiresAt } : {}),
        });
      await delay(Math.min(200, end - ctx.mono()), undefined, { signal });
    } while (!signal.aborted);
    return conflict();
  }
  async function reply(worker: string, fence: Fence, b: ControlReply) {
    const st = await workerState(worker, fence);
    const h = st?.h;
    if (!runtime || !st || !h || h.controlId !== b.controlId || h.leaseId !== b.leaseId)
      return conflict();
    const ref = { leaseId: b.leaseId, controlId: b.controlId },
      runId = st.rec.runId;
    let op: ControlOperation;
    let actor: Actor = SYSTEM.scheduler;
    let artifact: AuditArtifact | undefined;
    switch (b.op) {
      case "paused":
        if (h.state === "held") return ok({ accepted: true as const });
        if (h.state !== "pausing") return conflict();
        try {
          const lanes = ["model", "mcp_gateway", "factory_mcp"] as const;
          await Promise.all([
            runtime.suspend(fence, ref, lanes),
            ...lanes.flatMap((lane) =>
              Array.from(streams.get(JSON.stringify([ref.leaseId, lane])) ?? [], (stop) => stop()),
            ),
          ]);
        } catch {
          await record(runId, SYSTEM.scheduler, ref, `suspend-failed:${h.controlId}`, {
            op: "close",
            reason: "failed",
          });
          await runtime.terminate(fence);
          return refuse("unavailable", "Credential suspension failed.");
        }
        op = { op: "paused", proof: h.proof };
        actor = userActor(h.holder);
        break;
      case "quiesced":
        op = { op: "quiesced" };
        actor = h.reason === "submit" || h.reason === "resume" ? userActor(h.holder) : actor;
        break;
      case "failed":
        op = { op: "close", reason: "failed" };
        break;
      default: {
        if (
          b.op === "output" &&
          (Buffer.byteLength(b.text) > 16384 ||
            workerSecretGuard(ctx, b.text).redact(b.text) !== b.text)
        )
          return conflict();
        const bytes = canonical(b);
        artifact = await runtime.audit
          .stage(runId, h.stage, bytes, h.createdAt)
          .catch(() => undefined);
        const digest = hashBytes(bytes);
        if (artifact?.blob.sha256 !== digest) return auditFailure(runId, ref, fence);
        op =
          b.op === "output"
            ? { op: b.op, seq: b.seq, chunk: b.chunk, size: Buffer.byteLength(b.text), digest }
            : { op: b.op, seq: b.seq, exitCode: b.exitCode, digest };
        break;
      }
    }
    const key = [h.controlId, b.op, "seq" in b ? b.seq : 0, "chunk" in b ? b.chunk : 0].join(":");
    const r = await record(runId, actor, ref, key, op, artifact);
    if (b.op === "failed" || (b.op === "quiesced" && h.reason === "failed" && r.ok))
      await runtime.terminate(fence);
    return r.ok ? ok({ accepted: true as const }) : r;
  }
  async function output(runId: string, c: ControlCaller, id: string, after: number) {
    const h = await holder(runId, c, id);
    if (!runtime || !h || h.state === "closed" || clock() >= h.expiresAt) return conflict();
    const rec = await ctx.records.get(h.leaseId);
    if (!rec || !current(await engine.view(runId), rec) || !(await live(ctx, rec.fence)).live)
      return conflict();
    const items = [];
    for (const [i, digest] of (h.acknowledged ?? []).slice(after, after + 16).entries()) {
      const data = await runtime.audit.read(digest);
      if (hashBytes(data) !== digest) return conflict();
      items.push({ id: after + i + 1, data: JSON.parse(data) as ControlReply });
    }
    const latest = await holder(runId, c, id);
    if (
      !latest ||
      latest.state === "closed" ||
      latest.expiresAt <= clock() ||
      !(await live(ctx, rec.fence)).live
    )
      return conflict();
    return ok(items);
  }
  async function sweep() {
    if (await writer(ctx, "Not coordinator.")) return;
    const lost = (await ctx.core.projections("")).controlLosses as unknown as (ControlRef & {
      runId: string;
    })[];
    for (const { runId, controlId, leaseId } of lost)
      await record(runId, SYSTEM.scheduler, { controlId, leaseId }, `lost:${controlId}`, {
        op: "lost",
      });
    if (!runtime) return;
    for (const id of await engine.active()) {
      const h = (await engine.view(id))?.control;
      if (!h || h.state === "closed" || h.state === "closing") continue;
      const expired = clock() >= h.expiresAt;
      if (expired || !(await holder(id, { actor: h.holder, proof: h.proof }, h.controlId)))
        await record(
          id,
          SYSTEM.scheduler,
          { controlId: h.controlId, leaseId: h.leaseId },
          `sweep:${h.controlId}:${h.expiresAt}`,
          { op: "close", reason: expired ? "expired" : "revoked" },
        );
    }
  }
  return {
    sandbox,
    enterCredentialLane,
    sweep,
    take,
    heartbeat,
    command,
    release,
    poll,
    reply,
    output,
    configure(port: ControlRuntime) {
      runtime = port;
    },
  };
}

/** The caller supplies the coordinator's restricted artifact store. A transcript segment
 * uses its hold's creation time so a retried receipt has identical manifest bytes. */
export function restrictedControlAudit(store: BlobStore): ControlRuntime["audit"] {
  const mediaType = "application/json";
  async function put(bytes: string) {
    const sha256 = await store.put(bytes, mediaType);
    const saved = await store.get(sha256);
    if (!saved || sha256 !== hashBytes(bytes) || hashBytes(saved.content) !== sha256)
      throw Error("Control audit storage failed verification.");
    return { sha256, sizeBytes: Buffer.byteLength(bytes), mediaType };
  }
  return {
    async stage(runId, stage, bytes, createdAt) {
      const blob = await put(bytes);
      const manifest: ArtifactManifest = {
        name: "control_transcript",
        type: "control/transcript",
        schemaVersion: 1,
        hash: blob.sha256,
        producedBy: { runId, stage },
        derivedFrom: [],
        sizeBytes: blob.sizeBytes,
        sensitivity: "restricted",
        mediaType,
        createdAt,
      };
      const manifestBlob = await put(canonical(manifest));
      return {
        artifactId: `ctrl_${manifestBlob.sha256.slice(7)}`,
        runId,
        stage,
        kind: "control/transcript",
        slot: "control_transcript",
        sensitivity: "restricted",
        blob,
        manifestBlob,
      };
    },
    async read(digest) {
      const blob = await store.get(digest);
      if (!blob || hashBytes(blob.content) !== digest)
        throw Error("Restricted transcript unavailable.");
      return new TextDecoder("utf-8", { fatal: true }).decode(blob.content);
    },
  };
}
