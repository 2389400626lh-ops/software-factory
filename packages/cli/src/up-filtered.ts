import { randomUUID } from "node:crypto";
import { contextModel } from "@agentrail/context";
import { type EventEnvelope, type Principal, type Sha256, validate } from "@agentrail/contracts";
import { type Json, orderedCommits, storedRole } from "@agentrail/core";
import { type DirectorySnapshot, directoryDomain, directoryView } from "@agentrail/directory";
import { createProjection, recordView } from "@agentrail/server";
import { journal } from "@agentrail/store";
import {
  FILTERED_BOOTSTRAP_STREAM,
  type FilteredInputs,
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
function rowsAtCut(owner: Principal) {
  let clock = 0;
  const runs = createProjection({ owner, now: () => clock });
  const records = contextModel();
  const directory = directoryDomain().projections.directory;
  const ledger = blobLedger();
  const artifacts = new Map<string, FilteredInputs["artifacts"][number]>();
  let snapshot: DirectorySnapshot | null = null;
  return (events: readonly EventEnvelope[]): FilteredInputs => {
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
  };
}

/** Only authenticated fixed-view peers reach this handler. Bootstrap is journaled
 * once and resumed after interruption. Each published page is bound to the full
 * head, so an incomplete or superseded cut fails closed. */
export function coordinatorFiltered(engine: WorkflowEngine, node: string, owner: Principal) {
  const { store, blobs } = engine.options;
  const stream = FILTERED_BOOTSTRAP_STREAM;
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
    await store.transaction(async (tx) => {
      const role = await storedRole(tx);
      if (role?.role !== "coordinator" || role.lifecycle) throw Error("not_coordinator");
      const prior = JSON.parse(
        (await tx.get("checkpoint", "filtered/v1/" + bootstrap.stream)) ?? "null",
      ) as { sourcePosition: number } | null;
      if (prior?.sourcePosition === (await journal(tx).head())?.position) return;
      const fold = rowsAtCut(owner);
      let pos = 0;
      for await (const c of orderedCommits(tx)) {
        pos++;
        const rows = fold(c.events);
        if (pos > (prior?.sourcePosition ?? 0))
          await publishFilteredTransaction(tx, bootstrap, pos, async () => rows);
      }
    });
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
