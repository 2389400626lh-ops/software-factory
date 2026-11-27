import type { KeyObject } from "node:crypto";
import { createServer, request as tlsRequest } from "node:https";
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
  if (url.protocol !== "https:" || url.username || url.password || url.href !== `${url.origin}/`)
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

export function httpsListener(options: {
  host: string;
  port: number;
  cert: string | Buffer;
  key: string | Buffer;
  directory: DeviceMembership;
  now?: () => number;
  advertisedOrigin?: string;
}): PeerListener {
  return {
    async listen(handle, signal) {
      const verifier = deviceVerifier(options.now);
      const advertised = options.advertisedOrigin && httpsOrigin(options.advertisedOrigin);
      const receive = serveAdmittedHttp(async (head) => {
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
      const server = createServer(
        { cert: options.cert, key: options.key, minVersion: "TLSv1.2" },
        receive,
      );
      server.on("checkContinue", receive);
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
  ca?: string | Buffer,
): Promise<PeerResponse> {
  return new Promise((resolve, reject) => {
    const headers = {
      ...req.headers,
      ...(req.body ? { "content-length": String(req.body.byteLength) } : {}),
    };
    const out = tlsRequest(
      origin,
      { path: req.path, method: req.method, headers, signal, ca, rejectUnauthorized: true },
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
          options.ca,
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
        return {
          ok: true,
          value: await exchange(
            origin,
            { ...req, headers },
            signal,
            SYNC_LIMITS.blobBytes,
            options.ca,
          ),
        };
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
