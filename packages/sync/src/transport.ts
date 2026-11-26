/** One `PeerTransport` over the transports a node has: each address goes to its own kind. */
import type { PeerTransport, TransportKind } from "./contract.ts";

export function peerTransport(kinds: Partial<Record<TransportKind, PeerTransport>>): PeerTransport {
  return {
    async request(peer, request) {
      const transport = kinds[peer.transport];
      if (!transport)
        return {
          ok: false,
          error: {
            code: "unreachable",
            message: `this node has no ${peer.transport} transport`,
          },
        };
      return transport.request(peer, request);
    },
  };
}
