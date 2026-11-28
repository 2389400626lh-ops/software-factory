/**
 * Task profiles' resources in `factory up` (P2-48 for P2-46, ADR-0019 §7): a profile pinning a
 * bundle from the checkout's own git catalog (`.factory/resources`, committed) is resolved when
 * the attempt's request is built, and the agent's harness configuration holds the bundle's skill.
 * The catalog is served at HEAD: uncommitted changes are warned about, and a checkout with no git
 * repository refuses to start. A factory without such a profile wires nothing.
 *
 * Synthetic fixture: a git catalog written by hand, in the layout of docs/architecture-plan.md
 * §5.7 and ADR-0003 (packages/resources/test/fixture.ts's).
 */
import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HarnessFactory } from "@agentrail/agent-stage";
import { afterEach, describe, expect, it } from "vitest";
import { formatLock, LOCK_FILE, lockCatalogDirectory } from "../../resources/src/index.ts";
import { mcpScoped, profilesWithResources } from "../src/up-wave4-resources.ts";
import { type Checkout, checkout, OWNER, SLUG, workflowYaml } from "./wave4/support.ts";

const made: Checkout[] = [];
afterEach(async () => {
  for (const c of made.splice(0)) await c.dispose();
});

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(
      "git",
      ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args],
      {
        cwd,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      },
      (error, stdout, stderr) =>
        error ? reject(new Error(stderr || error.message)) : resolve(stdout.trim()),
    ),
  );
}

const SKILL =
  "---\nname: tdd\ndescription: Write the failing test first.\n---\nBundled: test first.\n";
const RESOURCES = {
  "resources/skills/acme/tdd/1.0.0/SKILL.md": SKILL,
  "resources/bundles/acme/tiny/1.0.0/bundle.yaml": [
    "agent: acme/tiny",
    "version: 1.0.0",
    "skills:",
    "  - acme/tdd@1.0.0",
    "",
  ].join("\n"),
};
const profileYaml = (digest: string) => `apiVersion: factory/v1beta1
kind: TaskProfile
metadata: { name: small }
spec:
  match: "true"
  context: { budget_tokens: 1000 }
  resources:
    arr: { agent: acme/tiny, version: 1.0.0, digest: "${digest}" }
`;

/** A checkout whose `.factory/` holds the catalog and a profile pinning its bundle, committed. */
async function cataloged(options: { commit?: boolean } = {}) {
  const c = await checkout({
    files: { ...RESOURCES, "workflows/acme.yaml": workflowYaml("small") },
  });
  made.push(c);
  const resources = join(c.checkout, ".factory", "resources");
  const lock = await lockCatalogDirectory(resources);
  await writeFile(join(resources, LOCK_FILE), formatLock(lock));
  const digest = lock.bundles["acme/tiny@1.0.0"];
  if (!digest) throw new Error("the lock has no digest for the bundle");
  const profiles = join(c.checkout, ".factory", "profiles");
  await mkdir(profiles, { recursive: true });
  await writeFile(join(profiles, "small.yaml"), profileYaml(digest));
  if (options.commit !== false) {
    await git(c.checkout, ["init", "-q", "--template=", "."]);
    await writeFile(join(c.checkout, ".gitignore"), ".factory-local/\n");
    await git(c.checkout, ["add", "-A"]);
    await git(c.checkout, ["commit", "-q", "-m", "factory"]);
  }
  return c;
}

/** Every file under `dir` whose path ends with `suffix`. */
async function find(dir: string, suffix: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile() && path.endsWith(suffix)) out.push(path);
  }
  return out;
}

/** A harness that reads the skills the stage configured, then stops the attempt. */
function probe() {
  const seen: string[] = [];
  let resolveSeen: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    resolveSeen = resolve;
  });
  const factory: HarnessFactory = async ({ root }) => ({
    ok: true,
    // Only what the stage calls before and at the session's start.
    value: {
      id: "probe",
      harness: "claude-code",
      capabilities: () => ({ approvals: { toolAllowlist: true } }) as never,
      async start() {
        for (const path of await find(root, "/skills/tdd/SKILL.md"))
          seen.push(await readFile(path, "utf8"));
        resolveSeen();
        return {
          ok: false,
          error: { code: "probe", message: "the probe ends here", fatal: true, retryable: false },
        };
      },
      async resume() {
        return {
          ok: false,
          error: { code: "probe", message: "no resume", fatal: true, retryable: false },
        };
      },
    } as never,
  });
  return { factory, seen, done };
}

describe("factory up's task profile resources", () => {
  it("resolves a profile's bundle from the committed catalog into the agent's harness config", async () => {
    const c = await cataloged();
    const harness = probe();
    const started = await c.start({
      rt: { harnesses: () => ({ "claude-code": harness.factory }) },
    });
    const submitted = await started.agents?.coordinator.submitWorkItem({
      title: "Fix the flaky test",
      source: { type: "factory.web", deliveryId: "p2-48-1" },
      dedupeKey: "manual:p2-48-1",
      requester: { kind: "user", id: OWNER },
      repo: SLUG,
      workflow: "acme.triage",
    } as never);
    if (!submitted?.ok) throw new Error(JSON.stringify(submitted));
    await Promise.race([
      harness.done,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`no attempt: ${c.warnings.join("\n")}`)), 60_000),
      ),
    ]);
    expect(harness.seen).toEqual([SKILL]);
    expect(c.warnings.filter((w) => /resources/.test(w))).toEqual([]);
  }, 90_000);

  it("warns at startup that uncommitted catalog changes aren't served", async () => {
    const c = await cataloged();
    await writeFile(
      join(c.checkout, ".factory", "resources", "skills", "acme", "tdd", "1.0.0", "SKILL.md"),
      `${SKILL}More.\n`,
    );
    await c.start();
    expect(c.warnings.some((w) => /\.factory\/resources has uncommitted changes/.test(w))).toBe(
      true,
    );
  }, 60_000);

  it("doesn't start when the checkout has no git repository to serve the catalog from", async () => {
    const c = await cataloged({ commit: false });
    await expect(c.start()).rejects.toThrow(/task profile small names resources/);
  }, 60_000);

  it("wires nothing for a factory without such a profile", async () => {
    const c = await checkout({});
    made.push(c);
    // Not a git repository: a profile with resources would refuse to start (above).
    const started = await c.start();
    expect(profilesWithResources(started.agents?.factory as never)).toEqual([]);
  }, 60_000);
});

describe("mcpScoped", () => {
  const profile = {
    name: "small",
    spec: {
      match: "true",
      context: { budget_tokens: 1000 },
      mcp: [
        { server: "github", tools: ["get_issue"] },
        { server: "sentry", tools: ["list_issues"] },
      ],
    },
  };
  const resources = {
    profile: "small",
    skills: [],
    mcp: [{ server: "github", url: "https://gateway.example.test/mcp/github" }],
    archive: `sha256:${"a".repeat(64)}`,
  };
  const bundle = { agent: "acme/tiny", version: "1.0.0", digest: `sha256:${"b".repeat(64)}` };

  it("cuts the profile's grants to a resolved bundle's servers", () => {
    expect(mcpScoped({ profile, resources: { ...resources, bundle } }).profile?.spec.mcp).toEqual([
      { server: "github", tools: ["get_issue"] },
    ]);
  });

  it("leaves a request without a bundle as it is", () => {
    const request = { profile, resources };
    expect(mcpScoped(request)).toBe(request);
    const plain = { profile };
    expect(mcpScoped(plain)).toBe(plain);
  });
});
