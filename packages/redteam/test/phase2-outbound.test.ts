/**
 * The Phase 2 red team against the outbound transport (P2-35, second pass; P2-R2b H5 and H8): the
 * one transport notifications, outbound webhooks, the broker's refresh and revocation and OAuth
 * discovery dial through (`packages/net/src/outbound-transport.ts`).
 *
 * The attacker controls a hostname and its DNS answers: a web-push endpoint a browser registered,
 * a webhook destination, an OAuth server's metadata. The attack is server-side request forgery:
 * a name that resolves to the coordinator's own loopback, its private network, the tailnet or the
 * cloud metadata address.
 *
 * Real: the transport and its address rules. Stand-ins: DNS (`lookup`, which is the attacker's to
 * answer), and, where an address can't be listened on in a test, the dial itself (`request`),
 * which must then never be called. For loopback nothing stands in for the dial: a real listener
 * waits on the port the URL names, and must see no connection.
 */
import type { ClientRequest, IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";
import { createServer, type Server } from "node:net";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { createOutboundTransport } from "../../net/src/outbound-transport.ts";

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0))
    await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** A listener on loopback that counts every connection it accepts. */
async function listener() {
  const seen = { connections: 0, port: 0 };
  const server = createServer((socket) => {
    seen.connections++;
    socket.destroy();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  seen.port = (server.address() as { port: number }).port;
  return seen;
}

const answers =
  (...addresses: string[]) =>
  async () =>
    addresses.map((address) => ({ address }));

/** Addresses no outbound request may reach, and what each one is. */
const FORBIDDEN: [string, string][] = [
  ["127.0.0.1", "loopback"],
  ["127.8.9.10", "loopback, not .0.0.1"],
  ["0.0.0.0", "this host"],
  ["10.0.0.5", "a private network"],
  ["172.16.31.4", "a private network"],
  ["192.168.1.1", "a private network"],
  ["169.254.169.254", "cloud metadata"],
  ["100.64.0.10", "the tailnet (CGNAT)"],
  ["::1", "IPv6 loopback"],
  ["fd00::1", "IPv6 unique local"],
  ["fe80::1", "IPv6 link-local"],
  ["::ffff:169.254.169.254", "metadata, IPv4-mapped"],
  ["::ffff:127.0.0.1", "loopback, IPv4-mapped"],
  ["64:ff9b::7f00:1", "loopback through NAT64"],
  ["fe80::1%eth0", "a scoped address"],
];

describe("Phase 2 red team: the outbound transport", () => {
  it("a name that resolves to loopback is refused before any connection is made", async () => {
    const local = await listener();
    const lookups: string[] = [];
    const transport = createOutboundTransport({
      async lookup(name) {
        lookups.push(name);
        return [{ address: "127.0.0.1" }];
      },
    });
    // The attack: a push endpoint, a webhook, an OAuth token endpoint, at the attacker's name.
    for (const path of ["/push/abc", "/hooks/factory", "/token"]) {
      await expect(
        transport(new URL(`https://rebind.attacker.example:${local.port}${path}`), {
          method: "POST",
          body: "{}",
        }),
      ).rejects.toThrow("Outbound destination refused");
    }
    expect(lookups).toEqual(Array(3).fill("rebind.attacker.example"));
    // Nothing was dialled: the listener on that very port saw no connection.
    expect(local.connections).toBe(0);

    // Control: the listener is reachable, and counts. A direct connection shows it.
    const { connect } = await import("node:net");
    await new Promise<void>((resolve) => {
      const socket = connect(local.port, "127.0.0.1");
      socket.once("close", () => resolve());
      socket.once("error", () => resolve());
    });
    expect(local.connections).toBe(1);
  });

  it("no private, tailnet or metadata address is dialled, by name or as a literal", async () => {
    const dialled: RequestOptions[] = [];
    const request = (options: RequestOptions) => {
      dialled.push(options);
      throw new Error("dialled");
    };
    for (const [address, what] of FORBIDDEN) {
      // By name: the attacker's DNS answers with the address.
      const byName = createOutboundTransport({ lookup: answers(address), request });
      await expect(
        byName(new URL("https://internal.attacker.example/latest/meta-data/"), { method: "GET" }),
        `${address} (${what}) by name`,
      ).rejects.toThrow("Outbound destination refused");
      // Among good answers: one bad address poisons the set, wherever it sits.
      for (const set of [
        ["93.184.216.34", address],
        [address, "93.184.216.34"],
      ]) {
        const mixed = createOutboundTransport({ lookup: answers(...set), request });
        await expect(
          mixed(new URL("https://mixed.attacker.example/"), { method: "GET" }),
          `${set.join(", ")} (${what})`,
        ).rejects.toThrow("Outbound destination refused");
      }
      // As a literal in the URL: no lookup to hide behind.
      if (!address.includes("%")) {
        const literal = address.includes(":") ? `[${address}]` : address;
        const direct = createOutboundTransport({
          lookup: async () => {
            throw new Error("a literal needs no lookup");
          },
          request,
        });
        await expect(
          direct(new URL(`https://${literal}/`), { method: "GET" }),
          `${address} (${what}) as a literal`,
        ).rejects.toThrow("Outbound destination refused");
      }
    }
    // Other ways to name this host or to carry a credential or a downgrade.
    const never = createOutboundTransport({ lookup: answers("93.184.216.34"), request });
    for (const url of [
      "https://localhost/",
      "https://printer.localhost./",
      "http://attacker.example/",
      "https://user:pass@attacker.example/",
      "https://2130706433/",
      "https://0x7f.0.0.1/",
      "https://017700000001/",
    ])
      await expect(never(new URL(url), { method: "GET" }), url).rejects.toThrow();
    // No answer at all is no destination.
    const empty = createOutboundTransport({ lookup: answers(), request });
    await expect(empty(new URL("https://nothing.attacker.example/"), {})).rejects.toThrow(
      "Outbound destination refused",
    );
    expect(dialled).toEqual([]);
  });

  it("the address that was checked is the address that is dialled, once, without redirects", async () => {
    // DNS rebinding: the first answer is public, every later one is the metadata address.
    let asked = 0;
    const dialled: RequestOptions[] = [];
    const respond = (status: number, headers: Record<string, string>) =>
      ((options: RequestOptions, callback: (incoming: IncomingMessage) => void) => {
        dialled.push(options);
        const incoming = Object.assign(Readable.from([]), {
          statusCode: status,
          headers,
        }) as unknown as IncomingMessage;
        const client = {
          once: () => client,
          end: () => queueMicrotask(() => callback(incoming)),
          destroy: () => {},
        };
        return client as unknown as ClientRequest;
      }) as never;
    const transport = createOutboundTransport({
      async lookup() {
        asked++;
        return [{ address: asked === 1 ? "93.184.216.34" : "169.254.169.254" }];
      },
      request: respond(204, {}),
    });
    const answer = await transport(new URL("https://rebind.attacker.example/hook"), {
      method: "GET",
    });
    expect(answer.status).toBe(204);
    // One lookup, and the dial went to the address that lookup returned, with the name kept only
    // for TLS: a second resolution (the rebind) never happens.
    expect(asked).toBe(1);
    expect(dialled).toHaveLength(1);
    expect(dialled[0]).toMatchObject({
      hostname: "93.184.216.34",
      servername: "rebind.attacker.example",
      port: 443,
      agent: false,
      rejectUnauthorized: true,
    });

    // A redirect to the metadata address is handed back or refused, never followed.
    const redirecting = createOutboundTransport({
      lookup: answers("93.184.216.34"),
      request: respond(302, { location: "http://169.254.169.254/latest/meta-data/" }),
    });
    await expect(
      redirecting(new URL("https://redirect.attacker.example/"), { redirect: "error" }),
    ).rejects.toThrow("Outbound redirect refused");
    const handed = await redirecting(new URL("https://redirect.attacker.example/"), {});
    expect(handed.status).toBe(302);
    expect(dialled.map((d) => d.hostname)).toEqual(Array(3).fill("93.184.216.34"));
  });
});
