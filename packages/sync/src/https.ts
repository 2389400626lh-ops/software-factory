import { type KeyObject, X509Certificate } from "node:crypto";
import { createServer as createHttpServer, type RequestListener } from "node:http";
import { request as tlsRequest } from "node:https";
import { isIP, type Socket } from "node:net";
import { createServer as createTlsServer, type TLSSocket, type TlsOptions } from "node:tls";
import { errorResponse, isHash, okResponse, parseJson, syncError } from "./codec.ts";
import {
  type NodeGrant,
  type PeerAuthenticator,
  type PeerListener,
  type PeerRequest,
  type PeerResponse,
  type PeerTransport,
  SYNC_LIMITS,
  SYNC_PREFIX,
  WORKER_ROUTES,
} from "./contract.ts";
import { deviceVerifier, signDeviceRequest } from "./device.ts";
import { serveAdmittedHttp } from "./http.ts";
import type { Reauthenticate } from "./worker-routes.ts";

export const DEVICE_ROUTES = {
  challenge: `${SYNC_PREFIX}/device/challenge`,
  join: `${SYNC_PREFIX}/device/join`,
  retire: `${SYNC_PREFIX}/device/retire`,
};
const BLOB_PREFIX = WORKER_ROUTES.blob.replace(":hash", "");

function isWorkerBlob(path: string) {
  const route = path.split("?", 1)[0] ?? "";
  if (!route.startsWith(BLOB_PREFIX)) return false;
  try {
    return isHash(decodeURIComponent(route.slice(BLOB_PREFIX.length)));
  } catch {
    return false;
  }
}
type Binding = { node: string; key: string };
export interface DeviceMembership {
  grant(binding: Binding): Promise<NodeGrant | undefined>;
  join(binding: Binding, token: string): Promise<void>;
  retire(binding: Binding): Promise<void>;
}
export function httpsOrigin(input: string) {
  const url = new URL(input);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (input !== url.origin && input !== `${url.origin}/`) ||
    url.host.includes("*")
  )
    throw new Error("expected an HTTPS coordinator origin");
  return url.origin;
}

export function httpsAuthenticator(directory: Pick<DeviceMembership, "grant">): PeerAuthenticator {
  return {
    async authenticate(proof) {
      if (proof.transport !== "https" || !isHash(proof.key))
        return {
          ok: false,
          error: syncError("unauthenticated", "missing verified device signature"),
        };
      const grant = await directory.grant({ node: proof.declaredNode, key: proof.key });
      if (!grant) return { ok: false, error: syncError("forbidden", "unknown or inactive device") };
      return {
        ok: true,
        value: {
          transport: "https",
          node: proof.declaredNode,
          key: proof.key,
          roles: [grant.role],
          pools: grant.pools ?? [],
          tags: grant.tags ?? [],
        },
      };
    },
  };
}

/** Re-read the directory binding when assigning a long-polled claim. */
export function httpsReauthenticate(auth: PeerAuthenticator): Reauthenticate {
  return async (peer) => {
    if (peer.transport !== "https")
      return { ok: false, error: syncError("forbidden", "expected a device-key peer") };
    return auth.authenticate({ transport: "https", declaredNode: peer.node, key: peer.key });
  };
}

/** Hand the actual TLS socket to the HTTP parser. The HTTPS compatibility wrapper on
 * Bun omits client certificate APIs from the IncomingMessage's socket. */
export function tlsHttpServer(options: TlsOptions, receive: RequestListener) {
  const http = createHttpServer(receive);
  http.on("checkContinue", receive);
  const sockets = new Set<Socket>();
  const server = createTlsServer(
    { handshakeTimeout: 10000, ...options, ALPNProtocols: ["http/1.1"] },
    (socket) => {
      http.emit("connection", socket);
    },
  );
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  return Object.assign(server, {
    closeAllConnections() {
      for (const socket of sockets) socket.destroy();
    },
  });
}

export function httpsListener(options: {
  host: string;
  port: number;
  cert: string | Buffer;
  key: string | Buffer;
  directory: DeviceMembership;
  now?: () => number;
  advertisedOrigin?: string;
  /** Private CA that issues certificates for the enrolled Ed25519 device keys. */
  clientCa?: string | Buffer;
}): PeerListener {
  return {
    async listen(handle, signal) {
      const verifier = deviceVerifier(options.now);
      const advertised = options.advertisedOrigin && httpsOrigin(options.advertisedOrigin);
      const admitted = serveAdmittedHttp(async (head) => {
        if (head.method === "GET" && head.path === DEVICE_ROUTES.challenge)
          return { limit: 0, receive: async () => okResponse(verifier.challenge) };
        const signed = verifier.verifyHeaders(head);
        if (!signed)
          return errorResponse(
            syncError("unauthenticated", "invalid or replayed device signature"),
          );
        const proof = signed.caller;
        const binding = { node: proof.declaredNode, key: proof.key };
        const joining = head.path === DEVICE_ROUTES.join;
        const retiring = head.path === DEVICE_ROUTES.retire;
        if ((joining || retiring) && head.method !== "POST")
          return errorResponse(syncError("invalid", "device changes require POST"));
        const blobUpload = head.method === "PUT" && isWorkerBlob(head.path);
        if (!joining) {
          const grant = await options.directory.grant(binding);
          if (!grant || (blobUpload && grant.role !== "worker"))
            return errorResponse(syncError("forbidden", "unknown or inactive device"));
          if (!signed.acceptNonce())
            return errorResponse(
              syncError("unauthenticated", "expired or replayed device signature"),
            );
        }
        return {
          // Joining has no directory grant yet. At most 256 JSON-escaped characters fit here.
          limit: joining ? 2048 : blobUpload ? SYNC_LIMITS.blobBytes : SYNC_LIMITS.requestBytes,
          async receive(req) {
            if (!signed.matchesBody(req.body))
              return errorResponse(syncError("unauthenticated", "invalid or expired signed body"));
            if (joining || retiring) {
              try {
                if (joining) {
                  const token = parseJson(req.body)?.value;
                  if (typeof token !== "string" || token.length > 256)
                    return errorResponse(syncError("invalid", "expected a join token"));
                  await options.directory.join(binding, token);
                } else await options.directory.retire(binding);
              } catch (e) {
                if (e instanceof Error && e.name === "DeviceRefusal")
                  return errorResponse(syncError("forbidden", "device change refused"));
                throw e;
              }
              return okResponse(binding);
            }
            if (req.body.byteLength > 0 && !(await options.directory.grant(binding)))
              return errorResponse(syncError("forbidden", "unknown or inactive device"));
            return handle(proof, req);
          },
        };
      });
      let authority = advertised ? new URL(advertised) : undefined;
      const receive: RequestListener = (req, res) => {
        const tls = req.socket as TLSSocket & { servername?: string };
        const host = authority?.hostname.replace(/^\[|\]$/g, "");
        const names = req.rawHeaders.filter((_, i) => i % 2 === 0).map((h) => h.toLowerCase());
        if (
          !authority ||
          req.headers.host !== authority.host ||
          (tls.servername !== host && !(host && isIP(host) && !tls.servername)) ||
          names.length !== new Set(names).size ||
          names.includes("forwarded") ||
          names.some((n) => n.startsWith("x-forwarded-"))
        ) {
          res.writeHead(403, { connection: "close" }).end();
          return;
        }
        if (options.clientCa && req.url !== DEVICE_ROUTES.challenge) {
          try {
            const cert = new X509Certificate(tls.getPeerCertificate().raw);
            if (
              !tls.authorized ||
              cert.publicKey.export({ type: "spki", format: "der" }).toString("base64url") !==
                req.headers["x-device-public"]
            )
              throw Error();
          } catch {
            res.writeHead(403, { connection: "close" }).end();
            return;
          }
        }
        admitted(req, res);
      };
      const server = tlsHttpServer(
        {
          cert: options.cert,
          key: options.key,
          minVersion: "TLSv1.2",
          ...(options.clientCa && {
            ca: options.clientCa,
            requestCert: true,
            rejectUnauthorized: true,
          }),
        },
        receive,
      );
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(options.port, options.host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("missing HTTPS listener address");
      const host = options.host.includes(":") ? `[${options.host}]` : options.host;
      authority ??= new URL(`https://${host}:${address.port}`);
      const closed = new Promise<void>((resolve) => {
        const stop = () => {
          server.close(() => resolve());
          server.closeAllConnections();
        };
        if (signal.aborted) stop();
        else signal.addEventListener("abort", stop, { once: true });
      });
      return {
        address: {
          transport: "https",
          origin: advertised || `https://${host}:${address.port}`,
        },
        closed,
      };
    },
  };
}

function exchange(
  origin: string,
  req: PeerRequest,
  signal: AbortSignal,
  limit: number,
  tls: { ca?: string | Buffer; cert?: string | Buffer; key?: string | Buffer },
): Promise<PeerResponse> {
  return new Promise((resolve, reject) => {
    const headers = {
      ...req.headers,
      ...(req.body ? { "content-length": String(req.body.byteLength) } : {}),
    };
    const out = tlsRequest(
      origin,
      { path: req.path, method: req.method, headers, signal, ...tls, rejectUnauthorized: true },
      (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > limit) {
            out.destroy(new Error("oversized peer response"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", reject);
        res.on("close", () => {
          if (!res.complete) reject(new Error("incomplete peer response"));
        });
        res.on("end", () => {
          if (!res.complete) return;
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers))
            if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(", ") : v;
          resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks) });
        });
      },
    );
    out.on("error", reject);
    out.end(req.body);
  });
}

export function httpsTransport(options: {
  node: string;
  key: KeyObject;
  ca?: string | Buffer;
  clientIdentity?: { cert: string | Buffer; key: string | Buffer };
  timeoutMs?: number;
  now?: () => number;
}): PeerTransport {
  return {
    async request(peer, req) {
      if (peer.transport !== "https")
        return { ok: false, error: { code: "unreachable", message: "expected an HTTPS peer" } };
      const deadline = AbortSignal.timeout(req.timeoutMs ?? options.timeoutMs ?? 10_000);
      const signal = req.signal ? AbortSignal.any([deadline, req.signal]) : deadline;
      try {
        const origin = httpsOrigin(peer.origin);
        const challenge = await exchange(
          origin,
          { method: "GET", path: DEVICE_ROUTES.challenge },
          signal,
          2048,
          { ...(options.ca && { ca: options.ca }), ...options.clientIdentity },
        );
        const envelope = parseJson(challenge.body)?.value;
        if (
          challenge.status !== 200 ||
          !envelope ||
          typeof envelope !== "object" ||
          !("value" in envelope) ||
          typeof envelope.value !== "string" ||
          !/^[\w-]{32}$/.test(envelope.value)
        )
          return { ok: false, error: { code: "protocol", message: "invalid device challenge" } };
        const headers = signDeviceRequest(
          options.key,
          options.node,
          envelope.value,
          req,
          options.now?.(),
        );
        const response = await exchange(
          origin,
          { ...req, headers },
          signal,
          SYNC_LIMITS.blobBytes,
          { ...(options.ca && { ca: options.ca }), ...options.clientIdentity },
        );
        if (response.status >= 300 && response.status < 400)
          return { ok: false, error: { code: "protocol", message: "HTTPS redirect refused" } };
        return { ok: true, value: response };
      } catch {
        return {
          ok: false,
          error: {
            code: req.signal?.aborted ? "aborted" : deadline.aborted ? "timeout" : "unreachable",
            message: "could not complete HTTPS request to peer",
          },
        };
      }
    },
  };
}

export * from "./https-relay.ts";
export * from "./relay-auth.ts";
