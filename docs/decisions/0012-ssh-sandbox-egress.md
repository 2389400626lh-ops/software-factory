# ADR-0012 · SSH sandbox egress

- **Status:** accepted for 0.1 with conditions
- **Date:** 2026-11-25
- **Task:** P1-29
- **Plan sections:** [architecture plan](../architecture-plan.md) §5.3 and §5.6

## Question

How can an agent on a pre-provisioned SSH VM reach the factory's model and Git proxies with no provider keys in the VM?

## Options considered

| Option | Benefit | Cost |
| --- | --- | --- |
| Operator-attested network policy and SSH reverse forwards | Works with the existing SSH provider and keeps each host service on loopback. | The VM operator owns the network and the workload's isolation. |
| An outbound reachability probe | Can catch a route to the address being probed. | A failure at one address cannot establish that IPv4, IPv6, DNS and private endpoints are blocked. |
| Configure the VM's firewall from the factory | The worker could enforce the rules on a supported VM image. | Needs privileged provisioning and a separate provider lifecycle. |

## Decision

An SSH agent pool must configure one `type: ssh` provider with `isolation: vm` and `config.egress: tunnels-only`. The attestation applies to a dedicated VM. The factory checks it when validating pools and again when opening an attempt. It rejects extra egress destinations and requires two distinct IPv4 loopback proxy ports. Any SSH bind failure aborts provisioning and closes the connection.

```yaml
providers:
  - type: ssh
    isolation: vm
    config:
      egress: tunnels-only
      host: sandbox.example.test
      user: sandbox
      identityFile: /path/on/worker/to/ssh-identity
      knownHostsFile: /path/on/worker/to/pinned-known-hosts
```

The `port` setting defaults to 22 and `workspaceParent` defaults to `/tmp` in the VM. SSH uses a pinned host key, batch authentication and no agent forwarding. A private control socket waits for sshd to acknowledge both `ssh -R` binds. The local SSH client dials the factory's loopback ports. The Git session URL works unchanged, and the model route goes through the local lane's key-swap forwarder. The run token and upstream credentials stay on the factory host. A worker-owned pipe keeps the SSH client alive. Its writer closes on normal teardown or worker death, and a watchdog then stops the SSH client, including during an active forwarded connection.

## Operator responsibilities

Use a dedicated, unprivileged account in a VM exclusive to the factory. Deny workload access to external and private IPv4 and IPv6 destinations, including DNS and metadata services. Limit loopback access to the two proxy listeners and keep unrelated services and credentials off the VM. Configure sshd to allow remote TCP forwarding with `GatewayPorts no`, and prohibit agent forwarding, local forwarding, and other ways for the workload to cross the boundary.

**Previews (Wave 5, ADR-0020 §2).** A preview over SSH is a local forward that the factory's own SSH client opens on the ControlMaster, to the app's port on the VM's loopback. So where a runner declares a preview, allow local TCP forwarding (`AllowTcpForwarding yes`) to those ports only: `PermitOpen 127.0.0.1:<port>` for each, and nothing else.
- **What it doesn't open:** the direction is the factory host's into the VM. The workload gains no route out.
- **Without previews,** keep `AllowTcpForwarding remote`.
- **The CI fixture** (`packages/sandbox/fixtures/compose.yaml`) permits one preview port this way, and the SSH preview case runs in the sandbox job. Reclaim leftover workspaces and processes before handing a VM to another trust domain. Configure a preinstalled harness, Git and Python 3.12 or newer. The reference SSH provider manages a directory and processes. VM provisioning, firewall administration and resets belong to the operator.

Use one lane per SSH endpoint and enough independent VMs for concurrent work. The factory reserves an endpoint within a process. Operators must prevent aliases and other workers from sharing the same VM concurrently. The reverse ports match the two host ports, so both ports must be free on the VM. If another process binds one first, setup fails.

## Evidence and limits

The CI sandbox fixture runs a real sshd in a digest-pinned container on an ephemeral loopback port. Tests exercise both forwards, a conflicting bind, teardown and worker `SIGKILL` with an active connection. The recorded workflow runs triage, plan and implementation, serves fake model responses through the reverse tunnel, and merges the resulting change in the test forge after a Git push through the second tunnel. The CI fixture exercises the transport and the policy declaration. Production firewall rules and VM reset guarantees depend on operator configuration. Live model calls and real GitHub were outside this task.

**GO WITH CONDITIONS** for an operator-attested dedicated VM that fulfils the network and isolation requirements above. **NO-GO** for an unrestricted or shared SSH host.
