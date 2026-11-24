/**
 * The parts of the test kit that do not need a test runner: fixtures, the
 * fake harness and its subject, process-free replay, and the invariant
 * checker. Scripts (the spike, the golden updater) import this, not `./index.ts`,
 * which pulls in `vitest`.
 */
export type { FakeExecSubjectOptions } from "./fake-subject.ts";
export { fakeExecSubject, TEST_PRICE_TABLE } from "./fake-subject.ts";
export type { FixtureManifest, FixtureScenario, FixtureTurn } from "./fixtures.ts";
export {
  FAKE_HARNESS_PATH,
  FIXTURES_DIR,
  fixtureLines,
  fixtureScenario,
  loadManifest,
  MANIFEST_PATH,
} from "./fixtures.ts";
export type { TurnTranscript } from "./invariants.ts";
export { checkEventInvariants, collect, runOneTurn } from "./invariants.ts";
export type { ReplayOptions, ReplayResult } from "./replay.ts";
export { mapperFor, replayTurn } from "./replay.ts";
