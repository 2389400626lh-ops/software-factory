import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_ROUTES, type FactoryEvent } from "@agentrail/contracts";
import { fileCredentialStore } from "@agentrail/github-app";
import { startFakeGitHub, visitAsOwner } from "@agentrail/github-app/testing";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import { verifyRunIdFor, workItemIdFor } from "@agentrail/verify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { githubApp, unwrap } from "../../cli/src/github-app.ts";
import { startUp } from "../../cli/src/up.ts";
import { parseUpArgs } from "../../cli/src/up-args.ts";
import { upConnection } from "../../cli/src/up-verify.ts";
import { forge, pull, repo, sha } from "./forge.ts";

const driver = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-p1-13-cli-"));
});
afterEach(() => rmSync(dir, { force: true, recursive: true }));
it("polls configured PR repos from factory up and reruns a gate through the HTTP API", async () => {
  const fake = await forge();
  mkdirSync(join(dir, ".factory"));
  writeFileSync(
    join(dir, ".factory", "factory.yaml"),
    `spec:
  intake:
    sources:
      - {type: github.issue_labeled, filter: {repos: [ignore/this]}}
      - {type: github.pull_request, filter: {repos: [${repo}]}}
`,
  );
  const parsed = parseUpArgs(["--verify", "--port", "0"]);
  if (parsed === "help" || !parsed.ok) throw Error("bad args");
  const runId = await verifyRunIdFor(fake.connection.host, repo, 1),
    workItemId = await workItemIdFor(fake.connection.host, repo, 1);
  const calls: (string[] | undefined)[] = [];
  const out = await startUp(parsed.args, {
    serve: serveNode,
    openStore: (path) => openSqlite(driver, path),
    cwd: dir,
    stop: new Promise(() => {}),
    out: () => {},
    err: () => {},
    verification: {
      connection: fake.connection,
      intervalMs: 10,
      makeVerifier: (_connection, source) => async (target, opts) => {
        await source.append([
          {
            type: "run.created",
            typeVersion: 1,
            stream: `run:${runId}`,
            actor: { kind: "system", component: "coordinator" },
            key: "create",
            payload: {
              runId,
              workItemId,
              template: {
                name: "verify.pull-request",
                version: 1,
                digest: `sha256:${"a".repeat(64)}`,
              },
              configDigest: `sha256:${"b".repeat(64)}`,
              initiator: { kind: "system", id: "intake" },
            },
          },
        ]);
        calls.push(opts.rerun);
        return {
          ok: true,
          value: {
            status: "verified",
            runId,
            workItemId,
            passId: "p_test",
            artifactHash: `sha256:${"a".repeat(64)}`,
            headSha: target.headSha ?? sha("a"),
            outcome: "satisfied",
            workflow: "verify.pull-request",
          },
        };
      },
    },
  });
  try {
    if (!out.ok) throw Error(out.message);
    fake.pulls.push(pull(1));
    const deadline = Date.now() + 3000;
    while (!calls.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(calls).toEqual([undefined]);
    for (const gate of ["tests", undefined]) {
      const response = await fetch(out.started.url + API_ROUTES.runActions.replace(":id", runId), {
        method: "POST",
        headers: { origin: out.started.url, "content-type": "application/json" },
        body: JSON.stringify({ kind: "rerun_gate", gate }),
      });
      expect(response.status).toBe(202);
    }
    expect(calls).toEqual([undefined, ["tests"], []]);
    fake.closed.set(1, true);
    const until = Date.now() + 3000;
    let resolved: FactoryEvent | undefined;
    while (!resolved && Date.now() < until) {
      const history = await out.started.source.events({ runId, limit: 10 });
      if (history.ok) resolved = history.events.find((event) => event.type === "change.resolved");
      if (!resolved) await new Promise((r) => setTimeout(r, 10));
    }
    expect(resolved?.payload).toMatchObject({
      runId,
      resolution: "merged",
      artifactHash: `sha256:${"a".repeat(64)}`,
    });
  } finally {
    if (out.ok) await out.started.close();
    await fake.close();
  }
});
it("parses repeated repos and an explicit GitHub App", () => {
  expect(
    parseUpArgs(["--verify", "--repo", "a/b", "--repo=c/d", "--app", "factory"]),
  ).toMatchObject({ ok: true, args: { repos: ["a/b", "c/d"], app: "factory" } });
  expect(parseUpArgs(["--verify", "--demo"])).toMatchObject({ ok: false });
});
it("creates, installs, lists and deletes stored apps through the manifest flow", async () => {
  const fake = await startFakeGitHub();
  const store = fileCredentialStore({ dir: join(dir, "apps") });
  const output: string[] = [];
  const rt = {
    host: fake.host,
    store,
    out: (line: string) => output.push(line),
    err: (line: string) => output.push(line),
    openBrowser: async (url: string) => {
      const visit = await visitAsOwner(url);
      if (visit.callback.status !== 200) throw Error("fake browser failed");
      const app = fake.apps.at(-1);
      if (app) fake.addInstallation(app, app.owner.login);
    },
  };
  try {
    expect(
      await githubApp(
        [
          "create",
          "--org",
          "team",
          "--name",
          "team-factory",
          "--preset",
          "1b",
          "--webhook-url",
          "https://example.org/hooks",
        ],
        rt,
      ),
    ).toBe(0);
    const app = fake.apps[0];
    if (!app) throw Error("no app");
    const stored = unwrap(await store.get({ host: new URL(fake.origin).host, slug: app.slug }));
    expect(stored.installationId).toBe(app.installations[0]?.id);
    expect(app.manifest.default_permissions.contents).toBe("write");
    expect(app.manifest.hook_attributes.active).toBe(true);
    expect(await githubApp(["list"], rt)).toBe(0);
    expect(output.join("\n")).toContain(`${app.slug}@${stored.host}`);
    expect(output.join("\n")).toContain(`/apps/${app.slug}/installations/new`);
    expect(output.join("\n")).not.toContain("PRIVATE KEY");
    const preferred = await upConnection(undefined, store, "test-token-env");
    expect(preferred.baseUrl).toBe(fake.host.apiBaseUrl);
    expect(preferred.identityDescription).toContain("can write check runs");
    const override = await upConnection(undefined, store, "test-token-env", true);
    expect(override.identityDescription).toContain("GITHUB_TOKEN");
    const count = fake.installationCalls.length;
    expect(await githubApp(["create", "--name", "other-factory", "--no-wait"], rt)).toBe(0);
    expect(fake.installationCalls).toHaveLength(count);
    const other = fake.apps[1];
    if (!other) throw Error("no second app");
    expect((await upConnection(other.slug, store, "")).baseUrl).toBe(fake.host.apiBaseUrl);
    expect(unwrap(await store.get({ host: stored.host, slug: other.slug })).installationId).toBe(
      other.installations[0]?.id,
    );
    expect(await githubApp(["delete", app.slug], rt)).toBe(0);
    expect(output.at(-1)).toContain(`/organizations/team/settings/apps/${app.slug}/advanced`);
    expect(unwrap(await store.list()).apps).toHaveLength(1);
  } finally {
    await fake.close();
  }
});
