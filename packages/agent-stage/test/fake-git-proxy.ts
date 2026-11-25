/**
 * A fake `GitProxy` for tests: smart HTTP over `git http-backend`, serving one
 * local bare repository (the "forge"), on 127.0.0.1 with an ephemeral port.
 *
 * Each session gets a secret URL path and its own pre-receive hook, which
 * accepts updates only to the session's `pushRefs` (no deletes, no tags) and
 * records every update, accepted or refused, like the real proxy (P1-20).
 * Accepted pushes land in the shared repository, so a later session sees them.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { GitProxy, GitPushRecord, GitSession, GitSessionRequest } from "@agentrail/workflow";

type Session = {
  id: string;
  secret: string;
  request: GitSessionRequest;
  hooks: string;
  log: string;
  closed: boolean;
};

export type FakeGitProxy = GitProxy & {
  /** The proxy's base URL, `http://127.0.0.1:<port>`. */
  readonly url: string;
  readonly opened: GitSessionRequest[];
  readonly closed: Set<string>;
  /** Tokens the proxy fetched through `credential` (never sent anywhere). */
  readonly tokens: string[];
  /** Make the next `open` fail. */
  failNextOpen: boolean;
  stop(): Promise<void>;
};

const GIT_ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

function hook(allowed: readonly string[], log: string): string {
  const zero = "0000000000000000000000000000000000000000";
  return `#!/bin/sh
allowed=${JSON.stringify(allowed.join(" "))}
log=${JSON.stringify(log)}
now=$(date +%s)000
lines=""
refused=0
while read old new ref; do
  reason=""
  ok=0
  for a in $allowed; do [ "$ref" = "$a" ] && ok=1; done
  [ $ok = 1 ] || reason=ref_not_allowed
  case "$ref" in refs/tags/*) reason=tag_refused;; esac
  [ "$new" = "${zero}" ] && reason=delete_refused
  if [ -z "$reason" ]; then
    lines="$lines{\\"ref\\":\\"$ref\\",\\"oldSha\\":\\"$old\\",\\"newSha\\":\\"$new\\",\\"at\\":$now,\\"accepted\\":true}
"
  else
    refused=1
    printf '{"ref":"%s","oldSha":"%s","newSha":"%s","at":%s,"accepted":false,"reason":"%s"}\\n' "$ref" "$old" "$new" "$now" "$reason" >> "$log"
  fi
done
if [ $refused = 1 ]; then
  echo "factory git proxy: push refused" >&2
  exit 1
fi
printf '%s' "$lines" >> "$log"
exit 0
`;
}

/** Serves `upstream` (a bare repository) through per-session URLs. */
export async function startFakeGitProxy(upstream: string): Promise<FakeGitProxy> {
  const state = await mkdtemp(join(tmpdir(), "sf-p1-19-gitproxy-"));
  const sessions = new Map<string, Session>();
  const bySecret = new Map<string, Session>();
  let counter = 0;

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const match = /^\/s\/([a-f0-9]{32})\/repo\.git(\/.*)$/.exec(url.pathname);
    const session = match ? bySecret.get(match[1] as string) : undefined;
    if (!match || !session || session.closed) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("no such session\n");
      return;
    }
    const env: Record<string, string> = {
      ...GIT_ENV,
      GIT_PROJECT_ROOT: dirname(upstream),
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: `/${basename(upstream)}${match[2]}`,
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: req.method ?? "GET",
      CONTENT_TYPE: req.headers["content-type"] ?? "",
      REMOTE_ADDR: "127.0.0.1",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: session.hooks,
      GIT_CONFIG_KEY_1: "http.receivepack",
      GIT_CONFIG_VALUE_1: "true",
    };
    const encoding = req.headers["content-encoding"];
    if (typeof encoding === "string") env.HTTP_CONTENT_ENCODING = encoding;
    const protocol = req.headers["git-protocol"];
    if (typeof protocol === "string") {
      env.HTTP_GIT_PROTOCOL = protocol;
      env.GIT_PROTOCOL = protocol;
    }
    const child = spawn("git", ["http-backend"], { env, stdio: ["pipe", "pipe", "pipe"] });
    req.pipe(child.stdin);
    child.stderr.resume();
    let head = Buffer.alloc(0);
    let headersDone = false;
    child.stdout.on("data", (chunk: Buffer) => {
      if (headersDone) {
        res.write(chunk);
        return;
      }
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) return;
      headersDone = true;
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of head.subarray(0, end).toString("latin1").split("\r\n")) {
        const colon = line.indexOf(":");
        const name = line.slice(0, colon).trim();
        const value = line.slice(colon + 1).trim();
        if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
        else headers[name] = value;
      }
      res.writeHead(status, headers);
      res.write(head.subarray(end + 4));
    });
    await new Promise<void>((resolve) => {
      child.on("close", () => {
        if (!headersDone) res.writeHead(500);
        res.end();
        resolve();
      });
    });
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  const proxy: FakeGitProxy = {
    url: base,
    opened: [],
    closed: new Set(),
    tokens: [],
    failNextOpen: false,
    async open(request) {
      proxy.opened.push(request);
      if (proxy.failNextOpen) {
        proxy.failNextOpen = false;
        return {
          ok: false,
          error: { code: "proxy_unavailable", message: "the git proxy is down" },
        };
      }
      const prefix = `refs/heads/factory/${request.runId}/`;
      if (request.pushRefs.some((ref) => !ref.startsWith(prefix))) {
        return {
          ok: false,
          error: { code: "ref_not_allowed", message: "pushRefs outside the run" },
        };
      }
      const credential = await request.credential(new AbortController().signal);
      if (!credential.ok) return credential;
      proxy.tokens.push(credential.value.token);
      counter += 1;
      const id = `gs_${counter}`;
      const secret = randomBytes(16).toString("hex");
      const dir = join(state, id);
      const hooks = join(dir, "hooks");
      const log = join(dir, "pushes.jsonl");
      await mkdir(hooks, { recursive: true });
      await writeFile(log, "");
      await writeFile(join(hooks, "pre-receive"), hook(request.pushRefs, log));
      await chmod(join(hooks, "pre-receive"), 0o755);
      const session: Session = { id, secret, request, hooks, log, closed: false };
      sessions.set(id, session);
      bySecret.set(secret, session);
      const result: GitSession = {
        id,
        remoteUrl: `${base}/s/${secret}/repo.git`,
        expiresAt: request.expiresAt,
      };
      return { ok: true, value: result };
    },
    async pushes(sessionId) {
      const session = sessions.get(sessionId);
      if (!session) return { ok: false, error: { code: "not_found", message: "no such session" } };
      const text = await readFile(session.log, "utf8");
      const records = text
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as GitPushRecord);
      return { ok: true, value: records };
    },
    async close(sessionId) {
      const session = sessions.get(sessionId);
      if (session) session.closed = true;
      proxy.closed.add(sessionId);
    },
    async stop() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(state, { recursive: true, force: true });
    },
  };
  return proxy;
}
