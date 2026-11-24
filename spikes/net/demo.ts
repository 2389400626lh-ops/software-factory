// Drives the P0-07 demo once the nodes are up (run.sh starts them), checks
// each claim and writes the evidence as JSON.
//
//   bun spikes/net/demo.ts --run <run dir> --out <results.json> [--phase main|restart]
import { readFileSync, writeFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  createNetClient,
  type NetClient,
  type Result,
  type Status,
  type WhoIs,
} from "../../packages/net/src/index.ts";

const { values } = parseArgs({
  options: {
    run: { type: "string" },
    out: { type: "string" },
    phase: { type: "string", default: "main" },
  },
});
if (!values.run || !values.out) {
  console.error("usage: demo.ts --run <dir> --out <file> [--phase main|restart]");
  process.exit(2);
}
const runDir = values.run;
const node = (name: string): NetClient =>
  createNetClient({ socketPath: join(runDir, name, "factory-net.sock"), timeoutMs: 15_000 });
const worker1 = node("worker-1");
const worker2 = node("worker-2");
const alice = node("alice-laptop");

type Check = { name: string; pass: boolean; detail: unknown };
const checks: Check[] = [];
function check(name: string, pass: boolean, detail: unknown) {
  checks.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}`);
  if (!pass) console.log(`      ${JSON.stringify(detail)}`);
}

function must<T>(r: Result<T>, what: string): T {
  if (!r.ok) throw new Error(`${what}: ${r.error.code}: ${r.error.message}`);
  return r.value;
}

interface WhoAmI {
  servedBy: string;
  callerAddr: string;
  caller: WhoIs;
}

async function whoami(from: NetClient, host: string, headers?: Record<string, string>) {
  const r = await from.fetch(`http://${host}/whoami`, headers ? { headers } : {});
  if (!r.ok) return r;
  return { ok: true as const, status: r.value.status, body: JSON.parse(r.value.text()) as WhoAmI };
}

// Retry a call while the first packets race path setup (DERP, then direct).
async function settle<T extends { ok: boolean }>(f: () => Promise<T>, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last = await f();
  while (!last.ok && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    last = await f();
  }
  return last;
}

function summarize(s: Status) {
  return {
    backendState: s.backendState,
    self: s.self && {
      dnsName: s.self.dnsName,
      ips: s.self.tailscaleIPs,
      tags: s.self.tags,
      user: s.self.user,
    },
    peers: s.peers.map((p) => ({
      dnsName: p.dnsName,
      connection: p.connection,
      tags: p.tags,
      user: p.user,
    })),
    certDomains: s.certDomains,
    exposed: s.exposed,
  };
}

async function timeCalls(from: NetClient, host: string, n: number) {
  const ms: number[] = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    const r = await from.fetch(`http://${host}/whoami`);
    ms.push(performance.now() - t0);
    if (!r.ok || r.value.status !== 200) throw new Error(`call ${i} failed`);
  }
  ms.sort((a, b) => a - b);
  const q = (p: number) =>
    Number((ms[Math.min(ms.length - 1, Math.floor(p * ms.length))] ?? 0).toFixed(2));
  return { n, p50Ms: q(0.5), p95Ms: q(0.95), maxMs: q(1) };
}

const results: Record<string, unknown> = {
  phase: values.phase,
  date: new Date().toISOString(),
  platform: `${platform()}/${arch()}`,
};

if (values.phase === "main") {
  const statuses = {
    "worker-1": must(await worker1.status(), "worker-1 status"),
    "worker-2": must(await worker2.status(), "worker-2 status"),
    "alice-laptop": must(await alice.status(), "alice status"),
  };
  results.versions = {
    factoryNet: statuses["worker-1"].version,
    tailscale: statuses["worker-1"].tailscaleVersion,
  };
  check(
    "workers are tagged nodes with no user; alice's laptop is a user node",
    JSON.stringify(statuses["worker-1"].self?.tags) === '["tag:worker"]' &&
      statuses["worker-1"].self?.user === undefined &&
      JSON.stringify(statuses["worker-2"].self?.tags) === '["tag:worker"]' &&
      statuses["alice-laptop"].self?.tags.length === 0 &&
      statuses["alice-laptop"].self?.user === "alice",
    Object.fromEntries(Object.entries(statuses).map(([k, s]) => [k, s.self])),
  );
  check(
    "Headscale issues no tailnet certificates (certDomains empty)",
    Object.values(statuses).every((s) => s.certDomains.length === 0),
    Object.fromEntries(Object.entries(statuses).map(([k, s]) => [k, s.certDomains])),
  );

  // 1. A person calls a worker. The worker's TS handler asks WhoIs over the
  //    Unix socket and returns who called.
  const a = await settle(() => whoami(alice, "worker-1"));
  const ab = a.ok ? a.body : undefined;
  check(
    "alice -> worker-1: allowed; WhoIs names alice (user node) with the operator capability",
    a.ok &&
      a.status === 200 &&
      ab?.caller.kind === "user" &&
      ab.caller.user.loginName === "alice" &&
      ab.caller.node.hostName === "alice-laptop" &&
      JSON.stringify(ab.caller.capMap["agentrail.dev/cap/factory"]) === '[{"role":"operator"}]',
    a,
  );

  // 2. Worker to worker: allowed, and the caller is a tagged node.
  const w = await settle(() => whoami(worker2, "worker-1.factory.internal"));
  const wb = w.ok ? w.body : undefined;
  check(
    "worker-2 -> worker-1: allowed; WhoIs says tagged node, no user, worker capability",
    w.ok &&
      w.status === 200 &&
      wb?.caller.kind === "tagged" &&
      wb.caller.user === null &&
      JSON.stringify(wb.caller.tags) === '["tag:worker"]' &&
      wb.caller.node.hostName === "worker-2" &&
      JSON.stringify(wb.caller.capMap["agentrail.dev/cap/factory"]) === '[{"role":"worker"}]',
    w,
  );

  // 3. A caller can't spoof its identity with factory-net's header.
  const s = await whoami(alice, "worker-1", { "Factory-Net-Remote-Addr": "100.64.0.99:1" });
  check(
    "a spoofed Factory-Net-Remote-Addr header is replaced with the real caller",
    s.ok && s.body.caller.kind === "user" && !s.body.callerAddr.startsWith("100.64.0.99"),
    s,
  );

  // 4. Worker to person: the ACL has no rule, so the packets are dropped.
  //    alice-laptop does expose port 80, so this is policy, not a closed port.
  const t0 = performance.now();
  const d = await worker1.fetch("http://alice-laptop/whoami");
  const deniedAfterMs = Math.round(performance.now() - t0);
  check(
    "worker-1 -> alice-laptop: denied by the ACL (factory-net reports dial_failed)",
    !d.ok && d.error.code === "dial_failed",
    { result: d, deniedAfterMs },
  );
  const d2 = await worker2.fetch("http://alice-laptop/whoami");
  check(
    "worker-2 -> alice-laptop: denied by the ACL",
    !d2.ok && d2.error.code === "dial_failed",
    d2,
  );

  // 5. Only tailnet destinations can be proxied.
  const ext = await alice.fetch("http://1.1.1.1/");
  check(
    "the proxy refuses non-tailnet destinations",
    !ext.ok && ext.error.code === "forbidden",
    ext,
  );

  // 6. Latency over the tailnet, and the path taken.
  results.latency = {
    "alice->worker-1": await timeCalls(alice, "worker-1", 50),
    "worker-2->worker-1": await timeCalls(worker2, "worker-1", 50),
  };
  const after = must(await alice.status(), "alice status");
  results.paths = Object.fromEntries(after.peers.map((p) => [p.hostName, p.connection]));
  results.status = {
    "worker-1": summarize(must(await worker1.status(), "worker-1 status")),
    "alice-laptop": summarize(after),
  };
  results.deniedAfterMs = deniedAfterMs;
} else {
  // After run.sh restarted worker-1 from its state dir, with no auth key.
  const a = await settle(() => whoami(alice, "worker-1"));
  check(
    "worker-1 rejoins from its state dir after a restart, without an auth key",
    a.ok && a.status === 200 && a.body.caller.kind === "user",
    a,
  );
}

results.checks = checks;
const failed = checks.filter((c) => !c.pass).length;
results.passed = failed === 0;

let existing: Record<string, unknown> = {};
try {
  existing = JSON.parse(readFileSync(values.out, "utf8"));
} catch {
  // first phase
}
const merged =
  values.phase === "main" ? { main: results } : { ...existing, [values.phase]: results };
writeFileSync(values.out, `${JSON.stringify(merged, null, 2)}\n`);
console.log(`${checks.length - failed}/${checks.length} checks passed (${values.phase})`);
process.exit(failed === 0 ? 0 : 1);
