/**
 * The git proxy for the cross-process tests, outside the coordinator's process, as factory-net
 * is: the test process holds it, and a coordinator process reaches it over a Unix socket, so a
 * coordinator that is killed and started again finds its sessions where it left them, and a
 * session lapses on this process's clock whether or not any coordinator is running (ADR-0018).
 *
 * It wraps the agent stage's fake proxy (`git http-backend` behind per-session URLs, pushes held
 * to the session's refs, every update recorded) with what factory-net adds in Phase 2: an expiry
 * that renewals move later within the cap the session was opened with, a lapse at that expiry on
 * this process's own timer, and `freeze`. The fake's freeze is a record only: it doesn't refuse
 * later pushes, which factory-net does (tested in packages/net and go/factory-net); no test here
 * pushes after a report.
 */
import { createServer, request as httpRequest } from "node:http";
import type { GitProxy, GitPushRecord, GitSession, GitSessionRequest } from "@agentrail/workflow";
import type { FakeGitProxy } from "../../../agent-stage/test/fake-git-proxy.ts";

type Opened = {
  session: GitSession;
  /** The fake's own id for the session, when the caller chose another (`GitSessionRequest.id`). */
  inner: string;
  cap: number;
  timer?: ReturnType<typeof setTimeout>;
};

export type LapsingProxy = GitProxy & {
  /** Every session's expiry and whether it lapsed, by id. */
  sessions: Map<string, { expiresAt: number; lapsed: boolean; frozen: boolean; closed: boolean }>;
  stop(): void;
};

/** The fake proxy with factory-net's Phase 2 lifetime rules, on this process's clock. */
export function lapsingProxy(inner: FakeGitProxy): LapsingProxy {
  const opened = new Map<string, Opened>();
  const sessions: LapsingProxy["sessions"] = new Map();
  const lapse = (id: string) => {
    const o = opened.get(id);
    const s = sessions.get(id);
    if (!o || !s) return;
    clearTimeout(o.timer);
    const left = s.expiresAt - Date.now();
    if (left > 0) {
      o.timer = setTimeout(() => lapse(id), left);
      return;
    }
    s.lapsed = true;
    void inner.close(o.inner);
  };
  /** The fake's id for a session, by the id its caller knows. */
  const own = (id: string) => opened.get(id)?.inner ?? id;
  return {
    sessions,
    async open(request) {
      // A caller-chosen id (P2-20 blocker 5) opens once: the same request gets the same session.
      const chosen = request.id;
      const held = chosen === undefined ? undefined : opened.get(chosen);
      if (held) {
        const s = sessions.get(chosen as string);
        return s && !s.lapsed && !s.closed
          ? { ok: true, value: { ...held.session, expiresAt: s.expiresAt } }
          : { ok: false, error: { code: "conflict", message: "the session was closed" } };
      }
      const r = await inner.open(request);
      if (!r.ok) return r;
      const id = chosen ?? r.value.id;
      const session = { ...r.value, id };
      const cap = (request as GitSessionRequest & { maxExpiresAt?: number }).maxExpiresAt;
      opened.set(id, { session, inner: r.value.id, cap: cap ?? request.expiresAt });
      sessions.set(id, {
        expiresAt: request.expiresAt,
        lapsed: false,
        frozen: false,
        closed: false,
      });
      lapse(id);
      return { ok: true, value: session };
    },
    async extend(id, expiresAt) {
      const o = opened.get(id);
      const s = sessions.get(id);
      if (!o || !s || s.lapsed || s.closed)
        return { ok: false, error: { code: "expired", message: "Git session has expired" } };
      s.expiresAt = Math.min(Math.max(s.expiresAt, expiresAt), o.cap);
      lapse(id);
      return { ok: true, value: { expiresAt: s.expiresAt } };
    },
    async freeze(id) {
      const s = sessions.get(id);
      if (!s) return { ok: false, error: { code: "not_found", message: "no such session" } };
      s.frozen = true;
      return { ok: true, value: { frozen: true } };
    },
    pushes: (id) => inner.pushes(own(id)),
    async close(id) {
      const s = sessions.get(id);
      if (s) s.closed = true;
      clearTimeout(opened.get(id)?.timer);
      await inner.close(own(id));
    },
    stop() {
      for (const o of opened.values()) clearTimeout(o.timer);
    },
  };
}

/** Serves `proxy` on a Unix socket: one POST per method, a JSON body, a JSON `Result` back. */
export async function serveGitRpc(proxy: GitProxy, socketPath: string) {
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", async () => {
      const args = body ? (JSON.parse(body) as Record<string, unknown>) : {};
      const reply = (value: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(value ?? null));
      };
      try {
        switch (req.url) {
          case "/open":
            return reply(
              await proxy.open({
                ...(args.request as Omit<GitSessionRequest, "credential">),
                // The credential never crosses a process boundary: the proxy has its own.
                credential: async () => ({
                  ok: true,
                  value: { token: "test-token-upstream", expiresAt: Date.now() + 3_600_000 },
                }),
              }),
            );
          case "/pushes":
            return reply(await proxy.pushes(args.id as string));
          case "/close":
            await proxy.close(args.id as string);
            return reply({ ok: true, value: null });
          case "/extend":
            return reply(await proxy.extend?.(args.id as string, args.expiresAt as number));
          case "/freeze":
            return reply(await proxy.freeze?.(args.id as string));
          default:
            res.writeHead(404);
            res.end();
        }
      } catch (error) {
        res.writeHead(500);
        res.end(String(error));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function call(socketPath: string, method: string, args: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(args);
    const req = httpRequest(
      {
        socketPath,
        path: `/${method}`,
        method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          text += chunk;
        });
        res.on("end", () => {
          if (res.statusCode !== 200)
            reject(new Error(`git rpc ${method}: ${res.statusCode} ${text}`));
          else resolve(JSON.parse(text));
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** The coordinator's side: a `GitProxy` over the socket. A transport error rejects, as factory-net's client does. */
export function gitRpcClient(socketPath: string): GitProxy {
  return {
    async open(request) {
      const { credential: _credential, ...rest } = request;
      return (await call(socketPath, "open", { request: rest })) as Awaited<
        ReturnType<GitProxy["open"]>
      >;
    },
    async pushes(id) {
      return (await call(socketPath, "pushes", { id })) as
        | { ok: true; value: GitPushRecord[] }
        | { ok: false; error: { code: string; message: string } };
    },
    async close(id) {
      await call(socketPath, "close", { id });
    },
    async extend(id, expiresAt) {
      return (await call(socketPath, "extend", { id, expiresAt })) as Awaited<
        ReturnType<NonNullable<GitProxy["extend"]>>
      >;
    },
    async freeze(id) {
      return (await call(socketPath, "freeze", { id })) as Awaited<
        ReturnType<NonNullable<GitProxy["freeze"]>>
      >;
    },
  };
}
