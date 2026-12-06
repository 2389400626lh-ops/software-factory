import { requestDigest } from "@agentrail/core";
import type { EventStore } from "@agentrail/store";
import { digest } from "../manifest.ts";
import type { Rejection } from "./mine.ts";
import type { MetaPins } from "./promotion.ts";

/** Use the coordinator's tenant/team-scoped serializable store. Reservations survive
 * restarts. A failed/crashed confirmation spends its cases too. */
export function metaHistory(store: EventStore) {
  const rejectionKey = (target: string) => `meta/rejections/${requestDigest(target)}`;
  const decode = (value: string | undefined): Rejection[] => JSON.parse(value ?? "[]");
  return {
    // scope identifies the effective configuration tracked by this rollout.
    activate(scope: string, pins: MetaPins, evalDigest: string) {
      return store.transaction(async (tx) => {
        if (!scope || ![pins.baseline, pins.candidate, pins.diff, evalDigest].every(digest))
          return false;
        const currentKey = `meta/active/${requestDigest(scope)}`;
        const receipt = `meta/merged/${requestDigest({ scope, pins, evalDigest })}`;
        if (await tx.get("receipt", receipt)) return true;
        const current = await tx.get("receipt", currentKey);
        if (current !== undefined && current !== pins.baseline) return false;
        await tx.put("receipt", currentKey, pins.candidate);
        await tx.put("receipt", receipt, evalDigest);
        return true;
      });
    },
    pinNewRun(scope: string, runId: string, installed: string) {
      if (!scope || !runId || !digest(installed)) throw Error("Invalid run configuration pin");
      return store.transaction(async (tx) => {
        const runKey = `meta/run/${requestDigest({ scope, runId })}`;
        const prior = await tx.get("receipt", runKey);
        if (prior !== undefined) return prior;
        const pin = (await tx.get("receipt", `meta/active/${requestDigest(scope)}`)) ?? installed;
        await tx.put("receipt", runKey, pin);
        return pin;
      });
    },
    reserveConfirmation(identities: ReadonlySet<string>, exposed: ReadonlySet<string>) {
      return store.transaction(async (tx) => {
        const keys = [...identities].map((id) => `meta/confirmation/${requestDigest(id)}`).sort();
        for (const key of keys) if ((await tx.get("receipt", key)) !== undefined) return false;
        for (const id of new Set([...identities, ...exposed]))
          await tx.put("receipt", `meta/confirmation/${requestDigest(id)}`, "spent");
        return keys.length > 0;
      });
    },
    recordRejection(record: Rejection) {
      return store.transaction(async (tx) => {
        const key = rejectionKey(record.target);
        const records = decode(await tx.get("receipt", key));
        if (!records.some((existing) => requestDigest(existing) === requestDigest(record)))
          await tx.put("receipt", key, JSON.stringify([...records, record]));
      });
    },
    rejections(targets: readonly string[]) {
      return store.transaction(async (tx) => {
        const rows: Rejection[] = [];
        for (const target of new Set(targets))
          rows.push(...decode(await tx.get("receipt", rejectionKey(target))));
        return rows;
      });
    },
  };
}
