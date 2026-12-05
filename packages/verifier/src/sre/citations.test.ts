import { createHash } from "node:crypto";
import { digestOfSync } from "@agentrail/gates";
import { expect, it } from "vitest";
import { fakeChange, gateContext } from "../../test/harness.ts";
import { citationsResolveEvaluator, type IncidentReport, runbookDryRunEvaluator } from "./index.ts";
import { handoffSecretScanEvaluator } from "./scan.ts";

const scope = { tenant: "acme", team: "sre", incident: "incident-1" };
const principalId = "investigator";
const grant = { ...scope, principalId, retained: true, canReadRestricted: true };
const citation = { call_hash: digestOfSync("call"), result_hash: digestOfSync("response") };
const report: IncidentReport = {
  confidence: "high",
  needs_code_fix: false,
  claims: [{ text: "restricted incident text", citations: [citation] }],
};
const record = {
  scope,
  grant,
  tool: "datadog.search_logs",
  permission: "read_only",
  callHash: citation.call_hash,
  resultHash: citation.result_hash,
};
function run(call: typeof record | undefined, incident = report, hash = digestOfSync(incident)) {
  const evaluator = citationsResolveEvaluator({
    incident: async () => ({ scope, principalId, grant, report: incident }),
    call: async () => call,
  });
  expect(evaluator.cache).toBe("never");
  return evaluator.evaluate(
    gateContext(
      { kind: "builtin.citations_resolve", enforcement: "hard_mandatory" },
      {
        change: { ...fakeChange, artifactHash: hash },
      },
    ),
  );
}

it("resolves every claim against recorded read-only calls and exact results", async () => {
  expect((await run(record)).result).toBe("pass");
  for (const bad of [
    undefined,
    { ...record, scope: { ...scope, team: "cross-team" } },
    { ...record, resultHash: digestOfSync("other") },
    { ...record, tool: "datadog.edit_monitor" },
    { ...record, permission: "write" },
    { ...record, callHash: digestOfSync("wrong") },
  ]) {
    expect((await run(bad)).result).toBe("fail");
  }
  expect(
    (
      await run(record, {
        ...report,
        claims: [...report.claims, { text: "unsupported", citations: [] }],
      })
    ).result,
  ).toBe("fail");
  expect((await run(record, report, digestOfSync("other incident report"))).result).toBe("fail");
});

it("fails closed on cross-team, cross-incident, revoked or deleted evidence without quoting it", async () => {
  for (const change of [
    { team: "dev" },
    { tenant: "other" },
    { incident: "other" },
    { retained: false },
    { canReadRestricted: false },
    { principalId: "other" },
  ]) {
    const outcome = await run({ ...record, grant: { ...grant, ...change } });
    expect(outcome.result).toBe("fail");
    expect(JSON.stringify(outcome)).not.toContain(report.claims[0]?.text);
  }
});

it("checks preview attestations against the artifact under review", async () => {
  const hash = digestOfSync("reproduction");
  const ctx = gateContext(
    { kind: "builtin.sre_handoff_secret_scan", enforcement: "hard_mandatory" },
    {
      change: { ...fakeChange, artifactHash: hash },
    },
  );
  expect((await runbookDryRunEvaluator(async () => ({ hash })).evaluate(ctx)).result).toBe("pass");
  expect(
    (await runbookDryRunEvaluator(async () => ({ hash: digestOfSync("drift") })).evaluate(ctx))
      .result,
  ).toBe("fail");
});

it("runs the pinned scanner against the complete derivative before recording a hash-bound pass", async () => {
  const bytes = new TextEncoder().encode('{"steps":["restricted fixture"]}');
  const hash = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const spec = { kind: "builtin.sre_handoff_secret_scan", enforcement: "hard_mandatory" } as const;
  const ctx = gateContext(spec, {
    change: { ...fakeChange, artifactHash: hash },
    artifacts: { read: async () => bytes },
  });
  let detected = false;
  const written: Uint8Array[] = [];
  const recorded: string[] = [];
  const evaluator = handoffSecretScanEvaluator(digestOfSync("schema"), {
    async open() {
      return {
        installScanner: async () => {},
        writeFile: async (_rev, path, data) => {
          if (path === "input/reproduction.json") written.push(data);
        },
        exec: async () => ({
          code: detected ? 3 : 0,
          reason: "exit",
          stdout: "",
          stderr: "",
          durationMs: 0,
        }),
        readFile: async () =>
          new TextEncoder().encode(detected ? '[{"path":"reproduction.json","line":1}]' : "[]"),
        dispose: async () => {},
      };
    },
    async record(_, proof) {
      recorded.push(proof.hash);
      return digestOfSync(proof);
    },
  });
  expect((await evaluator.evaluate(ctx)).result).toBe("pass");
  detected = true;
  expect((await evaluator.evaluate(ctx)).result).toBe("fail");
  expect((await evaluator.evaluate({ ...ctx, artifacts: { read: async () => null } })).result).toBe(
    "fail",
  );
  expect(
    (await evaluator.evaluate({ ...ctx, artifacts: { read: async () => new Uint8Array(1) } }))
      .result,
  ).toBe("fail");
  expect(written).toEqual([bytes, bytes]);
  expect(recorded).toEqual([hash]);
});
