import { afterEach, expect, it } from "vitest";
import {
  admissionBinding,
  admissionPolicy,
  admitPod,
  CellRelay,
  type InMemoryKubernetesApi,
  networkPolicy,
  type WorkloadPod,
  workloadPod,
} from "../src/index.ts";
import { canary, fixture, spec, template } from "./fixture.ts";

it("denies all ingress and everything except TCP to the relay ClusterIP, including TCP/UDP DNS", () => {
  const { spec } = networkPolicy(template);
  expect(spec.podSelector).toEqual({});
  expect(spec.policyTypes).toEqual(["Ingress", "Egress"]);
  expect(spec.ingress).toEqual([]);
  expect(spec.egress).toEqual([
    { to: [{ ipBlock: { cidr: "10.96.0.10/32" } }], ports: [{ protocol: "TCP", port: 8443 }] },
  ]);
  expect(() => networkPolicy({ ...template, relayPort: 53 })).toThrow();
  expect(() => networkPolicy({ ...template, relayIp: "relay.svc" })).toThrow();
});
it("binds a fail-closed admission policy and rejects unsafe workloads and sidecars", () => {
  const policy = admissionPolicy(template);
  expect(policy.spec.failurePolicy).toBe("Fail");
  expect(admissionBinding(template).spec).toEqual({
    policyName: policy.metadata.name,
    validationActions: ["Deny"],
  });
  expect(policy.spec.validations[0]?.expression).toContain('"gvisor"');
  const good = workloadPod(template, "test", "test-workspace");
  admitPod(template, good);
  for (const change of [
    { runtimeClassName: undefined },
    { runtimeClassName: "runc" },
    { hostNetwork: true },
    { hostPID: true },
    { hostIPC: true },
    { shareProcessNamespace: true },
    { automountServiceAccountToken: true },
    { volumes: [{ name: "credentials", secret: { secretName: "upstream" } }] },
    {
      containers: [
        ...good.spec.containers,
        { name: "helper", envFrom: [{ secretRef: { name: "grant" } }] },
      ],
    },
  ]) {
    const pod = { ...good, spec: { ...good.spec, ...change } } as WorkloadPod;
    expect(() => admitPod(template, pod)).toThrow();
  }
  const kata = { ...template, runtimeClassName: "kata" as const };
  admitPod(kata, workloadPod(kata, "test", "test-workspace"));
});

const clusters: InMemoryKubernetesApi[] = [];
afterEach(async () => {
  await Promise.all(clusters.splice(0).map((c) => c.close()));
});

it("keeps the H1 relay canary outside the workspace, process environments, procfs and loopback responses", async () => {
  const f = await fixture(1);
  clusters.push(f.api);
  expect(
    () =>
      new CellRelay({
        antiSpoofing: false,
        authority: { live: () => true, permits: () => true },
        scopedGrant: () => undefined,
        upstream: () => {},
      }),
  ).toThrow();
  const box = await f.provider.create({
    ...spec,
    network: { mode: "allow-all" },
    env: { MARKER: "workload-readable" },
  });
  const pod = f.api.inventory().claims[0];
  if (!pod) throw new Error("Missing pod");
  const workload = pod.manifest.spec;
  expect(workload.automountServiceAccountToken).toBe(false);
  expect(workload.volumes).toEqual([
    { name: "workspace", persistentVolumeClaim: { claimName: pod.pvc.metadata.name } },
  ]);
  for (const container of workload.containers) {
    expect(container).not.toHaveProperty("env");
    expect(container).not.toHaveProperty("envFrom");
    if (container.name === "byte-forwarder") expect(container).not.toHaveProperty("volumeMounts");
  }
  const marker = "ordinary workspace bytes";
  await box.files.write("visible", Buffer.from(marker));
  const paths = await box.files.list(".");
  expect(paths).toEqual(["visible"]);
  for (const path of paths) expect(Buffer.from(await box.files.read(path)).toString()).toBe(marker);
  const proc = await box.exec(["env"]);
  const chunks = [];
  for await (const bytes of proc.stdout) chunks.push(bytes);
  expect((await proc.exit).code).toBe(0);
  const environment = Buffer.concat(chunks).toString();
  expect(environment).toContain("MARKER=workload-readable");
  expect(environment).not.toContain(canary);

  // Simulated pod PID and network namespaces include both container init
  // processes. The optional forwarder has one loopback service and delegates
  // to the separate relay. Inspect all modeled process entries and listeners.
  const sleeper = await box.exec(["sleep", "20"]);
  const ns = f.api.namespace(pod.podUid);
  expect(ns.processes.map((p) => p.name)).toEqual(["workload", "byte-forwarder", "sleep"]);
  expect(ns.processes.at(-1)?.environ).toContain("MARKER=workload-readable");
  await sleeper.kill();
  expect(ns.processes.flatMap((p) => [p.cmdline, p.environ]).join("\n")).not.toContain(canary);
  expect(ns.loopbackPorts).toHaveLength(1);
  for (const port of ns.loopbackPorts) {
    expect(ns.request(port, "git")).toBe("forwarded");
    expect(ns.request(port, "model")).toBe("denied");
  }
  expect(f.received).toEqual([canary]);
  expect(f.relay.forward({ ...pod, podUid: "unknown" }, "git")).toBe(false);
  f.live.clear();
  expect(ns.request(ns.loopbackPorts[0] ?? 0, "git")).toBe("denied");
  await f.api.reap();
  await f.api.warm(1);
  await f.provider.create({ ...spec, network: { mode: "allow-all" } });
  expect(f.api.inventory().claims[0]?.podIp).toBe(pod.podIp);
  expect(ns.request(ns.loopbackPorts[0] ?? 0, "git")).toBe("denied");
  expect(f.received).toHaveLength(1);
});
