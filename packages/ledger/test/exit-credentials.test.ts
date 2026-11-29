// Synthetic run events following the v1beta1 work item and gate event schemas.
import type { WorkItemCreatedPayload } from "@agentrail/contracts";
import { expect, it } from "vitest";
import { canary, matches, spellings } from "../../redteam/test/exit-credentials-canary.ts";
import {
  mineFindings,
  projectLedger,
  renderFindingsJson,
  renderFindingsMarkdown,
} from "../src/index.ts";
import { gatePass, hash, makeLog, startRun, status } from "./support.ts";

it("keeps private work-item text out of both weekly report blobs while preserving finding evidence", () => {
  const value = canary("work-item");
  const privateText = spellings(value).join("\n");
  const secrets = new Map([["private work item", value]]);
  const log = makeLog();
  const run = "r_exit52";
  const { runStream } = startRun(
    (type, stream, payload, options) => {
      if (type === "work_item.created") {
        const created = payload as WorkItemCreatedPayload;
        payload = {
          ...created,
          workItem: { ...created.workItem, title: privateText, body: privateText },
        };
      }
      return log.emit(type, stream, payload, options);
    },
    { run },
  );
  gatePass(log.emit, runStream, run, {
    pass: "p1",
    artifact: hash(1),
    trigger: "submit",
    gates: [{ gate: "tests", result: "fail", fingerprint: "tests:add" }],
    outcome: "failed",
  });
  status(log.emit, runStream, run, "running", "failed");
  expect(matches(JSON.stringify(log.events), secrets)).toEqual(["private work item"]);
  const report = mineFindings(
    projectLedger(log.events),
    { from: "2026-11-01T00:00:00Z", to: "2026-11-08T00:00:00Z" },
    { repeatedFailure: { count: 1 } },
  );
  expect(report.findings).toHaveLength(1);
  for (const bytes of [renderFindingsJson(report), renderFindingsMarkdown(report)]) {
    expect(bytes).toContain(run);
    expect(bytes).toContain("tests:add");
    expect(matches(bytes, secrets)).toEqual([]);
  }
});
