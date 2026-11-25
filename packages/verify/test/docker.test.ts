/**
 * The pipeline with the Docker verifier: a labeled PR on a local fixture repository, served by
 * the fake GitHub, verified in containers named sf-p1-12-verifier-*. Skips (visibly) without
 * Docker, except in CI, where a missing daemon fails the suite.
 */
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { validate } from "@agentrail/contracts";
import { projectLedger } from "@agentrail/ledger";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  baseConfigLoader,
  createPullRequestVerifier,
  memoryVerifyLog,
  type VerifyResult,
} from "../src/index.ts";
import {
  type FixtureRepo,
  factoryFiles,
  fakeGitHub,
  fakePull,
  fixtureRepo,
  parseFactoryDir,
  SLUG,
} from "./support.ts";

const exec = promisify(execFile);
const PREFIX = "sf-p1-12-verifier";
const docker =
  spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 15_000 }).status === 0;
const suite = docker || process.env.CI === "true" ? describe : describe.skip;
if (!docker && process.env.CI !== "true")
  console.warn(
    "packages/verify docker.test.ts: skipped, no Docker daemon (CI=true makes this fail)",
  );

async function leftovers(): Promise<string[]> {
  const { stdout } = await exec("docker", [
    "ps",
    "-a",
    "--filter",
    `name=${PREFIX}`,
    "--format",
    "{{.Names}}",
  ]);
  return stdout.split("\n").filter(Boolean);
}

async function removeLeftovers() {
  if (!docker) return;
  const names = await leftovers().catch(() => []);
  if (names.length > 0) await exec("docker", ["rm", "--force", ...names]).catch(() => undefined);
}

const outcomeOf = (result: VerifyResult) => {
  if (!result.ok) throw new Error(result.error);
  if (result.value.status !== "verified")
    throw new Error(`${result.value.reason}: ${result.value.detail}`);
  return result.value;
};

suite("verify pipeline with the Docker verifier", () => {
  let repo: FixtureRepo;
  beforeEach(async () => {
    repo = await fixtureRepo("sf-p1-12-docker-");
  });
  afterEach(async () => {
    await repo.dispose();
    await removeLeftovers();
  });
  afterAll(removeLeftovers);

  it("runs the gates in containers, publishes the evidence card and leaves no container behind", async () => {
    const base = await repo.commit(factoryFiles());
    const good = await repo.commit({ "src/app.txt": "two\n" });
    await repo.checkout(base);
    const bad = await repo.commit({ "status.txt": "broken\n" });
    const gh = await fakeGitHub(repo, [
      await fakePull(repo, { number: 21, base, head: good, labels: ["factory:verify"] }),
      await fakePull(repo, { number: 22, base, head: bad, labels: ["factory:verify"] }),
    ]);
    const log = memoryVerifyLog("docker-test");
    try {
      const verify = createPullRequestVerifier({
        github: gh.client(),
        loadConfig: baseConfigLoader(parseFactoryDir),
        log,
        verifier: { isolation: "docker", containerPrefix: PREFIX },
      });
      const signal = AbortSignal.timeout(600_000);
      const passed = outcomeOf(await verify({ repo: SLUG, number: 21 }, { signal }));
      expect(passed.outcome).toBe("satisfied");
      const failed = outcomeOf(await verify({ repo: SLUG, number: 22 }, { signal }));
      expect(failed.outcome).toBe("failed");

      expect(gh.seed.checks?.map((c) => [c.head_sha, c.conclusion])).toEqual([
        [good, "success"],
        [bad, "failure"],
      ]);
      const tests = log.events.filter(
        (e) => e.type === "gate.result_recorded" && e.payload.gate === "tests",
      );
      expect(tests.map((e) => e.type === "gate.result_recorded" && e.payload.result)).toEqual([
        "pass",
        "fail",
      ]);
      const started = log.events.find((e) => e.type === "stage.started");
      expect(started?.payload).toMatchObject({
        kind: "gate",
        isolation: "container",
        runner: "fixture",
      });
      for (const e of log.events) expect(validate("Event", e).ok).toBe(true);
      expect(projectLedger(log.events).map((e) => e.verifyOnly)).toEqual([true, true]);
      expect(await leftovers()).toEqual([]);
    } finally {
      await gh.close();
    }
  }, 900_000);
});
