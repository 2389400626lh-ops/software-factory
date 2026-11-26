# Factory release packaging

Each platform gets one `factory-<version>-<os>-<arch>.tar.gz` archive with a matching top-level directory. The targets are `darwin-arm64`, `darwin-x64`, `linux-x64`, and `linux-arm64`.

| Archive path | Contents |
| --- | --- |
| `bin/factory` | Standalone CLI |
| `bin/factory-net` | Go git proxy |
| `share/factory/web/` | Built web app served by `factory up` |
| `share/factory/gateway/` | Docker context for the egress gateway image |
| `LICENSE`, `NOTICE`, `THIRD_PARTY.md`, `README.md`, `CHANGELOG.md` | License, attribution and release documentation |

Extract the archive and add its `bin/` directory to `PATH`. A symlink to `bin/factory` also works. For Docker agent runs, build the gateway once per machine from the extracted directory.

```sh
docker build -t agentrail-egress-gateway:local ./share/factory/gateway
```

Each repository supplies its own agent runner image with its installed toolchain, git, Python 3.12 or newer, a pinned `claude` CLI, and a non-root user.

## Build and smoke-test locally

Use Bun 1.4.5 or later, Node 24, Go (with toolchain auto-download enabled), git, tar, bash, curl and jq. macOS and its `codesign` are required for Darwin builds.

```sh
source ~/.nvm/nvm.sh && nvm use
bun install --frozen-lockfile
bun test scripts/release/packaging.test.ts
bun scripts/release/build.ts
bun scripts/release/smoke.ts
```

The default build and smoke test use the host target. On macOS, use `bun scripts/release/build.ts --all` for all four targets. Use `--targets linux-x64,linux-arm64` to select targets and `--out <dir>` to change the output directory. Pass an explicit host archive path to smoke-test from a custom output directory. Each build writes `SHA256SUMS` for the targets it built. Archive mtimes come from the Git commit time or an explicit `SOURCE_DATE_EPOCH`.

The smoke test extracts the archive into a fresh directory outside the checkout. Docker adds a gateway build and, if the Linux arm64 archive is next to the host archive, a run in a digest-pinned Debian container. The container installs git, curl and jq from the Debian package mirror. Set `FACTORY_SMOKE_SKIP_DOCKER=1` for the host-only checks used in CI.

## Verify downloaded archives

Download `SHA256SUMS` alongside the archives. From that directory, run `sha256sum -c SHA256SUMS` on Linux or `shasum -a 256 -c SHA256SUMS` on macOS. If you downloaded a single archive, check just its line.

```sh
grep '  factory-0.1.0-darwin-arm64.tar.gz$' SHA256SUMS | shasum -a 256 -c -
```

Darwin builds are signed ad hoc. After verifying a downloaded archive, clear its quarantine attribute before extraction with `xattr -d com.apple.quarantine factory-0.1.0-darwin-arm64.tar.gz`.

## Cut a release

1. **Owner.** Confirm the version in `packages/cli/package.json`. Bump it if needed and regenerate `bun.lock` with Bun when the workspace version changes.
2. **Owner.** Date the changelog entry and confirm it describes what actually ships.
3. **Owner.** Approve redistribution of the bundled affectUI Pro components, npm dependencies, Bun runtime and Go dependencies. Check that the archive includes the attribution and materials their licenses require. See [NOTICE](../NOTICE) and [THIRD_PARTY.md](../THIRD_PARTY.md).
4. **Owner.** Before activating the workflow, protect `v*` tags with rulesets. Restrict tag creation to release owners. Block updates and deletions in a separate ruleset with no bypass actors. Move `scripts/release/github-release.yml` into `.github/workflows/` and land the release changes. The template stays inactive until this move.
5. **Owner.** Push the matching `v<version>` tag on a commit in the history of `main`. The workflow builds and smoke-tests the host archives on macOS and Ubuntu, attests provenance for the archives, and creates a draft release. A manual run must target the same existing tag.
6. **Owner.** Review the draft, verify all four archives, their checksum file and attestations, then publish the draft.

## macOS notarization

Notarization will require an Apple Developer account, a Developer ID Application signing certificate and credentials for submitting to Apple's notarization service.
