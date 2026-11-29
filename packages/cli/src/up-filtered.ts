import { randomUUID } from "node:crypto";
import { contextModel } from "@agentrail/context";
import { type EventEnvelope, type Principal, type Sha256, validate } from "@agentrail/contracts";
import { type CommitRef, commitRef, type Json, sameTip, storedRole } from "@agentrail/core";
import { type DirectorySnapshot, directoryDomain, directoryView } from "@agentrail/directory";
import { createProjection, recordView } from "@agentrail/server";
import { type EventStore, journal } from "@agentrail/store";
import {
  FILTERED_BOOTSTRAP_STREAM,
  type FilteredInputs,
  filteredBootstrapDomain,
  filteredGrant,
  filteredRoutes,
  type InboundPeerRequest,
  type PeerIdentity,
  publicArtifactId,
  publishedFilteredSnapshot,
  publishFilteredTransaction,
  VIEW,
} from "@agentrail/sync";
import {
  blobLedger,
  foldBlobEvent,
  referenceLedger,
  type WorkflowEngine,
} from "@agentrail/workflow";

type Bootstrap = Parameters<typeof publishFilteredTransaction>[1];
type SourceCheckpoint = { sourcePosition: number; sourceChain: Sha256 };
const sourceKey = (stream: string) => "filtered/v1/" + stream;

/** Only a verified recovery cut may authorize the synchronous domain decision to replace a stream. */
export function coordinatorFilteredDomain(store: EventStore) {
  let permit: { stream: string; cut: CommitRef } | undefined;
  const domain = filteredBootstrapDomain(
    (old, cut) => permit?.stream === old.stream && sameTip(permit.cut, cut),
  );
  return {
    ...domain,
    async replaceAfterRecovery(old: Bootstrap, begin: (cut: CommitRef) => Promise<void>) {
      const cut = await store.transaction(async (tx) => {
        const role = await storedRole(tx);
        if (role?.role !== "coordinator" || role.lifecycle || role.authority.how !== "recovery")
          return;
        const log = journal(tx);
        const adopted = await log.find(role.authority.adopted.writer, role.authority.adopted.seq);
        const oldCut = await log.find(old.cut.writer, old.cut.seq);
        const head = await log.head();
        if (
          !adopted ||
          adopted.chain !== role.authority.adopted.chain ||
          !oldCut ||
          oldCut.chain !== old.cut.chain ||
          !head
        )
          throw Error("filtered recovery cut unavailable");
        // A stream begun on this recovered history already has a new identity.
        if (oldCut.position > adopted.position) return;
        const raw = await tx.get("checkpoint", sourceKey(old.stream));
        const checkpoint: SourceCheckpoint | undefined = raw ? JSON.parse(raw) : undefined;
        if (checkpoint && checkpoint.sourcePosition <= head.position) {
          const chain =
            checkpoint.sourcePosition === head.position
              ? head.chain
              : JSON.parse((await log.body(checkpoint.sourcePosition)) ?? "null")?.chain;
          if (chain === checkpoint.sourceChain) return;
        }
        // A promoted standby may never have served this stream. Without its watermark,
        // the adopted prefix cannot prove what the former coordinator had published.
        return commitRef(head as CommitRef);
      });
      if (!cut) return false;
      permit = { stream: old.stream, cut };
      try {
        await begin(cut);
        return true;
      } finally {
        permit = undefined;
      }
    },
  };
}

function rowsAtCut(owner: Principal) {
  let clock = 0;
  const runs = createProjection({ owner, now: () => clock });
  const records = contextModel();
  const directory = directoryDomain().projections.directory;
  const ledger = blobLedger();
  const artifacts = new Map<string, FilteredInputs["artifacts"][number]>();
  let snapshot: DirectorySnapshot | null = null;
  function apply(events: readonly EventEnvelope[]) {
    for (const event of events) {
      const parsed = validate("Event", event);
      if (!parsed.ok) continue;
      const e = parsed.value;
      clock = Date.parse(e.occurredAt);
      foldBlobEvent(ledger, e, undefined, true);
      runs.apply(e);
      records.apply(e);
      if (directory.appliesTo?.(e) !== false) snapshot = directory.reduce(snapshot, e);
      if (e.type === "artifact.recorded" && e.typeVersion === 1) {
        const m = e.payload.manifest;
        artifacts.set(e.id, {
          kind: "artifact",
          id: publicArtifactId(e.id),
          runId: m.producedBy.runId,
          artifactType: m.type,
          sensitivity: m.sensitivity,
          sourceHash: m.hash,
          ...(m.git
            ? { git: { repo: m.git.repo, commit: m.git.commit } }
            : {
                blob: {
                  sha256: m.hash,
                  sizeBytes: m.sizeBytes,
                  mediaType: m.mediaType ?? "application/octet-stream",
                },
              }),
        });
      }
      if (e.type === "artifact.tombstoned") {
        for (const [id, a] of artifacts) {
          const matched =
            e.typeVersion === 1
              ? a.sourceHash === e.payload.hash
              : a.sourceHash === e.payload.sha256 && id === e.payload.refEvent;
          if (matched) artifacts.set(id, { ...a, expiredAt: e.occurredAt });
        }
      }
    }
  }
  function rows(): FilteredInputs {
    const summaries = runs.listRuns();
    return {
      runs: summaries.map((r) => ({
        kind: "run",
        id: r.id,
        status: r.status,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        ...(r.currentStage && { stage: r.currentStage }),
      })),
      approvals: summaries.flatMap((r) =>
        (runs.getRun(r.id)?.approvals ?? []).map((a) => ({
          kind: "approval" as const,
          id: a.approvalId,
          runId: r.id,
          status: a.status,
          required: a.quorum.reduce((n, g) => n + g.required, 0),
          received: a.quorum.reduce((n, g) => n + g.approvals, 0),
        })),
      ),
      inbox: runs.inbox().map((i) => ({
        kind: "inbox" as const,
        id: i.id,
        runId: i.run.id,
        itemKind: i.kind,
        since: i.since,
      })),
      artifacts: [...artifacts.values()],
      context: records
        .view()
        .records()
        .map((r) => ({ ...recordView(r), sensitivity: r.sensitivity ?? "normal" })),
      ...(snapshot && { directory: snapshot }),
      publicHash: (h) => ledger.classification(h) === "normal",
    };
  }
  return { apply, rows };
}

/** Only authenticated fixed-view peers reach this handler. Bootstrap is journaled
 * once and resumed after interruption. Each published page is bound to the full
 * head, so an incomplete or superseded cut fails closed. */
export function coordinatorFiltered(engine: WorkflowEngine, node: string, owner: Principal) {
  const { store, blobs } = engine.options;
  const stream = FILTERED_BOOTSTRAP_STREAM;
  const domain = engine.options.domains?.find((entry) => entry.prefix === stream)?.domain as
    | Partial<ReturnType<typeof coordinatorFilteredDomain>>
    | undefined;
  let cached:
    | { stream: string; checkpoint: SourceCheckpoint; fold: ReturnType<typeof rowsAtCut> }
    | undefined;
  const inspect = async () =>
    ((await engine.core.projections(stream)) as unknown as { filteredBootstrap: Bootstrap | null })
      .filteredBootstrap;
  async function ensure() {
    let book = await inspect();
    const actor = { kind: "system", component: "filtered-bootstrap" } as const;
    async function write(key: string, body: Json) {
      if (!(await engine.core.handle({ stream, actor, key: "filtered:" + key, body })).ok)
        throw Error("filtered bootstrap unavailable");
    }
    if (!book) {
      const cut = await engine.core.head();
      if (!cut) throw Error("missing baseline");
      const id = randomUUID();
      await write(id, { kind: "begin", stream: id, cut });
      book = await inspect();
    } else {
      const replaces = book.stream;
      const replaced = await domain?.replaceAfterRecovery?.(book, async (cut) => {
        const id = randomUUID();
        await write(id, { kind: "begin", stream: id, cut, replaces });
      });
      if (replaced) book = await inspect();
    }
    if (!book) throw Error("filtered inventory unavailable");
    if (!book.sealed) {
      const classes = await store.transaction(async (tx) => {
        const ledger = await referenceLedger(tx);
        const result = new Map<Sha256, string>();
        for (let offset = 0; ; offset += 512) {
          const page = ledger.page(offset, 512);
          for (const ref of page) result.set(ref.sha256, ledger.classification(ref.sha256)!);
          if (page.length < 512) break;
        }
        return [...result].sort(([a], [b]) => a.localeCompare(b));
      });
      for (let i = 0; i < classes.length; i += 512) {
        const batch = Object.fromEntries(classes.slice(i, i + 512));
        await write(book.stream + ":" + i + ":" + Object.keys(batch)[0], {
          kind: "inventory",
          stream: book.stream,
          classes: batch,
        });
      }
      await write(book.stream + ":seal", { kind: "seal", stream: book.stream });
      book = await inspect();
    }
    if (!book?.sealed) throw Error("filtered inventory incomplete");
    const bootstrap = book;
    const next = await store.transaction(async (tx) => {
      const role = await storedRole(tx);
      if (role?.role !== "coordinator" || role.lifecycle) throw Error("not_coordinator");
      const raw = await tx.get("checkpoint", sourceKey(bootstrap.stream));
      const prior: SourceCheckpoint | undefined = raw ? JSON.parse(raw) : undefined;
      const log = journal(tx);
      const head = await log.head();
      if (!head) throw Error("missing baseline");
      if (prior?.sourcePosition === head.position && prior.sourceChain === head.chain)
        return cached;
      if (prior && prior.sourcePosition >= head.position)
        throw Error("filtered source discontinuity");
      const warm =
        cached?.stream === bootstrap.stream &&
        cached.checkpoint.sourcePosition === prior?.sourcePosition &&
        cached.checkpoint.sourceChain === prior?.sourceChain;
      const fold = warm && cached ? cached.fold : rowsAtCut(owner);
      // Advancing mutates the fold. Never reuse it if the enclosing transaction rolls back.
      cached = undefined;
      // After a process restart, rehydrate the fold once at the durable publication cut.
      // Steady-state polls only hydrate and apply the new commits.
      if (!warm && prior) {
        for (let pos = 1; pos <= prior.sourcePosition; pos++) {
          const body = await log.body(pos);
          if (!body) throw Error("missing authoritative commit");
          const { events } = JSON.parse(body) as { events: EventEnvelope["id"][] };
          for (const id of events) {
            const event = await tx.event(id);
            if (!event) throw Error("missing authoritative event");
            fold.apply([event]);
          }
        }
      }
      for (let pos = (prior?.sourcePosition ?? 0) + 1; pos <= head.position; pos++) {
        await publishFilteredTransaction(tx, bootstrap, pos, async (events) => {
          fold.apply(events);
          return fold.rows();
        });
      }
      return {
        stream: bootstrap.stream,
        checkpoint: { sourcePosition: head.position, sourceChain: head.chain as Sha256 },
        fold,
      };
    });
    cached = next;
    return publishedFilteredSnapshot(store, bootstrap.stream);
  }
  let publishing: ReturnType<typeof ensure> | undefined;
  return async (peer: PeerIdentity, request: InboundPeerRequest) => {
    let state: "coordinator" | "handing_off" | "retired" | "recovering" = "coordinator";
    let successor: string | undefined;
    return filteredRoutes({
      node,
      async authorized() {
        const authority = await engine.core.authority();
        if (authority.state === "replica") return false;
        state = authority.state;
        if (state !== "coordinator" && request.method !== "POST") return false;
        successor = "successor" in authority ? authority.successor.node : undefined;
        const directory = (
          (await engine.core.projections("directory")) as unknown as {
            directory: DirectorySnapshot | null;
          }
        ).directory;
        if (!directory) return false;
        const binding = directory.nodes?.find(
          (n) =>
            n.role === "filtered_replica" &&
            !n.inactive &&
            n.key === peer.key &&
            n.node === peer.node,
        );
        return filteredGrant(
          peer,
          binding?.userId
            ? { ...binding, userId: binding.userId, view: VIEW, active: true }
            : undefined,
          directoryView(directory),
        );
      },
      snapshot: () =>
        (publishing ??= ensure().finally(() => {
          publishing = undefined;
        })),
      state: () => state,
      successor: () => successor,
      livePublic: (h) =>
        store.transaction(
          async (tx) =>
            (await referenceLedger(tx)).read(h, { now: engine.clock(), restricted: false })
              .state === "live",
        ),
      bytes: async (h) => (await blobs.get(h))?.content ?? null,
    })(request);
  };
}
