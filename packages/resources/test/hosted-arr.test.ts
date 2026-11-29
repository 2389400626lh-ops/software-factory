import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import {
  bundleDigest,
  createArrBackend,
  createHostedArrClient,
  createMemoryMirror,
  createResourceResolver,
  sha256Ref,
  skillDigest,
} from "../src/index.ts";

const scope = { tenantId: "tenant-a", teamId: "team", catalog: "private" };
const signal = new AbortController().signal;
const digest = sha256Ref("ARR component");
const skill = JSON.stringify({
  arrDigest: digest,
  files: [{ path: "SKILL.md", content: "dGVzdA==" }],
});
const lock = JSON.stringify({ digest, components: [] });
const pack = JSON.stringify({
  lock: JSON.parse(lock),
  files: [{ path: "bundle.yaml", content: "eA==" }],
  skills: [],
});
const search = JSON.stringify([
  { id: "acme/triage", version: "1.0.0", arrDigest: digest, description: "Test" },
]);

it("requires explicit enablement and fails closed before fetching without a pin", async () => {
  const fetch = vi.fn(() => Promise.resolve(new Response(skill)));
  const args = { ...scope, fetch, allowlist: () => ({}) };
  expect(await createHostedArrClient(args).skill("acme/triage", "1.0.0", signal)).toMatchObject({
    ok: false,
    error: { code: "policy_denied" },
  });
  const enabled = createHostedArrClient({ ...args, baseUrl: "https://arr.test" });
  expect(await enabled.skill("acme/triage", "1.0.0", signal)).toMatchObject({
    ok: false,
    error: { code: "lock_mismatch" },
  });
  expect(fetch).not.toHaveBeenCalled();
});

it("scopes every ARR operation and rejects bytes that drift from the trusted pin", async () => {
  let tamper = false;
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const root = "/v1/tenants/tenant-a/teams/team/catalogs/private/";
    if (
      !req.url?.startsWith(root) ||
      req.headers["x-agentrail-tenant"] !== scope.tenantId ||
      req.headers["x-agentrail-team"] !== scope.teamId ||
      req.headers["x-agentrail-catalog"] !== scope.catalog ||
      req.headers.authorization !== "Bearer test-token-arr"
    ) {
      res.writeHead(403).end();
      return;
    }
    const path = req.url.slice(root.length);
    seen.push(path);
    if (path.endsWith("/lock")) res.end(lock);
    else if (path.endsWith("/export")) res.end(pack);
    else if (path.startsWith("search?")) res.end(search);
    else res.end(tamper ? skill.replace("dGVzdA==", "b3RoZXI=") : skill);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test address");
    const pins = new Map([
      ["lock", lock],
      ["export", pack],
      ["skill", skill],
    ]);
    const config = {
      ...scope,
      baseUrl: `http://127.0.0.1:${address.port}`,
      allowlist: (request: typeof scope & { operation: string }) => {
        if (
          request.tenantId !== scope.tenantId ||
          request.teamId !== scope.teamId ||
          request.catalog !== scope.catalog
        )
          return undefined;
        const bytes = pins.get(request.operation);
        return {
          authorization: "Bearer test-token-arr",
          ...(bytes ? { digest: sha256Ref(bytes) } : {}),
        };
      },
    };
    const client = createHostedArrClient(config);
    expect(await client.lock("acme/pack", "1.0.0", signal)).toEqual({
      ok: true,
      value: JSON.parse(lock),
    });
    expect(await client.export("acme/pack", "1.0.0", signal)).toMatchObject({ ok: true });
    expect(await client.search("triage", { limit: 1, namespaces: ["acme"] }, signal)).toMatchObject(
      { ok: true, value: [{ id: "acme/triage" }] },
    );
    const got = await client.skill("acme/triage", "1.0.0", signal);
    expect(got.ok && Buffer.from(got.value.files[0]?.content ?? []).toString()).toBe("test");
    tamper = true;
    expect(await client.skill("acme/triage", "1.0.0", signal)).toMatchObject({
      ok: false,
      error: { code: "lock_mismatch" },
    });
    for (const foreign of [
      { tenantId: "tenant-b" },
      { teamId: "sibling" },
      { catalog: "foreign" },
    ]) {
      expect(
        await createHostedArrClient({ ...config, ...foreign }).skill(
          "acme/triage",
          "1.0.0",
          signal,
        ),
      ).toMatchObject({ ok: false, error: { code: "policy_denied" } });
    }
    expect(seen).toHaveLength(5);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it("requires fresh authorization even when a mirror holds the requested pack", async () => {
  const files = [
    { path: "bundle.yaml", content: Buffer.from("agent: acme/pack\nversion: 1.0.0\n") },
  ];
  const pin = {
    agent: "acme/pack",
    version: "1.0.0",
    digest: bundleDigest("acme/pack", "1.0.0", files, []),
  };
  const profile = {
    name: "test",
    spec: { resources: { arr: pin }, context: { budget_tokens: 1000 } },
  };
  const mirror = createMemoryMirror();
  await mirror.put(
    { kind: "bundle", id: pin.agent, version: pin.version, digest: pin.digest },
    {
      files,
      provenance: { origin: "arr", served: "arr" },
      skills: [],
    },
  );
  const client = createHostedArrClient({
    ...scope,
    baseUrl: "https://arr.test",
    allowlist: () => undefined,
  });
  const resolver = createResourceResolver({
    mirror,
    backend: createArrBackend(client, { arrDigest: () => digest }),
  });
  expect(await resolver.resolve(profile, signal)).toMatchObject({
    ok: false,
    error: { code: "policy_denied" },
  });
});

it("recomputes private pack component digests before resolving the profile pin", async () => {
  const id = "acme/triage";
  const version = "1.0.0";
  const files = [
    {
      path: "SKILL.md",
      content: Buffer.from("---\nname: triage\ndescription: Triage an incident.\n---\n"),
    },
  ];
  const bundleFiles = [
    {
      path: "bundle.yaml",
      content: Buffer.from("agent: acme/pack\nversion: 1.0.0\nskills: [acme/triage@1.0.0]\n"),
    },
  ];
  const pin = {
    agent: "acme/pack",
    version,
    digest: bundleDigest("acme/pack", version, bundleFiles, [
      { id, version, digest: skillDigest(id, version, files) },
    ]),
  };
  const profile = {
    name: "test",
    spec: { resources: { arr: pin }, context: { budget_tokens: 1000 } },
  };
  const encodeFiles = (files: { path: string; content: Buffer }[]) =>
    files.map(({ path, content }) => ({ path, content: content.toString("base64") }));
  function resolver(componentDigest: string) {
    const matchedLock = {
      digest,
      components: [{ kind: "skill", name: id, version, digest: componentDigest }],
    };
    const bodies = {
      lock: JSON.stringify(matchedLock),
      export: JSON.stringify({
        lock: matchedLock,
        files: encodeFiles(bundleFiles),
        skills: [{ id, version, files: encodeFiles(files) }],
      }),
    };
    const client = createHostedArrClient({
      ...scope,
      baseUrl: "https://arr.test",
      allowlist: ({ operation }) =>
        operation === "lock" || operation === "export"
          ? { digest: sha256Ref(bodies[operation]) }
          : undefined,
      fetch: async (req) => new Response(req.url.endsWith("/lock") ? bodies.lock : bodies.export),
    });
    return createResourceResolver({
      backend: createArrBackend(client, {
        arrDigest: ({ files }) => sha256Ref(files[0]?.content ?? ""),
      }),
    });
  }
  expect(await resolver(sha256Ref(files[0]?.content ?? "")).resolve(profile, signal)).toMatchObject(
    { ok: true },
  );
  expect(await resolver(sha256Ref("wrong component")).resolve(profile, signal)).toMatchObject({
    ok: false,
    error: { code: "lock_mismatch" },
  });
});
