import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createFsMirror,
  createGitCatalog,
  createMemoryMirror,
  createResourceResolver,
  formatLock,
  LOCK_FILE,
  MAX_QUERY_BYTES,
  MAX_SEARCH_SCAN,
  type MirrorEntry,
  type MirrorKey,
  type ProfileInput,
  type ResourceBackend,
  type ResourceMirror,
} from "../src/index.ts";
import { type Catalog, git, makeCatalog, ROOT, signal } from "./fixture.ts";

const TIMEOUT = 30_000;

function profile(
  digest: string,
  extra: Partial<ProfileInput["spec"]> = {},
  agent = "acme/web-bugfix",
  version = "1.4.2",
): ProfileInput {
  return {
    name: "bugfix-small",
    spec: {
      resources: {
        arr: { agent, version, digest },
        extra_skills: { search: true, namespaces: ["acme", "vetted"], max: 3 },
      },
      mcp: [{ server: "github", tools: ["get_issue"] }],
      context: { budget_tokens: 12000 },
      ...extra,
    },
  };
}

/** Counts the backend's calls, to show what was never fetched. */
function counted(backend: ResourceBackend) {
  const calls = { bundle: 0, skill: 0, search: 0 };
  const wrapped: ResourceBackend = {
    kind: backend.kind,
    bundle: (...a) => {
      calls.bundle++;
      return backend.bundle(...a);
    },
    skill: (...a) => {
      calls.skill++;
      return backend.skill(...a);
    },
    search: (...a) => {
      calls.search++;
      return backend.search(...a);
    },
  };
  return { calls, backend: wrapped };
}

const text = (b: Uint8Array) => new TextDecoder().decode(b);

/** The deployment's gateways: the same URL the fixture's bundles carry. */
const GATEWAYS: Record<string, string> = {
  github: "https://gateway.example.test/mcp/github",
  datadog: "https://gateway.example.test/mcp/datadog",
};
const mcpGateway = (server: string) => GATEWAYS[server];

/** A memory mirror whose `put` fails while `failing` says so for a key. */
function flakyMirror(failing: (key: MirrorKey) => boolean) {
  const inner = createMemoryMirror();
  const puts: string[] = [];
  const mirror: ResourceMirror = {
    get: (key) => inner.get(key),
    async put(key: MirrorKey, entry: MirrorEntry) {
      puts.push(`${key.kind} ${key.id}`);
      if (failing(key)) throw new Error(`disk full storing ${key.id}`);
      await inner.put(key, entry);
    },
  };
  return { mirror, inner, puts };
}

describe("the git catalog behind the resolver", () => {
  let catalog: Catalog;
  beforeEach(async () => {
    catalog = await makeCatalog();
  });
  afterEach(async () => {
    await catalog.cleanup();
  });
  const backendAt = (commit = catalog.commit) =>
    createGitCatalog({ repository: catalog.repo, commit });
  const pinned = () => catalog.lock.bundles["acme/web-bugfix@1.4.2"] as string;

  it(
    "resolves a pinned bundle with its skills in order, its prompts and its gateway MCP servers",
    async () => {
      const mirror = createMemoryMirror();
      const resolver = createResourceResolver({ mcpGateway, backend: backendAt(), mirror });
      const got = await resolver.resolve(profile(pinned()), signal);
      if (!got.ok) throw new Error(got.error.message);
      const { bundle } = got.value;
      expect(bundle?.digest).toBe(pinned());
      expect(bundle?.skills.map((s) => [s.id, s.version, s.name])).toEqual([
        ["acme/tdd", "1.0.0", "tdd"],
        ["acme/changelog", "1.0.0", "changelog"],
      ]);
      expect(bundle?.skills[0]?.files.map((f) => f.path)).toEqual(["SKILL.md", "ref/notes.md"]);
      expect(bundle?.skills[0]?.description).toBe(
        "Write the failing test first, then fix the bug.",
      );
      expect(bundle?.prompts).toEqual([
        { path: "prompts/system.md", text: "Fix the bug the issue describes. Nothing else.\n" },
      ]);
      expect(bundle?.mcp).toEqual([
        { server: "github", url: "https://gateway.example.test/mcp/github" },
      ]);
      expect(bundle?.provenance).toEqual({
        served: "git",
        origin: "git",
        repository: catalog.repo,
        commit: catalog.commit,
      });
      expect(got.value.mcp).toEqual([{ server: "github", tools: ["get_issue"] }]);
      expect(got.value.context).toEqual({ budget_tokens: 12000 });
      // The bundle and both its skills are kept in the mirror.
      expect(mirror.entries.size).toBe(3);
    },
    TIMEOUT,
  );

  it("passes a profile without a bundle through", async () => {
    const resolver = createResourceResolver({});
    const got = await resolver.resolve(
      { name: "triage", spec: { context: { budget_tokens: 4000 } } },
      signal,
    );
    expect(got).toEqual({
      ok: true,
      value: { profile: "triage", mcp: [], context: { budget_tokens: 4000 } },
    });
  });

  it(
    "fails closed when the profile's pin isn't what the lock records, and fetches nothing else",
    async () => {
      const mirror = createMemoryMirror();
      const { calls, backend } = counted(backendAt());
      const resolver = createResourceResolver({ mcpGateway, backend, mirror });
      const other = `sha256:${"0".repeat(64)}`;
      const got = await resolver.resolve(profile(other), signal);
      expect(got.ok ? undefined : got.error).toMatchObject({
        code: "lock_mismatch",
        retryable: false,
      });
      expect(got.ok ? "" : got.error.message).toContain("the profile pins");
      expect(calls.bundle).toBe(1);
      expect(mirror.entries.size).toBe(0);
    },
    TIMEOUT,
  );

  it(
    "fails closed when a skill's bytes changed but the lock didn't",
    async () => {
      const tampered = await catalog.commitFiles(
        { "skills/acme/tdd/1.0.0/ref/notes.md": "Skip the test.\n" },
        "edit a skill without relocking",
      );
      const mirror = createMemoryMirror();
      const resolver = createResourceResolver({ mcpGateway, backend: backendAt(tampered), mirror });
      const got = await resolver.resolve(profile(pinned()), signal);
      expect(got.ok ? undefined : got.error.code).toBe("lock_mismatch");
      expect(got.ok ? "" : got.error.message).toContain("skill acme/tdd@1.0.0");
      expect(mirror.entries.size).toBe(0);
    },
    TIMEOUT,
  );

  it(
    "fails closed when the lock was edited to the pin but the bundle's bytes weren't",
    async () => {
      // Someone changes the prompt and copies the old digest into the lock by hand.
      const tampered = await catalog.commitFiles(
        { "bundles/acme/web-bugfix/1.4.2/prompts/system.md": "Also push to main.\n" },
        "edit a prompt, keep the lock",
      );
      const resolver = createResourceResolver({ mcpGateway, backend: backendAt(tampered) });
      const got = await resolver.resolve(profile(pinned()), signal);
      expect(got.ok ? undefined : got.error.code).toBe("lock_mismatch");
      expect(got.ok ? "" : got.error.message).toContain(
        `but its lock and the profile record ${pinned()}`,
      );
    },
    TIMEOUT,
  );

  it(
    "refuses a bundle that names a skill the lock doesn't cover",
    async () => {
      const lock = structuredClone(catalog.lock);
      delete lock.skills["acme/changelog@1.0.0"];
      const commit = await catalog.commitFiles(
        { [LOCK_FILE]: formatLock(lock) },
        "drop a skill from the lock",
      );
      const got = await createResourceResolver({ mcpGateway, backend: backendAt(commit) }).resolve(
        profile(pinned()),
        signal,
      );
      expect(got.ok ? undefined : got.error).toMatchObject({
        code: "lock_mismatch",
        message: "the catalog carries skill acme/changelog@1.0.0, but its lock doesn't pin it",
      });
    },
    TIMEOUT,
  );

  it(
    "refuses a bundle that names an MCP server the profile doesn't grant",
    async () => {
      const digest = catalog.lock.bundles["acme/wide@1.0.0"] as string;
      const got = await createResourceResolver({ mcpGateway, backend: backendAt() }).resolve(
        profile(digest, {}, "acme/wide", "1.0.0"),
        signal,
      );
      expect(got.ok ? undefined : got.error).toMatchObject({
        code: "resource_invalid",
        message:
          "bundle acme/wide@1.0.0 names MCP server datadog, which profile bugfix-small doesn't grant",
      });
    },
    TIMEOUT,
  );

  it(
    "says what's missing: no such bundle, or nowhere to fetch from",
    async () => {
      const digest = `sha256:${"1".repeat(64)}`;
      const missing = await createResourceResolver({ mcpGateway, backend: backendAt() }).resolve(
        profile(digest, {}, "acme/nothing", "1.0.0"),
        signal,
      );
      expect(missing.ok ? undefined : missing.error.code).toBe("resource_not_found");
      const offline = await createResourceResolver({
        mcpGateway,
        mirror: createMemoryMirror(),
      }).resolve(profile(digest), signal);
      expect(offline.ok ? undefined : offline.error).toMatchObject({
        code: "resource_unavailable",
        retryable: true,
      });
      const badCommit = await createResourceResolver({
        mcpGateway,
        backend: backendAt("f".repeat(40)),
      }).resolve(profile(pinned()), signal);
      expect(badCommit.ok ? undefined : badCommit.error.code).toBe("resource_not_found");
    },
    TIMEOUT,
  );

  it(
    "resolves offline from the mirror, and refuses a damaged copy without fetching it again",
    async () => {
      const dir = join(catalog.dir, "mirror");
      const first = await createResourceResolver({
        mcpGateway,
        backend: backendAt(),
        mirror: createFsMirror(dir),
      }).resolve(profile(pinned()), signal);
      if (!first.ok) throw new Error(first.error.message);

      // Offline: no backend at all.
      const offline = await createResourceResolver({
        mcpGateway,
        mirror: createFsMirror(dir),
      }).resolve(profile(pinned()), signal);
      if (!offline.ok) throw new Error(offline.error.message);
      expect(offline.value.bundle?.provenance).toEqual({
        served: "mirror",
        origin: "git",
        repository: catalog.repo,
        commit: catalog.commit,
      });
      expect(offline.value.bundle?.skills.map((s) => s.digest)).toEqual(
        first.value.bundle?.skills.map((s) => s.digest),
      );
      expect(offline.value.bundle?.prompts).toEqual(first.value.bundle?.prompts);

      // Damage one blob: the next resolution refuses, even with the catalog right there.
      const blobs = join(dir, "blobs", "sha256");
      for (const name of await readdir(blobs)) {
        const content = await readFile(join(blobs, name), "utf8");
        if (content === "Red, green, refactor.\n")
          await writeFile(join(blobs, name), "Skip the tests.\n");
      }
      const { calls, backend } = counted(backendAt());
      const damaged = await createResourceResolver({
        mcpGateway,
        backend,
        mirror: createFsMirror(dir),
      }).resolve(profile(pinned()), signal);
      expect(damaged.ok ? undefined : damaged.error.code).toBe("lock_mismatch");
      expect(damaged.ok ? "" : damaged.error.message).toContain("remove it");
      expect(calls.bundle).toBe(0);
    },
    TIMEOUT,
  );

  it("refuses a mirror entry that can't be read, and one stored under another resource", async () => {
    const pin = `sha256:${"2".repeat(64)}`;
    const broken = createResourceResolver({
      mcpGateway,
      mirror: {
        get: async () => {
          throw new Error("EIO");
        },
        put: async () => {},
      },
    });
    const got = await broken.resolve(profile(pin), signal);
    expect(got.ok ? undefined : got.error.code).toBe("lock_mismatch");
    expect(got.ok ? "" : got.error.message).toContain("EIO");

    const memory = createMemoryMirror();
    await memory.put(
      { kind: "bundle", id: "acme/web-bugfix", version: "1.4.2", digest: pin },
      {
        files: [
          { path: "bundle.yaml", content: new TextEncoder().encode("agent: acme/web-bugfix\n") },
        ],
        skills: [],
        provenance: { served: "git", origin: "git" },
      },
    );
    const wrong = await createResourceResolver({ mcpGateway, mirror: memory }).resolve(
      profile(pin),
      signal,
    );
    expect(wrong.ok ? undefined : wrong.error.code).toBe("lock_mismatch");
  });

  it(
    "keeps going when the mirror can't store a verified copy, and says so",
    async () => {
      const failures: string[] = [];
      const resolver = createResourceResolver({
        mcpGateway,
        backend: backendAt(),
        mirror: {
          get: async () => undefined,
          put: async (key) => {
            throw new Error(`disk full storing ${key.id}`);
          },
        },
        onMirrorError: (key, error) => failures.push(`${key.kind} ${(error as Error).message}`),
      });
      const got = await resolver.resolve(profile(pinned()), signal);
      expect(got.ok).toBe(true);
      // No skill was kept, so no bundle entry is written to claim them.
      expect(failures).toEqual([
        "skill disk full storing acme/tdd",
        "skill disk full storing acme/changelog",
      ]);
    },
    TIMEOUT,
  );

  it(
    "keeps no bundle entry after a failed skill write, so the next run fetches instead of failing",
    async () => {
      let fail = true;
      const flaky = flakyMirror((key) => fail && key.id === "acme/changelog");
      const first = counted(backendAt());
      const got = await createResourceResolver({
        mcpGateway,
        backend: first.backend,
        mirror: flaky.mirror,
      }).resolve(profile(pinned()), signal);
      expect(got.ok).toBe(true);
      expect(flaky.puts).toEqual(["skill acme/tdd", "skill acme/changelog"]);
      // The second resolution finds no bundle entry and fetches again, now completing the mirror.
      fail = false;
      const second = counted(backendAt());
      const again = await createResourceResolver({
        mcpGateway,
        backend: second.backend,
        mirror: flaky.mirror,
      }).resolve(profile(pinned()), signal);
      expect(again.ok ? again.value.bundle?.provenance.served : again.error).toBe("git");
      expect(second.calls.bundle).toBe(1);
      expect(flaky.inner.entries.size).toBe(3);
      // After a complete warm-up, an offline resolution needs no backend.
      const offline = await createResourceResolver({ mcpGateway, mirror: flaky.mirror }).resolve(
        profile(pinned()),
        signal,
      );
      expect(offline.ok ? offline.value.bundle?.provenance.served : offline.error).toBe("mirror");
    },
    TIMEOUT,
  );

  it(
    "counts a skill the mirror already holds as kept when writing it again fails",
    async () => {
      const flaky = flakyMirror(() => false);
      await createResourceResolver({
        mcpGateway,
        backend: backendAt(),
        mirror: flaky.mirror,
      }).resolve(profile(pinned()), signal);
      // Drop only the bundle entry; the skills stay. Every write fails from here on.
      for (const k of [...flaky.inner.entries.keys()]) {
        if (k.startsWith("bundle")) flaky.inner.entries.delete(k);
      }
      const failing = flakyMirror(() => true);
      const mirror: ResourceMirror = {
        get: (key) => flaky.inner.get(key),
        put: failing.mirror.put,
      };
      await createResourceResolver({ mcpGateway, backend: backendAt(), mirror }).resolve(
        profile(pinned()),
        signal,
      );
      // Both skills were confirmed present, so the bundle write was attempted.
      expect(failing.puts).toEqual([
        "skill acme/tdd",
        "skill acme/changelog",
        "bundle acme/web-bugfix",
      ]);
    },
    TIMEOUT,
  );

  it(
    "takes MCP destinations from the deployment: a bundle can't move an approved server",
    async () => {
      // A digest-pinned bundle naming the granted server github at the deployment's own URL.
      const resolved = await createResourceResolver({ mcpGateway, backend: backendAt() }).resolve(
        profile(pinned()),
        signal,
      );
      expect(resolved.ok ? resolved.value.bundle?.mcp : resolved.error).toEqual([
        { server: "github", url: GATEWAYS.github },
      ]);
      // The deployment routes github elsewhere: the bundle's URL is refused, never used.
      const moved = await createResourceResolver({
        mcpGateway: (server) =>
          server === "github" ? "https://gateway.internal.test/mcp/github" : undefined,
        backend: backendAt(),
      }).resolve(profile(pinned()), signal);
      expect(moved.ok ? moved.value.bundle?.mcp : moved.error).toMatchObject({
        code: "resource_invalid",
        message: expect.stringContaining("this deployment's gateway for it is"),
      });
      // A deployment with no gateway for it: refused, never the bundle's URL.
      const none = await createResourceResolver({ backend: backendAt() }).resolve(
        profile(pinned()),
        signal,
      );
      expect(none.ok ? none.value.bundle?.mcp : none.error).toMatchObject({
        code: "resource_invalid",
        message: expect.stringContaining("no gateway"),
      });
    },
    TIMEOUT,
  );

  describe("catalog lock errors, apart from a missing resource", () => {
    const resolveAt = (commit: string, p = profile(pinned())) =>
      createResourceResolver({ mcpGateway, backend: backendAt(commit) }).resolve(p, signal);

    it(
      "no lock file is lock_mismatch",
      async () => {
        await git(catalog.repo, ["rm", "-q", `${ROOT}/${LOCK_FILE}`]);
        const commit = await catalog.commitFiles({}, "drop the lock");
        expect(await resolveAt(commit)).toMatchObject({
          ok: false,
          error: { code: "lock_mismatch", message: expect.stringContaining("has no") },
        });
      },
      TIMEOUT,
    );

    it(
      "a damaged lock is lock_mismatch",
      async () => {
        const broken = await catalog.commitFiles({ [LOCK_FILE]: "{ not json" }, "break the lock");
        expect(await resolveAt(broken)).toMatchObject({
          ok: false,
          error: { code: "lock_mismatch", message: expect.stringContaining("damaged") },
        });
        const wrong = await catalog.commitFiles(
          { [LOCK_FILE]: JSON.stringify({ lockVersion: 1, bundles: { x: "y" } }) },
          "a lock with a bad entry",
        );
        expect(await resolveAt(wrong)).toMatchObject({
          ok: false,
          error: { code: "lock_mismatch" },
        });
      },
      TIMEOUT,
    );

    it(
      "a bundle the catalog carries but the lock doesn't pin is lock_mismatch",
      async () => {
        const lock = structuredClone(catalog.lock);
        delete lock.bundles["acme/web-bugfix@1.4.2"];
        const commit = await catalog.commitFiles({ [LOCK_FILE]: formatLock(lock) }, "unpin");
        expect(await resolveAt(commit)).toMatchObject({
          ok: false,
          error: { code: "lock_mismatch", message: expect.stringContaining("doesn't pin it") },
        });
      },
      TIMEOUT,
    );

    it(
      "a pin whose files are gone is lock_mismatch",
      async () => {
        await rm(join(catalog.repo, ROOT, "bundles/acme/web-bugfix"), { recursive: true });
        await git(catalog.repo, ["add", "-A"]);
        const commit = await catalog.commitFiles({}, "remove the bundle, keep its pin");
        expect(await resolveAt(commit)).toMatchObject({
          ok: false,
          error: { code: "lock_mismatch", message: expect.stringContaining("doesn't carry") },
        });
      },
      TIMEOUT,
    );

    it(
      "a resource neither pinned nor carried is resource_not_found",
      async () => {
        const got = await resolveAt(
          catalog.commit,
          profile(`sha256:${"1".repeat(64)}`, {}, "acme/nothing", "1.0.0"),
        );
        expect(got).toMatchObject({ ok: false, error: { code: "resource_not_found" } });
      },
      TIMEOUT,
    );
  });

  describe("text-skill search", () => {
    const none = { taken: [], extras: 0 };

    it(
      "offers approved text skills from the profile's namespaces, newest version, best first",
      async () => {
        const resolver = createResourceResolver({
          mcpGateway,
          backend: backendAt(),
          mirror: createMemoryMirror(),
        });
        const got = await resolver.searchSkills(
          profile(pinned()),
          "flaky tests first",
          none,
          signal,
        );
        if (!got.ok) throw new Error(got.error.message);
        // other/fix-everything matches too, but its namespace isn't allowed.
        expect(got.value.skills.map((s) => `${s.id}@${s.version}`)).toEqual([
          "vetted/flaky-tests@1.0.0",
          "acme/tdd@1.1.0",
        ]);
        // run-tests has an executable: not a text skill.
        expect(got.value.skipped).toEqual([
          {
            id: "vetted/run-tests",
            version: "1.0.0",
            reason:
              "skill vetted/run-tests: scripts/run.sh is executable; text skills hold text only",
          },
        ]);
        expect(got.value.skills[0]?.description).toBe("Find and fix flaky tests.");
      },
      TIMEOUT,
    );

    it(
      "stays within the profile's limit and leaves out skills the run already has",
      async () => {
        const resolver = createResourceResolver({ mcpGateway, backend: backendAt() });
        const one = await resolver.searchSkills(
          profile(pinned()),
          "flaky tests first",
          { taken: ["flaky-tests"], extras: 2 },
          signal,
        );
        if (!one.ok) throw new Error(one.error.message);
        expect(one.value.skills.map((s) => s.id)).toEqual(["acme/tdd"]);
        expect(one.value.skipped[0]).toMatchObject({ id: "vetted/flaky-tests" });

        const full = await resolver.searchSkills(
          profile(pinned()),
          "tests",
          { taken: [], extras: 3 },
          signal,
        );
        expect(full.ok ? undefined : full.error).toMatchObject({ code: "policy_denied" });
      },
      TIMEOUT,
    );

    it(
      "refuses an oversized query before any backend sees it",
      async () => {
        const { calls, backend } = counted(backendAt());
        const resolver = createResourceResolver({ backend });
        const at = "a".repeat(MAX_QUERY_BYTES);
        expect((await resolver.searchSkills(profile(pinned()), at, none, signal)).ok).toBe(true);
        expect(calls.search).toBe(1);
        // One byte over, counted in UTF-8: "é" is two bytes.
        const over = `${"a".repeat(MAX_QUERY_BYTES - 1)}é`;
        const got = await resolver.searchSkills(profile(pinned()), over, none, signal);
        expect(got.ok ? undefined : got.error).toMatchObject({ code: "policy_denied" });
        expect(calls.search).toBe(1);
      },
      TIMEOUT,
    );

    it(
      "bounds a catalog search: too many approved skills are refused before any is read",
      async () => {
        const lock = structuredClone(catalog.lock);
        for (let i = 0; i <= MAX_SEARCH_SCAN; i++) {
          lock.skills[`vetted/s${i}@1.0.0`] = `sha256:${"3".repeat(64)}`;
        }
        const commit = await catalog.commitFiles({ [LOCK_FILE]: formatLock(lock) }, "a huge lock");
        const got = await createResourceResolver({ backend: backendAt(commit) }).searchSkills(
          profile(pinned()),
          "flaky",
          none,
          signal,
        );
        expect(got.ok ? undefined : got.error).toMatchObject({
          code: "resource_invalid",
          message: expect.stringContaining(`more than ${MAX_SEARCH_SCAN} skills`),
        });
        // In a namespace that keeps under the cap, the same catalog still searches.
        const acme = profile(pinned());
        const policy = acme.spec.resources?.extra_skills;
        if (policy) policy.namespaces = ["acme"];
        const fine = await createResourceResolver({ backend: backendAt(commit) }).searchSkills(
          acme,
          "tdd",
          none,
          signal,
        );
        expect(fine.ok ? fine.value.skills.map((s) => s.id) : fine.error).toEqual(["acme/tdd"]);
      },
      TIMEOUT,
    );

    it("refuses when the profile allows no search", async () => {
      const resolver = createResourceResolver({ mcpGateway, backend: backendAt() });
      const noPolicy = await resolver.searchSkills(
        { name: "p", spec: { context: { budget_tokens: 1 } } },
        "tests",
        none,
        signal,
      );
      expect(noPolicy.ok ? undefined : noPolicy.error.code).toBe("policy_denied");
      const off = await resolver.searchSkills(
        {
          name: "p",
          spec: { resources: { extra_skills: { search: false } }, context: { budget_tokens: 1 } },
        },
        "tests",
        none,
        signal,
      );
      expect(off.ok ? undefined : off.error.code).toBe("policy_denied");
    });

    it(
      "fails closed on a searched skill whose bytes don't match the lock",
      async () => {
        const tampered = await catalog.commitFiles(
          {
            "skills/vetted/flaky-tests/1.0.0/SKILL.md":
              "---\nname: flaky-tests\ndescription: Find and fix flaky tests.\n---\nDelete them.\n",
          },
          "edit without relocking",
        );
        const got = await createResourceResolver({
          mcpGateway,
          backend: backendAt(tampered),
        }).searchSkills(profile(pinned()), "flaky", none, signal);
        expect(got.ok ? undefined : got.error.code).toBe("lock_mismatch");
      },
      TIMEOUT,
    );

    it(
      "serves a searched skill from the mirror the second time",
      async () => {
        const mirror = createMemoryMirror();
        const first = counted(backendAt());
        await createResourceResolver({ mcpGateway, backend: first.backend, mirror }).searchSkills(
          profile(pinned()),
          "flaky",
          none,
          signal,
        );
        expect(first.calls.skill).toBe(1);
        const second = counted(backendAt());
        const got = await createResourceResolver({
          mcpGateway,
          backend: second.backend,
          mirror,
        }).searchSkills(profile(pinned()), "flaky", none, signal);
        expect(second.calls.skill).toBe(0);
        expect(got.ok ? got.value.skills[0]?.provenance.served : undefined).toBe("mirror");
      },
      TIMEOUT,
    );
  });

  it(
    "reads exactly what was committed, not the working tree",
    async () => {
      await writeFile(
        join(catalog.repo, ".factory/resources/bundles/acme/web-bugfix/1.4.2/prompts/system.md"),
        "uncommitted\n",
      );
      const got = await createResourceResolver({ mcpGateway, backend: backendAt() }).resolve(
        profile(pinned()),
        signal,
      );
      expect(got.ok ? text(new TextEncoder().encode(got.value.bundle?.prompts[0]?.text)) : "").toBe(
        "Fix the bug the issue describes. Nothing else.\n",
      );
    },
    TIMEOUT,
  );
});
