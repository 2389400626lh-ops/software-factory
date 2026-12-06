/** Run canonical package suites by filename so both test runners execute the same assertions. */
export interface Suite {
  files: string[];
  /** One named scenario in an integration suite. A missing or skipped scenario fails. */
  title?: string;
}
const suite = (...files: string[]): Suite => ({ files });
const named = (file: string, title: string): Suite => ({ files: [file], title });
const foundations = "spikes/enterprise/test/foundations-chaos.test.ts";
const governance = "apps/hosted/test/phase5-governance.test.ts";
const native = (os: string) => [
  suite(
    "packages/runner-native/test/staging.test.ts",
    "packages/runner-native/test/qualification.test.ts",
  ),
  named(governance, "executes real hosted preparation through the " + os + " native reservation"),
];
export const matrix = {
  nats: {
    gate: "foundations",
    checks: ["duplicate-notice", "https-retry", "tenant-acl"],
    suites: [
      suite(
        "packages/transport-nats/test/notifier.test.ts",
        "packages/transport-nats/test/poll.test.ts",
      ),
      named(foundations, "commits once across duplicate notices and a lost HTTPS reply"),
    ],
  },
  kubernetes: {
    gate: "foundations",
    checks: ["egress-denied", "fork-divergence", "canary-denied"],
    suites: [
      suite("packages/sandbox-kubernetes/test/boundary.test.ts"),
      named(
        "packages/sandbox-kubernetes/test/provider.test.ts",
        "creates independent PVCs from one immutable snapshot after quiescence",
      ),
      named("packages/sandbox-kubernetes/test/provider.test.ts", "fork (advertised by provider)"),
    ],
  },
  residency: {
    gate: "foundations",
    checks: ["zero-foreign-store", "zero-foreign-kms", "zero-foreign-queue", "zero-foreign-worker"],
    suites: [
      suite("packages/residency/test/residency.test.ts"),
      named(foundations, "suspends every outbound sink on home-cell outage"),
    ],
  },
  scim: {
    gate: "foundations",
    checks: ["tenant-isolation", "session-denied", "push-denied"],
    suites: [
      suite("packages/directory/test/scim/engine.test.ts"),
      named(foundations, "deprovisions identical external IDs without accessing the other tenant"),
    ],
  },
  forges: {
    gate: "collaboration-identity",
    checks: ["azure-lost-reply", "azure-head-moved", "forgejo-lost-reply", "forgejo-head-moved"],
    suites: [
      suite(
        "packages/effectors/test/azure-devops/effects.test.ts",
        "packages/effectors/test/forgejo/effectors.test.ts",
        "packages/forges/test/azure-devops/client.test.ts",
        "packages/forges/test/forgejo/adapter.test.ts",
      ),
      named(
        "spikes/enterprise/test/collaboration-identity.test.ts",
        "refuses both merges after the approved source heads advance",
      ),
    ],
  },
  jira: {
    gate: "collaboration-identity",
    checks: ["hmac", "connect-jwt", "return-reconciled", "self-update-suppressed"],
    suites: [
      suite("packages/intake/test/jira/auth.test.ts", "packages/intake/test/jira/bridge.test.ts"),
    ],
  },
  teams: {
    gate: "collaboration-identity",
    checks: ["forwarded-handoff", "high-risk-handoff", "single-use-nonce"],
    suites: [suite("packages/teams/test/teams.test.ts")],
  },
  "id-jag": {
    gate: "collaboration-identity",
    checks: ["delegated-exchange", "cached-grant-revoked"],
    suites: [suite("packages/broker/test/id-jag/delegation.test.ts")],
  },
  "native-macos": {
    gate: "execution",
    checks: ["placement", "guest-isolation", "canary", "egress"],
    suites: [
      ...native("darwin"),
      named(
        "packages/runner-native/test/conformance.test.ts",
        "forces a macOS VM to use only vsock with NAT disabled",
      ),
    ],
  },
  "native-windows": {
    gate: "execution",
    checks: ["placement", "guest-isolation", "canary", "egress"],
    suites: [
      ...native("win32"),
      named(
        "packages/runner-native/test/conformance.test.ts",
        "refuses bare Job Objects and external Hyper-V switches",
      ),
    ],
  },
  "model-withdrawal": {
    gate: "execution",
    checks: ["stream-aborted", "stale-report-denied", "budget-settled-once", "fresh-admission"],
    suites: [
      named(
        "spikes/enterprise/test/execution-chaos.test.ts",
        "rejects a buffered worker outcome on reconnect with its unexpired lease",
      ),
      suite(
        "packages/model-proxy/test/withdrawal/proxy.test.ts",
        "packages/workflow/test/withdrawal/engine.test.ts",
      ),
      named(
        governance,
        "fences worker claims, reports and proxy traffic until durable cancellation is settled on restart",
      ),
    ],
  },
  temporal: {
    gate: "coordination",
    checks: ["version-replay", "local-parity", "worker-crash-recovery"],
    suites: [
      suite(
        "packages/orchestrator-temporal/test/parity.test.ts",
        "packages/orchestrator-temporal/test/replay-and-placement.test.ts",
        "packages/orchestrator-temporal/test/worker-rpc.test.ts",
      ),
    ],
  },
  "change-groups": {
    gate: "coordination",
    checks: ["landed-sha-recovered", "dependent-writes-stopped", "independent-compensation"],
    suites: [
      suite("packages/change-groups/test/coordinator.test.ts"),
      named(
        "spikes/enterprise/test/coordination-chaos.test.ts",
        "reconciles the landed SHA after restart before compensating a partial group",
      ),
    ],
  },
  "solo-absence": {
    gate: "release",
    checks: ["local-orchestrator", "solo-cli", "peer-offline"],
    suites: [
      suite(
        "packages/workflow/test/orchestrator-parity.test.ts",
        "packages/cli/test/replica-offline.test.ts",
      ),
      named(
        "apps/hosted/test/phase5-foundations.test.ts",
        "boots the solo CLI on a fresh SQLite store in an installation without enterprise adapters",
      ),
    ],
  },
} satisfies Record<string, { gate: string; checks: string[]; suites: Suite[] }>;
export type Capability = keyof typeof matrix;
export const capabilities = Object.keys(matrix) as Capability[];
