import { join } from "node:path";
import type { TaskProfileSpec } from "@agentrail/contracts";
import {
  type AgentStageRequest,
  canonical,
  hashBytes,
  type ProfileArchive,
} from "@agentrail/workflow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadAttemptResources } from "../../agent-stage/src/resources.ts";
import { type Catalog, makeCatalog } from "../../resources/test/fixture.ts";
import { buildRequest, requestBlobs } from "../../workflow/src/dispatch-request.ts";
import { setup } from "../../workflow/test/fixture.ts";
import { wireResources } from "../src/up-resources.ts";

const GATEWAY = "https://gateway.example.test/mcp/github";
const BUNDLE = "acme/web-bugfix@1.4.2";
const signal = new AbortController().signal;

describe("resources on an attempt request", () => {
  let catalog: Catalog;
  beforeEach(async () => {
    catalog = await makeCatalog();
  });
  afterEach(async () => {
    await catalog.cleanup();
  });

  async function attempt(digest: string, commit = catalog.commit) {
    const spec: TaskProfileSpec = {
      match: "true",
      context: { budget_tokens: 4000 },
      mcp: [{ server: "github", tools: ["get_issue"] }],
      resources: {
        arr: { agent: "acme/web-bugfix", version: "1.4.2", digest },
        extra_skills: { search: true, namespaces: ["vetted"], max: 2 },
      },
    };
    const t = await setup({
      docs: [
        {
          file: ".factory/profiles/small.yaml",
          data: {
            apiVersion: "factory/v1beta1",
            kind: "TaskProfile",
            metadata: { name: "small" },
            spec,
          },
        },
      ],
      scheduler: { localWorker: false },
    });
    const runId = await t.submit({ title: "Fix flaky tests" });
    const view = await t.view(runId);
    if (view.current.kind !== "agent") throw Error("fixture did not start an agent attempt");
    const input = {
      catalog: { repository: catalog.repo, commit },
      mirrorDir: join(catalog.dir, "mirror"),
      mcpGateway: (server: string) => (server === "github" ? GATEWAY : undefined),
      blobs: t.blobs,
    };
    const build = (profiles = wireResources(input)) => {
      if (view.current.kind !== "agent") throw Error("fixture lost its agent attempt");
      return buildRequest(
        t.engine,
        async () => ({
          ok: true,
          value: {
            cloneUrl: "https://example.test/repo.git",
            baseRef: "main",
            baseSha: "a".repeat(40),
          },
        }),
        view,
        view.current,
        signal,
        { profiles },
      );
    };
    return { build, input, blobs: t.blobs };
  }

  it("stores a stable git-catalog archive and authorizes its hash on the lease", async () => {
    const t = await attempt(catalog.lock.bundles[BUNDLE] as string);
    const built = await t.build();
    if (!built.ok) throw Error(built.error.message);
    const ref = built.value.resources;
    if (!ref) throw Error("request is missing resources");
    expect(await t.build()).toEqual(built);
    expect(ref.profile).toBe("small");
    expect(ref.bundle?.digest).toBe(catalog.lock.bundles[BUNDLE]);
    expect(ref.mcp).toEqual([{ server: "github", url: GATEWAY }]);
    expect(ref.skills.map(({ name, extra }) => [name, extra])).toEqual([
      ["tdd", false],
      ["changelog", false],
      ["flaky-tests", true],
    ]);
    expect([...requestBlobs(built.value)]).toContain(ref.archive);
    const blob = await t.blobs.get(ref.archive);
    if (!blob) throw Error("archive is missing");
    expect(blob.mediaType).toBe("application/json");
    expect(hashBytes(blob.content)).toBe(ref.archive);
    const text = new TextDecoder().decode(blob.content);
    const archive: ProfileArchive = JSON.parse(text);
    expect(text).toBe(canonical(archive));
    expect(archive.bundle?.prompts[0]?.text).toContain("Fix the bug");
    expect(archive.skills[0]?.files[0]?.path).toBe("SKILL.md");

    const remote: AgentStageRequest = JSON.parse(JSON.stringify(built.value));
    const rendered = await loadAttemptResources(remote, t.blobs, []);
    if (!rendered.ok) throw Error(rendered.error.message);
    expect(rendered.value.mcpServers).toEqual({ github: GATEWAY });
    expect(rendered.value.skills.map(({ skill }) => skill.name)).toEqual([
      "tdd",
      "changelog",
      "flaky-tests",
    ]);
    expect(new TextDecoder().decode(rendered.value.skills[0]?.files[0]?.content)).toContain(
      "Write the failing test first",
    );
    const leaseGateway = { gateway: "http://gateway.example.test:1234/mcp" };
    expect(await loadAttemptResources(remote, t.blobs, [], leaseGateway)).toMatchObject({
      ok: true,
      value: { mcpServers: leaseGateway },
    });
  }, 30_000);

  it("refuses a lock mismatch during preparation with a non-retryable error", async () => {
    const t = await attempt(`sha256:${"f".repeat(64)}`);
    expect(await t.build()).toMatchObject({
      ok: false,
      error: { code: "lock_mismatch", retryable: false },
    });
  }, 30_000);

  it("returns a retryable error when the resolved archive cannot be stored", async () => {
    const t = await attempt(catalog.lock.bundles[BUNDLE] as string);
    const profiles = wireResources({
      ...t.input,
      blobs: {
        ...t.blobs,
        put: async () => {
          throw Error("fixture disk unavailable");
        },
      },
    });
    expect(await t.build(profiles)).toMatchObject({
      ok: false,
      error: { code: "resource_unavailable", retryable: true },
    });
  }, 30_000);

  it("refuses an archive whose bytes differ from the request hash", async () => {
    const t = await attempt(catalog.lock.bundles[BUNDLE] as string);
    const built = await t.build();
    if (!built.ok) throw Error(built.error.message);
    const rendered = await loadAttemptResources(
      built.value,
      {
        get: async () => ({
          mediaType: "application/json",
          content: new TextEncoder().encode("{}"),
        }),
      },
      [],
    );
    expect(rendered).toMatchObject({
      ok: false,
      error: { code: "lock_mismatch", retryable: false },
    });
  }, 30_000);
});
