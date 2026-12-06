import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Overview,
  operatorRequest,
  type Receipt,
  type ScopeStatus,
} from "../src/phase4/client.ts";
import {
  AutonomySummary,
  OperatorLookupResult,
  ReceiptView,
} from "../src/phase4/OperatorScreen.tsx";

let server: ChildProcessWithoutNullStreams;
let fixture: { base: string; key: string; emptyKey: string; opaque: string };

beforeAll(async () => {
  server = spawn(process.execPath, [
    fileURLToPath(
      new URL("../../../packages/server/src/phase4-views/testing/listener.ts", import.meta.url),
    ),
  ]);
  const stdout = createInterface({ input: server.stdout });
  const stderr: string[] = [];
  server.stderr.on("data", (chunk) => stderr.push(String(chunk)));
  try {
    const line = await Promise.race([
      once(stdout, "line").then(([line]) => line as string),
      once(server, "exit").then(() => {
        throw Error(stderr.join(""));
      }),
    ]);
    fixture = JSON.parse(line);
  } finally {
    stdout.close();
  }
}, 20000);

afterAll(async () => {
  if (server?.exitCode === null) {
    const exit = once(server, "exit");
    server.stdin.end();
    await exit;
  }
});

const request = (viewer = "factory") =>
  operatorRequest((path, init) => {
    const headers = new Headers(init?.headers);
    headers.set("x-test-viewer", viewer);
    return fetch(fixture.base + path, { ...init, headers });
  });
const autonomy = () => `/autonomy/${encodeURIComponent(fixture.key)}`;
const renderLookup = (path: string, result: Record<string, unknown>) =>
  renderToStaticMarkup(createElement(OperatorLookupResult, { path, result }));

describe("workflow operations web views", () => {
  it("renders workflow evidence and blinds approver-only screens", async () => {
    const read = request("approver");
    const index = await read<Overview>();
    expect(index).toMatchObject({ operator: false, scopes: [], canReadRestricted: false });
    const evidence = await read<Record<string, unknown>>("/evidence/r_perf");
    expect(renderLookup("/evidence", evidence)).toContain("ci95=[103/100,108/100]");
    const status = await request()<ScopeStatus>(autonomy());
    expect(
      renderToStaticMarkup(createElement(AutonomySummary, { status, operator: index.operator })),
    ).toBe("");
    const ops = renderToStaticMarkup(createElement(AutonomySummary, { status, operator: true }));
    expect(ops).toContain("Promotion eligibility");
    expect(ops).toContain("Shadow agreement");
    await expect(read(autonomy())).rejects.toThrow("role_required");
    await expect(read("/evidence/r_sre")).rejects.toThrow("restricted");
    expect(await request()("/opaque-refs/" + fixture.opaque)).toMatchObject({ runId: "r_sre" });
    await expect(read("/opaque-refs/" + fixture.opaque)).rejects.toThrow(/^restricted$/);
  });

  it("displays supported reports and distinguishes empty and undefined data", async () => {
    const read = request();
    const calibration = await read<Record<string, unknown>>("/calibration/perf.optimize");
    expect(renderLookup("/calibration", calibration)).toContain("Unavailable");
    expect(calibration).toMatchObject({
      series: [
        {
          trueNegative: 3,
          caseCount: 3,
          classPrevalence: 0,
          coverage: 1,
          precision: null,
          recall: null,
          kappa: null,
        },
      ],
    });
    const replay = await read<Record<string, unknown>>("/replay/comparison");
    expect(renderLookup("/replay", replay)).toContain("Guard regressions");
    expect(replay).toMatchObject({ coverage: { paired: 1, excluded: 1 }, guardRegressions: 1 });
    const empty = await read<ScopeStatus>(`/autonomy/${fixture.emptyKey}/eligibility`);
    expect(empty.promotion).toMatchObject({ status: "insufficient_data", shadowAgreement: null });
    expect(await read("/calibration/missing")).toEqual({ status: "insufficient_data", series: [] });
    expect(await read("/replay/missing")).toEqual({ status: "insufficient_data" });
  });

  it("rechecks scope and authority and returns receipts from audit and autonomy writes", async () => {
    const operate = request();
    await expect(request("expired")(autonomy())).rejects.toThrow("unauthenticated");
    await expect(request("other")(autonomy())).rejects.toThrow("cross_team");
    await expect(operate(autonomy() + "?policyDigest=old")).rejects.toThrow("stale_policy");
    const state = await operate<ScopeStatus>(autonomy());
    const audit = `/audit/${fixture.key}`;
    const inbox = await operate<{ entries: { auditId: string }[] }>(audit);
    expect(inbox.entries).toHaveLength(1);
    await expect(
      operate(audit + "/decide", {
        auditId: inbox.entries[0]?.auditId,
        outcome: "fail",
        reason: "Recorded review",
        policyDigest: state.fence.policyDigest,
      }),
    ).resolves.toMatchObject({ eventId: expect.any(String) });
    expect(await operate(audit)).toEqual({ entries: [] });
    expect(await operate(autonomy())).toMatchObject({
      fence: { mode: "approve" },
      demotions: [{ reason: "failed_audit" }],
    });
    await expect(
      operate(autonomy() + "/demote", { expectedFence: state.fence, reason: "Old screen" }),
    ).rejects.toThrow("stale_authority");
    for (const target of [state.target, { kind: "global" }]) {
      const receipt = await operate<Receipt>("/switch", {
        target,
        reason: "Incident",
        enabled: true,
        expectedGeneration: 0,
      });
      expect(receipt).toMatchObject({ generation: 1, enabled: true });
      expect(typeof receipt.eventId).toBe("string");
      const applied = renderToStaticMarkup(createElement(ReceiptView, { receipt }));
      expect(applied).toContain(receipt.eventId);
      expect(applied).toContain("Active generation 1");
    }
    expect(await operate()).toMatchObject({ factorySwitch: { generation: 1, enabled: true } });
    expect(await operate(autonomy())).toMatchObject({
      workflowSwitchActive: true,
      globalSwitchActive: true,
      fence: { teamSwitchGen: 1, globalSwitchGen: 1 },
    });
  });
});
