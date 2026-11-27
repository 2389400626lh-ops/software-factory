/**
 * Synthetic team-mode demo data, following ADR-0015 (users, roles, identities, groups) and
 * ADR-0013 (nodes and a read replica) in the API's own shapes: `Directory` and `PublicDirectory`
 * (`schemas/v1beta1/user.schema.json`), `NodeSummary` and `NodeView` (`packages/contracts/src/api.ts`).
 *
 * Fake data only: the people, accounts and ids are made up. The demo people keep the ids the solo
 * demo gives them (`u_avery`, …): a directory id contains `_`, so it is never a GitHub login.
 */
import type {
  Directory,
  DirectoryResponse,
  NodeSummary,
  NodeView,
  PublicDirectory,
  Role,
} from "@agentrail/contracts";

const MIN = 60_000;
const iso = (t: number) => new Date(t).toISOString();

/** The demo team: an admin (the owner), an engineer, a requester, a maintainer and a viewer. */
export const DEMO_DIRECTORY: Directory = {
  owner: "u_avery",
  defaultRole: "viewer",
  users: [
    {
      id: "u_avery",
      displayName: "Avery Lin",
      roles: ["admin"],
      identities: [
        { kind: "github", login: "avery-demo", id: 1_000_001 },
        { kind: "tailnet", login: "avery@example.test", id: "7000000001" },
      ],
      status: "active",
    },
    {
      id: "u_priya",
      displayName: "Priya Nair",
      roles: ["requester", "approver"],
      identities: [
        { kind: "github", login: "priya-demo", id: 1_000_002 },
        { kind: "slack", team: "T0DEMO000", user: "U0PRIYA00" },
      ],
      status: "active",
    },
    {
      id: "u_marco",
      displayName: "Marco Rossi",
      roles: ["requester"],
      identities: [
        { kind: "github", login: "marco-demo" },
        {
          kind: "linear",
          organization: "00000000-0000-4000-8000-0000000000d0",
          user: "00000000-0000-4000-8000-00000000000a",
        },
      ],
      status: "active",
    },
    {
      id: "u_jun",
      displayName: "Jun Kato",
      roles: ["maintainer"],
      identities: [
        { kind: "github", login: "jun-demo", id: 1_000_004 },
        { kind: "tailnet", login: "jun@example.test", id: "7000000004" },
      ],
      status: "active",
    },
    {
      id: "u_sam",
      displayName: "Sam Okafor",
      roles: ["viewer"],
      identities: [{ kind: "tailnet", login: "sam@example.test", id: "7000000005" }],
      status: "active",
    },
    {
      id: "u_lee",
      displayName: "Lee Park",
      roles: ["requester"],
      identities: [{ kind: "github", login: "lee-demo" }],
      status: "deactivated",
    },
  ],
  groups: [
    {
      id: "demo/web",
      displayName: "Web",
      members: ["u_avery", "u_priya", "u_marco"],
      repos: ["acme/web"],
      budgets: { daily: { maxCostUsd: 40 }, monthly: { maxCostUsd: 600 } },
    },
    {
      id: "sre",
      displayName: "SRE",
      members: ["u_jun", "u_sam"],
      repos: ["acme/infra", "acme/runbooks"],
    },
  ],
};

/** The roles a demo person holds, granted (not expanded); none for someone the directory lacks. */
export function demoRoles(id: string): Role[] {
  return DEMO_DIRECTORY.users.find((u) => u.id === id && u.status === "active")?.roles ?? [];
}

/** The directory as `GET users` serves it: identities only for those who may read them. */
export function demoDirectory(full: boolean): DirectoryResponse {
  const d = structuredClone(DEMO_DIRECTORY);
  if (full) return { ...d, view: "full", version: "demo:1" };
  const pub: PublicDirectory = {
    owner: d.owner,
    ...(d.defaultRole ? { defaultRole: d.defaultRole } : {}),
    users: d.users.map(({ identities: _identities, ...u }) => u),
    groups: d.groups,
  };
  return { ...pub, view: "public", version: "demo:1" };
}

/** The workers and replicas the demo coordinator knows. */
export function demoNodes(now: number): NodeSummary[] {
  return [
    {
      id: "mini-1",
      key: "nodekey:demo0000000000000001",
      roles: ["worker"],
      transport: "tailnet",
      pools: ["bench", "laptop"],
      tags: ["tag:factory-worker"],
      capacity: { agents: 2, free: 1 },
      running: [
        {
          runId: "r_a03",
          stage: { id: "implement", attempt: 1 },
          leaseExpiresAt: iso(now + 4 * MIN),
        },
      ],
      version: "0.2.0",
      lastSeenAt: iso(now - 8_000),
      state: "connected",
    },
    {
      id: "mini-2",
      key: "nodekey:demo0000000000000002",
      roles: ["worker"],
      transport: "tailnet",
      pools: ["bench"],
      tags: ["tag:factory-worker"],
      capacity: { agents: 2, free: 2 },
      running: [],
      version: "0.2.0",
      lastSeenAt: iso(now - 95_000),
      state: "stale",
    },
    {
      id: "priya-laptop",
      key: "nodekey:demo0000000000000003",
      roles: ["replica"],
      transport: "tailnet",
      owner: { kind: "user", id: "u_priya", displayName: "Priya Nair" },
      version: "0.2.0",
      lastSeenAt: iso(now - 20_000),
      state: "connected",
    },
    {
      id: "build-old",
      key: "nodekey:demo0000000000000004",
      roles: ["worker"],
      transport: "https",
      pools: ["cloud"],
      capacity: { agents: 4, free: 0 },
      version: "0.1.9",
      lastSeenAt: iso(now - 3 * 24 * 60 * MIN),
      state: "gone",
    },
  ];
}

/** The node the demo answers as: the coordinator, or a replica (stale, or still copying). */
export function demoNodeView(node: "coordinator" | "replica" | "copying", now: number): NodeView {
  if (node === "coordinator") return { id: "coordinator-demo", role: "coordinator", epoch: 1 };
  return {
    id: "avery-laptop",
    role: "replica",
    coordinator: "coordinator-demo",
    coordinatorUrl: "https://factory.example.test",
    epoch: 1,
    ...(node === "copying"
      ? { baseline: "copying" as const, syncedAt: iso(now - 4_000), lagCommits: 18_420 }
      : { baseline: "complete" as const, syncedAt: iso(now - 3 * MIN), lagCommits: 12 }),
  };
}
