/**
 * `factory validate --team-policy <file|->` (ADR-0019 §5, P2-40a): the repository checked
 * against a team policy offline, as the coordinator compiles it. Condition 2: for every fixture
 * where compile raises or refuses, validate reports an error at the same place.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TeamPolicySpec } from "@agentrail/contracts";
import { type CompileError, digestOf, type FloorRaise } from "@agentrail/workflow";
import { afterEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { runAsync } from "../src/main.ts";
import type { Problem } from "../src/problems.ts";
import { compileWorkspace } from "../src/validate.ts";
import { loadWorkspace } from "../src/workspace.ts";
import { BUN_REPO, type TempRepo, tempRepo } from "./repos.ts";

const repos: TempRepo[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});

async function initialized(): Promise<TempRepo> {
  const repo = tempRepo(BUN_REPO);
  repos.push(repo);
  const out = await runAsync(["init", "--no-editor"], {
    cwd: repo.dir,
    remoteUrl: () => undefined,
  });
  if (out.code !== 0) throw new Error(out.stdout + out.stderr);
  return repo;
}

const document = (spec: TeamPolicySpec) => ({
  apiVersion: "factory/v1beta1",
  kind: "TeamPolicy",
  spec,
});

function writePolicy(repo: TempRepo, spec: TeamPolicySpec, name = "policy.yaml") {
  writeFileSync(join(repo.dir, name), stringify(document(spec)));
  return name;
}

type Report = {
  ok: boolean;
  problems: Problem[];
  teamPolicy: { source: string; version: number | null; digest?: string } | null;
};

async function validate(repo: TempRepo, args: string[], stdin?: string) {
  const out = await runAsync(["validate", "--json", ...args], {
    cwd: repo.dir,
    ...(stdin === undefined ? {} : { stdin: async () => stdin }),
  });
  if (out.stdout === "") throw new Error(out.stderr);
  return { code: out.code, ...(JSON.parse(out.stdout) as Report) };
}

/** What compile itself raises and refuses for the repository under `spec`. */
async function compiled(repo: TempRepo, spec: TeamPolicySpec, label: string) {
  const policy = document(spec) as Parameters<typeof digestOf>[0] & { spec: TeamPolicySpec };
  const raises: FloorRaise[] = [];
  const result = await compileWorkspace(loadWorkspace(join(repo.dir, ".factory")), {
    teamPolicy: {
      version: 1,
      digest: digestOf(policy),
      policy: policy as never,
    },
    policyLabel: label,
    onFloor: (r) => raises.push(r),
  });
  const refusals: CompileError[] = result.ok
    ? []
    : result.error.filter((e) => e.code.startsWith("team_policy_"));
  return [
    ...raises.map((r) => ({
      file: r.file,
      path: r.path,
      code: "team_policy_floor",
      message: r.message,
    })),
    ...refusals,
  ];
}

/** The policies of condition 2's fixtures: each raises or refuses something in `factory init`'s repo. */
const FIXTURES: Record<string, TeamPolicySpec> = {
  "a judge raised": { floors: { gates: [{ kind: "llm_judge", enforcement: "soft_mandatory" }] } },
  "a gate file raised": {
    floors: { gates: [{ kind: "builtin.diff_limits", enforcement: "hard_mandatory" }] },
  },
  "a required kind missing": {
    floors: { gates: [{ kind: "builtin.dedupe", enforcement: "advisory", required: true }] },
  },
  "approvals raised": { floors: { approvals: { exclude: ["requester"], min_count: 2 } } },
  "an effector with no approval first": {
    floors: { approvals: { before_effectors: ["github.open_pull_request"] } },
  },
  "a harness not allowed": { allow: { harnesses: ["codex"] } },
  "a model not allowed": { allow: { providers: ["anthropic"] } },
  "everything at once": {
    floors: {
      gates: [
        { kind: "llm_judge", enforcement: "soft_mandatory" },
        { kind: "builtin.secret_scan", enforcement: "hard_mandatory", required: true },
      ],
      approvals: { min_count: 2, before_effectors: ["github.merge_pull_request"] },
    },
    allow: { harnesses: ["claude-code"], models: ["anthropic/*", "openai/*"] },
  },
};

describe("factory validate --team-policy", () => {
  it("reports every raise and refusal compile makes, at the same place (condition 2)", async () => {
    const repo = await initialized();
    for (const [name, spec] of Object.entries(FIXTURES)) {
      const file = writePolicy(repo, spec);
      const expected = await compiled(repo, spec, "the team policy in policy.yaml");
      expect(expected.length, name).toBeGreaterThan(0);
      const report = await validate(repo, ["--team-policy", file]);
      expect(report.code, name).toBe(1);
      const errors = report.problems.filter((p) => p.code.startsWith("team_policy_"));
      for (const e of expected) {
        const same = (p: Problem) => p.code === e.code && p.message === e.message;
        // A problem the built-in template shares with the repository's is reported once, on the
        // repository's file (as validate reports every compile problem).
        const at = errors.find((p) => same(p) && p.file === e.file && (p.pointer ?? "") === e.path);
        const shared = e.file.startsWith("builtin:") && errors.some((p) => same(p));
        expect(at !== undefined || shared, `${name}: ${e.file} ${e.path} ${e.message}`).toBe(true);
      }
      // And nothing the policy didn't cause.
      expect(
        report.problems.filter((p) => !p.code.startsWith("team_policy_")),
        name,
      ).toEqual([]);
    }
  });

  it("names the raised gate at its file and line, with the floor", async () => {
    const repo = await initialized();
    const file = writePolicy(repo, FIXTURES["a gate file raised"] as TeamPolicySpec);
    const report = await validate(repo, ["--team-policy", file]);
    const raised = report.problems.find((p) => p.file === ".factory/gates/diff_limits.yaml");
    expect(raised).toMatchObject({
      severity: "error",
      code: "team_policy_floor",
      pointer: "/spec/enforcement",
      message:
        "gate diff_limits (builtin.diff_limits) is soft_mandatory; the team policy in policy.yaml raises every builtin.diff_limits gate to hard_mandatory",
    });
    expect(raised?.line).toBeGreaterThan(0);
    expect(report.teamPolicy).toEqual({
      source: "policy.yaml",
      version: null,
      digest: digestOf(document(FIXTURES["a gate file raised"] as TeamPolicySpec)),
    });
  });

  it("passes a repository already at every floor, and says which policy it checked", async () => {
    const repo = await initialized();
    const spec: TeamPolicySpec = {
      floors: {
        gates: [{ kind: "builtin.secret_scan", enforcement: "hard_mandatory", required: true }],
      },
      allow: { harnesses: ["claude-code"] },
    };
    const report = await validate(repo, ["--team-policy", writePolicy(repo, spec)]);
    expect(report.problems).toEqual([]);
    expect(report.code).toBe(0);
    expect(report.teamPolicy?.digest).toBe(digestOf(document(spec)));
  });

  it("reads the policy from standard input as factory team policy show --json prints it", async () => {
    const repo = await initialized();
    const policy = document({ allow: { harnesses: ["codex"] } });
    const shown = JSON.stringify({ version: 7, digest: digestOf(policy), policy });
    const report = await validate(repo, ["--team-policy", "-"], shown);
    expect(report.teamPolicy).toEqual({ source: "-", version: 7, digest: digestOf(policy) });
    expect(report.problems.map((p) => p.message)).toContain(
      "factory.yaml's default: harness claude-code isn't allowed by team policy v7 (allowed: codex)",
    );
    // Version 0: no policy yet, so nothing is checked.
    const none = await validate(repo, ["--team-policy", "-"], JSON.stringify({ version: 0 }));
    expect(none).toMatchObject({ code: 0, problems: [], teamPolicy: { source: "-", version: 0 } });
  });

  it("refuses a policy that fails its schema or lists a gate kind twice", async () => {
    const repo = await initialized();
    writeFileSync(join(repo.dir, "bad.yaml"), stringify(document({ allow: { harnesses: [] } })));
    const bad = await validate(repo, ["--team-policy", "bad.yaml"]);
    expect(bad.code).toBe(1);
    expect(
      bad.problems.every((p) => p.code === "team-policy-invalid" && p.file === "bad.yaml"),
    ).toBe(true);
    const twice = writePolicy(
      repo,
      {
        floors: {
          gates: [
            { kind: "command", enforcement: "advisory" },
            { kind: "command", enforcement: "hard_mandatory" },
          ],
        },
      },
      "twice.yaml",
    );
    const report = await validate(repo, ["--team-policy", twice]);
    expect(report.problems).toEqual([
      expect.objectContaining({
        code: "team-policy-invalid",
        pointer: "/spec/floors/gates/1/kind",
        message:
          "the team policy lists gate kind command twice (floors.gates 0 and 1); a kind has one floor",
      }),
    ]);
  });

  it("says teamPolicy: null without the flag, and a missing file is a usage error", async () => {
    const repo = await initialized();
    const report = await validate(repo, []);
    expect(report.teamPolicy).toBeNull();
    const missing = await runAsync(["validate", "--team-policy", "nope.yaml"], { cwd: repo.dir });
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("--team-policy nope.yaml");
  });

  it("never takes a team policy from the repository itself", async () => {
    const repo = await initialized();
    writeFileSync(
      join(repo.dir, ".factory", "workflows", "team-policy.yaml"),
      stringify(document({ allow: { harnesses: ["codex"] } })),
    );
    const report = await validate(repo, []);
    // It isn't a document a repository holds: an error, and no floor of its applies.
    expect(report.code).toBe(1);
    expect(report.problems.length).toBeGreaterThan(0);
    expect(report.problems.every((p) => p.file === ".factory/workflows/team-policy.yaml")).toBe(
      true,
    );
    expect(report.problems.some((p) => p.code.startsWith("team_policy_"))).toBe(false);
    expect(report.teamPolicy).toBeNull();
  });
});
