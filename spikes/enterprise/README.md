# Enterprise qualification

From the repository root, select Node 24 with `source ~/.nvm/nvm.sh && nvm use` and install the locked workspace dependencies. Run `bun run spikes/enterprise/scripts/qualify.ts --json` for offline qualification. To run the same fixtures on Node, invoke the script with `node` instead of `bun run`. Both runners need Node 24 on PATH for the supervised worker crash test.

The runner executes the package conformance suites and enterprise fault scenarios serially in private temporary directories. Each capability records its fixture observations, runtime and package versions, live disposition, and cleanup. A skipped release gate leaves the capability disabled. Exit status 1 indicates failed evidence, failed cleanup, or a disabled required capability. Invalid arguments exit 2.

## Provisioned release cells

Pass `--live` to use operator-provisioned drivers. For each capability, set `SF_ENTERPRISE_<CAPABILITY>_TARGET` to the test deployment and `SF_ENTERPRISE_<CAPABILITY>_DRIVER` to an absolute path to its trusted local ES module. Convert hyphens to underscores and uppercase the capability name. For example, `--live --require nats,temporal --json` requires both capabilities to qualify. Missing configuration produces a per-capability skip.

Non-native drivers export the two methods of `EnterpriseLiveDriver` in [src/live.ts](src/live.ts). The driver measures the checks listed for its capability in [src/matrix.ts](src/matrix.ts) against the given target, then independently verifies teardown in `cleanup(target)`. Supply the numeric product or protocol versions for the named components in `liveComponents`. For model withdrawal, also report milliseconds from withdrawal to denial of new calls and to active stream closure. Drivers should allocate resources inside `probe` and keep stdout free for the CLI report.

For native qualification, the target selects the backend on the current host and the module exports `createQualificationDriver` from the native runner contract. The runner delegates isolation, egress and cleanup checks to that qualifier. Run macOS and Windows qualification on their respective hosts.
