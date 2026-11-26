# @agentrail/sync

The peer sync protocol (ADR-0013) and the transport the worker protocol rides on (ADR-0014).

Today this package holds only its contract, [`src/contract.ts`](src/contract.ts), owned by the
lead (docs/phase-2/plan.md). The implementation arrives in Wave 1:

- **P2-01:** the log, backfill and blob routes; the replicator; the replica blob store; the
  Unix-socket and tailnet transports and their authenticators.
- **P2-02:** the worker routes (`/sync/v1/worker/<method>`) over `WorkerService`
  (`packages/workflow/src/contract.ts`), and a `WorkerService` client over `PeerTransport`.

In short:

- **One writer per log.** Replicas pull the coordinator's log page by page and never write it.
- **Workers don't write events.** They call `WorkerService`, and the coordinator records their
  reports.
- **Identity comes from the transport.** WhoIs on the tailnet; the socket owner on a Unix socket.
- **Bytes move on first view.** A replica fetches a blob the first time someone opens it.
