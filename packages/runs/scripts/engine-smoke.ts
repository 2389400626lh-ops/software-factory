// Run against the lead's merged checkout or a read-only P0-02 checkout.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runDomain } from "../src/index.ts";
import { driver, user } from "../test/fixture.ts";

const checkout = process.argv[2];
if (!checkout)
  throw Error("Pass the path to the checkout containing packages/core and packages/store");
const source = (pkg: string) =>
  pathToFileURL(resolve(checkout, "packages", pkg, "src", "index.ts")).href;
const { engine } = await import(source("core"));
const { openSqlite } = await import(source("store"));
// The entry point picks the SQLite driver for its runtime (ADR-0007).
const { open } = await import(
  pathToFileURL(
    resolve(
      checkout,
      "packages",
      "store",
      "src",
      process.versions.bun ? "sqlite-bun.ts" : "sqlite-node.ts",
    ),
  ).href
);
const store = await openSqlite(open, ":memory:");
try {
  let now = 0;
  const coordinator = engine(store, "local", runDomain, () => now);
  const run = driver();
  run.verify();
  run.pass();
  run.send({ type: "approve", hash: "a" }, user("bob"));
  run.effect();
  run.send({ type: "effect_completed", hash: "a" });
  run.send({ type: "gate_result", hash: "a", gate: "ci", result: { kind: "pass" } });
  run.send({ type: "finish_verification", hash: "a" });
  const stream = "run:example";
  for (const { actor, payload: body } of run.log) {
    now = body.at;
    const receipt = await coordinator.handle({ key: String(body.revision), stream, actor, body });
    assert.equal(receipt.ok, true);
    assert.equal(receipt.ids.length, 1);
  }
  assert.deepEqual((await coordinator.projections(stream)).runs, run.s);
  assert.equal((await coordinator.replay()).matches, true);
  console.log(`SQLite replay matched ${run.log.length} events through ${run.s.status}`);
} finally {
  await store.close();
}
