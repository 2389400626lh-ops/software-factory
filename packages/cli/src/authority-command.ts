import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import type { EventEnvelope, Sha256 } from "@agentrail/contracts";
import { engine, sameTip, storedRole, verifyJournal } from "@agentrail/core";
import { createNetClient } from "@agentrail/net";
import { openSqlite, type SqliteOpen } from "@agentrail/store";
import {
  type Candidate,
  deviceKey,
  httpsTransport,
  type PeerAddress,
  type PeerTransport,
  replicaBlobs,
  replicaLog,
  replicator,
  SYNC_ROUTES,
  standbyReadiness,
  standbyReferences,
  standbySnapshot,
  tailnetTransport,
  unixTransport,
} from "@agentrail/sync";
import { directoryBlobStore } from "@agentrail/verify";
import {
  blobLedger,
  foldBlobEvent,
  hashBytes,
  retentionExpiry,
  runBlobReferences,
} from "@agentrail/workflow";
import { type BackupArgs, createBackup, restoreBackup } from "./backup.ts";
import {
  assessHolderFence,
  type CoordinatorArgs,
  cancelHandoff,
  type HolderFenceEvidence,
  handoffCoordinator,
  listOrphans,
  type PromotionOptions,
  promoteCoordinator,
  readInventory,
  reconcileOrphans,
  resumeCoordinator,
} from "./coordinator.ts";
import { installationApart, installationDir, installationKey } from "./coordinator-identity.ts";
import { replicaDomain } from "./replica.ts";
import { defaultStateDir } from "./up.ts";
import { parseCoordinator } from "./worker-args.ts";

function references(events: readonly EventEnvelope[]) {
  return [...standbyReferences(events, runBlobReferences).keys()];
}

/** Evidence is supplied by the operator's independently managed holder monitors. Bind it to this inventory revision. */
async function fenceEvidence(path: string, inventory: Awaited<ReturnType<typeof readInventory>>) {
  const evidence = JSON.parse(await readFile(path, "utf8")) as {
    revision: number;
    coordinatorKey: string;
    isolated: boolean;
    holders: HolderFenceEvidence[];
  };
  if (
    evidence.revision !== inventory.revision ||
    evidence.coordinatorKey !== inventory.epochs.at(-1)?.key ||
    evidence.isolated !== true ||
    !Array.isArray(evidence.holders) ||
    evidence.holders.some(
      (h) =>
        typeof h.revoked !== "boolean" ||
        typeof h.bounded !== "boolean" ||
        !Array.isArray(h.rotate),
    )
  )
    throw Error("invalid holder fence evidence for the current inventory");
  return assessHolderFence(inventory, true, evidence.holders, Date.now());
}

async function sourceTransport(
  source: PeerAddress,
  node: string,
  dir: string,
  env: NodeJS.ProcessEnv,
): Promise<PeerTransport> {
  if (source.transport === "unix") return unixTransport({ node });
  if (source.transport === "https")
    return httpsTransport({
      node,
      key: await deviceKey(dir),
      ...(env.FACTORY_CA_FILE && { ca: await readFile(env.FACTORY_CA_FILE) }),
    });
  if (!env.FACTORY_NET_SOCKET) throw Error("FACTORY_NET_SOCKET is required for tailnet handoff");
  return tailnetTransport({
    net: createNetClient({ socketPath: env.FACTORY_NET_SOCKET }),
    node,
    ...(source.port && { port: source.port }),
  });
}

export async function authorityCommand(
  command:
    | { command: "backup"; args: BackupArgs }
    | { command: "coordinator"; args: CoordinatorArgs },
  cwd: string,
  open: SqliteOpen,
  env = process.env,
) {
  const dir = resolve(cwd, env.FACTORY_STATE_DIR ?? defaultStateDir(cwd));
  const dbPath = join(
    dir,
    existsSync(join(dir, "factory.sqlite")) ? "factory.sqlite" : "replica.sqlite",
  );
  const blobsAt = (path: string) => directoryBlobStore(join(path, "evidence"));
  const actor = { kind: "user", id: userInfo().username } as const;
  const inventory = env.FACTORY_OPERATOR_INVENTORY ?? join(installationDir(env), "inventory.json");
  const evidence = env.FACTORY_FENCE_EVIDENCE ?? join(installationDir(env), "fence-evidence.json");
  const fenceHolders: PromotionOptions["fenceHolders"] = async (book) =>
    fenceEvidence(evidence, book);
  const sweepRetention: PromotionOptions["sweepRetention"] = async (tx) => {
    const ledger = blobLedger();
    for (const event of await tx.history()) foldBlobEvent(ledger, event, undefined, true);
    const role = await storedRole(tx);
    if (role?.role !== "coordinator" || role.lifecycle?.state !== "recovering")
      throw Error("recovery authority required");
    const identity = { coordinator: role.authority.coordinator, key: role.authority.key };
    const now = Date.now();
    // Reuse the recovery writer against the promotion's open transaction. Rotation,
    // expiry events, their projections and cleanup jobs commit or roll back together.
    const core = engine(
      { transaction: (work) => work(tx), close: async () => {} },
      identity.coordinator,
      replicaDomain(),
      () => now,
      { identity },
    );
    for (let offset = 0; ; offset += 128) {
      const refs = ledger.page(offset, 128);
      for (const ref of refs) {
        const expiry = retentionExpiry(ref, ledger.team(), now);
        if (expiry && !ledger.tombstone(ref))
          await core.reconcileTombstones([{ stream: ref.stream, expiry }]);
      }
      if (refs.length < 128) break;
    }
  };
  try {
    if (command.command === "backup" && command.args.kind === "restore") {
      const args = command.args,
        into = resolve(cwd, args.into);
      const book = await readInventory(inventory);
      const domain = replicaDomain();
      const apart = installationApart(installationDir(env), into);
      if (!apart.ok) throw Error(apart.error);
      await restoreBackup({
        bundle: resolve(cwd, args.dir),
        into,
        open,
        domain,
        references,
        blobs: blobsAt,
        installationDir: installationDir(env),
        node: book.candidates[0]!.node,
        inventory,
        fence: { operator: actor, at: new Date().toISOString(), confirmed: args.confirmed },
        fenceHolders,
        sweepRetention,
      });
      return { code: 0, stdout: "Restored in recovering state.\n", stderr: "" };
    }
    if (!existsSync(dbPath)) throw Error("factory store is missing in " + dir);
    // openSqlite holds the installation's exclusive writer lock through capture, promotion and close.
    const store = await openSqlite(open, dbPath);
    try {
      const blobs = directoryBlobStore(
        join(dir, dbPath.endsWith("/replica.sqlite") ? "blobs" : "evidence"),
      );
      let result: unknown;
      if (command.command === "backup") {
        if (command.args.kind !== "create") throw Error("invalid backup operation");
        result = await createBackup({
          dest: resolve(cwd, command.args.dir),
          backend: "sqlite",
          open,
          store,
          blobs,
          references,
          withPins: (work) => work(),
        });
      } else if (command.args.kind === "orphans") result = await listOrphans(store);
      else {
        const args = command.args;
        const book = await readInventory(inventory);
        if (args.kind === "cancel") {
          await cancelHandoff(store, args.operation, async () => {
            const proof = await fenceEvidence(evidence, book);
            return proof.closed.length === book.holders.length;
          });
          result = { operation: args.operation, canceled: true };
        } else {
          const key = installationKey({ dir: installationDir(env), create: false });
          if (!key.ok) throw Error(key.error);
          const target = book.candidates.find((c) => c.key === key.value.key);
          if (!target) throw Error("installation is not the appointed candidate");
          if (args.kind === "resume") {
            const core = engine(store, target.node, replicaDomain(), Date.now, {
              identity: { coordinator: target.node, key: target.key },
            });
            await reconcileOrphans(store, core);
            await resumeCoordinator(store, target, actor, []);
            result = { node: target.node, resumed: true };
          } else {
            const snapshot = () =>
              store.transaction((tx) => standbySnapshot(tx, runBlobReferences, new Map()));
            const opts: PromotionOptions = {
              store,
              target: { node: target.node, key: target.key },
              inventory,
              fenceHolders,
              sweepRetention,
              inspect: async (tx, tip) => {
                const state = await standbySnapshot(tx, runBlobReferences, new Map());
                const pin = async (hashes: readonly Sha256[]) => {
                  const missing: Sha256[] = [];
                  for (const hash of hashes) {
                    const b = await blobs.get(hash);
                    if (!b || hashBytes(b.content) !== hash) missing.push(hash);
                  }
                  return { fetched: 0, missing };
                };
                return standbyReadiness(
                  state.refs,
                  { ...blobs, pin },
                  !!(await storedRole(tx))?.baseline,
                  sameTip(state.tip, tip),
                );
              },
            };
            if (args.kind === "recover")
              result = await promoteCoordinator({
                ...opts,
                allowMissingBlobs: args.allowMissingBlobs,
                fence: { operator: actor, at: new Date().toISOString(), confirmed: args.confirmed },
              });
            else {
              const source = parseCoordinator(env.FACTORY_COORDINATOR ?? "");
              if (!source) throw Error("FACTORY_COORDINATOR must name the retiring coordinator");
              const transport = await sourceTransport(source, target.node, dir, env);
              const domain = replicaDomain(),
                core = engine(store, target.node, domain, Date.now, { role: "replica" });
              const log = await replicaLog({
                store: {
                  open: async () => ({ core, close: async () => {} }),
                  destroy: async () => {
                    throw Error("handoff cannot rebuild");
                  },
                },
                exportDir: join(dir, "exports"),
              });
              const cache = replicaBlobs({ cache: blobs, transport, coordinator: source });
              result = await handoffCoordinator({
                ...opts,
                pull: async () => {
                  const stop = new AbortController();
                  let ready = false;
                  const follower = replicator(
                    {
                      log,
                      coordinator: source,
                      transport,
                      blobs: cache,
                      blobRefs: runBlobReferences,
                      standbySnapshot: snapshot,
                      roles: ["replica", "standby"],
                      candidates: book.candidates as Candidate[],
                    },
                    {
                      version: "1",
                      onStatus(status) {
                        if (
                          status.state === "stopped" ||
                          status.state === "failed" ||
                          status.readiness?.ready
                        ) {
                          ready = !!status.readiness?.ready;
                          stop.abort();
                        }
                      },
                    },
                  );
                  await follower.run(AbortSignal.any([stop.signal, AbortSignal.timeout(60000)]));
                  if (!ready) throw Error("standby_not_ready");
                  return store.transaction(async (tx) => (await verifyJournal(tx)).tip);
                },
                post: async (req) => {
                  const r = await transport.request(source, {
                    method: "POST",
                    path: SYNC_ROUTES.handoff,
                    body: Buffer.from(JSON.stringify(req)),
                    headers: { "content-type": "application/json" },
                    timeoutMs: 65000,
                  });
                  if (!r.ok) throw Error(r.error.message);
                  return JSON.parse(new TextDecoder().decode(r.value.body));
                },
              });
            }
          }
        }
      }
      return { code: 0, stdout: JSON.stringify(result) + "\n", stderr: "" };
    } finally {
      await store.close();
    }
  } catch (e) {
    return {
      code: 1,
      stdout: "",
      stderr: "factory: " + (e instanceof Error ? e.message : String(e)) + "\n",
    };
  }
}
