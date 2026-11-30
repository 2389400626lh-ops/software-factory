import { type MeterRow, meterKey } from "@agentrail/ledger";

export interface BillingSink {
  submit(row: MeterRow, idempotencyKey: string): Promise<{ receipt: string }>;
  /** Only return absent when durable receipt history or independent settlement evidence proves absence. */
  lookup(
    idempotencyKey: string,
  ): Promise<{ state: "found"; receipt: string } | { state: "absent" } | { state: "unknown" }>;
}

/** Load from the outbox under exclusive ownership of this key, held through delivery. */
export interface BillingDeliveryState {
  readonly attempted: boolean;
  readonly receipt: string | undefined;
  /** Durable before the first network request, independently of the receipt checkpoint. */
  markAttempted(): Promise<void>;
  acknowledge(receipt: string): Promise<void>;
}

export type BillingDelivery =
  | { status: "skipped" | "held" }
  | { status: "acknowledged"; receipt: string };

/** An exception leaves the durable attempt marker for a safe retry. */
export async function deliverBillingRow(
  row: MeterRow,
  delivery: BillingDeliveryState,
  sink: BillingSink,
): Promise<BillingDelivery> {
  if (row.imported) return { status: "skipped" };
  if (delivery.receipt !== undefined) return { status: "acknowledged", receipt: delivery.receipt };

  const key = meterKey(row);
  let receipt: string;
  if (delivery.attempted) {
    const lookup = await sink.lookup(key);
    if (lookup.state === "unknown") return { status: "held" };
    receipt = lookup.state === "found" ? lookup.receipt : (await sink.submit(row, key)).receipt;
  } else {
    await delivery.markAttempted();
    receipt = (await sink.submit(row, key)).receipt;
  }
  if (!receipt.trim()) return { status: "held" };
  await delivery.acknowledge(receipt);
  return { status: "acknowledged", receipt };
}
