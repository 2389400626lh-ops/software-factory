import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJsonl, parseJsonl } from "@agentrail/ledger";
import { actionLedgerEntry, workItemIdFor } from "@agentrail/verify";
import { expect, it } from "vitest";
import { gateResolve } from "../src/gate-resolve.ts";

const repo = "acme/web";
const pr = 913;
const head = "a".repeat(40);
const changed = "b".repeat(40);
const examples = readFileSync(
  new URL("../../../examples/ledger/ledger.jsonl", import.meta.url),
  "utf8",
);

for (const [verifiedHeadSha, headSha, value] of [
  [head, head, "accepted_untouched"],
  [head, changed, "accepted_after_edits"],
  [undefined, changed, "accepted_untouched"],
] as const) {
  it(`resolves a standalone Action ledger to ${value} (${verifiedHeadSha ? "SHA recorded" : "legacy row"})`, async () => {
    const row = parseJsonl(examples).entries.find(
      (entry) => entry.verifyOnly && entry.outcome.value === "pending",
    );
    if (!row) throw Error("No pending verification fixture");
    const cwd = mkdtempSync(join(tmpdir(), "sf-p3-26b-action-"));
    const ledgerOut = "ledger.jsonl";
    const path = join(cwd, ledgerOut);
    const errors: string[] = [];
    try {
      const entry = actionLedgerEntry(
        {
          ...row,
          workItem: { ...row.workItem, id: await workItemIdFor("github.com", repo, pr) },
        },
        verifiedHeadSha,
      );
      writeFileSync(path, exportJsonl([entry]));
      const result = await gateResolve(
        { repo, pr, outcome: "merged", headSha, ledgerOut },
        {
          cwd,
          env: {},
          out() {},
          err: (error) => errors.push(error),
          async openStore() {
            throw Error("Standalone ledger must not open a store");
          },
        },
      );
      expect(errors).toEqual([]);
      expect(result).toBe(0);
      expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
        outcome: { value, edits: Number(value === "accepted_after_edits") },
        ...(verifiedHeadSha === undefined ? {} : { verifiedHeadSha }),
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}
