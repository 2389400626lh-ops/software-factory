import type { BlackboardPage } from "@agentrail/sync";
import {
  type Dispatcher,
  type GuidanceDelivery,
  gitChangeHash,
  hashBytes,
  type ProducedArtifact,
  type RunView,
  type WorkClaim,
  type WorkerGrant,
  type WorkerHello,
  type WorkerRefusal,
  type WorkerService,
  type WorkflowEngine,
} from "@agentrail/workflow";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { z } from "zod";
import type { Session, SessionPeer } from "./sessions.ts";

/**
 * `Dispatcher.claimRun`: candidates cut to the run before admission, retries bound to the same
 * worker and run. Unknown or unready run: ok(null). Injectable for tests and wrappers.
 */
export type ClaimRun = (
  runId: string,
  worker: string,
  claim: WorkClaim,
  signal: AbortSignal,
) => ReturnType<WorkerService["claim"]>;

const validator = new AjvJsonSchemaValidator();
const name = z.string().min(1).max(128);
export const output = z.union([
  z.strictObject({
    name,
    content: z.string().max(524288),
    mediaType: z.enum(["text/plain", "text/markdown", "application/json"]),
  }),
  z.strictObject({ name, headSha: z.string().regex(/^[a-f0-9]{40}$/) }),
]);

const SESSION_HELLO: WorkerHello = {
  protocol: 1,
  version: "factory-mcp",
  pools: ["*"],
  providers: ["docker", "ssh"],
  harnesses: ["*"],
  capacity: { agents: 1 },
};

const SESSION_GRANT = {
  pools: "*",
  tags: [],
  trusted: false,
  relay: false,
  person: true,
} satisfies Omit<WorkerGrant, "key">;

export function sessionMismatch(d: Dispatcher, view: RunView) {
  return d.ineligibleFor(view, SESSION_GRANT, SESSION_HELLO);
}

export type SessionRelay = {
  ready: (peer: SessionPeer) => Promise<boolean>;
  confirms: (grantId: string, peer: SessionPeer) => Promise<boolean>;
};
export function sessionWork(
  d: Dispatcher,
  claimRun: ClaimRun,
  s: Session,
  engine: WorkflowEngine,
  bearer: string,
  active: () => Promise<boolean>,
  relay?: SessionRelay,
) {
  async function owned(id: string) {
    const rec = await d.lease(id);
    return rec?.worker === s.worker && rec.runId === s.runId && !rec.trusted ? rec : undefined;
  }
  const lost = { ok: false, error: "unknown_claim" } as const;
  /** The refusal, and the coordinator's own words for it (never the agent's). */
  const refused = (e: WorkerRefusal) => ({ ok: false, error: e.code, message: e.message }) as const;
  return {
    async claim(key: string, signal: AbortSignal) {
      const peer = s.peer;
      if (peer && (!relay || !(await relay.ready(peer))))
        return { ok: false, error: "relay_unavailable" };
      const grant = { ...SESSION_GRANT, key: peer?.key ?? s.worker, relay: !!peer };
      d.admit(s.worker, grant, {
        proof: s.expiresAt,
        ask: async (expiry) =>
          engine.clock() < expiry && (!peer || ((await active()) && (await relay?.ready(peer))))
            ? grant
            : undefined,
      });
      const welcome = await d.hello(s.worker, SESSION_HELLO);
      if (!welcome.ok) return refused(welcome.error);
      const r = await claimRun(s.runId, s.worker, { claimId: key, free: 1, waitMs: 0 }, signal);
      if (!r.ok) return refused(r.error);
      if (!r.value) {
        const view = s.holdsRun && (await engine.view(s.runId));
        const message = view && (await sessionMismatch(d, view));
        if (message) return { ok: false, error: "ineligible", message };
        return { ok: true, claim: null };
      }
      const { lease, request, access } = r.value;
      if (
        request.runId !== s.runId ||
        lease.fence.holder !== s.worker ||
        engine.clock() >= s.expiresAt
      )
        return lost;
      if (
        peer &&
        (!(await active()) ||
          !(await relay?.ready(peer)) ||
          (access.git && !(await relay?.confirms(`dp:${lease.leaseId}`, peer))))
      ) {
        await d.release(s.worker, lease.fence, "shutdown");
        return { ok: false, error: "relay_unavailable" };
      }
      return {
        ok: true,
        claim: {
          leaseId: lease.leaseId,
          expiresAt: lease.expiresAt,
          heartbeatMs: lease.heartbeatMs,
          stage: request.stage,
          outputs: request.outputs,
          pushRef: request.pushRef,
          // Only the checkout's lease-scoped capability belongs in the reply. Assignment
          // access can also contain a model-proxy token.
          ...(access.git ? { remoteUrl: access.git.remoteUrl } : {}),
          inputs: request.inputs,
        },
      };
    },
    /** The run's blackboard, under this session's own lease of a fanout branch that shares one. */
    async board(id: string, page: BlackboardPage) {
      const rec = await owned(id);
      if (!rec) return lost;
      const r = await d.blackboard.read(s.worker, rec.fence, page);
      return r.ok ? { ok: true, ...r.value } : refused(r.error);
    },
    /**
     * A note on the board under this session's lease, over the revision it read. The dispatcher
     * keys it by the lease and what it says, so a retry lands once and gets the first answer.
     */
    async note(id: string, text: string, previousDigest?: string) {
      const rec = await owned(id);
      if (!rec) return lost;
      const r = await d.blackboard.append(
        s.worker,
        rec.fence,
        {
          text,
          ...(previousDigest === undefined ? {} : { previousDigest }),
        },
        bearer,
      );
      return r.ok ? { ok: true, ...r.value } : refused(r.error);
    },
    async heartbeat(id: string, delivered?: GuidanceDelivery[]) {
      const rec = await owned(id);
      if (!rec) return lost;
      if (delivered?.length) {
        if (!d.guidanceDelivered) return { ok: false, error: "unsupported" };
        const ack = await d.guidanceDelivered(s.worker, rec.fence, delivered);
        if (!ack.ok) return refused(ack.error);
      }
      const r = await d.renew(s.worker, rec.fence);
      if (!r.ok) return { ok: false, error: r.error.code };
      const { expiresAt, guidance } = r.value;
      return { ok: true, expiresAt, ...(guidance?.length && { guidance }) };
    },
    async submit(id: string, outputs: z.infer<typeof output>[], summary?: string) {
      const rec = await owned(id);
      if (!rec) return lost;
      const { request, fence } = rec;
      const view = await engine.view(s.runId);
      if (!view || !(await engine.loadConfig(view.configDigest)))
        return { ok: false, error: "no_configuration" };
      const declarations = engine.config(view.configDigest)?.definition.spec.artifacts;
      const artifacts: ProducedArtifact[] = [];
      const uploads: { hash: string; bytes: Uint8Array; mediaType: string }[] = [];
      if (
        new Set(outputs.map((o) => o.name)).size !== outputs.length ||
        outputs.length !== request.outputs.length
      )
        return { ok: false, error: "invalid_outputs" };
      for (const item of outputs) {
        const type = request.outputs.find((o) => o.name === item.name)?.type;
        const gitOutput = "headSha" in item;
        if (!type || (type === "git/change") !== gitOutput)
          return { ok: false, error: "invalid_outputs" };
        if (gitOutput) {
          if (!request.pushRef) return { ok: false, error: "no_push_ref" };
          const git = {
            repo: request.repo.slug,
            ref: request.pushRef,
            baseRef: request.repo.baseRef,
            baseSha: request.repo.baseSha,
            headSha: item.headSha,
          };
          artifacts.push({ name: item.name, type, git, hash: gitChangeHash(git) });
        } else {
          const schema = declarations?.[item.name]?.schema;
          if (schema || item.mediaType === "application/json") {
            try {
              const json: unknown = JSON.parse(item.content);
              if (
                schema &&
                (item.mediaType !== "application/json" ||
                  !validator.getValidator(schema)(json).valid)
              )
                return { ok: false, error: "invalid_artifact" };
            } catch {
              return { ok: false, error: "invalid_artifact" };
            }
          }
          const bytes = new TextEncoder().encode(item.content);
          const hash = hashBytes(bytes);
          uploads.push({ hash, bytes, mediaType: item.mediaType });
          artifacts.push({
            name: item.name,
            type,
            hash,
            mediaType: item.mediaType,
            sizeBytes: bytes.length,
          });
        }
      }
      // Validate every output before writing any blob. A retry racing the first report may
      // find that it already released the fence. In that case report() checks the receipt first.
      if (!rec.closed) {
        for (const { hash, bytes, mediaType } of uploads) {
          const written = await d.blobs.write(s.worker, fence, hash, bytes, mediaType);
          if (!written.ok) {
            if (written.error.code === "stale_fence") break;
            return { ok: false, error: written.error.code };
          }
        }
      }
      // Only the dispatcher's fenced report can advance the attempt and schedule its gates.
      const r = await d.report(s.worker, fence, {
        outcome: {
          kind: "submitted",
          artifacts,
          usage: { costUsd: 0 },
          ...(summary === undefined ? {} : { summary }),
        },
      });
      return r.ok ? { ok: true, ...r.value } : { ok: false, error: r.error.code };
    },
  };
}
