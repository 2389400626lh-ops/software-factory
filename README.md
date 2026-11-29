# Software factory

An open-source, local-first software factory for small teams. Agents do the work. Verification gates check it in a fresh sandbox. A human approves the exact artifact, and only then does an effector apply it.

> **Status:** Phase 2 is in final integration. The 0.2 release is pending owner approval. Nothing is published yet, so for now you run it from source.
> - **Phase 1 is built:** milestones 1a (verify pull requests) and 1b (issue to merged pull request, with agents).
> - **Phase 2 adds team mode:** a coordinator with workers and replicas (2a); people across Slack, web push and webhooks, and intake from Sentry, PagerDuty and Linear (2b); credentials and MCP (2c); and several agents with context (2d). That last part covers fanout and spawn, team policy floors and group budgets, previews and live guidance.
> - **Phase 2's checks against live services are still to run.** Those are Slack, Linear, an MCP server with OAuth, two machines on a tailnet, and a phone for web push. See [the Phase 2 plan](docs/phase-2/plan.md).

## Get started

The [quickstart](docs/quickstart.md) takes you from `factory init` in your own repository to a pull request that an agent wrote and the factory merged, in about 30 minutes.

## What Phase 2 doesn't promise

The [Phase 2 plan](docs/phase-2/plan.md#what-phase-2-doesnt-promise) has the full list. In short:

- **One coordinator, no standby.** If its machine is gone, the team waits for it; replicas keep browsing, stale. Restoring a coordinator from a backup isn't supported.
- **Lookup effects aren't exactly once.** A comment or a pull request can still be duplicated in rare cases.
- **Offline browsing is for maintainers and admins,** on their own machines.
- **The relay reads what it relays.** Self-host it, or use a hosted one under its terms.
- **Slack and Linear requesters must be directory users,** and privileged users need bindings that carry the provider's account id.
- **Joining a running agent means watching it and sending it guidance.** Taking control of its sandbox is Phase 3 ([ADR-0020](docs/decisions/0020-previews-and-joining.md)). A preview lives only as long as its attempt, and your tailnet's policy must let people reach the workers' preview ports.
- **Workers connect over factory-net (a tailnet) or a Unix socket.** HTTPS workers aren't supported.

## More

- Team setup: [team quickstart](docs/team-quickstart.md) and [operator runbooks](docs/runbooks/)
- Four-week pilot: [design-partner guide](docs/design-partners.md)
- Design: [docs/architecture-plan.md](docs/architecture-plan.md)
- Current task board: [docs/phase-2/plan.md](docs/phase-2/plan.md) ([Phase 1's](docs/phase-1/plan.md), [Phase 0's](docs/phase-0/plan.md) and its [report](docs/phase-0/report.md))
- Decisions: [docs/decisions/](docs/decisions/)
- UI sketches: [docs/ui/mockups-v0.html](docs/ui/mockups-v0.html)

## Develop

```sh
source ~/.nvm/nvm.sh && nvm use   # Node 24
bun install
bun run check
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md).

## License

[Apache License 2.0](LICENSE). Code copied from other projects keeps its own license; [THIRD_PARTY.md](THIRD_PARTY.md) lists it. The affectUI Pro components in `apps/web/src/components/ui/` are licensed by affectUI, not under Apache 2.0, and may not be copied out of this project. [NOTICE](NOTICE) has the details.
