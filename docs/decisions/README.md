# Decision records

One ADR per open technical question. Copy [0000-template.md](0000-template.md).

| ADR  | Question                                                  | Task                | Status |
| ---- | --------------------------------------------------------- | ------------------- | ------ |
| 0001 | Harness driver: Rivet Sandbox Agent or a thin exec driver | P0-03 | provisional: go with conditions (thin exec driver), pending live checks |
| 0002 | Harness isolation from the developer's own config | P0-04 | provisional: go with conditions, pending one live run |
| 0003 | ARR: self-host footprint, locks, multi-tenancy | P0-05 | proposed: optional backend go with conditions; default/hosted no-go |
| 0004 | Sandbox interface and adapter model | P0-06 | accepted: go |
| 0005 | Networking: `factory-net` with `tsnet` and Headscale | P0-07 | proposed: go with conditions |
| 0006 | MCP gateway and credential broker | P0-08 | proposed: go with conditions |
| 0007 | Runtime: Bun compile and Node 24 | P0-09 | accepted: go with conditions |
| 0008 | CEL implementation | P0-10 | accepted: go with conditions |
| 0009 | Schema versioning and compatibility | P0-01 | accepted: go (freeze at end of Phase 0) |
| 0010 | Mac app shell: Electrobun | P1-16 | proposed: go with conditions |
| 0011 | Docker sandbox egress: no network, one socket per proxy, the run token added outside | P1-30 | accepted: go |
| 0012 | SSH sandbox egress: attested tunnels-only VMs, reverse tunnels to the proxies | P1-29 | accepted: go with conditions |
| 0013 | Peer sync: trusted replicas pull the one coordinator's log as chained commits | P2-00, P2-00b, P2-00c | proposed: go with conditions |
| 0014 | Coordinator and worker processes, leases across processes, the coordinator relay | P2-00, P2-00b, P2-00c | proposed: go with conditions |
| 0015 | Users, roles and identity across channels | P2-00, P2-00b, P2-00c | proposed: go with conditions |
| 0016 | Intake adapters for push sources (Sentry, PagerDuty, Linear, Slack) | P2-00, P2-00b, P2-00c | proposed: go |
| 0017 | Webhook relay: trusted store-and-forward, signed pulls and acks, recorded losses | P2-00, P2-00b, P2-00c | proposed: go (hosting waits for the owner) |
| 0018 | Coordinator identity and restart: one writer, the migration, effect guarantees (promotion deferred to Phase 3) | P2-00b, P2-00c | proposed: go with conditions |
| 0019 | Team policy floors and group budgets: a versioned policy on the coordinator, floors raised or refused at compile, admission reserved at run start | P2-00d | proposed: go with conditions |
| 0020 | Previews and joining a running session: a preview gate on the worker per attempt, guidance as a new turn on the session; take control deferred to Phase 3 | P2-00d | proposed: go with conditions |
| [0025](0025-mobile-apps.md) | Native mobile review, device sessions, approval channels and push privacy | PR-M0 | accepted: go with conditions |
