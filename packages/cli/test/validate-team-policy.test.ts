/**
 * `factory validate --team-policy <file|->` (ADR-0019 §5, P2-40a): the repository checked
 * against a team policy offline, as the coordinator compiles it. Condition 2: for every fixture
 * where compile raises or refuses, validate reports an error at the same place.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TeamPolicySpec } from "@agentrail/contracts";
import {
  type CompileError,
  digestOf,
  type FloorRaise,
  type LeftOutBuiltin,
  readFactoryDir,
} from "@agentrail/workflow";
import { afterEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { agentLoader } from "../src/agent-loader.ts";
import { loadTeamPolicy } from "../src/checks/team-policy.ts";
import { runAsync } from "../src/main.ts";
import type { Problem } from "../src/problems.ts";
import { compileUnderPolicy, wireAdmission } from "../src/up-admission.ts";
import { EFFECTOR_SHAPES } from "../src/up-agents.ts";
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

/**
 * What the coordinator's own compile raises and refuses for the repository under `spec`: the
 * production compile (`compileUnderPolicy`, what `wireAdmission` hands the coordinator), over
 * the documents and agents `factory up` reads, with its effectors (P2-R1 M1).
 */
async function compiled(repo: TempRepo, spec: TeamPolicySpec, label: string) {
  const policy = document(spec) as Parameters<typeof digestOf>[0] & { spec: TeamPolicySpec };
  const raises: FloorRaise[] = [];
  const leftOut: LeftOutBuiltin[] = [];
  const dir = join(repo.dir, ".factory");
  const docs = readFactoryDir(dir);
  if (!docs.ok) throw new Error(JSON.stringify(docs.error));
  const result = await compileUnderPolicy(
    {
      documents: docs.value,
      loadAgent: agentLoader(dir),
      effectors: EFFECTOR_SHAPES.map((e) => e.name),
    },
    { version: 1, digest: digestOf(policy), policy: policy as never },
    { policyLabel: label, onFloor: (r) => raises.push(r), onLeftOut: (l) => leftOut.push(l) },
  );
  const refusals: CompileError[] = result.ok
    ? []
    : result.error.filter((e) => e.code.startsWith("team_policy_"));
  return {
    errors: [
      ...raises.map((r) => ({
        file: r.file,
        path: r.path,
        code: "team_policy_floor",
        message: r.message,
      })),
      ...refusals,
    ],
    leftOut,
  };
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
      const { errors: expected, leftOut } = await compiled(
        repo,
        spec,
        "the team policy in policy.yaml",
      );
      expect(expected.length + leftOut.length, name).toBeGreaterThan(0);
      const report = await validate(repo, ["--team-policy", file]);
      // A warning alone passes: the repository's own workflows compile.
      expect(report.code, name).toBe(expected.length > 0 ? 1 : 0);
      // A built-in the policy refuses is left out by compile, and validate warns of it (P2-F82).
      expect(
        report.problems
          .filter((p) => p.code === "team-policy-builtin-left-out")
          .map((p) => [p.severity, p.file, p.message]),
        name,
      ).toEqual(leftOut.map((l) => ["warning", l.file, l.message]));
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
        report.problems.filter(
          (p) => !p.code.startsWith("team_policy_") && p.code !== "team-policy-builtin-left-out",
        ),
        name,
      ).toEqual([]);
    }
  });

  it("agrees with the coordinator's compile on a repository that doesn't use the built-in workflow: the built-in is left out, a warning (M1, P2-F82)", async () => {
    // Probe P1: the repository serves only its verify workflow; the built-in is still compiled
    // on the coordinator, and the policy refuses it. The repository can't change a built-in, so
    // it is left out with a warning, and the repository's own workflows compile.
    const repo = await initialized();
    renameSync(
      join(repo.dir, ".factory", "workflows", "dev.issue-to-pr.yaml"),
      join(repo.dir, "unused-workflow"),
    );
    const factoryFile = join(repo.dir, ".factory", "factory.yaml");
    const yaml = readFileSync(factoryFile, "utf8");
    expect(yaml).toMatch(/workflow: dev\.issue-to-pr$/m);
    writeFileSync(
      factoryFile,
      yaml.replace(/workflow: dev\.issue-to-pr$/m, "workflow: verify.pull-request"),
    );
    const spec: TeamPolicySpec = {
      floors: { approvals: { before_effectors: ["github.open_pull_request"] } },
    };
    const file = writePolicy(repo, spec);
    // The coordinator's compile, as factory up wires it.
    const dir = join(repo.dir, ".factory");
    const docs = readFactoryDir(dir);
    if (!docs.ok) throw new Error(JSON.stringify(docs.error));
    const policy = document(spec);
    const warnings: string[] = [];
    const production = await wireAdmission({
      documents: docs.value,
      loadAgent: agentLoader(dir),
      effectors: EFFECTOR_SHAPES.map((e) => e.name),
      warn: (m) => warnings.push(m),
    }).compile({ version: 1, digest: digestOf(policy), policy: policy as never });
    if (!production.ok) throw new Error(JSON.stringify(production.error, null, 2));
    expect(production.value.get("dev.issue-to-pr")).toBeUndefined();
    expect(production.value.get("verify.pull-request")).toBeDefined();
    const left = production.value.leftOut ?? [];
    expect(left.map((l) => [l.file, l.refusals.map((e) => e.code)])).toEqual([
      ["builtin:dev.issue-to-pr@1", ["team_policy_approval_before"]],
    ]);
    expect(warnings).toEqual([`factory: ${left[0]?.message}`]);
    expect(left[0]?.message).toContain("dev.issue-to-pr@1");
    expect(left[0]?.message).toContain("github.open_pull_request");
    // factory validate says the same: a warning, not an error, on the built-in.
    const report = await validate(repo, ["--team-policy", file]);
    expect(report.code).toBe(0);
    expect(report.ok).toBe(true);
    expect(report.problems.map((p) => [p.severity, p.file, p.code])).toEqual([
      ["warning", "builtin:dev.issue-to-pr@1", "team-policy-builtin-left-out"],
    ]);
    // Named as validate names the policy, with the rule.
    expect(report.problems[0]?.message).toBe(
      left[0]?.message.replaceAll("team policy v1", "the team policy in policy.yaml"),
    );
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

describe("the policy it reads (P2-R1 L3, M8)", () => {
  const codes = (r: ReturnType<typeof loadTeamPolicy>) =>
    r.ok ? [] : r.problems.map((p) => [p.code, p.pointer ?? "", p.message]);

  it("refuses an export that isn't one: a policy is only missing at version 0 (L3)", () => {
    const policy = document({ allow: { harnesses: ["codex"] } });
    // A positive version with no policy, or with one where it says none.
    expect(codes(loadTeamPolicy("test.json", JSON.stringify({ version: 3 })))).toEqual([
      [
        "team-policy-invalid",
        "/policy",
        "the team policy: version 3 is set, and the export has no policy: it isn't what factory team policy show --json prints",
      ],
    ]);
    expect(
      codes(
        loadTeamPolicy(
          "test.json",
          JSON.stringify({ version: 0, digest: digestOf(policy), policy }),
        ),
      ),
    ).toEqual([
      [
        "team-policy-invalid",
        "/policy",
        "the team policy: version 0 has no policy, and the export has one: it isn't what factory team policy show --json prints",
      ],
    ]);
    for (const version of [-1, 1.5])
      expect(codes(loadTeamPolicy("test.json", JSON.stringify({ version, policy })))).toEqual([
        [
          "team-policy-invalid",
          "/version",
          `the team policy: version ${version} isn't a version: a whole number, 0 before the first policy`,
        ],
      ]);
    // Version 0 with nothing else is the real "no policy yet"; a positive one with its policy reads.
    expect(loadTeamPolicy("test.json", JSON.stringify({ version: 0 }))).toMatchObject({
      ok: true,
      report: { version: 0 },
    });
    const shown = loadTeamPolicy(
      "test.json",
      JSON.stringify({ version: 3, digest: digestOf(policy), policy }),
    );
    expect(shown.ok && shown.view?.version).toBe(3);
  });

  it("refuses a never_auto path the matcher can't use, which would never apply (M8)", () => {
    const pattern = `${"{one,two}/".repeat(10)}*.md`;
    const loaded = loadTeamPolicy(
      "policy.json",
      JSON.stringify(document({ floors: { never_auto: { paths: ["docs/**", pattern] } } })),
    );
    expect(loaded.ok).toBe(false);
    if (loaded.ok) return;
    expect(loaded.problems).toHaveLength(1);
    expect(loaded.problems[0]).toMatchObject({
      code: "team-policy-invalid",
      pointer: "/spec/floors/never_auto/paths/1",
      file: "policy.json",
    });
    expect(loaded.problems[0]?.message).toContain(
      `the team policy's never_auto path ${pattern} can't be matched`,
    );
  });
});
