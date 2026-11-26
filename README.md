# Software factory

An open-source, local-first software factory for small teams. Agents do the work. Verification gates check it in a fresh sandbox. A human approves the exact artifact, and only then does an effector apply it.

> **Status:** Phase 1. Milestones 1a (verify pull requests) and 1b (issue to merged pull request, with agents) are built. Release 0.1 is being prepared; nothing is published yet, so for now you run it from source.

## Get started

The [quickstart](docs/quickstart.md) takes you from `factory init` in your own repository to a pull request that an agent wrote and the factory merged, in about 30 minutes.

## More

- Design: [docs/architecture-plan.md](docs/architecture-plan.md)
- Current task board: [docs/phase-1/plan.md](docs/phase-1/plan.md) ([Phase 0's](docs/phase-0/plan.md) and its [report](docs/phase-0/report.md))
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
