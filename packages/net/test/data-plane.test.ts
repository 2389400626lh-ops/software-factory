import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { get } from "node:http";
import { join } from "node:path";
import { DATA_PLANE } from "@agentrail/sync";
import { describe, expect, it } from "vitest";
import {
  createDataPlaneClient,
  type DataPlaneGrant,
  listenPrivateUnix,
  relayGitRemote,
} from "../src/index.ts";

const pathTable = new URL(
  "../../../go/factory-net/internal/relay/testdata/paths.json",
  import.meta.url,
);

describe("worker data plane", () => {
  it("shares the Go golden route table with the sync contract", async () => {
    const fixture = JSON.parse(await readFile(pathTable, "utf8")) as {
      cases: { method: string; path: string; target: string | null }[];
    };
    const providers = new Set<string>();
    const services = new Set<string>();
    for (const row of fixture.cases) {
      if (row.target === null) continue;
      if (row.path.startsWith(DATA_PLANE.model)) {
        providers.add(row.path.slice(DATA_PLANE.model.length).split("/")[0] ?? "");
        expect(row.target).toBe(row.path.slice(DATA_PLANE.model.length - 1));
      } else {
        expect(row.path.startsWith(DATA_PLANE.git)).toBe(true);
        const service = row.path.split("?")[0]?.split("/").slice(4).join("/") ?? "";
        services.add(service);
        expect(row.target).toBe(row.path.slice(DATA_PLANE.git.length - 1));
      }
    }
    expect(providers).toEqual(new Set(DATA_PLANE.modelProviders));
    expect(services).toEqual(new Set(DATA_PLANE.gitServices));
    expect(fixture.cases).toContainEqual({ method: "GET", path: "/git/sessions", target: null });
    expect(fixture.cases).toContainEqual({
      method: "GET",
      path: "/git/gs:run-1.implement:1/test-secret/info/refs?service=git-upload-pack",
      target: "/gs:run-1.implement:1/test-secret/info/refs?service=git-upload-pack",
    });
  });

  it("rewrites the Git origin and adds the relay's git prefix", () => {
    expect(relayGitRemote("http://127.0.0.1:1234/s_1/test-secret", "http://127.0.0.1:4567")).toBe(
      "http://127.0.0.1:4567/git/s_1/test-secret",
    );
    expect(() => relayGitRemote("http://127.0.0.1/sessions", "http://127.0.0.1")).toThrow();
  });

  it("refuses a Git relay outside loopback", () => {
    expect(() =>
      relayGitRemote("http://127.0.0.1:1234/s_1/test-secret", "http://10.0.0.5:7400"),
    ).toThrow(/loopback/);
  });

  it("sends the immutable renewal cap on install and forwards cap refusals", async () => {
    const dir = await mkdtemp("/tmp/fn-");
    const requests: unknown[] = [];
    const listener = await listenPrivateUnix(async (req, res) => {
      req.setEncoding("utf8");
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push({
        method: req.method,
        path: req.url,
        body: body ? JSON.parse(body) : undefined,
      });
      if (req.method === "PUT") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "bad_request", message: "expiry exceeds cap" } }));
      } else {
        res.writeHead(204).end();
      }
    }, dir);
    try {
      const client = createDataPlaneClient({ socketPath: listener.target.slice("unix:".length) });
      const expiresAt = Date.now() + 30_000;
      const maxExpiresAt = expiresAt + 30_000;
      const grant: DataPlaneGrant = {
        id: "dp:lease-test",
        peerId: "worker-test",
        expiresAt,
        maxExpiresAt,
        modelToken: "test-token-model",
      };
      expect((await client.installGrant(grant)).ok).toBe(true);
      expect(await client.renewGrant(grant.id, maxExpiresAt + 1)).toMatchObject({
        ok: false,
        error: { code: "bad_request", status: 400 },
      });
      expect((await client.revokeGrant(grant.id)).ok).toBe(true);
      expect((await client.revokeGrant(grant.id, maxExpiresAt)).ok).toBe(true);
      expect(requests).toEqual([
        { method: "POST", path: "/data-plane/grants", body: grant },
        {
          method: "PUT",
          path: "/data-plane/grants/dp%3Alease-test",
          body: { expiresAt: maxExpiresAt + 1 },
        },
        { method: "DELETE", path: "/data-plane/grants/dp%3Alease-test", body: undefined },
        { method: "DELETE", path: "/data-plane/grants/dp%3Alease-test", body: { maxExpiresAt } },
      ]);
    } finally {
      await listener.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("serves HTTP on an owner-only Unix socket and cleans it up", async () => {
    const dir = await mkdtemp("/tmp/fn-");
    try {
      const listener = await listenPrivateUnix((_req, res) => res.end("test"), dir);
      const socketPath = listener.target.slice("unix:".length);
      try {
        expect((await stat(join(socketPath, ".."))).mode & 0o777).toBe(0o700);
        expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
        const response = await new Promise<string>((resolve, reject) => {
          get({ socketPath, path: "/" }, (res) => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => {
              body += chunk;
            });
            res.on("error", reject);
            res.on("end", () => resolve(body));
          }).on("error", reject);
        });
        expect(response).toBe("test");
      } finally {
        await listener.close();
      }
      await expect(stat(socketPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

it("revokes every grant of a withdrawn run and reports relay refusals and disconnects", async () => {
  const dir = await mkdtemp("/tmp/fn-");
  const deletes: unknown[] = [];
  let offline = true;
  const listener = await listenPrivateUnix(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    deletes.push([req.method, req.url, JSON.parse(body)]);
    if (offline && req.url?.endsWith("one")) {
      res.writeHead(503);
      res.end(
        JSON.stringify({ error: { code: "unavailable", message: "Could not persist revocation" } }),
      );
    } else res.writeHead(204).end();
  }, dir);
  const client = createDataPlaneClient({ socketPath: listener.target.slice("unix:".length) });
  const grants = [
    { id: "dp:one", maxExpiresAt: 1000 },
    { id: "dp:two", maxExpiresAt: 2000 },
  ];
  try {
    expect(await client.revokeRunGrants(grants)).toMatchObject({
      ok: false,
      error: { code: "unavailable", status: 503 },
    });
    expect(deletes.sort()).toEqual(
      grants.map((g) => [
        "DELETE",
        "/data-plane/grants/" + encodeURIComponent(g.id),
        { maxExpiresAt: g.maxExpiresAt },
      ]),
    );
    offline = false;
    expect((await client.revokeRunGrants(grants)).ok).toBe(true);
  } finally {
    await listener.close();
    await rm(dir, { recursive: true, force: true });
  }
  expect(await client.revokeRunGrants(grants)).toMatchObject({
    ok: false,
    error: { code: "unreachable" },
  });
});
