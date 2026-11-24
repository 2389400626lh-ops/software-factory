/**
 * Test kit for harness drivers: the conformance suite, the fake harness and
 * its fixtures, a process-free replay, and the event invariant checker.
 * Imports `vitest`; use it from tests only.
 */
export type {
  ConformanceScenario,
  ConformanceSubject,
  ScenarioSetup,
  TestApi,
  TurnTranscript,
} from "./conformance.ts";
export { runHarnessConformance, runOneTurn } from "./conformance.ts";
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
export { checkEventInvariants, collect } from "./invariants.ts";
export type { ReplayOptions, ReplayResult } from "./replay.ts";
export { mapperFor, replayTurn } from "./replay.ts";
