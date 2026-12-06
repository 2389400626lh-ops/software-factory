#!/usr/bin/env bun
import { type Capability, capabilities } from "../src/matrix.ts";
import { qualificationPassed, runEnterpriseQualification } from "../src/qualify.ts";

async function main(args: string[]) {
  let live = false,
    json = false;
  const required = new Set<Capability>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--live") live = true;
    else if (arg === "--json") json = true;
    else if (arg === "--require") {
      for (const name of (args[++i] ?? "").split(",")) {
        const cap = capabilities.find((cap) => cap === name);
        if (!cap) return usage();
        required.add(cap);
      }
    } else return usage();
  }
  const report = await runEnterpriseQualification({ live });
  if (json) console.log(JSON.stringify(report, null, 2));
  else
    for (const r of report.capabilities) {
      console.log(
        r.capability +
          "  fixtures=" +
          r.fixtureStatus +
          "  live=" +
          r.liveStatus +
          "  enabled=" +
          r.enabled +
          "  cleanup=" +
          r.cleanup.ok,
      );
      for (const note of [...r.observations, ...r.skips]) console.log("  " + note);
    }
  return qualificationPassed(report, required) ? 0 : 1;
}
function usage() {
  console.error("Usage: qualify.ts [--json] [--live] [--require " + capabilities.join(",") + "]");
  return 2;
}
process.exitCode = await main(process.argv.slice(2));
