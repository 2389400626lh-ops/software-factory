// Synthetic fixture: a fake ARR client whose lock shape follows ADR-0003's spike (ARR v1.17.1's lock document: a digest and component pins); no registry was called.
import { describe, expect, it } from "vitest";
import {
  type ArrBackendOptions,
  type ArrClient,
  type ArrExport,
  type ArrLock,
  bundleDigest,
  createArrBackend,
  createMemoryMirror,
  createResourceResolver,
  type ProfileInput,
  type ResourceFile,
  sha256Ref,
  skillDigest,
} from "../src/index.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const file = (path: string, content: string): ResourceFile => ({ path, content: enc(content) });

const SKILL = [
  file("SKILL.md", "---\nname: triage\ndescription: Triage an incident.\n---\nLook first.\n"),
];
const BUNDLE = [
  file(
    "bundle.yaml",
    "agent: acme/sre\nversion: 2.0.0\nskills: [acme/triage@1.0.0]\nmcp:\n  - { server: sentry, url: 'https://gateway.example.test/mcp/sentry' }\n",
  ),
];
const LOCK: ArrLock = {
  digest: `sha256:${"a".repeat(64)}`,
  components: [
    { kind: "skill", name: "acme/triage", version: "1.0.0", digest: `sha256:${"b".repeat(64)}` },
  ],
};
const EXPORT: ArrExport = {
  lock: LOCK,
  files: BUNDLE,
  skills: [{ id: "acme/triage", version: "1.0.0", files: SKILL }],
};
const DIGEST = bundleDigest("acme/sre", "2.0.0", BUNDLE, [
  { id: "acme/triage", version: "1.0.0", digest: skillDigest("acme/triage", "1.0.0", SKILL) },
]);

/**
 * A stand-in for ARR's own digest algorithm: not the factory's, so the test shows the backend
 * checks bytes with the algorithm it is given.
 */
const ARR: ArrBackendOptions = {
  arrDigest: ({ id, version, files }) =>
    sha256Ref(
      `arr\0${id}\0${version}\0${[...files]
        .sort((a, b) => (a.path < b.path ? -1 : 1))
        .map((f) => `${f.path}\0${new TextDecoder().decode(f.content)}`)
        .join("\0")}`,
    ),
};
const SKILL_ARR = ARR.arrDigest({ id: "acme/triage", version: "1.0.0", files: SKILL });

/** The deployment's gateway for the one MCP server the profile grants. */
const mcpGateway = (server: string) =>
  server === "sentry" ? "https://gateway.example.test/mcp/sentry" : undefined;

function fakeArr(overrides: Partial<ArrClient> = {}): ArrClient & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async lock(agent, version) {
      calls.push(`lock ${agent}@${version}`);
      return { ok: true, value: agent === "acme/sre" && version === "2.0.0" ? LOCK : undefined };
    },
    async export(agent, version) {
      calls.push(`export ${agent}@${version}`);
      return { ok: true, value: structuredClone(EXPORT) };
    },
    async search(_query, options) {
      calls.push(`search ${options.namespaces.join(",")}`);
      return {
        ok: true,
        value: [
          {
            id: "acme/triage",
            version: "1.0.0",
            description: "Triage an incident.",
            arrDigest: SKILL_ARR,
          },
        ],
      };
    },
    async skill(id, version) {
      calls.push(`skill ${id}@${version}`);
      return { ok: true, value: { files: SKILL, arrDigest: SKILL_ARR } };
    },
    ...overrides,
  };
}

const profile = (digest = DIGEST): ProfileInput => ({
  name: "sre",
  spec: {
    resources: {
      arr: { agent: "acme/sre", version: "2.0.0", digest },
      extra_skills: { search: true, namespaces: ["acme"], max: 1 },
    },
    mcp: [{ server: "sentry", tools: ["get_issue_details"] }],
    context: { budget_tokens: 8000 },
  },
});
const signal = new AbortController().signal;

describe("the ARR backend", () => {
  it("resolves a release whose export matches the server's lock, keeping ARR's lock as provenance", async () => {
    const arr = fakeArr();
    const mirror = createMemoryMirror();
    const got = await createResourceResolver({
      mcpGateway,
      backend: createArrBackend(arr, ARR),
      mirror,
    }).resolve(profile(), signal);
    if (!got.ok) throw new Error(got.error.message);
    expect(got.value.bundle?.provenance).toEqual({
      served: "arr",
      origin: "arr",
      arrLock: LOCK.digest,
    });
    expect(got.value.bundle?.skills.map((s) => s.id)).toEqual(["acme/triage"]);
    expect(arr.calls).toEqual(["lock acme/sre@2.0.0", "export acme/sre@2.0.0"]);
    // The mirror keys it by the factory's digest, so a later run resolves without ARR.
    const offline = await createResourceResolver({ mcpGateway, mirror }).resolve(profile(), signal);
    expect(offline.ok ? offline.value.bundle?.provenance : undefined).toEqual({
      served: "mirror",
      origin: "arr",
      arrLock: LOCK.digest,
    });
  });

  it("fails closed when the export disagrees with the server's lock", async () => {
    const arr = fakeArr({
      async export() {
        return {
          ok: true,
          value: {
            ...structuredClone(EXPORT),
            lock: { ...LOCK, digest: `sha256:${"c".repeat(64)}` },
          },
        };
      },
    });
    const got = await createResourceResolver({
      mcpGateway,
      backend: createArrBackend(arr, ARR),
    }).resolve(profile(), signal);
    expect(got.ok ? undefined : got.error.code).toBe("lock_mismatch");
  });

  it("fails closed when ARR's bytes aren't what the profile pinned", async () => {
    const arr = fakeArr({
      async export() {
        const changed = structuredClone(EXPORT);
        changed.skills[0] = {
          id: "acme/triage",
          version: "1.0.0",
          files: [file("SKILL.md", "---\nname: triage\n---\nAct first.\n")],
        };
        return { ok: true, value: changed };
      },
    });
    const got = await createResourceResolver({
      mcpGateway,
      backend: createArrBackend(arr, ARR),
    }).resolve(profile(), signal);
    expect(got.ok ? undefined : got.error).toMatchObject({
      code: "lock_mismatch",
      retryable: false,
    });
  });

  it("refuses an export whose skills differ from its bundle.yaml, and a release ARR doesn't have", async () => {
    const extra = fakeArr({
      async export() {
        const changed = structuredClone(EXPORT);
        changed.skills.push({ id: "acme/other", version: "1.0.0", files: SKILL });
        return { ok: true, value: changed };
      },
    });
    const got = await createResourceResolver({
      mcpGateway,
      backend: createArrBackend(extra, ARR),
    }).resolve(profile(), signal);
    expect(got.ok ? undefined : got.error.code).toBe("lock_mismatch");
    const none = await createResourceResolver({
      mcpGateway,
      backend: createArrBackend(fakeArr(), ARR),
    }).resolve(
      {
        ...profile(),
        spec: {
          ...profile().spec,
          resources: { arr: { agent: "acme/sre", version: "9.9.9", digest: DIGEST } },
        },
      },
      signal,
    );
    expect(none.ok ? undefined : none.error.code).toBe("resource_not_found");
  });

  it("holds a searched skill to the digest ARR's search reported", async () => {
    const good = await createResourceResolver({
      mcpGateway,
      backend: createArrBackend(fakeArr(), ARR),
    }).searchSkills(profile(), "triage", { taken: [], extras: 0 }, signal);
    expect(good.ok ? good.value.skills.map((s) => s.id) : good.error).toEqual(["acme/triage"]);
    const swapped = fakeArr({
      async skill() {
        return { ok: true, value: { files: SKILL, arrDigest: `sha256:${"d".repeat(64)}` } };
      },
    });
    const bad = await createResourceResolver({
      mcpGateway,
      backend: createArrBackend(swapped, ARR),
    }).searchSkills(profile(), "triage", { taken: [], extras: 0 }, signal);
    expect(bad.ok ? undefined : bad.error.code).toBe("lock_mismatch");
  });

  it("checks a searched skill's bytes against ARR's digest, not only the labels", async () => {
    // The search and the fetch report the same ARR digest, but the bytes changed.
    const changed = [
      file("SKILL.md", "---\nname: triage\ndescription: Triage an incident.\n---\nAct first.\n"),
    ];
    const relabelled = fakeArr({
      async skill() {
        return { ok: true, value: { files: changed, arrDigest: SKILL_ARR } };
      },
    });
    const got = await createResourceResolver({
      backend: createArrBackend(relabelled, ARR),
    }).searchSkills(profile(), "triage", { taken: [], extras: 0 }, signal);
    expect(got.ok ? got.value.skills.map((s) => s.id) : got.error).toMatchObject({
      code: "lock_mismatch",
      message: expect.stringContaining("ARR reported"),
    });
  });

  it("requires a well-formed ARR digest from the search and from the fetch", async () => {
    const search = (client: ArrClient) =>
      createResourceResolver({ backend: createArrBackend(client, ARR) }).searchSkills(
        profile(),
        "triage",
        { taken: [], extras: 0 },
        signal,
      );
    const badHit = fakeArr({
      async search() {
        return {
          ok: true,
          value: [{ id: "acme/triage", version: "1.0.0", description: "x", arrDigest: "md5:00" }],
        };
      },
    });
    expect(await search(badHit)).toMatchObject({ ok: false, error: { code: "lock_mismatch" } });
    expect(badHit.calls.filter((c) => c.startsWith("skill"))).toEqual([]);
    const badFetch = fakeArr({
      async skill() {
        return { ok: true, value: { files: SKILL, arrDigest: "" } };
      },
    });
    expect(await search(badFetch)).toMatchObject({ ok: false, error: { code: "lock_mismatch" } });
  });

  it("refuses a searched skill that carries no recorded digest at all", async () => {
    const backend = createArrBackend(fakeArr(), ARR);
    const got = await createResourceResolver({
      backend: {
        ...backend,
        kind: backend.kind,
        search: async () => ({
          ok: true,
          value: [{ id: "acme/triage", version: "1.0.0", description: "x", score: 1 }],
        }),
      },
    }).searchSkills(profile(), "triage", { taken: [], extras: 0 }, signal);
    expect(got).toMatchObject({ ok: false, error: { code: "lock_mismatch" } });
  });

  it("reports ARR being down as retryable", async () => {
    const down = fakeArr({
      async lock() {
        throw new Error("ECONNREFUSED");
      },
    });
    const got = await createResourceResolver({
      mcpGateway,
      backend: createArrBackend(down, ARR),
    }).resolve(profile(), signal);
    expect(got.ok ? undefined : got.error).toMatchObject({
      code: "resource_unavailable",
      retryable: true,
    });
  });
});
