import { randomBytes } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type RequestListener,
  type ServerResponse,
} from "node:http";
import { isIP } from "node:net";
import type { TLSSocket } from "node:tls";
import {
  DEVICE_ROUTES,
  deviceVerifier,
  httpsTransport,
  type PeerRequest,
  type PeerResponse,
} from "@agentrail/sync";
import { canonicalMcpOrigin, sessionResponseFor } from "./session-request.ts";
import type { SessionPeer } from "./sessions.ts";

const limit = 33 * 1024 * 1024;
function refuse(res: ServerResponse, status: number) {
  res.writeHead(status, { connection: "close" }).end();
}
function unique(req: IncomingMessage) {
  const seen = new Set<string>();
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i]?.toLowerCase();
    if (
      !name ||
      seen.has(name) ||
      name === "forwarded" ||
      name.startsWith("x-forwarded-") ||
      name === "upgrade"
    )
      return false;
    seen.add(name);
  }
  return true;
}
async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  if (Number(req.headers["content-length"]) > limit) return;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function flat(req: IncomingMessage) {
  const headers: Record<string, string> = {};
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i],
      value = req.rawHeaders[i + 1];
    if (name && value !== undefined) headers[name.toLowerCase()] = value;
  }
  return headers;
}
type Front = {
  origin: string;
  handlePeer: (request: Request, peer: SessionPeer) => Promise<Response>;
} & (
  | {
      transport: "https";
      roleFor: (binding: { node: string; key: string }) => Promise<string | undefined>;
    }
  | { transport: "tailnet"; whoisKey: (remoteAddr: string) => Promise<string | undefined> }
);
/** Mount the tailnet variant exclusively on factory-net's owner-only ingress socket. */
export function remoteFactoryIngress(options: Front): RequestListener {
  const origin = new URL(canonicalMcpOrigin(options.origin));
  const verifier = deviceVerifier();
  return (req, res) => {
    void (async () => {
      if (
        !unique(req) ||
        req.headers.host !== origin.host ||
        (req.headers.origin !== undefined && req.headers.origin !== origin.origin)
      )
        return refuse(res, 403);
      if (options.transport === "https") {
        const tls = req.socket as TLSSocket & { servername?: string };
        if (
          !tls.encrypted ||
          (tls.servername !== origin.hostname && !(isIP(origin.hostname) && !tls.servername))
        )
          return refuse(res, 403);
        if (req.method === "GET" && req.url === DEVICE_ROUTES.challenge) {
          res
            .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
            .end(JSON.stringify({ ok: true, value: verifier.challenge }));
          return;
        }
      } else if (req.socket.remoteAddress !== undefined) return refuse(res, 403);
      if (req.method !== "POST" || req.url !== "/mcp") return refuse(res, 404);
      const headers = flat(req);
      const proof =
        options.transport === "https"
          ? verifier.verifyHeaders({ method: "POST", path: "/mcp", headers })
          : undefined;
      let key: string | undefined;
      if (options.transport === "https") {
        if (
          !proof ||
          (await options.roleFor({ node: proof.caller.declaredNode, key: proof.caller.key })) !==
            "mcp_client" ||
          !proof.acceptNonce()
        )
          return refuse(res, 403);
        key = proof.caller.key;
      } else {
        const addr = headers["factory-net-remote-addr"];
        if (addr) key = await options.whoisKey(addr);
      }
      if (!key) return refuse(res, 403);
      if (req.headers.expect === "100-continue") res.writeContinue();
      const bytes = await body(req);
      if (!bytes) return refuse(res, 413);
      if (
        proof &&
        (!proof.matchesBody(bytes) ||
          (options.transport === "https" &&
            (await options.roleFor({ node: proof.caller.declaredNode, key })) !== "mcp_client"))
      )
        return refuse(res, 403);
      const forward = new Headers();
      for (const name of [
        "accept",
        "content-type",
        "authorization",
        "origin",
        "mcp-protocol-version",
      ])
        if (headers[name]) forward.set(name, headers[name]);
      const abort = new AbortController();
      res.on("close", () => abort.abort());
      const result = await options.handlePeer(
        new Request(`${origin.origin}/mcp`, {
          method: "POST",
          headers: forward,
          body: new Uint8Array(bytes),
          signal: abort.signal,
        }),
        { transport: options.transport, key },
      );
      res
        .writeHead(result.status, {
          "content-type": result.headers.get("content-type") ?? "application/json",
          "cache-control": "no-store",
        })
        .end(Buffer.from(await result.arrayBuffer()));
    })().catch(() => {
      if (!res.headersSent) refuse(res, 503);
      else res.destroy();
    });
  };
}

/** The local client receives a fresh per-session loopback bearer. Signing material stays in the host process. */
export async function remoteFactoryAdapter(
  options: {
    origin: string;
    session: unknown;
    endGit?: (leaseId: string) => Promise<void>;
    localGitRemote?: (leaseId: string, remoteUrl: string) => Promise<string>;
  } & (
    | { device: Parameters<typeof httpsTransport>[0] }
    | {
        /** Host-side factory-net, with a fixed HTTPS destination and its own WhoIs identity. */
        tailnetPost: (
          url: string,
          request: PeerRequest,
        ) => Promise<{ ok: true; value: PeerResponse } | { ok: false }>;
      }
  ),
) {
  const origin = canonicalMcpOrigin(options.origin);
  const session = sessionResponseFor([origin]).parse(options.session);
  if (session.url !== `${origin}/mcp`) throw new Error("unexpected Factory MCP destination");
  const token = randomBytes(32).toString("base64url");
  const post =
    "tailnetPost" in options
      ? options.tailnetPost.bind(undefined, session.url)
      : httpsTransport(options.device).request.bind(undefined, { transport: "https", origin });
  let host = "";
  const server = createServer((req, res) => {
    void (async () => {
      if (
        req.method !== "POST" ||
        req.url !== "/mcp" ||
        !unique(req) ||
        req.headers.host !== host ||
        (req.headers.origin && req.headers.origin !== `http://${host}`)
      )
        return refuse(res, 403);
      if (
        req.headers.authorization !== `Bearer ${token}` ||
        Date.now() >= Date.parse(session.expiresAt)
      )
        return refuse(res, 401);
      const bytes = await body(req);
      if (!bytes) return refuse(res, 413);
      const rpc = JSON.parse(bytes.toString());
      const claim = rpc?.method === "tools/call" && rpc.params?.name === "work.claim";
      if (claim && !options.localGitRemote) return refuse(res, 503);
      const abort = new AbortController();
      res.on("close", () => abort.abort());
      const result = await post({
        method: "POST",
        path: "/mcp",
        body: bytes,
        signal: abort.signal,
        headers: {
          authorization: `Bearer ${session.token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(req.headers["mcp-protocol-version"] && {
            "mcp-protocol-version": String(req.headers["mcp-protocol-version"]),
          }),
        },
      });
      if (!result.ok || (result.value.status >= 300 && result.value.status < 400))
        return refuse(res, 502);
      let responseBody = result.value.body;
      if (
        options.endGit &&
        result.value.status === 200 &&
        rpc?.method === "tools/call" &&
        rpc.params?.name === "submit" &&
        typeof rpc.params.arguments?.leaseId === "string"
      ) {
        const reply = JSON.parse(Buffer.from(responseBody).toString());
        const block = reply.result?.content?.[0];
        if (
          !reply.result?.isError &&
          block?.type === "text" &&
          JSON.parse(block.text)?.data?.ok === true
        )
          await options.endGit(rpc.params.arguments.leaseId);
      }
      if (claim && result.value.status === 200 && options.localGitRemote) {
        const reply = JSON.parse(Buffer.from(responseBody).toString());
        for (const block of reply.result?.content ?? []) {
          if (block.type !== "text" || reply.result.isError) continue;
          const value = JSON.parse(block.text);
          const assignment = value.data?.claim;
          if (!assignment?.remoteUrl) continue;
          const url = await options.localGitRemote(assignment.leaseId, assignment.remoteUrl);
          const parsed = new URL(url);
          if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || !parsed.port)
            throw new Error("expected loopback git capability");
          assignment.remoteUrl = url;
          block.text = JSON.stringify(value);
        }
        responseBody = Buffer.from(JSON.stringify(reply));
      }
      res
        .writeHead(result.value.status, {
          "content-type": result.value.headers["content-type"] ?? "application/json",
          "cache-control": "no-store",
        })
        .end(responseBody);
    })().catch(() => refuse(res, 503));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("missing adapter address");
  host = `127.0.0.1:${addr.port}`;
  return {
    url: `http://${host}/mcp`,
    token,
    expiresAt: session.expiresAt,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
