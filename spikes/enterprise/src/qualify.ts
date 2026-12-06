import { runFixtures, runtime, runtimeVersion } from "./fixtures.ts";
import { runLive } from "./live.ts";
import { type Capability, capabilities, matrix } from "./matrix.ts";

export async function runEnterpriseQualification(
  options: { live?: boolean; env?: NodeJS.ProcessEnv } = {},
) {
  const rows = [];
  for (const capability of capabilities) {
    const fixture = await runFixtures(capability);
    const live = await runLive(capability, options.live === true, options.env ?? process.env);
    const cleanup = {
      ok: fixture.clean && live.clean,
      fixture: fixture.clean,
      live: live.status === "skipped" ? null : live.clean,
    };
    rows.push({
      capability,
      gate: matrix[capability].gate,
      fixtureStatus: fixture.ok ? ("pass" as const) : ("fail" as const),
      liveStatus: live.status,
      enabled: fixture.ok && live.status === "pass" && cleanup.ok,
      versions: { ...fixture.versions, ...live.versions },
      observations: [...fixture.observations, ...live.observations],
      skips: live.skips,
      cleanup,
    });
  }
  return {
    schemaVersion: "enterprise-qualification/v1" as const,
    runtime: runtime + " " + runtimeVersion,
    platform: process.platform,
    arch: process.arch,
    generatedAt: new Date().toISOString(),
    capabilities: rows,
  };
}
export function qualificationPassed(
  report: Awaited<ReturnType<typeof runEnterpriseQualification>>,
  required: ReadonlySet<Capability>,
) {
  return report.capabilities.every(
    (r) =>
      r.fixtureStatus === "pass" &&
      r.liveStatus !== "fail" &&
      r.cleanup.ok &&
      (!required.has(r.capability) || r.enabled),
  );
}
