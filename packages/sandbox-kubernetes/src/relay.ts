import type { Lease, LeaseAuthority, PodSource, RelayService } from "./api.ts";

/** The transport supplies observed CNI identity, never headers or workload input.
 * Credentials cross only the trusted upstream callback, never the downstream response.
 */
export class CellRelay {
  readonly #bindings = new Map<string, { uid: string; lease: Lease; expiresAt: number }>();
  readonly #authority: LeaseAuthority;
  readonly #now: () => number;
  readonly #send: (service: RelayService, lease: Lease, credential: string) => void;
  readonly #scopedGrant: (lease: Lease, service: RelayService) => string | undefined;
  constructor(options: {
    antiSpoofing: boolean;
    authority: LeaseAuthority;
    now?: () => number;
    scopedGrant: (lease: Lease, service: RelayService) => string | undefined;
    upstream: (service: RelayService, lease: Lease, credential: string) => void;
  }) {
    if (options.antiSpoofing !== true) throw new Error("Verified CNI source identity required");
    this.#authority = options.authority;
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
  forward(source: PodSource, service: RelayService): boolean {
    const binding = this.#bindings.get(source.podIp);
    if (
      !binding ||
      binding.uid !== source.podUid ||
      binding.expiresAt <= this.#now() ||
      !this.#authority.live(binding.lease) ||
      !this.#authority.permits(binding.lease, service)
    )
      return false;
    const credential = this.#scopedGrant(binding.lease, service);
    if (!credential) return false;
    this.#send(service, binding.lease, credential);
    return true;
  }
}
