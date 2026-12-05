import type { PlacementChecker, PlacementFence } from "@agentrail/residency/contract";
import type { Lease, LeaseAuthority, PodSource, RelayService } from "./api.ts";

type Endpoints = Readonly<Record<"model" | "mcp", Pick<PlacementFence, "cellId" | "region">>>;

/** The transport supplies observed CNI identity, never headers or workload input.
 * Credentials cross only the trusted upstream callback, never the downstream response.
 */
export class CellRelay {
  readonly #bindings = new Map<string, { uid: string; lease: Lease; expiresAt: number }>();
  readonly #placement: PlacementChecker;
  readonly #endpoints: Endpoints;
  readonly #authority: LeaseAuthority;
  readonly #now: () => number;
  readonly #send: (service: RelayService, lease: Lease, credential: string) => void;
  readonly #scopedGrant: (lease: Lease, service: RelayService) => string | undefined;
  constructor(options: {
    antiSpoofing: boolean;
    authority: LeaseAuthority;
    placement: PlacementChecker;
    /** Trusted registration of the endpoints used by upstream. */
    endpoints: Endpoints;
    now?: () => number;
    scopedGrant: (lease: Lease, service: RelayService) => string | undefined;
    upstream: (service: RelayService, lease: Lease, credential: string) => void;
  }) {
    if (options.antiSpoofing !== true) throw new Error("Verified CNI source identity required");
    this.#authority = options.authority;
    this.#placement = options.placement;
    this.#endpoints = structuredClone(options.endpoints);
    this.#send = options.upstream;
    this.#scopedGrant = options.scopedGrant;
    this.#now = options.now ?? Date.now;
  }
  bind(source: PodSource, lease: Lease, expiresAt: number) {
    if (
      !Number.isFinite(expiresAt) ||
      expiresAt <= this.#now() ||
      this.#bindings.has(source.podIp) ||
      !this.#authority.live(lease)
    )
      throw new Error("Invalid relay binding");
    this.#bindings.set(source.podIp, {
      uid: source.podUid,
      lease: Object.freeze({ ...lease }),
      expiresAt,
    });
  }
  revoke(source: PodSource) {
    if (this.#bindings.get(source.podIp)?.uid === source.podUid)
      this.#bindings.delete(source.podIp);
  }
  async forward(source: PodSource, service: RelayService): Promise<boolean> {
    const binding = this.#bindings.get(source.podIp);
    if (
      !binding ||
      binding.uid !== source.podUid ||
      binding.expiresAt <= this.#now() ||
      !this.#authority.live(binding.lease) ||
      !this.#authority.permits(binding.lease, service)
    )
      return false;
    if (service === "model" || service === "mcp") {
      const { lease } = binding;
      const endpoint = this.#endpoints[service];
      if (
        !Number.isSafeInteger(lease.generation) ||
        endpoint.cellId !== lease.cellId ||
        endpoint.region !== lease.region
      )
        return false;
      try {
        const decision = await this.#placement.verify({
          scope: {
            tenantId: lease.tenantId,
            ...(lease.teamId !== undefined && { teamId: lease.teamId }),
          },
          sink: service === "model" ? "model_proxy_upstream" : "mcp_upstream",
          targetCellId: endpoint.cellId,
          targetRegion: endpoint.region,
          expectedGeneration: lease.generation,
        });
        if (!decision.ok) return false;
      } catch {
        return false;
      }
      // Verification yields. A revoke, expiry or permission change wins over an in-flight call.
      if (
        this.#bindings.get(source.podIp) !== binding ||
        binding.expiresAt <= this.#now() ||
        !this.#authority.live(lease) ||
        !this.#authority.permits(lease, service)
      )
        return false;
    }
    const credential = this.#scopedGrant(binding.lease, service);
    if (!credential) return false;
    this.#send(service, binding.lease, credential);
    return true;
  }
}
