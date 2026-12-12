import type { RunDetailResponse } from "@agentrail/contracts";
import type { BlobStore } from "@agentrail/workflow";
import { gates, type Task } from "./executor.ts";
import { digest } from "./storage.ts";

/** Reruns supersede only the named gates on the same revision and patch. */
export function verified(r: RunDetailResponse) {
  const approval = r.approvals?.at(-1);
  const hash = approval?.bindsTo.find((a) => a.name === "change")?.hash;
  if (!approval || !hash) return false;
  if (
    !approval.bindsTo.some((a) => a.name === "verification") &&
    r.events.some(
      (e) => e.type === "lease.granted" && e.payload.stage.attempt === approval.stage.attempt,
    )
  )
    return false;
  const latest = new Map<string, string>();
  for (const e of r.events) {
    if (e.type !== "gate.result_recorded") continue;
    const p = e.payload;
    if (
      p.artifactHash === hash &&
      p.stage.id === "verify" &&
      p.stage.attempt === approval.stage.attempt
    )
      latest.set(p.gate, p.result);
  }
  return gates.every((g) => latest.get(g) === "pass");
}

/** Rehydrate the approved Git identity on initial dispatch, recovery and gate reruns. */
export async function reviewedTask(
  task: Task,
  r: RunDetailResponse,
  blobs: BlobStore,
): Promise<Task> {
  const approval = r.approvals?.at(-1);
  if (!approval) throw Error("Missing review");
  const revision = approval.stage.attempt;
  const target = approval.bindsTo.find((a) => a.name === "verification");
  if (!target) {
    if (r.events.some((e) => e.type === "lease.granted" && e.payload.stage.attempt === revision))
      throw Error("Runner change requires fresh verification");
    return { ...task, revision };
  }
  const blob = await blobs.get(target.hash);
  if (!blob || digest(blob.content) !== target.hash) throw Error("Invalid verification binding");
  const { repoId, hash, baseSha, treeSha } = JSON.parse(new TextDecoder().decode(blob.content));
  if (
    repoId !== task.repoId ||
    hash !== approval.bindsTo.find((a) => a.name === "change")?.hash ||
    !baseSha ||
    !treeSha
  )
    throw Error("Verification identity mismatch");
  return { ...task, revision, target: { baseSha, treeSha } };
}
