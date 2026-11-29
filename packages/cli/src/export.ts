import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { canonical, mintWriterId, type OperatorFence, sameTip, storedRole } from "@agentrail/core";
import { openSqlite, type SqliteOpen } from "@agentrail/store";
import { exportMigration, type RecoveryReservation } from "@agentrail/sync";
import { directoryBlobStore } from "@agentrail/verify";
import { hashBytes } from "@agentrail/workflow";
import {
  assessHolderFence,
  fenceChecks,
  type HolderFenceEvidence,
  readInventory,
  updateInventory,
} from "./coordinator.ts";
import {
  coordinatorIdentity,
  installationApart,
  installationDir,
  installationKey,
  isInstallationKey,
  isNodeId,
} from "./coordinator-identity.ts";
import { defaultStateDir } from "./up.ts";

export function resolveDefaultStorePath(stateDir: string) {
  const factory = join(stateDir, "factory.sqlite"),
    replica = join(stateDir, "replica.sqlite");
  return existsSync(factory) || !existsSync(replica) ? factory : replica;
}
/** Inventory completed and failed rows as well as pending work on the same locked connection. */
export async function openMigrationSqlite(
  driver: SqliteOpen,
  path: string,
): Promise<import("@agentrail/store").EventStore> {
  const db = driver(path);
  const store = await openSqlite(() => db, path);
  return {
    ...store,
    transaction: (work) =>
      store.transaction((tx) => {
        const migrationTx = {
          ...tx,
          queueInventory: async () =>
            db.prepare("SELECT kind,key,due,body,ordinal,done FROM sf_queue").all([]),
        };
        return work(migrationTx);
      }),
  };
}
export type ExportArgs = {
  dir: string;
  targetKey: string;
  targetNode: string;
  confirmed?: OperatorFence["confirmed"];
};
const usage =
  "factory export <dir> --target-key <installationKey> --target-node <nodeId> [--allow-offline-recovery --confirm <checks>]";
export function parseExportArgs(argv: string[]) {
  if (argv.includes("--help") || argv.includes("-h")) return { command: "help" } as const;
  try {
    const { positionals, values: v } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        "target-key": { type: "string" },
        "target-node": { type: "string" },
        "allow-offline-recovery": { type: "boolean" },
        confirm: { type: "string" },
      },
    });
    const [dir] = positionals,
      targetKey = v["target-key"],
      targetNode = v["target-node"],
      confirmed = fenceChecks(v.confirm);
    if (
      positionals.length === 1 &&
      dir &&
      targetKey &&
      isInstallationKey(targetKey) &&
      targetNode &&
      isNodeId(targetNode) &&
      (v["allow-offline-recovery"] ? confirmed : !v.confirm)
    )
      return {
        command: "export",
        args: { dir, targetKey, targetNode, ...(confirmed && { confirmed }) },
      } as const;
  } catch {}
  return { command: "error", message: usage } as const;
}
function inventoryPath(env: NodeJS.ProcessEnv) {
  return env.FACTORY_OPERATOR_INVENTORY ?? join(installationDir(env), "inventory.json");
}
type ReservedEpoch = { migrationFence?: OperatorFence; migrationNode?: string };
async function operatorFence(
  env: NodeJS.ProcessEnv,
  book: Awaited<ReturnType<typeof readInventory>>,
  sourceKey: string,
  confirmed: OperatorFence["confirmed"],
) {
  const evidence = JSON.parse(
    await readFile(
      env.FACTORY_FENCE_EVIDENCE ?? join(installationDir(env), "fence-evidence.json"),
      "utf8",
    ),
  ) as {
    revision: number;
    coordinatorKey: string;
    isolated: boolean;
    holders: HolderFenceEvidence[];
  };
  if (
    evidence.revision !== book.revision ||
    evidence.coordinatorKey !== sourceKey ||
    evidence.isolated !== true ||
    !Array.isArray(evidence.holders) ||
    evidence.holders.some(
      (h) =>
        typeof h.revoked !== "boolean" ||
        typeof h.bounded !== "boolean" ||
        !Array.isArray(h.rotate),
    )
  )
    throw Error("invalid operator fence evidence");
  const assessment = assessHolderFence(book, true, evidence.holders, Date.now());
  if (
    book.holders.some((h) => !assessment.closed.includes(h)) ||
    assessment.required.some((c) => !confirmed.includes(c))
  )
    throw Error("incomplete operator fence");
  return {
    operator: { kind: "user" as const, id: userInfo().username },
    at: new Date().toISOString(),
    confirmed,
  };
}

async function reserve(
  env: NodeJS.ProcessEnv,
  mode: "handoff" | "recovery",
  params: Parameters<RecoveryReservation>,
  confirmed?: OperatorFence["confirmed"],
) {
  const [source, tip, target] = params;
  const path = inventoryPath(env),
    book = await readInventory(path);
  const old = book.epochs[source.epoch - 1],
    candidate = book.candidates[0],
    latest = book.epochs.at(-1);
  if (!latest) throw Error("missing inventory epoch");
  if (
    old?.key !== source.key ||
    old.writer !== source.writer ||
    candidate?.key !== target.key ||
    candidate.node !== target.node
  )
    throw Error("inventory binding mismatch");
  const writer = mintWriterId(source.epoch + 1, target.key);
  if (
    latest.epoch === source.epoch + 1 &&
    latest.key === target.key &&
    latest.writer === writer &&
    latest.status === "active" &&
    sameTip(latest.adopted, tip) &&
    old.status === "retired"
  ) {
    const r = latest as ReservedEpoch;
    if (
      r.migrationNode === target.node &&
      (mode === "handoff"
        ? !r.migrationFence
        : r.migrationFence?.confirmed.includes("old_coordinator_stopped"))
    )
      return r.migrationFence;
  }
  if (
    (mode === "recovery" && !confirmed) ||
    latest !== old ||
    latest.status !== "active" ||
    book.epochs.some((e) => e.key === target.key)
  )
    throw Error("missing or competing recovery reservation");
  const fence = confirmed ? await operatorFence(env, book, source.key, confirmed) : undefined;
  await updateInventory(path, book.revision, (i) => {
    const previous = i.epochs[source.epoch - 1];
    if (!previous || previous.key !== source.key || previous.status !== "active")
      throw Error("inventory changed");
    previous.status = "retired";
    const row = {
      epoch: source.epoch + 1,
      key: target.key,
      writer,
      adopted: tip,
      status: "active" as const,
      migrationFence: fence,
      migrationNode: target.node,
    };
    i.epochs.push(row);
  });
  return fence;
}
export function recoveryReservation(
  env: NodeJS.ProcessEnv,
  confirmed?: OperatorFence["confirmed"],
): RecoveryReservation {
  return async (...params) => {
    const fence = await reserve(env, "recovery", params, confirmed);
    if (!fence) throw Error("missing operator fence");
    return fence;
  };
}
export function handoffReservation(env: NodeJS.ProcessEnv) {
  return async (...params: Parameters<RecoveryReservation>) => {
    if (env.FACTORY_OPERATOR_INVENTORY || existsSync(inventoryPath(env)))
      await reserve(env, "handoff", params);
  };
}

export async function runExport(
  args: ExportArgs,
  cwd: string,
  open: SqliteOpen,
  env = process.env,
) {
  try {
    const state = resolve(cwd, env.FACTORY_STATE_DIR ?? defaultStateDir(cwd)),
      dbPath = resolveDefaultStorePath(state);
    if (!existsSync(dbPath)) throw Error("missing source database");
    const apart = installationApart(installationDir(env), state);
    if (!apart.ok) throw Error(apart.error);
    const key = installationKey({ dir: installationDir(env) });
    if (!key.ok) throw Error(key.error);
    const store = await openMigrationSqlite(open, dbPath);
    try {
      const role = await store.transaction(storedRole);
      const bound = role?.role === "coordinator" ? (role.identity ?? role.authority) : undefined;
      const local = coordinatorIdentity(state, {
        key: () => key.value.key,
        ...(bound?.key && { node: bound.coordinator }),
      });
      if (!local.ok) throw Error(local.error);
      const target = { node: args.targetNode, key: args.targetKey };
      const inventory = inventoryPath(env);
      const soloRetry =
        role?.role === "coordinator" &&
        role.lifecycle?.state === "handing_off" &&
        (await store.transaction((tx) => tx.get("authority", "migration/solo-handoff"))) ===
          canonical(target);
      const needsStandby =
        !args.confirmed &&
        role?.role === "coordinator" &&
        (!role.lifecycle || role.lifecycle.state === "handing_off") &&
        ((bound?.key && !soloRetry) || existsSync(inventory));
      async function appointed() {
        const book = await readInventory(inventory),
          candidate = book.candidates[0],
          current = book.epochs.at(-1);
        if (
          candidate?.key !== target.key ||
          candidate.node !== target.node ||
          current?.key !== keyValue ||
          current.status !== "active" ||
          (role?.role === "coordinator" &&
            (current.epoch !== role.authority.epoch || current.writer !== role.authority.writer))
        )
          throw Error("standby inventory mismatch");
        return book;
      }
      const keyValue = local.value.key;
      if (needsStandby) await appointed();
      const manifest = await exportMigration({
        store,
        blobs: directoryBlobStore(
          join(state, dbPath.endsWith("replica.sqlite") ? "blobs" : "evidence"),
        ),
        dir: resolve(cwd, args.dir),
        target,
        sourceTeam: env.FACTORY_TEAM_ID ?? local.value.coordinator,
        local: { node: local.value.coordinator, key: local.value.key },
        withPins: (work) => work(),
        reserveHandoff: handoffReservation(env),
        drain: async (operation, _target, checkpoint) => {
          // The SQLite writer lock excludes the old process. For a team also require the
          // appointed standby's verified checkpoint and all external revocation acknowledgments.
          if (needsStandby) {
            const book = await appointed();
            const ack = JSON.parse(
              await readFile(
                env.FACTORY_HANDOFF_ACKS ?? join(installationDir(env), "handoff-acks.json"),
                "utf8",
              ),
            );
            if (
              ack.operation !== operation ||
              ack.revision !== book.revision ||
              ack.coordinatorKey !== local.value.key ||
              ack.targetInstallationKey !== target.key ||
              !sameTip(ack.checkpoint, checkpoint) ||
              !Array.isArray(ack.revoked) ||
              book.holders.some((h) => !ack.revoked.includes(h))
            )
              throw Error("standby not ready or holder revocation incomplete");
          }
          const inFlight = await store.transaction(async (tx) => {
            if (!tx.pending) throw Error("store cannot inventory pending effects");
            return (await tx.pending()).filter((r) => r.kind === "effect").map((r) => r.key);
          });
          return { revoked: true, inFlight };
        },
        ...(args.confirmed && { recovery: recoveryReservation(env, args.confirmed) }),
      });
      return {
        code: 0,
        stdout:
          canonical({ manifestDigest: hashBytes(canonical(manifest)), tip: manifest.tip }) + "\n",
        stderr: "",
      };
    } finally {
      await store.close();
    }
  } catch (e) {
    return { code: 1, stdout: "", stderr: String(e) + "\n" };
  }
}
