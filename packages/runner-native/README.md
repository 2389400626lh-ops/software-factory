# Native sandbox runners

The macOS and Windows providers implement `SandboxProvider` over a trusted
`NativeDriver`. Provisioning is supplied by the host deployment. The package
ships the provider, policy and file guards, and qualification kit. An injected
test driver exercises the same admission and sandbox lifecycle as an installed
host driver.

| Host | Tier | Required isolation |
| --- | --- | --- |
| macOS | `vm` | Disposable Virtualization.framework VM, virtio-vsock to the gateway, no network adapter or host mounts |
| macOS | `dedicated_account` | Opt-in unprivileged UID dedicated to a trusted tenant, with proven per-UID egress denial via pf or Network Extension |
| Windows | `hyperv` | Disposable Hyper-V VM using only HvSocket or a gateway-only internal switch, with no external switch or NAT |
| Windows | `wsl2` | Exclusive account lease shared across workers, host-enforced gateway-only egress, and verified utility VM shutdown before and after each job |

Windows drivers must spawn processes inside Job Objects before user code runs.
Use kill-on-close, disallow breakaway, enforce requested quotas and wait for the
process tree to exit on stop and teardown. WSL2 additionally requires disabled
mirrored networking, localhost forwarding, interop, and drive automount.
Strip `WSLENV` from the host launcher. Use an OS-wide account lock keyed by
the actual Windows account SID and verify `wsl.exe --shutdown` under that account.
A failed teardown keeps capacity and the account lock held until cleanup succeeds.

Drivers must read back the effective policy and independently verify the host
egress controls during admission and again after provisioning. A guest process
receives only explicit allowlisted job values and clean guest-image defaults.
Use the workspace transaction to pin the root and exclude concurrent mutations
during file checks and operations. Classify reparse points, symlinks, and
multiply linked files without traversing them. New files and directories require
exclusive creation to prevent writes through filesystem aliases.

The archive format is an uncompressed tar of regular files and directories
(USTAR or GNU headers), bounded to 64 MiB and 32,768 members. The extractor
rejects metadata overrides, link records and special files, and ignores
archive ownership and modes. Drivers should choose guest-local defaults.

## Host qualification

Run on the target host with its real installed driver and isolated fixture
targets.

```sh
bun run packages/runner-native/scripts/qualify.ts --backend=vm --driver=/absolute/path/to/driver.ts
```

The trusted module exports `createQualificationDriver()`, which returns
`QualificationDriver`. The fixture seeds a generated synthetic marker in the
host environment, files, credential helpers and agent sockets. Each probe
validates its positive control before checking guest visibility. It also
verifies gateway reachability, direct TCP and UDP denial, host loopback denial
and cleanup. A dry run exits nonzero with an unverified JSON report. Live
qualification exits zero only when the host, backend, isolation probes, and
teardown pass.

## P5-I2 worker registration

Register the configured provider by its `id` and publish `placement.os`,
`placement.arch`, `placement.isolation` and `placement.capacity` after a
successful host qualification. Match those placement dimensions at the
coordinator. Reserve capacity with the scheduler-authenticated tenant and
tenancy before sending the claim RPC. Release an unused reservation if the
claim is empty, rejected or cancelled, and use `reservation.create(spec)`
for an accepted assignment. Destroy the sandbox on any attempt exit. Its
provider retains capacity if teardown fails. The generic `create(spec)`
entry point supports the primary VM tiers. Dedicated accounts and WSL2
require a tenant-scoped reservation.

The lead owns coordinator matching, worker registration and live qualification
on each supported platform and host image.
