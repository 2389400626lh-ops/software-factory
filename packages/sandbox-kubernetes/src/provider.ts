import type { PlacementChecker, PlacementScope } from "@agentrail/residency/contract";
import {
  type Labels,
  noCapabilities,
  type Sandbox,
  SandboxError,
  type SandboxProvider,
  type SandboxSpec,
} from "@agentrail/sandbox";
import type { KubernetesApiClient, Lease } from "./api.ts";

export interface KubernetesProviderOptions {
  api: KubernetesApiClient;
  placement: PlacementChecker;
  /** Authenticated scope, independent of workload labels. */
  scope: PlacementScope;
  nextLease(): Promise<Lease>;
}

export class KubernetesSandboxProvider implements SandboxProvider {
  readonly id = "kubernetes";
  readonly #options: KubernetesProviderOptions;
  constructor(options: KubernetesProviderOptions) {
    this.#options = { ...options, scope: { ...options.scope } };
  }
  capabilities() {
    const cloning = this.#options.api.snapshotCloningQualified === true;
    return { ...noCapabilities, warmPool: true, snapshots: cloning, fork: cloning };
  }
  list(labels: Labels = {}) {
    return this.#options.api.list(this.#options.scope, labels);
  }
  reap() {
    return this.#options.api.reap();
  }
  async create(spec: SandboxSpec): Promise<Sandbox> {
    spec = structuredClone(spec);
    const { api, scope, placement } = this.#options;
    if (!Number.isSafeInteger(spec.ttlMs) || spec.ttlMs <= 0 || spec.ttlMs > 2147483647)
      throw new SandboxError("invalid", "Invalid TTL");
    if (
      (spec.image !== undefined && spec.image !== api.template.image) ||
      spec.devcontainer ||
      (spec.resources && Object.keys(spec.resources).length) ||
      spec.secretBindings?.length ||
      spec.volumes?.length ||
      spec.ports?.length ||
      spec.network?.mode === "allowlist"
    )
      throw new SandboxError("unsupported", "Unsupported workload configuration");
    if (spec.snapshot && !this.capabilities().snapshots)
      throw new SandboxError("unsupported", "Snapshot cloning is unqualified in this cell");
    const lease = structuredClone(await this.#options.nextLease());
    if (
      !scope.tenantId ||
      !lease.runId ||
      !lease.leaseId ||
      lease.tenantId !== scope.tenantId ||
      lease.teamId !== scope.teamId ||
      !Number.isSafeInteger(lease.generation) ||
      lease.cellId !== api.template.cellId ||
      lease.region !== api.template.region
    )
      throw new SandboxError("invalid", "Lease is outside the pool placement");
    const decision = await placement.verify({
      scope,
      sink: "worker",
      targetCellId: lease.cellId,
      targetRegion: lease.region,
      expectedGeneration: lease.generation,
    });
    if (!decision.ok) throw new SandboxError("unavailable", decision.code);
    const box = await api.reserve({
      lease,
      ttlMs: spec.ttlMs,
      labels: spec.labels ?? {},
      relayEnabled: spec.network?.mode === "allow-all",
      ...(spec.snapshot && { snapshot: spec.snapshot }),
    });
    const handle: Sandbox = {
      id: box.id,
      files: box.files,
      expose: box.expose.bind(box),
      stop: box.stop.bind(box),
      destroy: box.destroy.bind(box),
      exec: (argv, options) =>
        box.exec(argv, {
          ...options,
          env:
            options?.envMode === "replace" ? (options.env ?? {}) : { ...spec.env, ...options?.env },
        }),
    };
    if (!this.capabilities().snapshots) return handle;
    const snapshot = box.snapshot?.bind(box);
    if (!snapshot) {
      await box.destroy();
      throw new SandboxError("unavailable", "Missing volume snapshot driver");
    }
    return {
      ...handle,
      snapshot,
      fork: async (count) => {
        if (!Number.isSafeInteger(count) || count < 1)
          throw new SandboxError("invalid", "Invalid fork count");
        const ref = await snapshot();
        const children: Sandbox[] = [];
        try {
          for (let i = 0; i < count; i++)
            children.push(await this.create({ ...spec, snapshot: ref }));
          return children;
        } catch (error) {
          await Promise.all(children.map((child) => child.destroy()));
          throw error;
        }
      },
    };
  }
}
