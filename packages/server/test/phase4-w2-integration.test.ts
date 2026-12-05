import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_PREFIX, API_ROUTES, type InboxItem, type Role } from "@agentrail/contracts";
import { canonical, composeDomains, engine } from "@agentrail/core";
import type { DirectorySnapshot } from "@agentrail/directory";
import type { AutonomyPolicy } from "@agentrail/ledger";
import { REMOTE_ADDR_HEADER } from "@agentrail/net";
import { openSqlite } from "@agentrail/store";
import { afterEach, describe, expect, it } from "vitest";
import {
  createApp,
  createAutonomyControlDomain,
  createAutonomyControls,
  memorySource,
  type ReadModelSource,
  type TeamOptions,
} from "../src/index.ts";
import { ORIGIN, OWNER, PORT } from "./helpers.ts";

const sqlite = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

const digest = (value: unknown) =>
  `sha256:${createHash("sha256").update(canonical(value)).digest("hex")}`;

const host = "factory.test";
const addr = "100.64.0.1:4321";
const ownerId = "sam.owner";
const aliceId = "alice.user";
const tailnetIdentity = { kind: "tailnet", id: "2", login: "alice" } as const;

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeSnapshot(
  aliceRoles: readonly Role[],
  aliceStatus: "active" | "deactivated" = "active",
): DirectorySnapshot {
  return {
    owner: ownerId,
    users: [
      { id: ownerId, status: "active", roles: ["admin"], identities: [] },
      {
        id: aliceId,
        status: aliceStatus,
        roles: [...aliceRoles],
        identities: [tailnetIdentity],
      },
    ],
    bindings: [],
    groups: [],
  };
}

function tailnetRequest(path: string, method = "GET", body?: unknown) {
  const origin = `https://${host}`;
  return new Request(origin + path, {
    method,
    headers: {
      host,
      origin,
      [REMOTE_ADDR_HEADER]: addr,
      "content-type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function teamConfig(getSnapshot: () => DirectorySnapshot): TeamOptions {
  return {
    node: "coord-1",
    directory: () => getSnapshot(),
    tailnet: {
      stateDir: "/tmp",
      port: PORT,
      tls: "tailnet-cert",
      hosts: [host],
      net: {
        whois: async () => ({
          ok: true as const,
          value: {
            kind: "user" as const,
            node: {
              id: "node-2",
              name: "alice-laptop",
              hostName: "alice-laptop",
              tailscaleIPs: ["100.64.0.1"],
            },
            user: { id: "2", loginName: "alice", displayName: "Alice" },
            tags: [],
            capMap: {},
          },
        }),
        expose: async () => ({
          ok: true as const,
          value: {
            url: `https://${host}`,
            port: PORT,
            target: `127.0.0.1:${PORT}`,
            tls: "tailnet-cert" as const,
          },
        }),
        unexpose: async () => ({ ok: true as const, value: undefined }),
      },
    },
  };
}

describe("Phase 4 Wave 2 server integration", () => {
  it("hides SRE and restricted-artifact inbox cards when restricted access is absent or revoked", async () => {
    const restrictedHash = digest("sre-mitigation-plan");
    const normalHash = digest("dev-patch");
    const items: InboxItem[] = [
      {
        id: "appr-sre-1",
        kind: "approval",
        title: "Checkout p99 spike",
        workItem: { id: "wi-sre-1", title: "Checkout p99 spike" },
        workflow: { name: "sre.investigate", version: 3 },
        owner: { kind: "user", id: aliceId },
        assignees: [{ kind: "user", id: aliceId }],
        mine: true,
        why: "Approve checkout deployment scale-up",
        since: "2026-12-05T12:00:00.000Z",
        stages: [],
        run: {
          id: "run-sre-1",
          status: "awaiting_approval",
        },
        actions: [],
        approval: {
          approvalId: "appr-sre-1",
          policy: "oncall_fast",
          approving: [{ name: "mitigation_plan", type: "sre/runbook_v1", hash: restrictedHash }],
          quorum: { required: 1, received: 0 },
          viewerApproved: false,
          friction: { viewArtifact: true, reason: false, channels: ["web"] },
        },
      },
      {
        id: "appr-dev-1",
        kind: "approval",
        title: "Fix typo",
        workItem: { id: "wi-dev-1", title: "Fix typo" },
        workflow: { name: "dev.issue-to-pr", version: 1 },
        owner: { kind: "user", id: aliceId },
        assignees: [{ kind: "user", id: aliceId }],
        mine: true,
        why: "Approve normal dev patch",
        since: "2026-12-05T12:01:00.000Z",
        stages: [],
        run: {
          id: "run-dev-1",
          status: "awaiting_approval",
        },
        actions: [],
        approval: {
          approvalId: "appr-dev-1",
          policy: "code_review",
          approving: [{ name: "patch", type: "git/diff", hash: normalHash }],
          quorum: { required: 1, received: 0 },
          viewerApproved: false,
          friction: { viewArtifact: false, reason: false, channels: ["web"] },
        },
      },
    ];

    const base = memorySource([], { owner: OWNER });
    const source: ReadModelSource = {
      ...base,
      inbox: async () => items,
      restrictedBlob: async (hash) => hash === restrictedHash,
    };

    let snapshot = makeSnapshot(["admin"]);
    const app = createApp({
      source,
      version: "0.0.0-test",
      me: OWNER,
      port: () => PORT,
      team: teamConfig(() => snapshot),
    });

    // Active restricted viewer sees both SRE and normal cards.
    const adminRes = await app.fetchOn("tailnet")(tailnetRequest(API_ROUTES.inbox));
    expect(adminRes.status).toBe(200);
    const adminItems = (await adminRes.json()) as InboxItem[];
    expect(adminItems.map((i) => i.id)).toEqual(["appr-sre-1", "appr-dev-1"]);

    // Revoking restricted role immediately hides the SRE card while keeping the normal card.
    snapshot = makeSnapshot(["viewer"]);
    const viewerRes = await app.fetchOn("tailnet")(tailnetRequest(API_ROUTES.inbox));
    expect(viewerRes.status).toBe(200);
    const viewerItems = (await viewerRes.json()) as InboxItem[];
    expect(viewerItems.map((i) => i.id)).toEqual(["appr-dev-1"]);

    // Deactivating the user denies inbox access entirely.
    snapshot = makeSnapshot(["admin"], "deactivated");
    const revokedRes = await app.fetchOn("tailnet")(tailnetRequest(API_ROUTES.inbox));
    expect(revokedRes.status).toBe(401);
  });

  it("mounts autonomyRoutes behind live directory role and factoryOperator checks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-p4-w2-app-"));
    dirs.push(dir);
    const store = await openSqlite(sqlite, join(dir, "store.db"));
    try {
      const policy: AutonomyPolicy = {
        floor: {
          min_runs: 1,
          human_agreement: { comparator: ">=", value: 1 },
          reverts_14d: 0,
          false_positives: 0,
          high_findings: 0,
          audit_sample: 1,
          audit_backlog_max_age: "1d",
          audit_backlog_max_count: 1,
          demote_on: ["revert", "incident", "failed_audit", "policy_tightening", "audit_backlog"],
        },
        settings: {
          scope: { tiers: ["low"] },
          mode: "auto",
          promote_when: { min_runs: 1, human_agreement: ">=1", reverts_14d: 0 },
          audit_sample: 1,
          demote_on: ["revert", "incident", "failed_audit", "policy_tightening", "audit_backlog"],
        },
        workflow: "dev.merge",
        authorityNodes: ["coord-1"],
        scope: {
          tenantId: "tenant-a",
          teamId: "team-a",
          action: "git.merge",
          riskTier: "low",
          taskClass: "dev",
          policyDigest: digest("policy"),
        },
        behavior: {
          template: digest("template"),
          agents: {},
          profiles: {},
          gates: {},
          stages: {},
          rubrics: {},
          contextRecords: {},
        },
      };
      const catalog = createAutonomyControlDomain([policy], digest, ["coord-1"]);
      const composed = composeDomains([{ prefix: "autonomy:", domain: catalog.domain }]);
      Object.assign(composed.projections, catalog.scopeProjections);
      const eng = engine(store, "coord-1", composed);
      const controls = createAutonomyControls(catalog, {
        handle: eng.handle,
        underAuthority: eng.retentionTransaction,
      });

      let snapshot = makeSnapshot(["admin"]);
      let isFactoryOp = false;
      const app = createApp({
        source: memorySource([], { owner: OWNER }),
        version: "0.0.0-test",
        me: OWNER,
        port: () => PORT,
        team: teamConfig(() => snapshot),
        autonomy: {
          controls,
          tenantId: "tenant-a",
          teamId: "team-a",
          factoryOperator: () => isFactoryOp,
        },
      });

      // Team admin can flip a team workflow kill switch.
      const teamSwitch = await app.fetchOn("tailnet")(
        tailnetRequest(`${API_PREFIX}/autonomy/switch`, "POST", {
          target: {
            kind: "workflow",
            tenantId: "tenant-a",
            teamId: "team-a",
            workflow: "dev.merge",
          },
          enabled: true,
          expectedGeneration: 0,
          reason: "incident containment",
        }),
      );
      expect(teamSwitch.status).toBe(200);
      expect((await teamSwitch.json()) as { generation: number }).toMatchObject({ generation: 1 });

      // Team admin without factoryOperator cannot flip the global kill switch.
      const globalDenied = await app.fetchOn("tailnet")(
        tailnetRequest(`${API_PREFIX}/autonomy/switch`, "POST", {
          target: { kind: "global" },
          enabled: true,
          expectedGeneration: 0,
          reason: "global stop",
        }),
      );
      expect(globalDenied.status).toBe(403);

      // Granting installation-wide factoryOperator permits the global kill switch.
      isFactoryOp = true;
      const globalAllowed = await app.fetchOn("tailnet")(
        tailnetRequest(`${API_PREFIX}/autonomy/switch`, "POST", {
          target: { kind: "global" },
          enabled: true,
          expectedGeneration: 0,
          reason: "global stop",
        }),
      );
      expect(globalAllowed.status).toBe(200);
      expect((await globalAllowed.json()) as { generation: number }).toMatchObject({
        generation: 1,
      });

      // Demoting role from admin to approver immediately refuses autonomy switch mutation.
      snapshot = makeSnapshot(["approver"]);
      const demotedDenied = await app.fetchOn("tailnet")(
        tailnetRequest(`${API_PREFIX}/autonomy/switch`, "POST", {
          target: {
            kind: "workflow",
            tenantId: "tenant-a",
            teamId: "team-a",
            workflow: "dev.merge",
          },
          enabled: false,
          expectedGeneration: 1,
          reason: "resume",
        }),
      );
      expect(demotedDenied.status).toBe(403);

      // Deactivating the admin immediately rejects the request as unauthenticated.
      snapshot = makeSnapshot(["admin"], "deactivated");
      const deactivatedDenied = await app.fetchOn("tailnet")(
        tailnetRequest(`${API_PREFIX}/autonomy/switch`, "POST", {
          target: {
            kind: "workflow",
            tenantId: "tenant-a",
            teamId: "team-a",
            workflow: "dev.merge",
          },
          enabled: false,
          expectedGeneration: 1,
          reason: "resume",
        }),
      );
      expect(deactivatedDenied.status).toBe(401);

      // Unauthenticated loopback request in team mode is rejected.
      const unauth = await app.fetch(
        new Request(`${ORIGIN}${API_PREFIX}/autonomy/switch`, {
          method: "POST",
          headers: {
            host: new URL(ORIGIN).host,
            "content-type": "application/json",
            origin: ORIGIN,
          },
          body: JSON.stringify({
            target: { kind: "global" },
            enabled: false,
            expectedGeneration: 1,
            reason: "nope",
          }),
        }),
      );
      expect(unauth.status).toBe(401);
    } finally {
      await store.close();
    }
  });
});
