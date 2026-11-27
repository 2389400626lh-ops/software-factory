import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  callerAddress,
  createGitProxyClient,
  createNetClient,
  isStatus,
  isWhoIs,
} from "../src/index.ts";

// Golden files written by the Go tests: the shared wire contract.
const testdata = fileURLToPath(
  new URL("../../../go/factory-net/internal/api/testdata/", import.meta.url),
);
const fixture = (name: string) => readFileSync(join(testdata, name), "utf8");

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void;

let dir: string;
let socketPath: string;
let server: Server;
let handler: Handler;
let seen: { method: string; url: string; headers: IncomingMessage["headers"]; body: string }[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "fn-"));
  socketPath = join(dir, "api.sock");
  seen = [];
  handler = (_req, _body, res) => res.end();
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => {
      body += c.toString();
    });
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      handler(req, body, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

function reply(status: number, body: string, headers: Record<string, string> = {}): Handler {
  return (_req, _body, res) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(body);
  };
}

describe("fixtures from the Go side", () => {
  it("are valid against the TS shape checks", () => {
    expect(isStatus(JSON.parse(fixture("status-running.json")))).toBe(true);
    expect(isStatus(JSON.parse(fixture("status-needs-login.json")))).toBe(true);
    expect(isWhoIs(JSON.parse(fixture("whois-user.json")))).toBe(true);
    expect(isWhoIs(JSON.parse(fixture("whois-tagged.json")))).toBe(true);
  });
});

describe("status", () => {
  it("parses a running node", async () => {
    handler = reply(200, fixture("status-running.json"));
    const r = await createNetClient({ socketPath }).status();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.backendState).toBe("Running");
    expect(r.value.self?.dnsName).toBe("worker-1.factory.internal");
    expect(r.value.peers.map((p) => [p.hostName, p.user, p.connection])).toEqual([
      ["alice-laptop", "alice", "relay"],
      ["worker-2", undefined, "direct"],
    ]);
    expect(seen[0]).toMatchObject({ method: "GET", url: "/status" });
  });

  it("parses a node waiting for login, with no self", async () => {
    handler = reply(200, fixture("status-needs-login.json"));
    const r = await createNetClient({ socketPath }).status();
    expect(r.ok && r.value.backendState).toBe("NeedsLogin");
    expect(r.ok && r.value.self).toBeUndefined();
  });

  it("reports a body that is not JSON, or has the wrong shape", async () => {
    handler = reply(200, "<html>");
    const a = await createNetClient({ socketPath }).status();
    expect(!a.ok && a.error.code).toBe("bad_response");
    handler = reply(200, JSON.stringify({ backendState: "Running" }));
    const b = await createNetClient({ socketPath }).status();
    expect(!b.ok && b.error.code).toBe("bad_response");
  });
});

describe("whois", () => {
  it("returns a person, with a user and app capabilities", async () => {
    handler = reply(200, fixture("whois-user.json"));
    const r = await createNetClient({ socketPath }).whois("100.64.0.1:51234");
    expect(seen[0]?.url).toBe("/whois?addr=100.64.0.1%3A51234");
    expect(r.ok).toBe(true);
    if (!r.ok || r.value.kind !== "user") throw new Error("expected a user");
    expect(r.value.user.loginName).toBe("alice");
    expect(r.value.capMap["agentrail.dev/cap/factory"]).toEqual([{ role: "operator" }]);
  });

  it("returns a tagged worker with no user", async () => {
    handler = reply(200, fixture("whois-tagged.json"));
    const r = await createNetClient({ socketPath }).whois("[fd7a:115c:a1e0::3]:4242");
    expect(seen[0]?.url).toBe("/whois?addr=%5Bfd7a%3A115c%3Aa1e0%3A%3A3%5D%3A4242");
    if (!r.ok || r.value.kind !== "tagged") throw new Error("expected a tagged node");
    expect(r.value.user).toBeNull();
    expect(r.value.tags).toEqual(["tag:worker"]);
  });

  it("maps factory-net's error body", async () => {
    handler = reply(404, fixture("error-not-found.json"), { "factory-net-error": "not_found" });
    const r = await createNetClient({ socketPath }).whois("100.64.0.9:4242");
    expect(r).toEqual({
      ok: false,
      error: {
        code: "not_found",
        message: "no tailnet node has address 100.64.0.9:4242",
        status: 404,
      },
    });
  });

  it("rejects a whois with an inconsistent kind", async () => {
    const bad = { ...JSON.parse(fixture("whois-tagged.json")), user: { id: "1", loginName: "x" } };
    handler = reply(200, JSON.stringify(bad));
    const r = await createNetClient({ socketPath }).whois("100.64.0.3");
    expect(!r.ok && r.error.code).toBe("bad_response");
  });
});

describe("expose", () => {
  it("posts the request and parses the exposure", async () => {
    handler = reply(201, fixture("expose.json"));
    const r = await createNetClient({ socketPath }).expose({
      port: 80,
      target: "http://127.0.0.1:58010",
    });
    expect(r.ok && r.value.url).toBe("http://worker-1.factory.internal");
    expect(seen[0]).toMatchObject({ method: "POST", url: "/expose" });
    expect(seen[0]?.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(seen[0]?.body ?? "")).toEqual({ port: 80, target: "http://127.0.0.1:58010" });
  });

  it("lists and removes exposures", async () => {
    handler = reply(200, `[${fixture("expose.json")}]`);
    const list = await createNetClient({ socketPath }).listExposed();
    expect(list.ok && list.value.map((e) => e.port)).toEqual([80]);
    handler = (_req, _body, res) => {
      res.writeHead(204);
      res.end();
    };
    const del = await createNetClient({ socketPath }).unexpose(80);
    expect(del).toEqual({ ok: true, value: undefined });
    expect(seen[1]).toMatchObject({ method: "DELETE", url: "/expose/80" });
  });

  it("passes PEM paths and accepts file-backed HTTPS exposures", async () => {
    const request = {
      port: 443,
      target: "unix:/tmp/test-web.sock",
      tls: "files" as const,
      tlsFiles: { certFile: "/tmp/test-cert.pem", keyFile: "/tmp/test-key.pem" },
    };
    const exposure = {
      port: request.port,
      target: request.target,
      tls: request.tls,
      url: "https://worker-1.factory.internal",
    };
    handler = reply(201, JSON.stringify(exposure));
    const client = createNetClient({ socketPath });
    expect(await client.expose(request)).toEqual({ ok: true, value: exposure });
    expect(JSON.parse(seen[0]?.body ?? "")).toEqual(request);
    handler = reply(200, JSON.stringify([exposure]));
    expect(await client.listExposed()).toEqual({ ok: true, value: [exposure] });
  });
});

describe("fetch through the tailnet", () => {
  it("maps the URL onto /proxy and passes method, headers and body", async () => {
    handler = (_req, _body, res) => {
      res.writeHead(200, { "content-type": "text/plain", "x-peer": "worker-1" });
      res.end("hi");
    };
    const r = await createNetClient({ socketPath }).fetch("http://worker-1:8080/runs/7?full=1", {
      method: "PUT",
      headers: { "x-run": "7" },
      body: "payload",
    });
    expect(seen[0]).toMatchObject({
      method: "PUT",
      url: "/proxy/http/worker-1:8080/runs/7?full=1",
      body: "payload",
    });
    expect(seen[0]?.headers["x-run"]).toBe("7");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.status).toBe(200);
    expect(r.value.headers["x-peer"]).toBe("worker-1");
    expect(r.value.text()).toBe("hi");
  });

  it("treats the peer's own error status as a delivered response", async () => {
    handler = reply(502, JSON.stringify({ error: { code: "dial_failed", message: "peer's own" } }));
    const r = await createNetClient({ socketPath }).fetch("http://worker-1/");
    expect(r.ok && r.value.status).toBe(502);
  });

  it("reports factory-net's refusal as an error", async () => {
    handler = reply(502, JSON.stringify({ error: { code: "dial_failed", message: "policy" } }), {
      "factory-net-error": "dial_failed",
    });
    const r = await createNetClient({ socketPath }).fetch("http://alice-laptop/");
    expect(r).toEqual({
      ok: false,
      error: { code: "dial_failed", message: "policy", status: 502 },
    });
  });

  it("refuses URLs it can't proxy", async () => {
    const c = createNetClient({ socketPath });
    expect((await c.fetch("not a url")).ok).toBe(false);
    const ftp = await c.fetch("ftp://worker-1/");
    expect(!ftp.ok && ftp.error.code).toBe("bad_request");
    expect(seen).toHaveLength(0);
  });
});

describe("transport failures", () => {
  it("says the socket is unreachable when nothing listens", async () => {
    const r = await createNetClient({ socketPath: join(dir, "missing.sock") }).status();
    expect(!r.ok && r.error.code).toBe("unreachable");
    expect(!r.ok && r.error.message).toContain("is factory-net node running?");
  });

  it("times out", async () => {
    handler = () => {}; // never answers
    const r = await createNetClient({ socketPath, timeoutMs: 100 }).status();
    expect(!r.ok && r.error.code).toBe("timeout");
  });
});

describe("waitForRunning", () => {
  it("polls until the node is Running", async () => {
    let calls = 0;
    handler = (req, body, res) => {
      calls++;
      const name = calls < 3 ? "status-needs-login.json" : "status-running.json";
      reply(200, fixture(name))(req, body, res);
    };
    const r = await createNetClient({ socketPath }).waitForRunning({ intervalMs: 10 });
    expect(r.ok && r.value.backendState).toBe("Running");
    expect(calls).toBe(3);
  });

  it("gives up with the last state", async () => {
    handler = reply(200, fixture("status-needs-login.json"));
    const r = await createNetClient({ socketPath }).waitForRunning({
      timeoutMs: 100,
      intervalMs: 20,
    });
    expect(!r.ok && r.error.code).toBe("timeout");
    expect(!r.ok && r.error.message).toContain("NeedsLogin");
  });
});

describe("callerAddress", () => {
  it("reads the forwarded caller from Fetch or Node headers", () => {
    expect(callerAddress(new Headers({ "Factory-Net-Remote-Addr": "100.64.0.1:5000" }))).toBe(
      "100.64.0.1:5000",
    );
    expect(callerAddress({ "factory-net-remote-addr": "100.64.0.1:5000" })).toBe("100.64.0.1:5000");
    expect(callerAddress({})).toBeUndefined();
    expect(callerAddress(new Headers())).toBeUndefined();
  });
});

describe("git sessions over the Unix socket", () => {
  const scope = {
    runId: "run-1",
    stage: { id: "implement", attempt: 1 },
    repo: "owner/project",
    upstream: "https://example.invalid/owner/project.git",
    pushRefs: ["refs/heads/factory/run-1/implement"],
    reach: "loopback" as const,
  };
  const remote = {
    id: "session-1",
    remoteUrl: "http://127.0.0.1:1234/session-1/test-session-secret",
  };

  it("sends the initial credential, refreshes it and revokes the session", async () => {
    const expiresAt = Date.now() + 60_000;
    const session = { ...remote, expiresAt };
    const updated = Promise.withResolvers<void>();
    handler = (req, body, res) => {
      if (req.method === "POST") return reply(201, JSON.stringify(session))(req, body, res);
      if (req.method === "PUT") updated.resolve();
      res.writeHead(204);
      res.end();
    };
    let calls = 0;
    const client = createGitProxyClient({ socketPath });
    const credential = async (signal: AbortSignal) => {
      expect(signal.aborted).toBe(false);
      calls++;
      return {
        ok: true as const,
        value: {
          token: `test-token-${calls}`,
          expiresAt: calls === 1 ? Date.now() + 400 : expiresAt,
        },
      };
    };
    const opened = await client.open({ ...scope, expiresAt, credential });
    expect(opened).toEqual({ ok: true, value: session });
    await updated.promise;
    expect(calls).toBe(2);
    expect(seen.map((x) => [x.method, x.url])).toEqual([
      ["POST", "/git/sessions"],
      ["PUT", "/git/sessions/session-1/credential"],
    ]);
    expect(JSON.parse(seen[0]?.body ?? "")).toMatchObject({
      ...scope,
      expiresAt,
      credential: { token: "test-token-1" },
    });
    expect(JSON.parse(seen[1]?.body ?? "")).toEqual({ token: "test-token-2", expiresAt });
    await client.close(session.id);
    await client.close(session.id);
    expect(seen.slice(2).map((x) => [x.method, x.url])).toEqual([
      ["DELETE", "/git/sessions/session-1"],
      ["DELETE", "/git/sessions/session-1"],
    ]);
  });

  it("aborts a pending refresh before revoking, even if the provider finishes later", async () => {
    const started = Promise.withResolvers<AbortSignal>();
    const token = Promise.withResolvers<{
      ok: true;
      value: { token: string; expiresAt: number };
    }>();
    const expiresAt = Date.now() + 60_000;
    let count = 0;
    handler = (req, body, res) =>
      req.method === "DELETE"
        ? res.writeHead(204).end()
        : reply(201, JSON.stringify({ ...remote, expiresAt }))(req, body, res);
    const client = createGitProxyClient({ socketPath });
    const opened = await client.open({
      ...scope,
      expiresAt,
      credential: async (signal) => {
        if (++count === 1)
          return { ok: true, value: { token: "test-token-first", expiresAt: Date.now() + 300 } };
        started.resolve(signal);
        return token.promise;
      },
    });
    expect(opened.ok).toBe(true);
    const signal = await started.promise;
    await client.close(remote.id);
    expect(signal.aborted).toBe(true);
    token.resolve({ ok: true, value: { token: "test-token-late", expiresAt } });
    await new Promise((r) => setTimeout(r, 20));
    expect(seen.map((x) => x.method)).toEqual(["POST", "DELETE"]);
  });

  it("keeps the renewed deadline when an earlier open reply arrives late", async () => {
    const expiresAt = Date.now() + 30_000;
    const maxExpiresAt = expiresAt + 60_000;
    const session = { ...remote, expiresAt };
    const sendReopen = Promise.withResolvers<() => void>();
    let opens = 0;
    handler = (req, body, res) => {
      if (req.method === "DELETE") return res.writeHead(204).end();
      if (req.url?.endsWith("/extend")) return reply(200, body)(req, body, res);
      const send = () => reply(201, JSON.stringify(session))(req, body, res);
      if (++opens === 1) return send();
      sendReopen.resolve(send);
    };
    const client = createGitProxyClient({ socketPath });
    const request = {
      ...scope,
      expiresAt,
      maxExpiresAt,
      credential: async () => ({
        ok: true as const,
        value: { token: "test-token-local", expiresAt: maxExpiresAt },
      }),
    };
    expect((await client.open(request)).ok).toBe(true);
    const reopened = client.open(request);
    const release = await sendReopen.promise;
    expect((await client.extend(remote.id, maxExpiresAt)).ok).toBe(true);
    release();
    expect(await reopened).toEqual({
      ok: true,
      value: { ...remote, expiresAt: maxExpiresAt },
    });
    await client.close(remote.id);
  });

  it("rejects closing an unknown session when its socket is gone", async () => {
    const client = createGitProxyClient({ socketPath: `${socketPath}.missing`, timeoutMs: 100 });
    await expect(client.close("unknown-session")).rejects.toMatchObject({ code: "unreachable" });
  });

  it("rejects a failed revocation so the caller can retry", async () => {
    const expiresAt = Date.now() + 10_000;
    let deletes = 0;
    handler = (req, body, res) => {
      if (req.method === "POST")
        return reply(201, JSON.stringify({ ...remote, expiresAt }))(req, body, res);
      if (++deletes === 1)
        return reply(503, JSON.stringify({ error: { code: "unavailable", message: "try again" } }))(
          req,
          body,
          res,
        );
      res.writeHead(204);
      res.end();
    };
    const client = createGitProxyClient({ socketPath });
    expect(
      (
        await client.open({
          ...scope,
          expiresAt,
          credential: async () => ({ ok: true, value: { token: "test-token-local", expiresAt } }),
        })
      ).ok,
    ).toBe(true);
    await expect(client.close(remote.id)).rejects.toMatchObject({
      code: "unavailable",
      status: 503,
    });
    expect(deletes).toBe(1);
    await client.close(remote.id);
    expect(deletes).toBe(2);
  });

  it("returns provider, socket and shape failures as values", async () => {
    const client = createGitProxyClient({ socketPath });
    const expiresAt = Date.now() + 60_000;
    const failed = await client.open({
      ...scope,
      expiresAt,
      credential: async () => {
        throw new Error("test-token-private");
      },
    });
    expect(!failed.ok && failed.error.code).toBe("credential_unavailable");
    expect(JSON.stringify(failed)).not.toContain("test-token-private");
    expect(seen).toHaveLength(0);
    handler = reply(
      400,
      JSON.stringify({ error: { code: "bad_request", message: "invalid scope" } }),
    );
    const bad = await client.open({
      ...scope,
      expiresAt,
      credential: async () => ({ ok: true, value: { token: "test-token-local", expiresAt } }),
    });
    expect(!bad.ok && bad.error.code).toBe("bad_request");
    handler = reply(200, '[{"accepted":true}]');
    const wrong = await client.pushes(remote.id);
    expect(!wrong.ok && wrong.error.code).toBe("bad_response");
    const record = {
      ref: "refs/heads/main",
      oldSha: "a".repeat(40),
      newSha: "b".repeat(40),
      at: 123,
      accepted: false,
      reason: "ref_not_allowed",
    };
    handler = reply(200, JSON.stringify([record]));
    expect(await client.pushes(remote.id)).toEqual({ ok: true, value: [record] });
  });
});
