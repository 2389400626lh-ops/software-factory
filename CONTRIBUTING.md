# Contributing

Thanks for your interest in contributing to Software Factory. The project is under active pre-1.0 development (current version `0.2.1`), and we welcome bug reports, design feedback, documentation improvements, and pull requests.

Join our [Discord community](https://discord.gg/sH6g2jAQk) to ask questions, share ideas, and meet other contributors.

Please read our [Code of Conduct](CODE_OF_CONDUCT.md) before participating, and report security vulnerabilities privately via [SECURITY.md](SECURITY.md).

## Good first areas

- **Sandbox adapters.** Implement `SandboxProvider` for a new provider in `packages/sandbox/adapters/<name>`, and make it pass the shared conformance suite. The adapter guide lives in `packages/sandbox/README.md`.
- **Domain packs.** New workflow templates, gates and artifact renderers.
- **Harness drivers.** Drivers for more agent CLIs behind the `HarnessDriver` interface.

## Ground rules

- Read [AGENTS.md](AGENTS.md); its toolchain and code-style rules apply to humans too.
- `bun run check` must pass.
- Copied third-party code needs an entry in [THIRD_PARTY.md](THIRD_PARTY.md).
- Open a pull request against `main`. It merges once the `CI passed` check is green.

## License

The project is licensed under the [Apache License 2.0](LICENSE). By contributing, you agree that your contribution is licensed under it too (section 5 of the license). You keep the copyright on your work.

## Sign off your commits

We use the [Developer Certificate of Origin](https://developercertificate.org/) (DCO) instead of a contributor license agreement. Signing off a commit certifies that you wrote it, or otherwise have the right to submit it under the project's license. Add the sign-off with `-s`:

```sh
git commit -s -m "Fix the lease renewal race"
```

That appends a line with the name and email from your git config, which must match the commit's author:

```text
Signed-off-by: Your Name <you@example.com>
```

The `DCO sign-off` CI job checks every commit in a pull request. If it fails, add the missing sign-offs and force-push:

```sh
git rebase --signoff origin/main
git push --force-with-lease
```
