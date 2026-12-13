# Software Factory CLI

Install with npm on Node.js 18 or newer.

```sh
npm install -g agentrail-factory
factory --help
```

This package installs only the `factory` command. It uses optional dependencies to
install the matching native binaries for x64 and arm64 on macOS, Linux (glibc
or musl), and Windows. Installation works with npm lifecycle scripts disabled.

If npm skipped the platform package, reinstall with
`npm install -g agentrail-factory --include=optional`. The launcher reports the
package name it needs. For a standalone install, visit
[the Agentrail installer](https://get.agentrail.co).

## Release packaging

From the repository root, stage the packages from the eight release archives.

```sh
bun scripts/release/npm-stage.ts --from dist/release --out dist/npm
bun scripts/release/npm-publish.ts --from dist/npm --dry-run
```

Staging sets the npm version from the release layout. Use
`--targets darwin-arm64,linux-arm64-musl` to stage a subset for local testing.
Publishing requires all eight platform packages. The dry run validates the
manifests and prints the publish order offline.

To publish from a release environment with registry access, omit `--dry-run`.
The script publishes the platform packages first and then `agentrail-factory`.
It accepts `--tag <distTag>`, `--registry <url>`, and `--provenance`.
