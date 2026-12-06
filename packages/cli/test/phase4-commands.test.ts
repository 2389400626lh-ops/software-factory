import { describe, expect, it } from "vitest";
import { runPhase4Command } from "../src/phase4/index.ts";

describe("Phase 4 CLI", () => {
  it("keeps the server's refusal reason in JSON mode", async () => {
    const lines: string[] = [];
    const code = await runPhase4Command(["opaque", "resolve", "ref", "--json"], {
      request: async () => ({ status: 403, body: { ok: false, error: "restricted" } }),
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
    });
    expect(code).toBe(1);
    expect(JSON.parse(lines.join(""))).toMatchObject({ status: 403, error: "restricted" });
  });
});

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll } from "vitest";

let server: ChildProcessWithoutNullStreams;
let fixture: { base: string; key: string; emptyKey: string; opaque: string };

beforeAll(async () => {
  server = spawn(process.execPath, [
    fileURLToPath(new URL("../../server/src/phase4-views/testing/listener.ts", import.meta.url)),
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

async function cli(args: string[], viewer = "factory", json = true) {
  const output: string[] = [];
  const code = await runPhase4Command(json ? [...args, "--json"] : args, {
    out: (line) => output.push(line),
    err: (line) => output.push(line),
    async request(path, body) {
      const reply = await fetch(fixture.base + path, {
        headers: { "x-test-viewer": viewer, "content-type": "application/json" },
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      });
      return { status: reply.status, body: await reply.json() };
    },
  });
  const text = output.join("");
  return { code, text, body: json ? JSON.parse(text) : undefined };
}

describe("operator commands against the authority writer", () => {
  it("shows scoped evidence, worked calibration, replay exclusions, and eligibility", async () => {
    expect((await cli(["evidence", "show", "r_perf"])).body).toMatchObject({
      domain: "perf",
      cards: [{ gates: [{ detail: "ci95=[103/100,108/100]" }] }],
    });
    expect((await cli(["calibration", "show", "perf.optimize"])).body).toMatchObject({
      series: [{ trueNegative: 3, precision: null, recall: null, kappa: null, coverage: 1 }],
    });
    expect((await cli(["replay", "compare", "comparison"])).body).toMatchObject({
      guardRegressions: 1,
      coverage: { total: 2, paired: 1, excluded: 1 },
      exclusions: [{ caseId: "case-2", candidateMissing: true }],
    });
    expect((await cli(["autonomy", "eligibility", fixture.key])).body).toMatchObject({
      fence: { mode: "auto" },
      promotion: { status: "eligible", cohort: { agreements: 1 } },
    });
    expect((await cli(["autonomy", "eligibility", fixture.emptyKey])).body).toMatchObject({
      promotion: { status: "insufficient_data", shadowAgreement: null },
    });
    for (const [group, sub] of [
      ["calibration", "show"],
      ["replay", "compare"],
    ]) {
      expect((await cli([group!, sub!, "missing"])).body).toMatchObject({
        status: "insufficient_data",
      });
    }
  });

  it("preserves exact refusal reasons and resolves opaque references only for current grants", async () => {
    for (const [viewer, status, error] of [
      ["approver", 403, "role_required"],
      ["expired", 401, "unauthenticated"],
      ["other", 403, "cross_team"],
    ] as const) {
      expect(await cli(["autonomy", "status", fixture.key], viewer)).toMatchObject({
        code: 1,
        body: { status, error },
      });
    }
    expect(
      (await cli(["autonomy", "status", fixture.key, "--policy-digest", "old"])).body,
    ).toMatchObject({
      status: 409,
      error: "stale_policy",
    });
    expect((await cli(["opaque", "resolve", fixture.opaque])).body).toMatchObject({
      runId: "r_sre",
    });
    const refused = await cli(["opaque", "resolve", fixture.opaque], "approver");
    expect(refused.body).toMatchObject({ status: 403, error: "restricted" });
    expect(refused.text).not.toContain("r_sre");
    expect((await cli(["opaque", "resolve", "sha256:" + "0".repeat(64)])).body).toMatchObject({
      status: 404,
      error: "unknown_ref",
    });
  });

  it("records an audit decision and revokes autonomy with both switch scopes", async () => {
    const key = fixture.key;
    const inbox = await cli(["audit", "list", key]);
    expect(inbox.body).toMatchObject({ entries: [{ runId: "r_perf", effect: "git.merge" }] });
    const auditId = inbox.body.entries[0].auditId as string;
    expect(
      (await cli(["audit", "decide", key, auditId, "pass", "Reviewed evidence"], "maintainer"))
        .body,
    ).toMatchObject({ eventId: expect.any(String) });
    expect((await cli(["audit", "list", key])).body).toEqual({ entries: [] });
    for (const scope of [key, "global"]) {
      const stopped = await cli(["autonomy", "kill", scope, "0", "Incident"], "factory", false);
      expect(stopped.code).toBe(0);
      expect(stopped.text).toContain("Active generation: 1");
      expect(stopped.text).toContain("Applied receipt:");
      expect((await cli(["autonomy", "resume", scope, "0", "Stale"])).body).toMatchObject({
        status: 409,
        error: "stale_authority",
      });
      expect((await cli(["autonomy", "resume", scope, "1", "Restored"])).body).toMatchObject({
        generation: 2,
        enabled: false,
        eventId: expect.any(String),
      });
    }
    expect(
      (await cli(["autonomy", "kill", "global", "2", "Unauthorized"], "admin")).body,
    ).toMatchObject({ status: 403, error: "role_required" });
    expect((await cli(["autonomy", "demote", key, "Manual review"])).body).toMatchObject({
      eventId: expect.any(String),
    });
    expect((await cli(["autonomy", "status", key])).body).toMatchObject({
      fence: { mode: "approve", teamSwitchGen: 2, globalSwitchGen: 2 },
      demotions: expect.arrayContaining([
        {
          reason: "operator",
          at: expect.any(String),
          epoch: expect.any(Number),
          eventId: expect.any(String),
        },
      ]),
    });
  });
});
