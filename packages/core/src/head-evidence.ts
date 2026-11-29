import type { StoreTransaction } from "@agentrail/store";
import { storedRole } from "./authority.ts";
import { type AcceptedPush, COMMIT_LIMITS } from "./commit.ts";
import { appendCommit, freshClock } from "./log.ts";

/** A released lease's last push lives outside its release payload. Journal its attestation for the next writer. */
export async function journalAcceptedPush(tx: StoreTransaction, head: AcceptedPush, now: number) {
  if ((await tx.schema?.()) !== 4) return;
  const role = await storedRole(tx);
  if (role?.role !== "coordinator" || (role.lifecycle && role.lifecycle.state !== "handing_off"))
    throw new Error("not_coordinator");
  await appendCommit(
    tx,
    {
      writer: role.authority.writer,
      events: [],
      hlc: await freshClock(tx, role.authority.writer, now),
      acceptedHead: head,
    },
    COMMIT_LIMITS.commitBytes,
  );
}
export async function captureAcceptedPushes(tx: StoreTransaction, now: number) {
  if (!tx.entries) throw new Error("lease index unavailable");
  for (const { key, value } of await tx.entries("lease")) {
    if (!key.startsWith("head:")) continue;
    const { current, pending } = JSON.parse(value) as {
      current?: AcceptedPush;
      pending?: AcceptedPush;
    };
    const accepted =
      pending && (await tx.get("receipt", "outcome:" + pending.leaseId)) ? pending : current;
    if (accepted) await journalAcceptedPush(tx, accepted, now);
  }
}
