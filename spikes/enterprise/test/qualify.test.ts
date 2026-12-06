import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { root } from "../src/fixtures.ts";
import { liveVariables, runLive } from "../src/live.ts";
import { capabilities } from "../src/matrix.ts";
import { qualificationPassed, runEnterpriseQualification } from "../src/qualify.ts";

const exec = promisify(execFile);

it("reports each capability and keeps every unconfigured live gate disabled", async () => {
  const r = await runEnterpriseQualification({ live: true, env: {} });
  expect(r.schemaVersion).toBe("enterprise-qualification/v1");
  expect(Number.isFinite(Date.parse(r.generatedAt))).toBe(true);
  expect([r.runtime, r.platform, r.arch].every(Boolean)).toBe(true);
  expect(r.capabilities.map((c) => c.capability).sort()).toEqual(
    [
      "nats",
      "kubernetes",
      "residency",
      "scim",
      "forges",
      "jira",
      "teams",
      "id-jag",
      "native-macos",
      "native-windows",
      "model-withdrawal",
      "temporal",
      "change-groups",
      "solo-absence",
    ].sort(),
  );
  for (const c of r.capabilities) {
    expect(c).toMatchObject({ liveStatus: "skipped", enabled: false, cleanup: { ok: true } });
    expect(c.fixtureStatus, c.observations.join("\n")).toBe("pass");
    expect(Object.keys(c.versions).length).toBeGreaterThan(1);
    expect(c.observations.length).toBeGreaterThan(0);
    expect(c.skips[0]).toContain("unconfigured");
  }
  expect(qualificationPassed(r, new Set())).toBe(true);
  expect(qualificationPassed(r, new Set(["nats"]))).toBe(false);
}, 300000);

it("emits JSON and exits one when a required capability lacks live evidence", async () => {
  const args = [
    join(root, "spikes/enterprise/scripts/qualify.ts"),
    "--json",
    "--require",
    "nats,temporal",
  ];
  try {
    await exec(process.execPath, args, {
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      timeout: 240000,
    });
  } catch (error) {
    const e = error as { code: number; stdout: string };
    expect(e.code).toBe(1);
    const r = JSON.parse(e.stdout);
    expect(r.capabilities).toHaveLength(capabilities.length);
    expect(
      r.capabilities.every(
        (c: { fixtureStatus: string; enabled: boolean }) =>
          c.fixtureStatus === "pass" && !c.enabled,
      ),
    ).toBe(true);
    return;
  }
  throw Error("CLI accepted skipped live gates");
}, 300000);
it("requires measured checks and verified live cleanup without copying target or driver errors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf13-live-"));
  try {
    const vars = liveVariables("nats"),
      driver = join(dir, "driver.mjs");
    await writeFile(
      driver,
      `export async function probe(target){
 if(target==="test-token-throw")throw Error(target);
 return {capability:"nats",versions:{nats:"2.12.0"},checks:{"https-retry":true,"duplicate-notice":target!=="test-token-missing","tenant-acl":true}};
 }
 export async function cleanup(target){return target!=="test-token-dirty"}`,
    );
    for (const [target, status, clean] of [
      ["test-token-ok", "pass", true],
      ["test-token-dirty", "fail", false],
      ["test-token-missing", "fail", true],
      ["test-token-throw", "fail", true],
    ] as const) {
      const env = { [vars.target]: target, [vars.driver]: driver };
      expect((await runLive("nats", false, env)).status).toBe("skipped");
      const live = await runLive("nats", true, env);
      expect(live).toMatchObject({ status, clean });
      expect(JSON.stringify(live)).not.toContain("test-token");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
