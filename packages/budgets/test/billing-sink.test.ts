import { describe, expect, it, vi } from "vitest";
import {
  type BillingDeliveryState,
  type BillingSink,
  deliverBillingRow,
} from "../src/billing-sink.ts";
import { type MeterRow, meterKey } from "../src/metering.ts";

const row = {
  tenantId: "tenant",
  teamId: "team",
  id: "same-id",
  orgId: "org",
  projectId: "project",
  at: "2026-11-01T00:00:00.000Z",
  sourceRef: "allocation",
  kind: "compute_hosted",
  computeOrigin: "hosted",
  provider: "compute",
  accountRef: "account",
  durationSeconds: "99",
  providerCostUsd: "1",
  platformFeeUsd: "0.1",
  billedUsd: "1.1",
} satisfies MeterRow;

describe("billing sink", () => {
  it("replays a crash after submission across tenants and sibling teams without duplicate effects", async () => {
    const receipts = new Map<string, string>();
    const attempts = new Set<string>();
    const checkpoints = new Map<string, string>();
    const sink: BillingSink = {
      submit: vi.fn(async (_row, key) => {
        const receipt = `receipt-${key}`;
        receipts.set(key, receipt);
        return { receipt };
      }),
      lookup: vi.fn<BillingSink["lookup"]>(async (key) => {
        const receipt = receipts.get(key);
        return receipt ? { state: "found", receipt } : { state: "unknown" };
      }),
    };
    const rows = [row, { ...row, teamId: "sibling" }, { ...row, tenantId: "another" }];
    function state(key: string, crash: boolean): BillingDeliveryState {
      return {
        attempted: attempts.has(key),
        receipt: checkpoints.get(key),
        async markAttempted() {
          attempts.add(key);
        },
        async acknowledge(receipt) {
          if (crash) throw new Error("crash before checkpoint");
          checkpoints.set(key, receipt);
        },
      };
    }
    for (const item of rows) {
      const key = meterKey(item);
      await expect(deliverBillingRow(item, state(key, true), sink)).rejects.toThrow("crash");
      expect(checkpoints.has(key)).toBe(false);
      expect(await deliverBillingRow(item, state(key, false), sink)).toMatchObject({
        status: "acknowledged",
        receipt: receipts.get(key),
      });
    }
    expect(checkpoints.size).toBe(3);
    expect(sink.submit).toHaveBeenCalledTimes(3);
    expect(sink.lookup).toHaveBeenCalledTimes(3);
    expect(meterKey({ ...row, tenantId: "a/b", teamId: "c" })).not.toBe(
      meterKey({ ...row, tenantId: "a", teamId: "b/c" }),
    );
  });

  it("holds ambiguous retries, resends after authoritative absence, and skips imports", async () => {
    const state: BillingDeliveryState = {
      attempted: true,
      receipt: undefined,
      markAttempted: vi.fn(async () => {}),
      acknowledge: vi.fn(async () => {}),
    };
    let absence = false;
    const sink: BillingSink = {
      lookup: vi.fn<BillingSink["lookup"]>(async () =>
        absence ? { state: "absent" } : { state: "unknown" },
      ),
      submit: vi.fn(async () => ({ receipt: "settled" })),
    };
    expect(await deliverBillingRow(row, state, sink)).toEqual({ status: "held" });
    expect(sink.submit).not.toHaveBeenCalled();
    expect(state.acknowledge).not.toHaveBeenCalled();
    absence = true;
    expect(await deliverBillingRow(row, state, sink)).toEqual({
      status: "acknowledged",
      receipt: "settled",
    });
    expect(sink.submit).toHaveBeenCalledWith(row, meterKey(row));
    expect(
      await deliverBillingRow(
        {
          ...row,
          imported: true,
          sourceBillingIdentity: { tenantId: "source", teamId: row.teamId, id: row.id },
        },
        state,
        sink,
      ),
    ).toEqual({ status: "skipped" });
    expect(sink.lookup).toHaveBeenCalledTimes(2);
  });
});
