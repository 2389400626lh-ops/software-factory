import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChangeGroupMember, CoordinatorOptions } from "@agentrail/change-groups";
import { directoryView } from "@agentrail/directory";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import { expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";
import { changeGroupCommand } from "../src/change-group.ts";
import { startUp } from "../src/up.ts";

const sha = (digit: string) => digit.repeat(40);
const hash = (digit: string) => "sha256:" + digit.repeat(64);
const scope = { tenantId: "acme", teamId: "engineering", cellId: "homelab" };
const owner = { kind: "user", id: "pat" } as const;
const requester = { kind: "user", id: "sam" } as const;

function member(repoId: string, dependsOn: string[]): ChangeGroupMember {
  return {
    repoId,
    dependsOn,
    forgeId: "local-git",
    targetRef: "refs/heads/main",
    expectedBaseSha: sha("a"),
    headSha: sha("b"),
    artifactHash: hash("c"),
    owners: ["engineering"],
    requester,
    contributors: [{ kind: "bot", id: "builder" }],
    riskTier: "medium",
    channels: ["web"],
    requiredApprovals: 1,
  };
}
const api = member("acme/api", []);
const web = member("acme/web", ["acme/api"]);
const manifest = {
  ...scope,
  schemaVersion: "change-group/v1",
  groupId: "acme-release",
  mode: "ordered",
  members: [web, api],
};

it("rejects approval without the manifest digest and repository risk tier", () => {
  expect(parseArgs(["change-group", "approve", "acme-release"])).toMatchObject({
    command: "error",
  });
  expect(
    parseArgs(["change-group", "approve", "acme-release", api.repoId, "other", hash("c")]),
  ).toMatchObject({ command: "error" });
});

async function setup(failWeb = false) {
  const dir = await mkdtemp(join(tmpdir(), "sf-p5-06-groups-"));
  const sqlite = (
    process.versions.bun
      ? await import("@agentrail/store/sqlite-bun")
      : await import("@agentrail/store/sqlite-node")
  ).open;
  const placements = {
    ...scope,
    region: "home",
    generation: 1,
    status: "active",
    allowedRegions: ["home"],
    updatedAt: "2026-12-01T00:00:00Z",
  } as const;
  const merged: string[] = [];
  const reverted: string[] = [];
  const options: Omit<CoordinatorOptions, "store"> = {
    ...scope,
    region: "home",
    placement: {
      async resolve() {
        return placements;
      },
      async verify({ scope: requested, sink, expectedGeneration, targetCellId, targetRegion }) {
        if (
          requested.tenantId !== scope.tenantId ||
          requested.teamId !== scope.teamId ||
          targetCellId !== scope.cellId ||
          targetRegion !== placements.region ||
          (expectedGeneration !== undefined && expectedGeneration !== 1)
        )
          return { ok: false, code: "missing_placement", reason: "out of scope", sink };
        return { ok: true, placement: placements, fence: placements };
      },
    },
    directory: async () =>
      directoryView({
        owner: owner.id,
        users: [{ id: owner.id, status: "active", roles: ["admin"], identities: [] }],
        groups: [],
        bindings: [],
      }),
    readMemberPolicy: async (_tx, revision) =>
      manifest.members.find(
        (r) =>
          r.repoId === revision.repoId &&
          r.forgeId === revision.forgeId &&
          r.headSha === revision.headSha &&
          r.targetRef === revision.targetRef &&
          r.artifactHash === revision.artifactHash,
      ),
    scopeKey: (r) => r.repoId,
    readScope: async (_tx, scopeKey) => ({
      fence: {
        scopeKey,
        epoch: 1,
        transitionId: "initial",
        transitionSeq: 1,
        globalSwitchGen: 0,
        teamSwitchGen: 0,
        policyDigest: hash("d"),
        mode: "approve",
      },
      globalSwitchActive: false,
      teamSwitchActive: false,
    }),
    acquire: async () => async () => {},
    forge: {
      async readMemberHead(r) {
        return {
          baseSha: merged.includes(r.repoId) ? r.headSha : r.expectedBaseSha,
          headSha: r.headSha,
          artifactHash: r.artifactHash,
        };
      },
      async mergeMember({ member: m }) {
        if (failWeb && m.repoId === web.repoId) return { status: "conflict", reason: "moved" };
        merged.push(m.repoId);
        return { status: "landed", landedSha: m.headSha };
      },
      async reconcileMember({ member: m }) {
        return merged.includes(m.repoId)
          ? { status: "landed", landedSha: m.headSha }
          : { status: "conflict", reason: "moved" };
      },
      async openRevertRun({ groupId, member: m }, landedSha) {
        return {
          groupId,
          repoId: m.repoId,
          currentLiveHeadSha: landedSha,
          revertArtifactHash: hash("e"),
          requester,
          contributors: [],
        };
      },
      async applyRevert({ member: m }, _landedSha, revert) {
        if (revert.revertArtifactHash !== hash("e") || revert.currentLiveHeadSha !== m.headSha)
          return { status: "conflict", reason: "stale" };
        reverted.push(m.repoId);
        return { status: "landed", landedSha: sha("f") };
      },
    },
  };
  const started = await startUp(
    { port: 0, demo: false, stateDir: undefined, webDir: undefined },
    {
      changeGroups: options,
      cwd: dir,
      err: () => {},
      out: () => {},
      owner,
      serve: serveNode,
      async openStore(path) {
        const store = await openSqlite(sqlite, path);
        await store.transaction(async (tx) => {
          for (const [runId, proposed] of [
            ["r_Api1", api],
            ["r_Web1", web],
          ] as const) {
            await tx.put(
              "projection",
              JSON.stringify(["run", `run:${runId}`]),
              JSON.stringify({
                workItem: { repo: proposed.repoId },
                artifacts: {
                  change: {
                    name: "change",
                    type: "git/change",
                    hash: proposed.artifactHash,
                    git: {
                      repo: proposed.repoId,
                      branch: `factory/${runId}/implement`,
                      baseRef: "main",
                      baseCommit: proposed.expectedBaseSha,
                      commit: proposed.headSha,
                    },
                  },
                },
              }),
            );
          }
        });
        return store;
      },
      stop: new Promise(() => {}),
    },
  );
  if (!started.ok) throw Error(started.message);
  const { url, close } = started.started;
  await writeFile(join(dir, "manifest.json"), JSON.stringify({ ...manifest, tenantId: "other" }));
  await writeFile(
    join(dir, "runs.json"),
    JSON.stringify({
      groupId: manifest.groupId,
      runs: [
        { runId: "r_Web1", forgeId: web.forgeId, dependsOn: ["r_Api1"] },
        { runId: "r_Api1", forgeId: api.forgeId, dependsOn: [] },
      ],
    }),
  );
  const request = (path: string, body?: unknown, origin = url) =>
    fetch(url + path, {
      ...(body === undefined
        ? {}
        : {
            method: "POST",
            headers: { origin, "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
    });
  async function cli(...argv: string[]) {
    let stdout = "";
    let stderr = "";
    const parsed = parseArgs(["change-group", ...argv]);
    if (parsed.command !== "change-group") throw Error(JSON.stringify(parsed));
    const code = await changeGroupCommand(parsed.args, {
      cwd: dir,
      env: {},
      out: (text) => {
        stdout += text;
      },
      err: (text) => {
        stderr += text;
      },
    });
    return { code, stdout, stderr };
  }
  async function approve() {
    const create = await cli("create", "runs.json", "--json");
    const { digest } = JSON.parse(create.stdout);
    for (const m of [api, web])
      expect(await cli("approve", manifest.groupId, m.repoId, m.riskTier, digest)).toMatchObject({
        code: 0,
      });
    return digest as string;
  }
  return {
    cli,
    request,
    approve,
    merged,
    reverted,
    async close() {
      await close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

it("lists an empty coordinator and creates, shows and applies a digest-approved group via CLI", async () => {
  const app = await setup();
  try {
    expect(await app.cli("list", "--json")).toEqual({ code: 0, stdout: "[]\n", stderr: "" });
    expect((await app.request("/api/v0/change-groups/absent")).status).toBe(404);
    expect((await app.request("/api/v0/change-groups", { manifest }, "http://other")).status).toBe(
      403,
    );
    expect((await app.request("/api/v0/change-groups", { manifest })).status).toBe(403);
    const digest = await app.approve();
    const listing = await app.cli("list", "--json");
    expect(JSON.parse(listing.stdout)).toMatchObject([{ manifest: { tenantId: "acme" }, digest }]);
    const shown = await app.cli("show", manifest.groupId);
    expect(shown.stdout).toContain(`head ${sha("b")}`);
    expect(shown.stdout).toContain("run r_Web1");
    expect(shown.stdout).toContain("depends on acme/api");
    expect(shown.stdout.indexOf("acme/api refs")).toBeLessThan(
      shown.stdout.indexOf("acme/web refs"),
    );
    expect(await app.cli("apply", manifest.groupId)).toMatchObject({
      code: 0,
      stdout: expect.stringContaining("succeeded"),
    });
    expect(app.merged).toEqual(["acme/api", "acme/web"]);
  } finally {
    await app.close();
  }
});

it("refuses a stale approval and executes compensation only after separate revert approval", async () => {
  const app = await setup(true);
  try {
    expect((await app.cli("create", "manifest.json")).code).toBe(0);
    expect(
      (await app.cli("approve", manifest.groupId, api.repoId, "medium", hash("0"))).stderr,
    ).toContain("invalid_approval");
    expect((await app.cli("apply", manifest.groupId)).stderr).toContain("approval_required");
    const shown = await app.cli("show", manifest.groupId, "--json");
    const { digest } = JSON.parse(shown.stdout);
    for (const m of [api, web])
      expect((await app.cli("approve", manifest.groupId, m.repoId, m.riskTier, digest)).code).toBe(
        0,
      );
    const partial = await app.cli("apply", manifest.groupId, "--json");
    const { partialDigest, state } = JSON.parse(partial.stdout);
    expect(state).toBe("partial_failed");
    expect((await app.cli("apply", manifest.groupId, "compensate", partialDigest)).code).toBe(0);
    expect((await app.cli("apply", manifest.groupId, "execute-reverts")).stderr).toContain(
      "approval_required",
    );
    expect(app.reverted).toEqual([]);
    expect(
      (
        await app.cli(
          "approve",
          manifest.groupId,
          api.repoId,
          "medium",
          hash("e"),
          "--revert-base",
          sha("b"),
        )
      ).code,
    ).toBe(0);
    expect((await app.cli("apply", manifest.groupId, "execute-reverts")).stdout).toContain(
      "compensated",
    );
    expect(app.reverted).toEqual(["acme/api"]);
  } finally {
    await app.close();
  }
});
