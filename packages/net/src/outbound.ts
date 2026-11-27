import { BlockList, isIP } from "node:net";

// Mirrors public() in go/factory-net/internal/gateway/connect.go.
// BlockList also matches IPv4 subnets against IPv4-mapped IPv6 addresses.
const excluded = new BlockList();
for (const [ip, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  excluded.addSubnet(ip, bits);
excluded.addSubnet("2001::", 23, "ipv6");
excluded.addSubnet("2001:db8::", 32, "ipv6");
excluded.addSubnet("2002::", 16, "ipv6");

const ipv6Candidates = new BlockList();
ipv6Candidates.addSubnet("2000::", 3, "ipv6");
ipv6Candidates.addSubnet("::ffff:0:0", 96, "ipv6");

/** Checks canonical URL literals. The dialing transport must also check the resolved peer. */
export function allowedOutboundUrl(url: URL, loopbackTest = false): boolean {
  if (url.username || url.password || url.hash) return false;
  if (loopbackTest && url.protocol === "http:" && url.hostname === "127.0.0.1") return true;
  if (url.protocol !== "https:") return false;
  const host = url.hostname;
  if (host.startsWith("[")) {
    const ip = host.slice(1, -1);
    return ipv6Candidates.check(ip, "ipv6") && !excluded.check(ip, "ipv6");
  }
  if (isIP(host) === 4) return !excluded.check(host);
  return !/(?:^|\.)localhost\.?$/.test(host);
}
