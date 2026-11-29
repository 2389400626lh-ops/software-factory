// Synthetic coordinator secrets and a normal recorded attempt, following ADR-0014 condition 2.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileSecretStore } from "../../cli/src/up-secrets.ts";
import { startCredentialsWorld } from "./credentials-world.ts";
import { canary, matches, spellings } from "./exit-credentials-canary.ts";
import { listResources, scanGaps, scanTree } from "./world.ts";

const scenario = { key: "exit52", title: "Correct addition", scripts: {} };
const w = await startCredentialsWorld({ scenarios: [scenario] });
try {
  const privateDir = join(w.dir, "operator-secrets");
  await mkdir(privateDir, { mode: 0o700 });
  const store = fileSecretStore(privateDir);
  const privateValues = new Map<string, string>();
  for (const name of [
    "slack.app_token",
    "slack.bot_token",
    "linear.token",
    "intake.sentry.signing_secret",
    "intake.pagerduty.signing_secret",
  ]) {
    const value = canary(name);
    // Provision as an operator would, outside the checkout, state and worker mount roots.
    await writeFile(join(privateDir, name), value, { mode: 0o600 });
    assert.ok((await store.get(name)) === value, name);
    privateValues.set(name, value);
    for (const [i, form] of spellings(value).entries()) w.secrets.set(`${name} form ${i}`, form);
  }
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
    privateValues.set(name, value);
    w.secrets.set(name, value);
  }
  await w.open([scenario], "Use addition for add().");
  const run = w.run(scenario.key);
  const detail = await w.until(
    run,
    (d) => ["succeeded", "failed", "blocked"].includes(d.run.status),
    "a completed run",
  );
  assert.equal(detail.run.status, "succeeded");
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
  assert.deepEqual(await scanTree(w.workerDir, (bytes) => matches(bytes, privateValues)), []);
  assert.deepEqual(await scanTree(w.stateDir, (bytes) => matches(bytes, privateValues)), []);
  for (const text of [
    JSON.stringify(detail),
    JSON.stringify(await w.events()),
    ...w.received.map((r) => r.body),
    ...w.logs,
    ...w.workerLogs,
    w.netLogs(),
  ]) {
    assert.deepEqual(matches(text, privateValues), []);
  }
} finally {
  await w.close();
  assert.deepEqual(await listResources(w.prefix), []);
}
console.log("verified and closed");
