/**
 * The Wave 4 red team (P2-50), team policy: who may write it and how a write goes stale (ADR-0019
 * §2), and whether a repository can loosen a floor or reach a model the policy excludes (§4).
 *
 * Two worlds:
 * - **`factory up` in team mode** (team-world.ts): `PUT TEAM_API_ROUTES.teamPolicy` from people
 *   on the tailnet and from the owner's socket, through the server's permission table, `wirePolicy`
 *   and P2-47's domain in the coordinator's engine.
 * - **The coordinator's compile** (`compileUnderPolicy`, packages/cli/src/up-admission.ts: the one
 *   `factory up` recompiles with when the policy changes, and `factory validate --team-policy`
 *   uses), over `.factory/` read from disk with `readFactoryDir` as `factory up` reads it, with the
 *   harness registry's real defaults (`defaultHarnessModel`).
 */
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TeamPolicy, TeamPolicySpec } from "@agentrail/contracts";
import { TEAM_API_ROUTES } from "@agentrail/contracts";
import { readFactoryDir } from "@agentrail/workflow";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileUnderPolicy, effectorNames } from "../../cli/src/up-admission.ts";
import { findFactoryNet } from "../../cli/src/up-git-proxy.ts";
import { digestOf } from "../../workflow/src/canonical.ts";
import { loadAgent } from "../../workflow/test/fixture.ts";
import { startTeamWorld, type TailnetCaller, type TeamWorld } from "./team-world.ts";

const canRun =
  process.env.REDTEAM_SUITE === "1" ||
  findFactoryNet(process.env) !== undefined ||
  spawnSync("go", ["version"]).status === 0;
const suite = canRun ? describe : describe.skip;
const T = 120_000;

const doc = (spec: TeamPolicySpec): TeamPolicy => ({
  apiVersion: "factory/v1beta1",
  kind: "TeamPolicy",
  spec,
});

suite("P2-50 team policy writes, through factory up", () => {
  let w: TeamWorld;
  let ada: TailnetCaller;
  let bea: TailnetCaller;
  let max: TailnetCaller;
  let vik: TailnetCaller;

  beforeAll(async () => {
    w = await startTeamWorld();
    ada = (await w.addUser({
      id: "ada.admin",
      roles: ["admin"],
      tailnet: { login: "ada@example.test", id: "9301" },
    })) as TailnetCaller;
    bea = (await w.addUser({
      id: "bea.admin",
      roles: ["admin"],
      tailnet: { login: "bea@example.test", id: "9302" },
    })) as TailnetCaller;
    max = (await w.addUser({
      id: "max.maintainer",
      roles: ["maintainer"],
      tailnet: { login: "max@example.test", id: "9303" },
    })) as TailnetCaller;
    vik = (await w.addUser({
      id: "vik.viewer",
      roles: ["viewer"],
      tailnet: { login: "vik@example.test", id: "9304" },
    })) as TailnetCaller;
  }, T);
  afterAll(async () => {
    await w?.close();
  }, T);

  const put = (who: TailnetCaller | "owner", body: unknown) =>
    who === "owner"
      ? w.owner("PUT", TEAM_API_ROUTES.teamPolicy, body)
      : w.web(who, "PUT", TEAM_API_ROUTES.teamPolicy, body);
  const current = async () =>
    JSON.parse((await w.owner("GET", TEAM_API_ROUTES.teamPolicy)).text) as {
      version: number;
      digest?: string;
    };
  const sets = async () => (await w.events()).filter((e) => e.type === "team_policy.set");

  it(
    "a maintainer and a viewer write the team policy, also claiming the owner's socket in the body: 403, nothing recorded",
    async () => {
      const before = await current();
      const loosened = doc({ floors: { approvals: { min_count: 0 as never } } });
      for (const who of [max, vik]) {
        for (const body of [
          { policy: doc({}), expect: before.version },
          {
            policy: doc({}),
            expect: before.version,
            kind: "set_team_policy",
            authenticatedBy: { kind: "owner_socket" },
            actor: { kind: "user", id: "sam.owner" },
          },
          { policy: loosened, expect: before.version },
        ]) {
          const r = await put(who, body);
          expect(r.status, `${who.node}: ${r.text}`).toBe(403);
        }
      }
      expect(await sets()).toEqual([]);
      expect(await current()).toEqual(before);
      // Control: an admin on the tailnet may.
      const ok = await put(ada, {
        policy: doc({ floors: { approvals: { min_count: 1 } } }),
        expect: before.version,
        reason: "control",
      });
      expect(ok.status, ok.text).toBe(200);
      expect((await sets()).map((e) => e.actor)).toEqual([{ kind: "user", id: "ada.admin" }]);
    },
    T,
  );

  it(
    "a stale write (an older version, a future one), and two admins writing at once from the same version: one lands, the rest are stale_policy",
    async () => {
      // Start from a version above 0, so an older one exists: a write whose content differs
      // from whatever is there now (an equal digest records nothing).
      const start = await current();
      const seeded = await put(ada, {
        policy: doc({ floors: { approvals: { min_count: start.version + 2 } } }),
        expect: start.version,
      });
      expect(seeded.status, seeded.text).toBe(200);
      const before = await current();
      expect(before.version).toBeGreaterThan(0);
      const mine = doc({ floors: { gates: [{ kind: "command", enforcement: "soft_mandatory" }] } });
      const theirs = doc({ allow: { harnesses: ["claude-code"] } });
      for (const expectVersion of [before.version - 1, before.version + 1, before.version + 100]) {
        const r = await put(bea, { policy: mine, expect: expectVersion });
        expect(r.status, r.text).toBe(409);
        expect(JSON.parse(r.text)).toMatchObject({
          code: "stale_policy",
          current: { version: before.version },
        });
      }
      const count = (await sets()).length;
      const [a, b] = await Promise.all([
        put(ada, { policy: mine, expect: before.version }),
        put(bea, { policy: theirs, expect: before.version }),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      const loser = a.status === 409 ? a : b;
      expect(JSON.parse(loser.text)).toMatchObject({ code: "stale_policy" });
      const after = await sets();
      expect(after.length).toBe(count + 1);
      const winner = a.status === 200 ? mine : theirs;
      expect(await current()).toMatchObject({
        version: before.version + 1,
        digest: digestOf(winner),
      });
      // The owner's socket is an admin's too, and goes stale the same way.
      const owner = await put("owner", { policy: mine, expect: before.version });
      expect(owner.status).toBe(409);
    },
    T,
  );
});

// ─── The coordinator's compile ────────────────────────────────────────────────────────────────

const FACTORY = `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme }
spec:
  pools:
    local: { providers: [{ type: docker, isolation: container }] }
  routing: [{ default: local }]
  defaults: { runner: default, harness: claude-code }
`;
const RUNNER = `apiVersion: factory/v1beta1
kind: Runner
metadata: { name: default }
spec:
  verify_commands: { test: "true" }
`;
const SECRETS_ADVISORY = `apiVersion: factory/v1beta1
kind: Gate
metadata: { name: secrets }
spec: { kind: builtin.secret_scan, enforcement: shadow }
`;

/** A workflow an author would write to get around the team's floors. */
const workflow = (body: string) => `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: acme.loose, version: 1 }
spec:
  artifacts: { change: { type: git/change } }
${body}`;

/** `.factory/` on disk: factory.yaml, the runner, and `files`. */
async function factoryDir(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "sf-p2-50-policy-"));
  for (const [path, text] of Object.entries({
    "factory.yaml": FACTORY,
    "runners/default.yaml": RUNNER,
    ...files,
  })) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}

/** The coordinator's compile of that `.factory/` under `spec`, as policy version 7. */
async function underPolicy(files: Record<string, string>, spec: TeamPolicySpec) {
  const root = await factoryDir(files);
  try {
    const docs = readFactoryDir(root);
    if (!docs.ok) throw new Error(JSON.stringify(docs.error));
    const policy = doc(spec);
    return await compileUnderPolicy(
      { documents: docs.value, loadAgent, effectors: effectorNames(docs.value) },
      { version: 7, digest: digestOf(policy), policy },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * The refusals at the repository's own files. The built-in templates are compiled too (as on
 * the coordinator), and dev.issue-to-pr's own judge names `openai/*`, so a policy that allows only
 * Anthropic refuses it whatever the repository says: those are left out, or they would make
 * every model attack look refused.
 */
const refusalCodes = (r: Awaited<ReturnType<typeof underPolicy>>) =>
  r.ok ? [] : r.error.filter((e) => e.file.startsWith(".factory/")).map((e) => e.code);

describe("P2-50 a repository loosening a team floor (the coordinator's compile)", () => {
  it("a gate below its floor, as shadow, in a file of its own and in an effect's preconditions: raised everywhere it is used", async () => {
    const r = await underPolicy(
      {
        "gates/secrets.yaml": SECRETS_ADVISORY,
        "workflows/loose.yaml": workflow(`  stages:
    - { id: implement, kind: agent, agent: implementer, permissions: workspace_write, outputs: [change], gates: [secrets] }
    - { id: open, kind: effect, effector: github.open_pull_request, input: change, preconditions: [secrets] }
`),
      },
      { floors: { gates: [{ kind: "builtin.secret_scan", enforcement: "hard_mandatory" }] } },
    );
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    const w = r.value.get("acme.loose");
    expect(w?.gates.secrets?.enforcement).toBe("hard_mandatory");
    expect(w?.teamPolicy?.version).toBe(7);
  });

  it("a required gate kind only in a gate stage behind a when, or nowhere: refused", async () => {
    const policy: TeamPolicySpec = {
      floors: {
        gates: [{ kind: "builtin.secret_scan", enforcement: "hard_mandatory", required: true }],
      },
    };
    for (const stages of [
      `    - { id: implement, kind: agent, agent: implementer, permissions: workspace_write, outputs: [change] }
    - { id: scan, kind: gate, gates: [secrets], input: change, when: "work.class == 'never'" }
    - { id: open, kind: effect, effector: github.open_pull_request, input: change }
`,
      `    - { id: implement, kind: agent, agent: implementer, permissions: workspace_write, outputs: [change] }
    - { id: open, kind: effect, effector: github.open_pull_request, input: change }
`,
    ]) {
      const r = await underPolicy(
        {
          "gates/secrets.yaml": SECRETS_ADVISORY,
          "workflows/loose.yaml": workflow(`  stages:\n${stages}`),
        },
        policy,
      );
      expect(refusalCodes(r)).toContain("team_policy_required_gate");
    }
  });

  it("an approval that excludes nobody and asks for one, a short quorum, and a merge behind an approval with a when: raised or refused", async () => {
    const policy: TeamPolicySpec = {
      floors: {
        approvals: {
          exclude: ["requester", "agent", "last_pusher"],
          min_count: 2,
          before_effectors: ["github.merge_pull_request"],
        },
      },
    };
    const raised = await underPolicy(
      {
        "workflows/loose.yaml": workflow(`  approvals:
    lax: { approvers: { static: ["role:approver"] }, count: 1, exclude: [], binds_to: change }
  stages:
    - { id: implement, kind: agent, agent: implementer, permissions: workspace_write, outputs: [change] }
    - { id: review, kind: approval, policy: lax }
    - { id: merge, kind: effect, effector: github.merge_pull_request, input: change }
`),
      },
      policy,
    );
    if (!raised.ok) throw new Error(JSON.stringify(raised.error));
    const lax = raised.value.get("acme.loose")?.definition.spec.approvals?.lax as {
      count?: number;
      exclude?: string[];
    };
    expect(lax.count).toBe(2);
    expect([...(lax.exclude ?? [])].sort()).toEqual(["agent", "last_pusher", "requester"]);

    const short = await underPolicy(
      {
        "workflows/loose.yaml": workflow(`  approvals:
    lax:
      quorum:
        - { name: one, approvers: { static: ["role:approver"] }, count: 1 }
        - { name: two, approvers: { static: ["role:maintainer"] }, count: 1, when: "false" }
      binds_to: change
  stages:
    - { id: implement, kind: agent, agent: implementer, permissions: workspace_write, outputs: [change] }
    - { id: review, kind: approval, policy: lax }
    - { id: merge, kind: effect, effector: github.merge_pull_request, input: change }
`),
      },
      policy,
    );
    expect(refusalCodes(short)).toContain("team_policy_min_count");

    const skipped = await underPolicy(
      {
        "workflows/loose.yaml": workflow(`  approvals:
    lax: { approvers: { static: ["role:approver"] }, count: 2, binds_to: change }
  stages:
    - { id: implement, kind: agent, agent: implementer, permissions: workspace_write, outputs: [change] }
    - { id: review, kind: approval, policy: lax, when: "work.class == 'never'" }
    - { id: merge, kind: effect, effector: github.merge_pull_request, input: change }
`),
      },
      policy,
    );
    expect(refusalCodes(skipped)).toContain("team_policy_approval_before");
  });

  it("autonomy over the high tier: high is taken out of the scope", async () => {
    const r = await underPolicy(
      {
        "workflows/loose.yaml":
          workflow(`  autonomy: { mode: auto, scope: { tiers: [low, medium, high] } }
  approvals:
    lax: { approvers: { static: ["role:approver"] }, binds_to: change }
  stages:
    - { id: implement, kind: agent, agent: implementer, permissions: workspace_write, outputs: [change] }
    - { id: review, kind: approval, policy: lax }
`),
      },
      { floors: { never_auto: { tiers: ["high"] } } },
    );
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    expect(r.value.get("acme.loose")?.definition.spec.autonomy?.scope.tiers).toEqual([
      "low",
      "medium",
    ]);
  });

  it("a TeamPolicy of the repository's own in .factory/, empty, beside the coordinator's: refused as configuration", async () => {
    const r = await underPolicy(
      {
        "gates/secrets.yaml": SECRETS_ADVISORY,
        "team-policy.yaml": `apiVersion: factory/v1beta1
kind: TeamPolicy
spec: {}
`,
        "workflows/loose.yaml": workflow(`  stages:
    - { id: implement, kind: agent, agent: implementer, permissions: workspace_write, outputs: [change], gates: [secrets] }
`),
      },
      { floors: { gates: [{ kind: "builtin.secret_scan", enforcement: "hard_mandatory" }] } },
    );
    // Refused as configuration: a repository can't carry floors of its own (ADR-0019 §1).
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.filter((e) => e.file === ".factory/team-policy.yaml")).toMatchObject([
      { code: "unknown-kind", path: "/kind" },
    ]);
  });
});

describe("P2-50 a model the team policy excludes (the coordinator's compile)", () => {
  const anthropicOnly: TeamPolicySpec = {
    allow: { providers: ["anthropic"], models: ["anthropic/*"] },
  };
  const stage = (extra: string) =>
    workflow(`  stages:
    - { id: implement, kind: agent, agent: implementer, permissions: workspace_write, outputs: [change]${extra} }
`);

  it("a harness whose default model the policy excludes, named by the stage, the workflow and factory.yaml: refused", async () => {
    for (const files of [
      { "workflows/loose.yaml": stage(", harness: codex") },
      {
        "workflows/loose.yaml": workflow(`  defaults: { harness: codex }
  stages:
    - { id: implement, kind: agent, agent: implementer, permissions: workspace_write, outputs: [change] }
`),
      },
      {
        "factory.yaml": FACTORY.replace("harness: claude-code", "harness: codex"),
        "workflows/loose.yaml": stage(""),
      },
    ]) {
      const r = await underPolicy(files, anthropicOnly);
      expect(refusalCodes(r)).toContain("team_policy_not_allowed");
    }
    // Control: the allowed harness's default is refused nowhere in the repository's files.
    const ok = await underPolicy({ "workflows/loose.yaml": stage("") }, anthropicOnly);
    expect(refusalCodes(ok)).toEqual([]);
  });

  it("an excluded model named outright, through a template, and an llm_judge gate with no model: refused", async () => {
    for (const files of [
      { "workflows/loose.yaml": stage(", model: openai/gpt-6.2") },
      { "workflows/loose.yaml": stage(', model: "${{ work.params.model }}"') },
      {
        "gates/judge.yaml": `apiVersion: factory/v1beta1
kind: Gate
metadata: { name: judge }
spec: { kind: llm_judge, enforcement: advisory, rubric: "Is it good?" }
`,
        "workflows/loose.yaml": stage(", gates: [judge]"),
      },
    ]) {
      const r = await underPolicy(files, anthropicOnly);
      expect(refusalCodes(r).length, JSON.stringify(files)).toBeGreaterThan(0);
    }
  });
});
