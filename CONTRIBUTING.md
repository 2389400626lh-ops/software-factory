# Contributing

Thanks for your interest. The project is in Phase 0, so the contracts are still moving; the best contributions right now are issues and design feedback.

## Good first areas, once Phase 0 lands

- **Sandbox adapters.** Implement `SandboxProvider` for a new provider in `packages/sandbox/adapters/<name>`, and make it pass the shared conformance suite. The adapter guide lives in `packages/sandbox/README.md`.
- **Domain packs.** New workflow templates, gates and artifact renderers.
- **Harness drivers.** Drivers for more agent CLIs behind the `HarnessDriver` interface.

## Ground rules

- Read [AGENTS.md](AGENTS.md); its toolchain and code-style rules apply to humans too.
- `bun run check` must pass.
- Copied third-party code needs an entry in [THIRD_PARTY.md](THIRD_PARTY.md).
- Licensing and contributor terms (DCO or CLA) will be settled before the repository goes public.
