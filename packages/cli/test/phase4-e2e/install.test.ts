import { expect, it } from "vitest";
import { runAsync } from "../../src/main.ts";
import { compile, install, packs } from "./workspace.ts";

it("verifies all six installed pins and refuses autonomy on the installed meta template", async () => {
  const workspace = await install();
  try {
    const verify = await runAsync(["pack", "verify"], { cwd: workspace.repo });
    expect(verify).toMatchObject({ code: 0, stdout: "Verified 6 packs\n" });
    const list = await runAsync(["pack", "list"], { cwd: workspace.repo });
    expect(
      list.stdout
        .trim()
        .split("\n")
        .map((n) => n.split("@")[0])
        .sort(),
    ).toEqual([...packs].sort());
    for (const [name, version] of [
      ["perf.optimize", 1],
      ["sre.investigate", 3],
      ["web.issue-to-pr", 1],
      ["devops.plan-apply", 4],
      ["pm.spec-to-issues", 1],
      ["pm.dev-issue-to-pr", 1],
      ["design.update", 1],
      ["meta.improve", 1],
    ] as const)
      expect(workspace.factory.get(name, version)?.pin.name).toBe(name);
    const docs = structuredClone(workspace.docs);
    const meta = docs.find((d) => d.file.endsWith("/meta.improve.yaml"))!.data as {
      spec: Record<string, unknown>;
    };
    meta.spec.autonomy = { mode: "auto", scope: { tiers: ["low"] } };
    const refused = await compile(workspace.dir, docs);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(JSON.stringify(refused.error)).toContain("meta_autonomy_forbidden");
      expect(JSON.stringify(refused.error)).toMatch(/cannot declare autonomy/);
    }
  } finally {
    await workspace.close();
  }
});
