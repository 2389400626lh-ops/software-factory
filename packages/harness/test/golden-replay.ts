/** Shared by the golden test and the script that regenerates the goldens. */
import { fileURLToPath } from "node:url";
import type { FixtureScenario, ReplayResult } from "../src/testkit/support.ts";
import { fixtureLines, replayTurn } from "../src/testkit/support.ts";

export function goldenPath(scenario: string, turnIndex: number): string {
  const name = `${scenario.replace("/", ".")}.turn${turnIndex + 1}.events.json`;
  return fileURLToPath(new URL(`../fixtures/golden/${name}`, import.meta.url));
}

export function goldenReplay(scenario: FixtureScenario, turnIndex: number): ReplayResult {
  const turn = scenario.turns[turnIndex];
  if (!turn) throw new Error(`${scenario.name} has no turn ${turnIndex + 1}`);
  return replayTurn({
    harness: scenario.harness,
    lines: fixtureLines(turn.stdout),
    turn: turnIndex + 1,
    ...(turnIndex > 0 ? { resumeSessionId: scenario.sessionId } : {}),
  });
}
