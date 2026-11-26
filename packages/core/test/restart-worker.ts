// A coordinator process for restart.test.ts. It decides three notes, each posted by an effect
// whose receiver gives a different guarantee (ADR-0018), and delivers them. With a stage name it
// parks there and is killed; with "recover" it is the restart, and prints what it finds.
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openPostgres, openSqlite } from "@agentrail/store";
import type { Attempted, Delivery, Effect } from "../src/index.ts";
import { add, authority, coordinator, log, notes, pendingKeys, sync } from "./notes.ts";
import { sqliteOpen } from "./stores.ts";

const [root, backend, schema, stage] = process.argv.slice(2);
if (!root) throw Error("missing test directory");
const dir: string = root;
/** This process's own clock when it started: what a wait after a restart is timed from. */
const opened = Date.now();
/** How long a lookup waits for an interrupted call to settle. Two minutes in production. */
const AMBIGUITY_MS = 300;
const KINDS = ["idempotent", "lookup", "notify"] as const;

// stdout is a barrier. The parent sends SIGKILL while the child is parked.
async function checkpoint(name: string) {
  if (stage !== name) return;
  process.stdout.write(`READY ${name}\n`);
  await new Promise(() => setInterval(() => {}, 60000));
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const db =
  backend === "sqlite"
    ? await openSqlite(sqliteOpen, join(dir, "factory.db"))
    : await openPostgres({
        connectionString: process.env.SF_TEST_POSTGRES_URL,
        options: `-c search_path=${schema}`,
      });
const app = coordinator(db, Date.now);
const kindOf = (effect: Effect) => String(effect.request);

async function deliver(effect: Effect, delivery: Delivery) {
  const kind = kindOf(effect);
  appendFileSync(join(dir, `calls-${kind}`), `${delivery.attempt}\n`);
  await checkpoint(`claimed:${kind}`);
  if (kind === "idempotent") {
    // The receiver refuses a repeat by its key: creating the directory twice is one directory.
    try {
      mkdirSync(join(dir, `done-${delivery.effect}`));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  } else if (kind === "lookup") {
    // The receiver has no key: the driver looks for an earlier post before it posts.
    if (!existsSync(join(dir, "marker"))) {
      // The request has left; the provider hasn't committed it yet.
      await checkpoint("sent:lookup");
      appendFileSync(join(dir, "posts"), "post\n");
      writeFileSync(join(dir, "marker"), "");
    }
  } else appendFileSync(join(dir, "notified"), "sent\n");
  await checkpoint(`acted:${kind}`);
  return { kind, attempt: delivery.attempt };
}
/** A lookup lets an unfinished earlier call settle first, timed on this process's own clock. */
function defer(effect: Effect, attempts: readonly Attempted[]) {
  const last = attempts.at(-1);
  if (kindOf(effect) !== "lookup" || !last || last.endedAt !== undefined) return undefined;
  return Math.max(last.startedAt, last.interrupted ? opened : 0) + AMBIGUITY_MS;
}

try {
  // The restart sends the same commands again: their receipts answer.
  for (const kind of KINDS) {
    const decided = await app.handle(add(`c-${kind}`, kind));
    if (!decided.ok) throw Error(decided.error);
  }
  await checkpoint("committed");
  for (;;) {
    const result = await app.dispatch(deliver, 50, { defer });
    if (result.status === "recorded") {
      const kind = KINDS[Number(result.key.split(":")[1]) - 1];
      await checkpoint(`recorded:${kind}`);
    } else if (result.status === "deferred") {
      process.stdout.write(`DEFERRED ${result.key}\n`);
      await sleep(Math.max(0, result.until - Date.now()));
    } else if (result.status === "idle") {
      if (!(await pendingKeys(db)).some((row) => row.startsWith("effect "))) break;
      await sleep(10);
    }
  }
  if (stage === "recover") {
    while (await app.fireTimer());
    // The log the restart leaves still chains: a replica takes every commit of it.
    const copy = await openSqlite(sqliteOpen, ":memory:");
    const replica = (await import("../src/index.ts")).engine(copy, "copy", notes, Date.now, {
      role: "replica",
    });
    await replica.follow(authority("writer"));
    await sync(app, replica);
    const attempts: Record<string, unknown> = {};
    for (const [i, kind] of KINDS.entries())
      attempts[kind] = await app.attempts(`post-writer:${i + 1}`);
    process.stdout.write(
      `RESULT ${JSON.stringify({
        history: await app.history(),
        commits: (await log(app)).length,
        attempts,
        pending: await pendingKeys(db),
        replay: (await app.replay()).matches,
        replica:
          JSON.stringify(await replica.history()) === JSON.stringify(await app.history()) &&
          JSON.stringify(await pendingKeys(copy)) === JSON.stringify(await pendingKeys(db)),
      })}\n`,
    );
    await copy.close();
  }
} finally {
  await db.close();
}
