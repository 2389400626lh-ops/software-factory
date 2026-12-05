import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import {
  type Labels,
  type Sandbox,
  SandboxError,
  type SandboxFiles,
  type SandboxRef,
} from "@agentrail/sandbox";
import type {
  Claim,
  KubernetesApiClient,
  Lease,
  LeaseAuthority,
  PodSource,
  RelayService,
} from "./api.ts";
import {
  admitPod,
  type PoolTemplate,
  validateTemplate,
  type WorkloadPod,
  workloadPod,
  workspacePvc,
} from "./policy.ts";
import type { CellRelay } from "./relay.ts";

interface Pod extends PodSource {
  manifest: WorkloadPod;
  pvc: ReturnType<typeof workspacePvc>;
  driver: Sandbox;
}
interface VolumeSnapshot {
  reader?: Promise<Pick<Sandbox, "files" | "destroy">>;
  owner: string;
  iv: Buffer;
  tag: Buffer;
  ciphertext: Buffer;
}
interface Allocation {
  pod: Pod;
  claim: Claim;
  processes: Map<number, { pid: number; name: string; cmdline: string; environ: string }>;
  expiresAt: number;
  state: "running" | "stopped";
  retired: boolean;
  ttl?: ReturnType<typeof setTimeout>;
  cleanup?: Promise<void>;
}

/** A trusted test workload driver supplies exec and workspace operations. The
 * simulator models control-plane resources; it provides no host isolation. */
export interface SimulatorOptions {
  template: PoolTemplate;
  capacity: number;
  snapshotCloningQualified?: boolean;
  authority: LeaseAuthority;
  relay: CellRelay;
  now?: () => number;
  /** Storage-only view. Never expose its mutable driver to callers. */
  mountSnapshot(archive: AsyncIterable<Uint8Array>): Promise<Pick<Sandbox, "files" | "destroy">>;
  startPod(manifest: WorkloadPod, pvc: ReturnType<typeof workspacePvc>): Promise<Sandbox>;
}

export class InMemoryKubernetesApi implements KubernetesApiClient {
  readonly snapshotCloningQualified: boolean;
  readonly isolation = "direct" as const;
  readonly template: Readonly<PoolTemplate>;
  readonly #options: SimulatorOptions;
  readonly #now: () => number;
  readonly #warm: Pod[] = [];
  readonly #claims = new Map<string, Allocation>();
  readonly #attempts = new Set<string>();
  readonly #snapshots = new Map<string, VolumeSnapshot>();
  readonly #key = randomBytes(32);
  readonly #freeIps: string[] = [];
  #starting = 0;
  #address = 0;
  constructor(options: SimulatorOptions) {
    validateTemplate(options.template);
    this.snapshotCloningQualified = options.snapshotCloningQualified === true;
    if (!Number.isSafeInteger(options.capacity) || options.capacity < 1 || options.capacity > 250)
      throw new Error("Invalid pool capacity");
    this.template = Object.freeze({ ...options.template });
    this.#options = { ...options };
    this.#now = options.now ?? Date.now;
  }
  async #startPod(snapshotName?: string): Promise<Pod> {
    const uid = randomUUID();
    const pvc = workspacePvc(this.template, uid, snapshotName);
    const manifest = workloadPod(this.template, uid, pvc.metadata.name);
    admitPod(this.template, manifest);
    const driver = await this.#options.startPod(structuredClone(manifest), structuredClone(pvc));
    const podIp = this.#freeIps.pop() ?? `10.200.0.${++this.#address}`;
    return { podUid: uid, podIp, manifest, pvc, driver };
  }
  /** Create clean pods before demand. Capacity includes outstanding starts. */
  async warm(count: number) {
    if (
      !Number.isSafeInteger(count) ||
      count < 0 ||
      count + this.#starting + this.#warm.length + this.#claims.size > this.#options.capacity
    )
      throw new SandboxError("limit", "Pool quota exceeded");
    this.#starting += count;
    let pending = count;
    try {
      for (let i = 0; i < count; i++) {
        this.#warm.push(await this.#startPod());
        this.#starting--;
        pending--;
      }
    } finally {
      this.#starting -= pending;
    }
  }
  inventory() {
    const describe = (pod: Pod) => ({
      podUid: pod.podUid,
      podIp: pod.podIp,
      manifest: structuredClone(pod.manifest),
      pvc: structuredClone(pod.pvc),
    });
    return {
      warm: this.#warm.map(describe),
      claims: [...this.#claims.values()].map((a) => ({
        ...describe(a.pod),
        lease: { ...a.claim.lease },
      })),
    };
  }
  /** Model /proc/<pid>/{cmdline,environ} and loopback within this pod only. */
  namespace(uid: string) {
    const a = this.#claims.get(uid);
    if (!a || a.retired) throw new Error("Unknown pod");
    const { pod } = a;
    const processes = pod.manifest.spec.containers.map((c, i) => ({
      pid: i + 1,
      name: c.name,
      cmdline: [c.name, ...("args" in c ? (c.args ?? []) : [])].join("\0"),
      environ: Object.entries((c as { env?: { name: string; value: string }[] }).env ?? [])
        .map(([, e]) => e.name + "=" + e.value)
        .join("\0"),
    }));
    processes.push(...a.processes.values());
    const forwarder = processes.some((p) => p.name === "byte-forwarder");
    const loopbackPorts = forwarder ? [8080] : [];
    return {
      processes,
      loopbackPorts,
      request: async (port: number, service: RelayService) => {
        if (!loopbackPorts.includes(port)) return "connection refused";
        return (await this.#options.relay.forward(pod, service)) ? "forwarded" : "denied";
      },
    };
  }
  #owner(lease: Lease) {
    return JSON.stringify([
      lease.tenantId,
      lease.teamId ?? null,
      lease.cellId,
      lease.region,
      this.template.image,
    ]);
  }
  async reserve(request: Claim): Promise<Sandbox> {
    const claim = structuredClone(request);
    const { lease } = claim;
    if (
      !this.#options.authority.live(lease) ||
      lease.cellId !== this.template.cellId ||
      lease.region !== this.template.region ||
      this.#attempts.has(lease.leaseId)
    )
      throw new SandboxError("closed", "Stale claim");
    const base = claim.snapshot && this.#snapshots.get(claim.snapshot.id);
    if (claim.snapshot && (!base || base.owner !== this.#owner(lease)))
      throw new SandboxError("invalid", "Snapshot owner or placement mismatch");
    const pod = this.#warm.pop();
    if (!pod) throw new SandboxError("limit", "No warm stock");
    let allocation: Allocation = {
      pod,
      claim,
      expiresAt: this.#now() + claim.ttlMs,
      state: "running",
      retired: false,
      processes: new Map(),
    };
    this.#attempts.add(lease.leaseId);
    this.#claims.set(pod.podUid, allocation);
    try {
      if (claim.snapshot) {
        this.#starting++;
        try {
          await this.#release(allocation);
          const replacement = await this.#startPod(claim.snapshot.id);
          allocation = {
            ...allocation,
            pod: replacement,
            retired: false,
            expiresAt: this.#now() + claim.ttlMs,
          };
          delete allocation.cleanup;
          this.#claims.set(replacement.podUid, allocation);
          if (!this.#options.authority.live(lease))
            throw new SandboxError("closed", "Lost restore lease");
        } finally {
          this.#starting--;
        }
      }
      if (claim.relayEnabled) this.#options.relay.bind(allocation.pod, lease, allocation.expiresAt);
      return this.#handle(allocation, base);
    } catch (error) {
      await this.#release(allocation);
      throw error;
    }
  }
  #release(a: Allocation): Promise<void> {
    a.retired = true;
    clearTimeout(a.ttl);
    this.#options.relay.revoke(a.pod);
    a.cleanup ??= a.pod.driver
      .destroy()
      .then(() => {
        this.#claims.delete(a.pod.podUid);
        this.#freeIps.push(a.pod.podIp);
      })
      .catch((error) => {
        delete a.cleanup;
        throw error;
      });
    return a.cleanup;
  }
  async reap() {
    await Promise.all(
      [...this.#claims.values()]
        .filter(
          (a) =>
            a.retired || a.expiresAt <= this.#now() || !this.#options.authority.live(a.claim.lease),
        )
        .map((a) => this.#release(a)),
    );
  }
  async list(scope: { tenantId: string; teamId?: string }, labels: Labels): Promise<SandboxRef[]> {
    await this.reap();
    return [...this.#claims.values()]
      .filter(
        ({ claim }) =>
          claim.lease.tenantId === scope.tenantId &&
          claim.lease.teamId === scope.teamId &&
          Object.entries(labels).every(
            ([k, v]) => Object.hasOwn(claim.labels, k) && claim.labels[k] === v,
          ),
      )
      .map((a) => ({
        id: a.pod.podUid,
        isolation: this.isolation,
        state: a.state,
        labels: { ...a.claim.labels },
      }));
  }
  async close() {
    await Promise.all([...this.#claims.values()].map((a) => this.#release(a)));
    await Promise.all(this.#warm.splice(0).map((p) => p.driver.destroy()));
    await Promise.all([...this.#snapshots.values()].map(async (s) => (await s.reader)?.destroy()));
    this.#snapshots.clear();
  }
  #handle(a: Allocation, base: VolumeSnapshot | undefined): Sandbox {
    const { pod, claim } = a;
    const driver = pod.driver;
    let active = 0;
    let nextPid = pod.manifest.spec.containers.length + 1;
    let freezing = false;
    let materialized: Promise<void> | undefined;
    // Each PVC starts with a reference to immutable encrypted backing. Only
    // this claim's private workspace can be materialized or changed.
    async function* plaintext(base: VolumeSnapshot) {
      const decrypt = createDecipheriv("aes-256-gcm", key, base.iv);
      decrypt.setAAD(Buffer.from(base.owner));
      decrypt.setAuthTag(base.tag);
      const bytes = Buffer.concat([decrypt.update(base.ciphertext), decrypt.final()]);
      yield bytes;
    }
    const key = this.#key;
    const live = () => {
      if (
        a.state !== "running" ||
        a.retired ||
        a.expiresAt <= this.#now() ||
        !this.#options.authority.live(claim.lease)
      )
        throw new SandboxError("closed", "Lease is no longer live");
    };
    const enter = async (write: boolean) => {
      live();
      if (freezing) throw new SandboxError("unavailable", "Workspace quiescing");
      active++;
      try {
        if (base && write) materialized ??= driver.files.putTar(".", plaintext(base));
        let files = driver.files;
        if (base && !materialized) {
          base.reader ??= this.#options.mountSnapshot(plaintext(base)).catch((error) => {
            delete base.reader;
            throw error;
          });
          files = (await base.reader).files;
        } else {
          await materialized;
        }
        live();
        return files;
      } catch (error) {
        active--;
        throw error;
      }
    };
    async function use<T>(write: boolean, fn: (files: SandboxFiles) => Promise<T>) {
      const files = await enter(write);
      try {
        return await fn(files);
      } finally {
        active--;
      }
    }
    const files: SandboxFiles = {
      read: (...args) => use(false, (files) => files.read(...args)),
      list: (...args) => use(false, (files) => files.list(...args)),
      write: (...args) => use(true, (files) => files.write(...args)),
      putTar: (...args) => use(true, (files) => files.putTar(...args)),
      async *getTar(...args) {
        const files = await enter(false);
        try {
          yield* files.getTar(...args);
        } finally {
          active--;
        }
      },
    };
    a.ttl = setTimeout(() => {
      void this.#release(a).catch(() => {});
    }, claim.ttlMs);
    a.ttl.unref();
    return {
      id: pod.podUid,
      files,
      exec: async (...args) => {
        await enter(true);
        try {
          const proc = await driver.exec(...args);
          const pid = nextPid++;
          const [argv, opts] = args;
          a.processes.set(pid, {
            pid,
            name: argv[0] ?? "",
            cmdline: argv.join("\0"),
            environ: Object.entries(opts?.env ?? {})
              .map(([k, v]) => k + "=" + v)
              .join("\0"),
          });
          const exited = () => {
            active--;
            a.processes.delete(pid);
          };
          void proc.exit.then(exited, exited);
          return proc;
        } catch (error) {
          active--;
          throw error;
        }
      },
      expose: async () => {
        throw new SandboxError("unsupported", "No exposed ports");
      },
      stop: async () => {
        a.state = "stopped";
        this.#options.relay.revoke(pod);
        await driver.stop();
      },
      destroy: async () => {
        await this.#release(a);
      },
      snapshot: async () => {
        live();
        if (active || freezing) throw new SandboxError("unavailable", "Workspace is busy");
        freezing = true;
        try {
          if (base && !materialized && claim.snapshot) return { ...claim.snapshot };
          const owner = this.#owner(claim.lease);
          const iv = randomBytes(12);
          const cipher = createCipheriv("aes-256-gcm", key, iv);
          cipher.setAAD(Buffer.from(owner));
          const chunks: Buffer[] = [];
          for await (const bytes of driver.files.getTar(".")) chunks.push(cipher.update(bytes));
          chunks.push(cipher.final());
          const ciphertext = Buffer.concat(chunks);
          const id = createHash("sha256").update(ciphertext).digest("hex");
          live();
          this.#snapshots.set(id, { owner, iv, tag: cipher.getAuthTag(), ciphertext });
          return { id };
        } finally {
          freezing = false;
        }
      },
    };
  }
}
