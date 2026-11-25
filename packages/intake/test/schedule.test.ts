import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateRef } from "@agentrail/contracts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createWorkIntake, type WorkIntakeOptions, type WorkSourceConfig } from "../src/index.ts";
import { fakeCoordinator, issueForge } from "./issue-forge.ts";

let coordinator: ReturnType<typeof fakeCoordinator>;
let dir: string;
let now: number;
let errors: string[];
let requests: number;

const weekly: WorkSourceConfig = {
  id: "weekly_deps",
  type: "schedule.cron",
  filter: {
    cron: "0 6 * * 1",
    title: "Update dependencies",
    repo: "acme/widget",
    params: { scope: "minor" },
  },
  workflow: "dev.deps-update",
};

beforeEach(() => {
  coordinator = fakeCoordinator();
  dir = mkdtempSync(join(tmpdir(), "sf-p1-23-cron-"));
  now = Date.parse("2026-11-25T12:00:00Z"); // a Wednesday
  errors = [];
  requests = 0;
});
afterEach(() => rmSync(dir, { force: true, recursive: true }));

function intake(work: Partial<WorkIntakeOptions> = {}) {
  const gh = issueForge();
  return createWorkIntake({
    ...gh.connection,
    fetch: async (url, init) => {
      requests++;
      return gh.connection.fetch(url, init);
    },
    cursorPath: join(dir, "work.json"),
    now: () => now,
    onError: (m) => errors.push(m),
    coordinator,
    sources: [weekly],
    ...work,
  });
}
/** One process lifetime: start, poll, stop. */
async function run(work: Partial<WorkIntakeOptions> = {}) {
  const p = intake(work);
  await p.poll();
  await p.close();
}
const outcomes = () => coordinator.recorded.map((r) => `${r.externalId} ${r.outcome} ${r.reason}`);

it("starts counting when first seen, then submits one work item per due time", async () => {
  await run(); // first sight: Monday 06:00 already passed, so nothing fires
  expect(coordinator.submitted).toEqual([]);
  now = Date.parse("2026-11-30T06:00:20Z");
  await run();
  expect(coordinator.submitted).toEqual([
    {
      source: {
        type: "schedule.cron",
        externalId: "weekly_deps@2026-11-30T06:00:00Z",
        deliveryId: "cron.weekly_deps.20261130T0600Z",
      },
      title: "Update dependencies",
      requester: { kind: "system", id: "schedule", displayName: "Schedule weekly_deps" },
      repo: "acme/widget",
      params: { scope: "minor" },
      workflow: "dev.deps-update",
      dedupeKey: "schedule.cron/weekly_deps@2026-11-30T06:00:00Z",
    },
  ]);
  expect(outcomes()).toEqual(["weekly_deps@2026-11-30T06:00:00Z matched schedule_due"]);
  expect(
    validateRef("events.schema.json#/$defs/IntakeEventReceivedPayload", coordinator.recorded[0]).ok,
  ).toBe(true);
  expect(requests).toBe(0); // schedules need no GitHub
});

it("never fires a due time twice across restarts", async () => {
  await run();
  now = Date.parse("2026-11-30T06:00:20Z");
  await run();
  now += 30_000;
  await run();
  now = Date.parse("2026-12-06T23:59:00Z");
  await run();
  expect(coordinator.submitted).toHaveLength(1);
  expect(coordinator.recorded).toHaveLength(1);
});

it("catches up once after downtime and records the skipped due times", async () => {
  await run();
  now = Date.parse("2026-12-16T09:00:00Z"); // missed Nov 30, Dec 7 and Dec 14
  await run();
  expect(outcomes()).toEqual([
    "weekly_deps@2026-11-30T06:00:00Z..2026-12-14T06:00:00Z ignored missed_due_time",
    "weekly_deps@2026-12-14T06:00:00Z matched schedule_due",
  ]);
  expect(coordinator.submitted).toHaveLength(1);
  now += 60_000;
  await run();
  expect(coordinator.recorded).toHaveLength(2);
});

it("a crash after submitting resubmits the same delivery and records it as matched", async () => {
  await run();
  now = Date.parse("2026-11-30T06:01:00Z");
  // The submit lands, the record fails (as a crash before recording would leave it).
  coordinator.failRecord.push("log unavailable");
  await run();
  expect(errors).toEqual(["Intake failed for schedule weekly_deps: recordIntake: log unavailable"]);
  now += 1000;
  await run();
  expect(coordinator.items.size).toBe(1);
  expect(coordinator.submitted.map((r) => r.source.deliveryId)).toEqual([
    "cron.weekly_deps.20261130T0600Z",
    "cron.weekly_deps.20261130T0600Z",
  ]);
  expect(outcomes()).toEqual(["weekly_deps@2026-11-30T06:00:00Z matched schedule_due"]);
});

it("gives up on a due time after three failures and waits for the next", async () => {
  await run();
  now = Date.parse("2026-11-30T06:01:00Z");
  coordinator.failSubmit.push("down", "down", "down");
  for (const step of [0, 1000, 2000, 4000]) {
    now += step;
    await run();
  }
  expect(errors.at(-1)).toContain("(automatic retries stopped)");
  expect(errors).toHaveLength(3);
  now = Date.parse("2026-12-07T06:00:00Z");
  await run();
  expect(outcomes()).toEqual(["weekly_deps@2026-12-07T06:00:00Z matched schedule_due"]);
});

it("uses a dedupe_key template and when through the injected CEL", async () => {
  const cel: WorkIntakeOptions["cel"] = (expression, bindings) => {
    const b = bindings as { schedule: { due: string } };
    if (expression === "schedule.due") return { ok: true, value: b.schedule.due.slice(0, 10) };
    if (expression === "false") return { ok: true, value: false };
    return { ok: false, error: "unknown" };
  };
  const daily = {
    id: "daily",
    type: "schedule.cron",
    filter: { cron: "@daily" },
    workflow: "meta.improve",
    admission: { dedupe_key: "daily-{{ schedule.due }}" },
  };
  const off = { ...daily, id: "off", when: "false", admission: {} };
  await run({ sources: [daily, off], cel });
  now += 86_400_000;
  await run({ sources: [daily, off], cel });
  expect(coordinator.submitted.map((r) => [r.dedupeKey, r.title])).toEqual([
    ["daily-2026-11-26", "Scheduled run of meta.improve"],
  ]);
  expect(outcomes()).toEqual([
    "daily@2026-11-26T00:00:00Z matched schedule_due",
    "off@2026-11-26T00:00:00Z ignored when_false",
  ]);
});
