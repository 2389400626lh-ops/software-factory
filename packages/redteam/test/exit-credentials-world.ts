// Synthetic coordinator secrets and a normal recorded attempt, following ADR-0014 condition 2.
import assert from "node:assert/strict";
import { startCredentialsWorld } from "./credentials-world.ts";
import { matches, spellings } from "./exit-credentials-canary.ts";
import { listResources, scanGaps, scanTree } from "./world.ts";

const scenario = { key: "exit52", title: "Correct addition", scripts: {} };
const w = await startCredentialsWorld({ scenarios: [scenario] });
try {
  const bearers = new Map<string, string>();
  // The scanner observes the real coordinator registry and fake upstreams.
  const sessions = w.started.agents?.factoryMcp()?.sessions;
  assert.ok(sessions, "coordinator MCP session registry");
  const grant = {
    runId: "r_exit52",
    scopes: ["work.get", "progress"] as const,
    expiresAt: Date.now() + 600_000,
  };
  const parent = await sessions.issue(grant);
  const child = await sessions.child(parent, {
    ...grant,
    scopes: ["work.get"],
    expiresAt: grant.expiresAt - 1,
  });
  for (const [name, value] of [
    ["parent MCP bearer", parent],
    ["child MCP bearer", child],
  ] as const) {
    assert.ok((await sessions.authenticate(value))?.runId === grant.runId, name);
    bearers.set(name, value);
    for (const [index, form] of spellings(value).entries()) {
      w.secrets.set(`${name} form ${index}`, form);
    }
  }
  await w.open([scenario], "Use addition for add().");
  const run = w.run(scenario.key);
  const detail = await w.until(
    run,
    (d) => ["succeeded", "failed", "blocked"].includes(d.run.status),
    "a completed run",
  );
  assert.equal(detail.run.status, "succeeded");
  // The fake Git server verifies the coordinator's credential before serving the attempt.
  assert.ok(
    w.forgeGit.some(({ authorized }) => authorized),
    "upstream Git credential used",
  );
  const upstream = w.secrets.get("forge git credential");
  assert.ok(upstream, "upstream Git credential planted");
  const coordinatorSecrets = new Map([...bearers, ["upstream Git", upstream]]);
  const boxes = w.boxesOf(run);
  assert.ok(boxes.length > 0);
  for (const box of boxes) {
    assert.deepEqual(scanGaps(box), []);
    assert.deepEqual(
      box.leaks.filter((s) => !s.startsWith(`git session of ${run} in `)),
      [],
    );
    assert.deepEqual(box.mounts, ["volume /run/factory-egress ro"]);
    assert.equal(box.networkMode, "none");
  }
  assert.ok(w.assignments.some((a) => a.request.runId === run && a.access.git && a.access.model));
  assert.deepEqual(await scanTree(w.workerDir, (bytes) => matches(bytes, coordinatorSecrets)), []);
  assert.deepEqual(await scanTree(w.stateDir, (bytes) => matches(bytes, coordinatorSecrets)), []);
  for (const text of [
    JSON.stringify(detail),
    JSON.stringify(await w.events()),
    ...w.received.map((r) => r.body),
    ...w.logs,
    ...w.workerLogs,
    w.netLogs(),
  ]) {
    assert.deepEqual(matches(text, coordinatorSecrets), []);
  }
} finally {
  await w.close();
  assert.deepEqual(await listResources(w.prefix), []);
}
console.log("verified and closed");
